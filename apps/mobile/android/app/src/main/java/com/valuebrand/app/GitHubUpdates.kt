package com.valuebrand.app

import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.URI
import java.security.DigestInputStream
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

internal const val RELEASES = "https://api.github.com/repos/${BuildConfig.UPDATE_REPOSITORY}/releases?per_page=100"

internal object GitHubUpdates {
    fun check(current: UpdateVersion): UpdateCheck {
        val releases = try {
            JSONArray(fetch(RELEASES) { it.readTextLimited(8 * 1024 * 1024) })
        } catch (_: FileNotFoundException) {
            return UpdateCheck(null, "no-release")
        }
        val feed = (0 until releases.length()).map { index ->
            val item = releases.getJSONObject(index)
            val assets = item.getJSONArray("assets")
            GitHubRelease(
                item.getString("tag_name"), item.getBoolean("draft"), item.getBoolean("prerelease"),
                item.optString("body").takeUnless { item.isNull("body") },
                (0 until assets.length()).map { i ->
                    val asset = assets.getJSONObject(i)
                    UpdateAsset(asset.getString("name"), asset.getString("browser_download_url"), asset.getLong("size"))
                }
            )
        }
        return selectUpdate(current, feed)
    }

    fun download(release: UpdateRelease, file: File, progress: (Int) -> Unit): String {
        val sha = fetch("${release.apkUrl}.sha256") { checksum(it.readTextLimited(4096)) }
        fetch(release.apkUrl) { input ->
            file.outputStream().use { output -> verifyBytes(input, output, release.size, sha, progress) }
        }
        return sha
    }

    // Only the fixed repository URLs above can initiate a request. Asset downloads
    // redirect once to GitHub's signed storage URL, never to an arbitrary location.
    private fun <T> fetch(url: String, read: (InputStream) -> T): T {
        var target = URI.create(url)
        while (true) {
            val connection = target.toURL().openConnection() as HttpsURLConnection
            try {
                connection.connectTimeout = 10_000
                connection.readTimeout = 20_000
                connection.useCaches = false
                connection.instanceFollowRedirects = false
                connection.setRequestProperty("User-Agent", "${BuildConfig.ASSET_PREFIX}-Android")
                when (val status = connection.responseCode) {
                    200 -> return connection.inputStream.use(read)
                    301, 302, 303, 307, 308 -> {
                        require(target.host == "github.com")
                        target = URI.create(requireNotNull(connection.getHeaderField("Location")))
                        require(allowedUpdateRedirect(target))
                    }
                    404 -> throw FileNotFoundException()
                    else -> throw IOException("GitHub HTTP $status")
                }
            } finally {
                connection.disconnect()
            }
        }
    }
}

internal fun allowedUpdateRedirect(uri: URI): Boolean =
    uri.scheme == "https" && uri.rawAuthority in setOf("release-assets.githubusercontent.com", "objects.githubusercontent.com") &&
        uri.rawPath.startsWith("/github-production-release-asset/") && uri.rawFragment == null

internal fun checksum(text: String): String {
    val hash = text.trimStart().takeWhile { !it.isWhitespace() }
    require(hash.matches(Regex("[0-9a-fA-F]{64}")))
    return hash.lowercase()
}

private fun InputStream.readTextLimited(limit: Long): String {
    val bytes = ByteArrayOutputStream()
    copyLimited(bytes, limit)
    return bytes.toString("UTF-8")
}

private fun InputStream.copyLimited(output: OutputStream?, limit: Long, progress: ((Int) -> Unit)? = null): Long {
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        val count = read(buffer)
        if (count < 0) return total
        total += count
        require(total <= limit)
        output?.write(buffer, 0, count)
        progress?.invoke((total * 100 / limit).toInt().coerceAtMost(99))
    }
}

internal fun verifyBytes(
    input: InputStream, output: OutputStream?, size: Long, sha: String, progress: ((Int) -> Unit)? = null
) {
    val digest = MessageDigest.getInstance("SHA-256")
    val count = DigestInputStream(input, digest).copyLimited(output, size, progress)
    require(count == size && digest.digest().joinToString("") { "%02x".format(it) } == sha)
}
