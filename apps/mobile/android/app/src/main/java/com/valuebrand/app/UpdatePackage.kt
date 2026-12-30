package com.valuebrand.app

import android.content.Context
import android.content.pm.PackageInstaller
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import kotlinx.coroutines.ensureActive
import java.io.File
import java.util.zip.ZipFile
import kotlin.coroutines.coroutineContext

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
    private fun apk(release: UpdateRelease) = File(directory, release.filename)

    fun exists(release: UpdateRelease) = apk(release).length() == release.size

    @Suppress("DEPRECATION")
    fun isInstalled(release: UpdateRelease): Boolean {
        val current = context.packageManager.getPackageInfo(context.packageName, 0)
        return current.versionName == release.version.name && PackageInfoCompat.getLongVersionCode(current) == release.version.code
    }

    fun discard(except: UpdateRelease? = null) {
        directory.listFiles()?.forEach { file ->
            if (file.name != except?.filename && file.extension == "apk") file.delete()
        }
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
            check(temporary.renameTo(apk(release)))
            discard(except = release)
            return sha
        } finally {
            temporary.delete()
        }
    }

    suspend fun stage(release: UpdateRelease, sha: String, session: PackageInstaller.Session) {
        val file = apk(release)
        require(file.length() == release.size)
        verifyPackage(file, release)
        val job = coroutineContext
        // Hash the exact bytes handed to Android before allowing this session to commit.
        session.openWrite("base.apk", 0, release.size).use { output ->
            file.inputStream().buffered().use { input ->
                verifyBytes(input, output, release.size, sha) { job.ensureActive() }
            }
            session.fsync(output)
        }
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
}
