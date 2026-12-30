package com.valuebrand.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.URI

class UpdatesTest {
    private val stable = UpdateVersion.parse("0.2.0")!!
    private val beta = UpdateVersion.parse("0.3.0-beta.1")!!
    private val abcSha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    private fun published(tag: String): GitHubRelease {
        val name = "${BuildConfig.ASSET_PREFIX}-Android-$tag.apk"
        val url = "https://github.com/${BuildConfig.UPDATE_REPOSITORY}/releases/download/$tag/$name"
        val assets = listOf(UpdateAsset(name, url, 3), UpdateAsset("$name.sha256", "$url.sha256", 120))
        return GitHubRelease(tag, false, tag.contains("-beta"), "Changes for $tag", assets)
    }

    @Test fun readsOnlyTheCompiledRepositoryAndAssetPrefix() {
        assertEquals("https://api.github.com/repos/${BuildConfig.UPDATE_REPOSITORY}/releases?per_page=100", RELEASES)
        val item = published("v0.3.0")
        val differentProduct = item.assets.map { it.copy(name = "Other-${it.name}") }
        assertNull(selectUpdate(stable, listOf(item.copy(assets = differentProduct))).release)
        assertEquals(item.assets.first().url, selectUpdate(stable, listOf(item)).release?.apkUrl)
    }

    @Test fun mapsStrictReleaseVersionsToAndroidCodes() {
        val first = UpdateVersion.parse("0.5.0-beta")!!
        assertEquals(500000L, first.code)
        assertTrue(first.beta)
        assertNull(selectUpdate(stable, listOf(published("v0.5.0-beta"))).release)
        assertEquals(first.name, selectUpdate(beta, listOf(published("v0.5.0-beta"))).release?.version?.name)
        assertTrue(first.accepts(UpdateVersion.parse("0.5.0-beta.1")!!))
        assertTrue(first.accepts(UpdateVersion.parse("0.5.0")!!))
        assertEquals(300001L, beta.code)
        assertEquals(300999L, UpdateVersion.parse("0.3.0")!!.code)
        assertEquals(11209998L, UpdateVersion.parse("1.12.9-beta.998")!!.code)
        listOf("0.3", "v0.3.0", "0.03.0", "0.3.0+build", "1.100.0", "1.0.100", "0.3.0-rc.1",
            "0.3.0-beta.01", "0.3.0-beta.999", "0.3.0-beta.1000", "999.0.0", "0.3.0/../test")
            .forEach { assertNull(it, UpdateVersion.parse(it)) }
    }

    @Test fun betaClientsFindTheFirstStableBuildAndPreviouslyDownloadedBytesCannotReplaceIt() {
        val target = published("v0.6.0")
        val releases = listOf(published("v0.5.0-beta.1"), published("v0.6.0-beta"), target)
        for (old in listOf("0.5.0-beta.1", "0.6.0-beta")) {
            val installed = UpdateVersion.parse(old)!!
            val release = selectUpdate(installed, releases).release!!
            assertEquals(600999L, release.version.code)
            val previous = ApkIdentity("app", old, installed.code, setOf("signer"))
            assertThrows(IllegalArgumentException::class.java) { verifyIdentity(previous, previous, release.version) }
        }
        assertNull(selectUpdate(UpdateVersion.parse("0.6.0")!!, releases).release)
        assertEquals(601999L, UpdateVersion.parse("0.6.1")!!.code)
    }

    @Test fun emptyFeedAndNoNewVersionAreDistinct() {
        assertEquals(UpdateCheck(null, "no-release"), selectUpdate(stable, emptyList()))
        assertEquals(UpdateCheck(null), selectUpdate(stable, listOf(published("v0.2.0"), published("v0.1.9"))))
    }

    @Test fun respectsStableAndBetaChannelsAndOrdersNumerically() {
        val feed = listOf("v0.3.0-beta.2", "v0.2.1", "v0.3.0-beta.10", "v0.3.0-beta.1").map(::published)
        assertEquals("0.2.1", selectUpdate(stable, feed).release?.version?.name)
        assertEquals("0.3.0-beta.10", selectUpdate(beta, feed).release?.version?.name)
        val promoted = selectUpdate(beta, feed + published("v0.3.0")).release!!
        assertEquals("0.3.0", promoted.version.name)
        assertEquals("Changes for v0.3.0", promoted.notes)
        assertNull(selectUpdate(beta, listOf(published("v0.3.0-beta.1"), published("v0.2.9"))).release)
    }

    @Test fun ignoresDraftsTestPackagesAndNonAndroidOrNonReleaseAssets() {
        val item = published("v0.3.0")
        val test = item.assets.map { it.copy(name = it.name.replace("-Android-", "-TEST-Android-")) }
        val feed = listOf(item.copy(draft = true), item.copy(prerelease = true), item.copy(assets = test),
            item.copy(assets = emptyList()), published("0.3.0"), published("v0.3.0-RC.1"),
            published("v0.3.0-beta.2").copy(prerelease = false))
        assertNull(selectUpdate(stable, feed).release)
        assertNull(selectUpdate(beta, feed).release)
    }

    @Test fun checksBothCanonicalAssetUrlsAndRequiresAPairedChecksum() {
        val item = published("v0.3.0")
        val (apk, checksum) = item.assets
        val wrongRepo = apk.url.replace("github.com/", "github.com/elsewhere/")
        val badPairs = listOf(listOf(apk), listOf(apk.copy(url = wrongRepo), checksum),
            listOf(apk.copy(size = MAX_APK_BYTES + 1), checksum), listOf(apk, checksum.copy(url = "http://example.org")),
            listOf(apk, checksum.copy(url = checksum.url + "?other")))
        for (pair in badPairs) {
            assertThrows(IllegalArgumentException::class.java) {
                selectUpdate(stable, listOf(item.copy(assets = pair)))
            }
        }
        val newer = published("v0.4.0")
        assertEquals(newer.assets.first().url, selectUpdate(stable, listOf(item.copy(assets = listOf(apk)), newer)).release?.apkUrl)
    }

    @Test fun onlyAcceptsGitHubAssetStorageRedirects() {
        val origin = "release-assets.githubusercontent.com"
        val path = "/github-production-release-asset/123/abc?sig=temporary"
        assertTrue(allowedUpdateRedirect(URI("https://$origin$path")))
        listOf("http://$origin$path", "https://$origin.example.org$path", "https://$origin@evil.org$path",
            "https://user@$origin$path", "https://$origin:8080$path", "https://$origin/other", "//$origin$path")
            .forEach { assertFalse(it, allowedUpdateRedirect(URI(it))) }
    }

    @Test fun verifiesFirstColumnAndFileBytesBeforePublishingCompleteProgress() {
        val sha = checksum("  ${abcSha.uppercase()}  Vivian-Android-v0.3.0.apk\r\n")
        assertEquals(abcSha, sha)
        assertEquals(abcSha, checksum("$abcSha\t*Vivian.apk"))
        for (value in listOf("", abcSha.drop(1), "${abcSha}a", "file $abcSha", "g".repeat(64))) {
            assertThrows(IllegalArgumentException::class.java) { checksum(value) }
        }
        val output = ByteArrayOutputStream()
        val progress = mutableListOf<Int>()
        verifyBytes("abc".byteInputStream(), output, 3, sha) { progress.add(it) }
        assertEquals(99, progress.last())
        assertArrayEquals("abc".toByteArray(), output.toByteArray())
        verifyBytes(output.toByteArray().inputStream(), null, 3, sha)
    }

    @Test fun rejectsTruncationExtraBytesCorruptionAndAllowsRetryAfterInterruption() {
        for (bytes in listOf("ab", "abcd", "abd")) {
            assertThrows(IllegalArgumentException::class.java) { verifyBytes(bytes.byteInputStream(), null, 3, abcSha) }
        }
        val interrupted = object : InputStream() {
            override fun read(): Int = throw IOException("disconnected")
        }
        assertThrows(IOException::class.java) { verifyBytes(interrupted, null, 3, abcSha) }
        verifyBytes("abc".byteInputStream(), null, 3, abcSha)
    }

    @Test fun verifiesPackageCodeTagAndExactNonemptySigningSet() {
        val installed = ApkIdentity(BuildConfig.APPLICATION_ID, "0.2.0-beta.1", 200001L, setOf("certificate"))
        val next = installed.copy(version = beta.name, code = beta.code)
        verifyIdentity(installed, next, beta)
        val invalid = listOf(next.copy(packageName = "unrelated"), next.copy(code = next.code + 1),
            next.copy(version = "0.3.0"), next.copy(signers = emptySet()), next.copy(signers = setOf("other")),
            next.copy(signers = installed.signers + "extra"))
        invalid.forEach { assertThrows(IllegalArgumentException::class.java) { verifyIdentity(installed, it, beta) } }
        val production = installed.copy(version = stable.name, code = stable.code)
        assertThrows(IllegalArgumentException::class.java) { verifyIdentity(production, next, beta) }
        assertThrows(IllegalArgumentException::class.java) { verifyIdentity(next, production, stable) }
        assertThrows(IllegalArgumentException::class.java) { verifyIdentity(next, next, beta) }
        val unsigned = installed.copy(signers = emptySet())
        assertThrows(IllegalArgumentException::class.java) { verifyIdentity(unsigned, next.copy(signers = emptySet()), beta) }
    }

    @Test fun throttlesLaunchChecksButRecoversFromClockChangesAndFailedAttempts() {
        val last = 123_000L
        assertTrue(checkDue(0, false, last))
        assertFalse(checkDue(last, false, last + 14 * 60_000))
        assertTrue(checkDue(last, false, last + 15 * 60_000))
        assertFalse(checkDue(last, true, last + 15 * 60_000))
        assertTrue(checkDue(last, true, last + 6 * 60 * 60_000))
        assertTrue(checkDue(last, true, last - 1))
    }

    @Test fun restoresTheKnownVersionWithoutMarkingFailedChecksOrPartialDownloadsAsComplete() {
        val available = selectUpdate(beta, listOf(published("v0.3.0"))).release!!
        assertEquals(UpdateState("current", "no-release"), UpdateState.known(null, null, "no-release"))
        assertEquals(UpdateState("error", "network"), UpdateState.known(null, null, null, success = false))
        assertEquals(UpdateState("available"), UpdateState.known(available, null, null))
        assertEquals(UpdateState("ready"), UpdateState.known(available, abcSha, null))
    }

    @Test fun eachDownloadHasItsOwnNameAndPermissionPromptKeepsTheInstallExclusive() {
        val old = selectUpdate(beta, listOf(published("v0.5.0-beta.1"))).release!!
        val next = selectUpdate(beta, listOf(published("v0.6.0"))).release!!
        assertEquals("${BuildConfig.ASSET_PREFIX}-Android-v0.6.0.apk", next.filename)
        assertFalse(old.filename == next.filename)
        assertTrue(UpdateState("installing", "settings").busy)
        assertFalse(UpdateState("ready", "permission").busy)
    }
}
