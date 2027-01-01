package com.valuebrand.app

import android.webkit.WebView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class FiolyProjectFrameHardeningTest {
    @Test fun enforcesWebView119MinimumAndFailClosedActionableMessages() {
        assertEquals(119, parseWebViewMajorVersion("119.0.6045.66"))
        assertEquals(124, parseWebViewMajorVersion("124.0.6367.179"))
        assertNull(parseWebViewMajorVersion(null))
        assertNull(parseWebViewMajorVersion(""))
        assertNull(parseWebViewMajorVersion("beta.1"))

        val old = checkWebViewIsolationSupport(
            versionName = "118.0.5993.111",
            hasMultiProfile = true,
            hasDeleteBrowsingData = true,
            hasDocumentStartScript = true,
            hasWebMessageListener = true,
        )
        assertFalse(old.supported)
        assertEquals(118, old.majorVersion)
        assertTrue(old.userMessage!!.contains("119"))
        assertTrue(old.userMessage!!.contains("118.0.5993.111"))

        val missingMultiProfile = checkWebViewIsolationSupport(
            versionName = "120.0.6099.43",
            hasMultiProfile = false,
            hasDeleteBrowsingData = true,
            hasDocumentStartScript = true,
            hasWebMessageListener = true,
        )
        assertFalse(missingMultiProfile.supported)
        assertNotNull(missingMultiProfile.userMessage)

        val unknown = checkWebViewIsolationSupport(
            versionName = null,
            hasMultiProfile = true,
            hasDeleteBrowsingData = true,
            hasDocumentStartScript = true,
            hasWebMessageListener = true,
        )
        assertFalse(unknown.supported)
        assertTrue(unknown.userMessage!!.contains("119"))

        val supported = checkWebViewIsolationSupport(
            versionName = "119.0.6045.66",
            hasMultiProfile = true,
            hasDeleteBrowsingData = true,
            hasDocumentStartScript = true,
            hasWebMessageListener = true,
        )
        assertTrue(supported.supported)
        assertNull(supported.userMessage)
    }

    @Test fun setsRendererPriorityWaivedWhenPausedAndImportantWhenResumed() {
        val paused = rendererPriorityFor(paused = true)
        assertEquals(WebView.RENDERER_PRIORITY_WAIVED, paused.priority)
        assertTrue(paused.waivedWhenNotVisible)

        val active = rendererPriorityFor(paused = false)
        assertEquals(WebView.RENDERER_PRIORITY_IMPORTANT, active.priority)
        assertFalse(active.waivedWhenNotVisible)
    }

    @Test fun unifiedTwoMiBUtf8CapEnforced() {
        assertEquals(2 * 1024 * 1024, PROJECT_FRAME_MAX_MESSAGE_BYTES)
        assertEquals(2 * 1024 * 1024, ProjectFrameChannel.MAX_BYTES)
        val exact = "a".repeat(2 * 1024 * 1024)
        assertNotNull(ProjectFrameChannel.message(exact))
        assertNull(ProjectFrameChannel.message(exact + "a"))
    }

    @Test fun deepLinkHelperBuildsAndValidatesFiolyAppUrisStrictly() {
        assertEquals("fioly://app/inst-42_ok.1", buildAppDeepLinkUri("inst-42_ok.1"))
        assertEquals("inst-42_ok.1", parseAppDeepLink("fioly://app/inst-42_ok.1"))
        assertEquals("inst-42", parseAppDeepLink("FIOLY://APP/inst-42"))

        for (invalid in listOf(
            null,
            "",
            "https://app/inst-1",
            "fioly://other/inst-1",
            "fioly://app/",
            "fioly://app/a/b",
            "fioly://app/..%2Fsecret",
            "fioly://app/inst-1?token=1",
            "fioly://app/inst-1#frag",
            "fioly://user@app/inst-1",
            "fioly://app:8080/inst-1",
            "fioly://app/" + "x".repeat(129),
        )) {
            assertNull("Expected null for $invalid", parseAppDeepLink(invalid))
        }
        assertThrows(IllegalArgumentException::class.java) { buildAppDeepLinkUri("../escape") }
    }

    @Test fun playStoreFlavorDisablesSelfUpdateAndMobileLinux() {
        if (BuildConfig.PLAY_STORE) {
            assertFalse(BuildConfig.ALLOW_SELF_UPDATE)
            assertFalse(BuildConfig.MOBILE_LINUX)
        } else {
            assertTrue(BuildConfig.ALLOW_SELF_UPDATE)
        }
    }
}
