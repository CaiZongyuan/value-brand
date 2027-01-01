package com.valuebrand.app

import android.view.View
import android.webkit.WebView
import java.util.UUID
import kotlin.math.roundToInt
import org.json.JSONObject

internal const val MIN_WEBVIEW_MAJOR_VERSION = 119
internal const val PROJECT_FRAME_MAX_MESSAGE_BYTES = 2 * 1024 * 1024

internal data class WebViewSupportCheck(
    val supported: Boolean,
    val versionName: String?,
    val majorVersion: Int?,
    val userMessage: String?,
)

internal fun parseWebViewMajorVersion(versionName: String?): Int? {
    if (versionName.isNullOrBlank()) return null
    val leading = versionName.trim().substringBefore('.')
    if (leading.isEmpty() || !leading.all { it in '0'..'9' }) return null
    return leading.toIntOrNull()
}

internal fun checkWebViewIsolationSupport(
    versionName: String?,
    hasMultiProfile: Boolean,
    hasDeleteBrowsingData: Boolean,
    hasDocumentStartScript: Boolean,
    hasWebMessageListener: Boolean,
): WebViewSupportCheck {
    val major = parseWebViewMajorVersion(versionName)
    if (major == null) {
        return WebViewSupportCheck(
            supported = false,
            versionName = versionName,
            majorVersion = null,
            userMessage = "Android System WebView version could not be verified (requires version $MIN_WEBVIEW_MAJOR_VERSION or higher). Please install or update Android System WebView to run isolated mini-apps.",
        )
    }
    if (major < MIN_WEBVIEW_MAJOR_VERSION) {
        return WebViewSupportCheck(
            supported = false,
            versionName = versionName,
            majorVersion = major,
            userMessage = "Android System WebView $versionName is too old (requires version $MIN_WEBVIEW_MAJOR_VERSION or higher). Please update Android System WebView in Google Play or your app store to run isolated mini-apps.",
        )
    }
    if (!hasMultiProfile || !hasDeleteBrowsingData || !hasDocumentStartScript || !hasWebMessageListener) {
        return WebViewSupportCheck(
            supported = false,
            versionName = versionName,
            majorVersion = major,
            userMessage = "Android System WebView $versionName is missing required multi-profile isolation APIs. Please update Android System WebView to version $MIN_WEBVIEW_MAJOR_VERSION or higher.",
        )
    }
    return WebViewSupportCheck(
        supported = true,
        versionName = versionName,
        majorVersion = major,
        userMessage = null,
    )
}

internal data class RendererPriority(val priority: Int, val waivedWhenNotVisible: Boolean)

internal fun rendererPriorityFor(paused: Boolean): RendererPriority = if (paused) {
    RendererPriority(WebView.RENDERER_PRIORITY_WAIVED, true)
} else {
    RendererPriority(WebView.RENDERER_PRIORITY_IMPORTANT, false)
}

internal data class ProjectFrameBounds(val left: Int, val top: Int, val width: Int, val height: Int) {
    val visible get() = width > 0 && height > 0

    companion object {
        fun from(data: JSONObject, scale: Float): ProjectFrameBounds {
            fun pixels(name: String, minimum: Int): Int {
                val css = (data.opt(name) as? Number)?.toDouble() ?: error("Missing frame coordinate")
                val value = css * scale
                require(value >= minimum && value <= View.MEASURED_SIZE_MASK)
                return value.roundToInt()
            }
            return ProjectFrameBounds(
                pixels("x", -View.MEASURED_SIZE_MASK), pixels("y", -View.MEASURED_SIZE_MASK),
                pixels("width", 0), pixels("height", 0),
            )
        }
    }
}

internal class ProjectFrameChannel(val id: String) {
    val origin = "https://fioly-${UUID.randomUUID()}.invalid"
    val url = "$origin/"
    val handshakeToken = "__fioly_handshake__:${UUID.randomUUID()}"

    fun accepts(source: String, mainFrame: Boolean) = mainFrame && (source == origin || source == url)

    fun isHandshake(payload: String?) = payload == handshakeToken

    /**
     * Injected at document-start into the trusted main-frame sandbox wrapper only.
     * Binds host->guest delivery over WebViewCompat's JavaScriptReplyProxy instead of evaluateJavascript,
     * and posts the per-session handshake token once fiolyReceive is installed so the host captures replyProxy.
     */
    fun replyBridgeScript(portName: String): String = """
        (() => {
          const port = window[${JSONObject.quote(portName)}];
          if (!port || typeof port.addEventListener !== 'function' || typeof port.postMessage !== 'function') return;
          const token = ${JSONObject.quote(handshakeToken)};
          const queue = [];
          let receiver = null;
          let announced = false;
          const deliver = (data) => {
            if (typeof data !== 'string') return;
            if (typeof receiver === 'function') {
              receiver(data);
            } else if (typeof window.fiolyReceive === 'function') {
              receiver = window.fiolyReceive;
              receiver(data);
            } else {
              queue.push(data);
            }
          };
          port.addEventListener('message', (event) => deliver(event.data));
          const signalReady = () => {
            if (announced) return true;
            if (typeof window.fiolyReceive !== 'function') return false;
            announced = true;
            receiver = window.fiolyReceive;
            while (queue.length > 0) receiver(queue.shift());
            port.postMessage(token);
            return true;
          };
          if (!signalReady()) {
            window.addEventListener('DOMContentLoaded', () => { signalReady(); }, { once: true });
            window.addEventListener('load', () => { signalReady(); }, { once: true });
          }
        })();
    """.trimIndent()

    companion object {
        const val MAX_BYTES = PROJECT_FRAME_MAX_MESSAGE_BYTES

        fun message(value: Any?): String? {
            if (value !is String || value.length > MAX_BYTES) return null
            if (value.length > MAX_BYTES / 3 && value.toByteArray(Charsets.UTF_8).size > MAX_BYTES) return null
            return value
        }
    }
}

private const val SECURITY_POLICY = """
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none';
    base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
    img-src data: blob:; media-src data: blob:; font-src data:; frame-src 'self'; worker-src 'none'">
<meta http-equiv="x-dns-prefetch-control" content="off">
"""

internal fun projectFramePage(html: String): String {
    val header = Regex("""(?i)^\s*(?:<!doctype\s+html>\s*)?(?:<html\b[^>]*>\s*)?(?:<head\b[^>]*>\s*)?""")
    return header.replaceFirst(html, "$0$SECURITY_POLICY")
}
