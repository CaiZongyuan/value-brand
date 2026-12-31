package com.valuebrand.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class SessionStore(context: Context) {
    private companion object {
        // Every plugin gets its own store. Session changes and local writes must share one lock.
        val sessionLock = Any()
    }

    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)
    val generation: String? get() = prefs.getString("generation", null)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = "value-brand-session"
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        generator.init(KeyGenParameterSpec.Builder(alias, purposes)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build())
        return generator.generateKey()
    }

    fun save(value: String?) {
        val edit = prefs.edit().clear()
        if (value != null) {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val encrypted = cipher.doFinal(value.toByteArray())
            edit.putString("value", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                .putString("generation", UUID.randomUUID().toString())
        }
        synchronized(sessionLock) { check(edit.commit()) }
    }

    fun <T> withCurrentSession(block: (String) -> T): T = synchronized(sessionLock) {
        block(checkNotNull(generation))
    }

    fun receivePush(wakeup: PushWakeup, notify: () -> Boolean) = synchronized(sessionLock) {
        val key = "push." + wakeup.roomId
        if (wakeup.isNew(generation, prefs.getLong(key, 0L)) && notify()) {
            prefs.edit(commit = true) { putLong(key, wakeup.seq) }
        }
    }

    fun read(): String? {
        val value = prefs.getString("value", null) ?: return null
        val iv = Base64.decode(prefs.getString("iv", null), Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return cipher.doFinal(Base64.decode(value, Base64.NO_WRAP)).decodeToString()
    }
}
