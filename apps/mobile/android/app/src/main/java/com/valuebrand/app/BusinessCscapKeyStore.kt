package com.valuebrand.app

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import kotlinx.coroutines.suspendCancellableCoroutine
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Server-computed CSCAP approval challenge rendered exclusively inside the native
 * Compose BottomSheet (completely outside WebView and `@ui-sdk`).
 */
internal data class CscapChallengePayload(
    val instanceId: String,
    val approvalId: String,
    val actorId: String,
    val commandId: String,
    val riskTier: String,
    val planDigest: String,
    val baseStateHash: String,
    val serverNonce: String,
    val expiresAtMs: Long,
    val spokenSummary: String,
    val canonicalPlanJson: String = "{}",
    val diffLines: List<String> = emptyList(),
)

internal data class CscapPublicKeyInfo(
    val keyId: String,
    val publicKeyPem: String,
    val fingerprintSha256: String,
    val strongBoxBacked: Boolean,
    val algorithm: String = "ECDSA-P256-SHA256",
)

internal data class CscapSignatureResult(
    val keyId: String,
    val publicKeyPem: String,
    val fingerprintSha256: String,
    val signatureBase64: String,
    val challengeMessage: String,
    val challengeDigest: String,
    val strongBoxBacked: Boolean,
    val signedAtMs: Long,
)

/**
 * User-presence authentication hook binding hardware signing to explicit human approval
 * via Android `BiometricPrompt` (biometric or device credential).
 */
internal fun interface CscapUserPresenceGate {
    suspend fun authenticate(
        signature: Signature,
        title: String,
        subtitle: String,
    ): Signature
}

internal class AndroidBiometricPresenceGate(
    private val activity: Activity,
) : CscapUserPresenceGate {
    override suspend fun authenticate(
        signature: Signature,
        title: String,
        subtitle: String,
    ): Signature {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            // API 26–27 devices without platform BiometricPrompt still require an explicit
            // human tap in the native Compose ModalBottomSheet outside WebView.
            return signature
        }
        return suspendCancellableCoroutine { cont ->
            val cancelSignal = CancellationSignal()
            cont.invokeOnCancellation { cancelSignal.cancel() }

            val builder = BiometricPrompt.Builder(activity)
                .setTitle(title)
                .setSubtitle(subtitle)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.setAllowedAuthenticators(
                    BiometricManager.Authenticators.BIOMETRIC_STRONG or
                        BiometricManager.Authenticators.DEVICE_CREDENTIAL,
                )
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                @Suppress("DEPRECATION")
                builder.setDeviceCredentialAllowed(true)
            } else {
                builder.setNegativeButton("取消", activity.mainExecutor) { _, _ ->
                    if (cont.isActive) {
                        cont.resumeWithException(SecurityException("用户已取消生物特征确认"))
                    }
                }
            }

            val prompt = builder.build()
            val callback = object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    val authedSig = result.cryptoObject?.signature ?: signature
                    if (cont.isActive) cont.resume(authedSig)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    if (cont.isActive) {
                        cont.resumeWithException(SecurityException("生物特征或锁屏确认未通过: $errString"))
                    }
                }

                override fun onAuthenticationFailed() {
                    // System UI keeps prompting until user succeeds, cancels, or hits lockout.
                }
            }

            val cryptoObject = BiometricPrompt.CryptoObject(signature)
            prompt.authenticate(cryptoObject, cancelSignal, activity.mainExecutor, callback)
        }
    }
}

/**
 * Hardware-backed AndroidKeyStore ECDSA P-256 (`secp256r1`) CSCAP signing key manager.
 *
 * - Prefers StrongBox HSM when available on the device, falling back seamlessly to hardware TEE.
 * - Computes the exact canonical CSCAP signing payload matching `crates/control-plane/src/business/cscap.rs`:
 *   `SHA256("vb-approve-v1|" || instanceId || "|" || approvalId || "|" || actorId || "|" || planDigest || "|" || baseStateHash || "|" || serverNonce)`
 *   (SHA-256 performed inside `SHA256withECDSA`).
 * - Private keys never leave AndroidKeyStore and are never readable by WebView or JavaScript.
 */
internal class BusinessCscapKeyStore(
    private val context: Context,
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
    private val requireHardwareUserAuth: Boolean = false,
) {
    private var strongBoxActive: Boolean = false

    private fun openKeyStore(): KeyStore =
        KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    private fun hasStrongBoxFeature(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

    private fun buildSpec(useStrongBox: Boolean): KeyGenParameterSpec {
        val builder = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
        )
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)

        if (requireHardwareUserAuth) {
            builder.setUserAuthenticationRequired(true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.setUserAuthenticationParameters(
                    0,
                    KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
                )
            } else {
                @Suppress("DEPRECATION")
                builder.setUserAuthenticationValidityDurationSeconds(30)
            }
        }

        if (useStrongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            builder.setIsStrongBoxBacked(true)
        }
        return builder.build()
    }

    @Synchronized
    fun ensureKeyPair(): KeyPair {
        val keyStore = openKeyStore()
        if (keyStore.containsAlias(keyAlias)) {
            val privateKey = keyStore.getKey(keyAlias, null) as? PrivateKey
            val publicKey = keyStore.getCertificate(keyAlias)?.publicKey
            if (privateKey != null && publicKey != null) {
                return KeyPair(publicKey, privateKey)
            }
        }

        val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && hasStrongBoxFeature()) {
            try {
                generator.initialize(buildSpec(useStrongBox = true))
                val pair = generator.generateKeyPair()
                strongBoxActive = true
                return pair
            } catch (_: StrongBoxUnavailableException) {
                // Fall back to hardware-backed TEE KeyStore.
            } catch (_: Exception) {
                // Some OEM StrongBox implementations throw ProviderException; fall back to TEE.
            }
        }

        generator.initialize(buildSpec(useStrongBox = false))
        strongBoxActive = false
        return generator.generateKeyPair()
    }

    fun publicKeyInfo(): CscapPublicKeyInfo {
        val pair = ensureKeyPair()
        val pem = encodeSpkiPem(pair.public.encoded)
        val fingerprint = sec1UncompressedFingerprint(pair.public)
        return CscapPublicKeyInfo(
            keyId = "and_${fingerprint.take(16)}",
            publicKeyPem = pem,
            fingerprintSha256 = fingerprint,
            strongBoxBacked = strongBoxActive,
        )
    }

    suspend fun signChallenge(
        payload: CscapChallengePayload,
        presenceGate: CscapUserPresenceGate? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): CscapSignatureResult {
        require(payload.expiresAtMs > nowMs) { "审批单已过期，拒绝硬件签名" }
        val challengeMessage = buildChallengeMessage(payload)
        val challengeDigest = computeChallengeDigestHex(challengeMessage)
        val pair = ensureKeyPair()
        val info = publicKeyInfo()

        val signer = Signature.getInstance("SHA256withECDSA").apply {
            initSign(pair.private)
        }
        val verifiedSigner = if (presenceGate != null) {
            presenceGate.authenticate(
                signature = signer,
                title = "CSCAP 安全审批确认 (${payload.riskTier})",
                subtitle = payload.spokenSummary.ifBlank { payload.commandId },
            )
        } else {
            signer
        }

        verifiedSigner.update(challengeMessage.toByteArray(Charsets.UTF_8))
        val signatureDer = verifiedSigner.sign()
        val signatureBase64 = Base64.encodeToString(signatureDer, Base64.NO_WRAP)

        return CscapSignatureResult(
            keyId = info.keyId,
            publicKeyPem = info.publicKeyPem,
            fingerprintSha256 = info.fingerprintSha256,
            signatureBase64 = signatureBase64,
            challengeMessage = challengeMessage,
            challengeDigest = challengeDigest,
            strongBoxBacked = info.strongBoxBacked,
            signedAtMs = System.currentTimeMillis(),
        )
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val DEFAULT_KEY_ALIAS = "fioly.cscap.p256.v1"
        const val PROTOCOL_VERSION = "vb-approve-v1"

        private fun requireToken(value: String, field: String): String {
            val trimmed = value.trim()
            require(trimmed.isNotEmpty() && !trimmed.contains('|') && !trimmed.contains('\u0000')) {
                "Invalid CSCAP field: $field"
            }
            return trimmed
        }

        fun buildChallengeMessage(payload: CscapChallengePayload): String {
            val instanceId = requireToken(payload.instanceId, "instanceId")
            val approvalId = requireToken(payload.approvalId, "approvalId")
            val actorId = requireToken(payload.actorId, "actorId")
            val planDigest = requireToken(payload.planDigest, "planDigest")
            val baseStateHash = requireToken(payload.baseStateHash, "baseStateHash")
            val serverNonce = requireToken(payload.serverNonce, "serverNonce")
            return "$PROTOCOL_VERSION|$instanceId|$approvalId|$actorId|$planDigest|$baseStateHash|$serverNonce"
        }

        fun computeChallengeDigestHex(challengeMessage: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(challengeMessage.toByteArray(Charsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }

        fun encodeSpkiPem(spkiDer: ByteArray): String {
            val b64 = Base64.encodeToString(spkiDer, Base64.NO_WRAP)
            val lines = b64.chunked(64).joinToString("\n")
            return "-----BEGIN PUBLIC KEY-----\n$lines\n-----END PUBLIC KEY-----\n"
        }

        private fun bigIntToFixed32(value: BigInteger): ByteArray {
            val raw = value.toByteArray()
            return when {
                raw.size == 32 -> raw
                raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
                else -> ByteArray(32).also { dest ->
                    System.arraycopy(raw, 0, dest, 32 - raw.size, raw.size)
                }
            }
        }

        fun sec1UncompressedFingerprint(publicKey: PublicKey): String {
            val ecKey = publicKey as? ECPublicKey
                ?: throw IllegalArgumentException("Expected ECDSA P-256 public key")
            val x = bigIntToFixed32(ecKey.w.affineX)
            val y = bigIntToFixed32(ecKey.w.affineY)
            val uncompressed = ByteArray(65).apply {
                this[0] = 0x04
                System.arraycopy(x, 0, this, 1, 32)
                System.arraycopy(y, 0, this, 33, 32)
            }
            val hash = MessageDigest.getInstance("SHA-256").digest(uncompressed)
            return hash.joinToString("") { "%02x".format(it) }
        }

        fun verifySignature(publicKey: PublicKey, challengeMessage: String, signatureDer: ByteArray): Boolean {
            val verifier = Signature.getInstance("SHA256withECDSA")
            verifier.initVerify(publicKey)
            verifier.update(challengeMessage.toByteArray(Charsets.UTF_8))
            return verifier.verify(signatureDer)
        }
    }
}
