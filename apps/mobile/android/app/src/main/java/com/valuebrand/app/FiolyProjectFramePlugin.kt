package com.valuebrand.app

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.os.Build
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

private const val PROFILE = "FiolyProjectFrame"
private const val PORT = "fiolyPort"
private const val READY = "typeof window.fiolyReceive === 'function' && typeof window.fiolyPort?.postMessage === 'function'"

@CapacitorPlugin(name = "FiolyProjectFrame")
class FiolyProjectFramePlugin : Plugin() {
    @Volatile private var document = 0L
    private var current: Frame? = null
    private var paused = false
    private val page by lazy {
        context.assets.open("public/fioly-sandbox.html").bufferedReader().use { projectFramePage(it.readText()) }
    }

    @PluginMethod
    fun open(call: PluginCall) {
        val source = document
        val html = try {
            page
        } catch (_: Exception) {
            return call.reject("Missing project sandbox")
        }
        onUi(call, source) { id ->
            val bounds = bounds(call)
            current?.dispose("Project frame replaced")
            val frame = Frame(ProjectFrameChannel(id), call, html)
            current = frame
            frame.start(bounds)
        }
    }

    @PluginMethod
    fun layout(call: PluginCall) = onUi(call, document) { id ->
        active(id).layout(bounds(call))
        call.resolve()
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val source = document
        val json = ProjectFrameChannel.message(call.data.opt("json")) ?: return call.reject("Invalid project message")
        val script = ProjectFrameChannel.receiveScript(json)
        onUi(call, source) { id ->
            val frame = active(id)
            if (frame.opening != null) return@onUi call.reject("Project frame is still loading")
            frame.view.evaluateJavascript(script, null)
            call.resolve()
        }
    }

    @PluginMethod
    fun close(call: PluginCall) = onUi(call, document) { id ->
        current?.takeIf { it.channel.id == id }?.dispose("Project frame closed")
        call.resolve()
    }

    private fun active(id: String) = checkNotNull(current?.takeIf { it.channel.id == id })

    private fun bounds(call: PluginCall) = ProjectFrameBounds.from(call.data, bridge.webView.resources.displayMetrics.density)

    private fun onUi(call: PluginCall, source: Long, action: (String) -> Unit) {
        val id = call.data.opt("id") as? String
        if (id.isNullOrBlank()) return call.reject("Missing project frame id")
        activity.runOnUiThread {
            if (source != document || activity.isDestroyed || activity.isFinishing) {
                return@runOnUiThread call.reject("Project host expired")
            }
            try {
                action(id)
            } catch (_: Exception) {
                val frame = current
                if (frame?.opening === call) frame.dispose("Project sandbox unavailable")
                else call.reject("Invalid or expired project frame request")
            }
        }
    }

    internal fun invalidate() {
        document++
        current?.dispose("Project host expired")
    }

    override fun handleOnDestroy() = invalidate()

    override fun handleOnPause() {
        paused = true
        current?.view?.onPause()
    }

    override fun handleOnResume() {
        paused = false
        current?.view?.onResume()
    }

    @SuppressLint("MissingOnRenderProcessGone") // Implemented below, missed for the Kotlin inner class.
    private inner class Frame(val channel: ProjectFrameChannel, var opening: PluginCall?, private val html: String) : WebViewClient() {
        val view = WebView(activity)
        private val content = activity.findViewById<FrameLayout>(android.R.id.content)
        private val timeout = Runnable { dispose("Project sandbox load timed out") }
        private var storage: WebStorage? = null
        private var started = false

        @SuppressLint("SetJavaScriptEnabled")
        fun start(bounds: ProjectFrameBounds) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                return dispose("Project isolation requires a newer Android System WebView")
            }
            WebViewCompat.setProfile(view, PROFILE)
            val profile = WebViewCompat.getProfile(view)
            check(profile.name == PROFILE)
            storage = profile.webStorage
            profile.cookieManager.setAcceptCookie(false)
            profile.serviceWorkerController.serviceWorkerWebSettings.apply {
                blockNetworkLoads = true
                allowFileAccess = false
                allowContentAccess = false
                cacheMode = WebSettings.LOAD_NO_CACHE
            }
            view.settings.apply {
                blockNetworkLoads = true
                allowFileAccess = false
                allowContentAccess = false
                cacheMode = WebSettings.LOAD_NO_CACHE
                domStorageEnabled = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                setGeolocationEnabled(false)
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = false
                javaScriptEnabled = true
            }
            view.isSaveEnabled = false
            view.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                view.importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
            }
            view.webViewClient = this
            // Without a WebChromeClient, WebView denies windows, dialogs, file pickers and permission prompts.
            view.setDownloadListener { _, _, _, _, _ -> }
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                return dispose("Project network isolation unavailable")
            }
            // WebRTC can bypass both connect-src and WebView request interception, including in srcdoc.
            WebViewCompat.addDocumentStartJavaScript(view, """
                for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
                    Object.defineProperty(window, key, { value: undefined, writable: false, configurable: false });
                }
            """.trimIndent(), setOf("*"))
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                return dispose("Project message port unavailable")
            }
            WebViewCompat.addWebMessageListener(view, PORT, setOf(channel.origin)) { sender, message, origin, main, _ ->
                if (current !== this || sender !== view || !channel.accepts(origin.toString(), main) ||
                    message.type != WebMessageCompat.TYPE_STRING || !message.ports.isNullOrEmpty()) {
                    return@addWebMessageListener
                }
                val json = ProjectFrameChannel.message(message.data) ?: return@addWebMessageListener
                notifyListeners("message", JSObject().put("id", channel.id).put("json", json))
            }
            content.addView(view)
            layout(bounds)
            if (paused) view.onPause()
            view.postDelayed(timeout, 15_000)
            view.loadUrl(channel.url)
        }

        @SuppressLint("RtlHardcoded") // CSS viewport x is measured from the physical left edge in both directions.
        fun layout(bounds: ProjectFrameBounds) {
            if (!bounds.visible) {
                view.clearFocus()
                view.visibility = View.INVISIBLE
                return
            }
            val host = IntArray(2)
            val parent = IntArray(2)
            bridge.webView.getLocationInWindow(host)
            content.getLocationInWindow(parent)
            view.layoutParams = FrameLayout.LayoutParams(bounds.width, bounds.height, Gravity.TOP or Gravity.LEFT).apply {
                leftMargin = bounds.left + host[0] - parent[0] - content.paddingLeft
                topMargin = bounds.top + host[1] - parent[1] - content.paddingTop
            }
            view.visibility = View.VISIBLE
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
            request.isForMainFrame || request.url.toString() != "about:srcdoc"

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
            if (request.isForMainFrame && request.method == "GET" && request.url.toString() == channel.url) {
                return WebResourceResponse("text/html", "UTF-8", html.byteInputStream())
            }
            return WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (started || url != channel.url) dispose("Unexpected project navigation")
            started = true
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (current !== this || opening == null) return
            if (url != channel.url) return dispose("Unexpected project navigation")
            view.evaluateJavascript(READY) { ready ->
                if (current !== this) return@evaluateJavascript
                if (ready != "true") return@evaluateJavascript dispose("Project sandbox failed to initialize")
                view.removeCallbacks(timeout)
                val call = opening
                opening = null
                call?.resolve()
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) dispose("Project sandbox failed to load (" + error.errorCode + ")")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            dispose("Project renderer stopped")
            return true
        }

        fun dispose(reason: String) {
            if (current !== this) return
            current = null
            view.removeCallbacks(timeout)
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            opening?.reject(reason)
            opening = null
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                storage?.let { WebStorageCompat.deleteBrowsingData(it) {} }
            }
        }
    }
}
