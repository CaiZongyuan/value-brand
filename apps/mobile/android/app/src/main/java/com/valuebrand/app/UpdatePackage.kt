package com.valuebrand.app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import kotlinx.coroutines.ensureActive
import java.io.File
import java.util.zip.ZipFile
import kotlin.coroutines.coroutineContext

class UpdateFileProvider : FileProvider()

internal data class ApkIdentity(
    val packageName: String, val version: String?, val code: Long, val signers: Set<String>
)

internal fun verifyIdentity(installed: ApkIdentity, candidate: ApkIdentity, expected: UpdateVersion) {
    require(UpdateVersion.parse(installed.version.orEmpty())?.accepts(expected) == true)
    require(candidate.packageName == installed.packageName)
    require(candidate.version == expected.name && candidate.code == expected.code && candidate.code > installed.code)
    require(installed.signers.isNotEmpty() && candidate.signers == installed.signers)
}

@Suppress("DEPRECATION")
private fun PackageInfo.identity(): ApkIdentity {
    val certificates = if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures
    return ApkIdentity(packageName, versionName, PackageInfoCompat.getLongVersionCode(this),
        certificates.orEmpty().map { it.toCharsString() }.toSet())
}

internal class UpdatePackage(private val context: Context) {
    private val directory = File(context.cacheDir, "updates")
    private val apk = File(directory, "${BuildConfig.ASSET_PREFIX}.apk")

    fun exists(release: UpdateRelease) = apk.length() == release.size

    fun discard() {
        apk.delete()
    }

    suspend fun download(release: UpdateRelease, progress: (Int) -> Unit): String {
        val job = coroutineContext
        val temporary = File.createTempFile("update-", ".apk", context.cacheDir)
        try {
            val sha = GitHubUpdates.download(release, temporary) {
                job.ensureActive()
                progress(it)
            }
            verifyPackage(temporary, release)
            job.ensureActive()
            directory.mkdirs()
            check(temporary.renameTo(apk))
            return sha
        } finally {
            temporary.delete()
        }
    }

    fun verify(release: UpdateRelease, sha: String) {
        apk.inputStream().use { verifyBytes(it, null, release.size, sha) }
        verifyPackage(apk, release)
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(file: File, release: UpdateRelease) {
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val manager = context.packageManager
        val installed = manager.getPackageInfo(context.packageName, flags)
        val candidate = requireNotNull(manager.getPackageArchiveInfo(file.absolutePath, flags))
        verifyIdentity(installed.identity(), candidate.identity(), release.version)
        require(requireNotNull(candidate.applicationInfo).minSdkVersion <= Build.VERSION.SDK_INT)
        ZipFile(file).use { zip ->
            val abis = zip.entries().asSequence().map { it.name }
                .filter { it.startsWith("lib/") && it.endsWith(".so") }
                .map { it.substringAfter('/').substringBefore('/') }.toSet()
            require(abis.isEmpty() || Build.SUPPORTED_ABIS.any { it in abis })
        }
    }

    @Suppress("DEPRECATION")
    fun installIntent(): Intent {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
        return Intent(Intent.ACTION_INSTALL_PACKAGE, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_RETURN_RESULT, true)
    }
}
