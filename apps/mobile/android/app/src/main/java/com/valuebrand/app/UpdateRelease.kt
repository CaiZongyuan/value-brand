package com.valuebrand.app

internal const val MAX_APK_BYTES = 512L * 1024 * 1024

private fun apkName(tag: String) = "${BuildConfig.ASSET_PREFIX}-Android-$tag.apk"

internal class UpdateVersion private constructor(val name: String, val code: Long, val beta: Boolean) {
    fun accepts(next: UpdateVersion) = (beta || !next.beta) && next.code > code

    companion object {
        private val pattern = Regex("""(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]?)(?:-beta(?:\.(0|[1-9][0-9]{0,2}))?)?""")

        fun parse(name: String): UpdateVersion? {
            val (major, minor, patch, beta) = pattern.matchEntire(name)?.destructured ?: return null
            val build = if (name.endsWith("-beta")) 0 else beta.toIntOrNull()
            if (build == 999) return null // Reserved for the stable release of this version.
            val base = (major.toLong() * 100 + minor.toLong()) * 100 + patch.toLong()
            val code = base * 1000 + (build ?: 999)
            if (code !in 1..2_100_000_000L) return null
            return UpdateVersion(name, code, build != null)
        }
    }
}

internal data class UpdateAsset(val name: String, val url: String, val size: Long)

internal data class GitHubRelease(
    val tag: String, val draft: Boolean, val prerelease: Boolean,
    val notes: String?, val assets: List<UpdateAsset>
)

internal class UpdateRelease(val version: UpdateVersion, val size: Long, val notes: String?) {
    private val tag = "v${version.name}"
    val filename = apkName(tag)
    val apkUrl = "https://github.com/${BuildConfig.UPDATE_REPOSITORY}/releases/download/$tag/$filename"
}

internal data class UpdateCheck(val release: UpdateRelease?, val message: String? = null)

internal fun selectUpdate(current: UpdateVersion, releases: List<GitHubRelease>): UpdateCheck {
    if (releases.isEmpty()) return UpdateCheck(null, "no-release")
    val candidates = releases.mapNotNull { item ->
        if (item.draft || !item.tag.startsWith('v')) return@mapNotNull null
        val version = UpdateVersion.parse(item.tag.drop(1)) ?: return@mapNotNull null
        if (!current.accepts(version) || item.prerelease != version.beta) return@mapNotNull null
        if (item.assets.none { it.name == apkName(item.tag) }) return@mapNotNull null
        version to item
    }
    val (version, item) = candidates.maxByOrNull { it.first.code } ?: return UpdateCheck(null)
    val apk = requireNotNull(item.assets.singleOrNull { it.name == apkName(item.tag) })
    val checksum = item.assets.singleOrNull { it.name == "${apk.name}.sha256" }
    val release = UpdateRelease(version, apk.size, item.notes?.take(8192))
    require(apk.size in 1..MAX_APK_BYTES && apk.url == release.apkUrl)
    require(checksum?.url == "${release.apkUrl}.sha256")
    return UpdateCheck(release)
}
