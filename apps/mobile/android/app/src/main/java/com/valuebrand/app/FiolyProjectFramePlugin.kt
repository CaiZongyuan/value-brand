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
import androidx.webkit.JavaScriptReplyProxy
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

@CapacitorPlugin(name = "FiolyProjectFrame")
class FiolyProjectFramePlugin : Plugin() {
    @Volatile private var document = 0L
    private var current: Frame? = null
    private var paused = false
    private val page by lazy {
        context.assets.open("public/fioly-sandbox.html").bufferedReader().use { projectFramePage(it.readText()) }
    }

    private fun inspectSupport(): WebViewSupportCheck {
        val versionName = WebViewCompat.getCurrentWebViewPackage(context)?.versionName
        return checkWebViewIsolationSupport(
            versionName = versionName,
            hasMultiProfile = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE),
            hasDeleteBrowsingData = WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA),
            hasDocumentStartScript = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT),
            hasWebMessageListener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER),
        )
    }

    @PluginMethod
    fun checkSupport(call: PluginCall) {
        val check = inspectSupport()
        call.resolve(
            JSObject()
                .put("supported", check.supported)
                .put("minMajorVersion", MIN_WEBVIEW_MAJOR_VERSION)
                .put("versionName", check.versionName)
                .put("majorVersion", check.majorVersion)
                .put("message", check.userMessage),
        )
    }

    @PluginMethod
    fun open(call: PluginCall) {
        val source = document
        val support = inspectSupport()
        if (!support.supported) {
            // Fail closed: never fall back to the shared Capacitor WebView profile.
            return call.reject(support.userMessage ?: "Android System WebView 119+ required", "WEBVIEW_UNSUPPORTED")
        }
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
        onUi(call, source) { id ->
            val frame = active(id)
            if (frame.opening != null) return@onUi call.reject("Project frame is still loading")
            val proxy = frame.replyProxy ?: return@onUi call.reject("Project reply channel unavailable")
            proxy.postMessage(json)
            call.resolve()
        }
    }

    @PluginMethod
    fun close(call: PluginCall) = onUi(call, document) { id ->
        current?.takeIf { it.channel.id == id }?.dispose("Project frame closed")
        call.resolve()
    }

    @PluginMethod
    fun forceStop(call: PluginCall) {
        val source = document
        val targetId = call.data.opt("id") as? String
        activity.runOnUiThread {
            if (source != document || activity.isDestroyed || activity.isFinishing) {
                return@runOnUiThread call.reject("Project host expired")
            }
            val frame = current
            if (frame == null || (!targetId.isNullOrBlank() && frame.channel.id != targetId)) {
                return@runOnUiThread call.resolve(JSObject().put("stopped", false))
            }
            val stoppedId = frame.channel.id
            frame.dispose("Project frame force-stopped")
            call.resolve(JSObject().put("stopped", true).put("id", stoppedId))
        }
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
        current?.applyLifecycleState(paused = true)
    }

    override fun handleOnResume() {
        paused = false
        current?.applyLifecycleState(paused = false)
    }

    @SuppressLint("MissingOnRenderProcessGone") // Implemented below, missed for the Kotlin inner class.
    private inner class Frame(val channel: ProjectFrameChannel, var opening: PluginCall?, private val html: String) : WebViewClient() {
        val view = WebView(activity)
        var replyProxy: JavaScriptReplyProxy? = null
            private set
        private val content = activity.findViewById<FrameLayout>(android.R.id.content)
        private val timeout = Runnable { dispose("Project sandbox load timed out") }
        private var storage: WebStorage? = null
        private var started = false
        private var pageFinished = false

        fun applyLifecycleState(paused: Boolean) {
            val policy = rendererPriorityFor(paused)
            view.setRendererPriorityPolicy(policy.priority, policy.waivedWhenNotVisible)
            if (paused) view.onPause() else view.onResume()
        }

        private fun finishOpenIfReady() {
            if (current !== this || opening == null) return
            if (!pageFinished || replyProxy == null) return
            view.removeCallbacks(timeout)
            val call = opening
            opening = null
            call?.resolve()
        }

        @SuppressLint("SetJavaScriptEnabled")
        fun start(bounds: ProjectFrameBounds) {
            val support = inspectSupport()
            if (!support.supported) {
                return dispose(support.userMessage ?: "Android System WebView 119+ required")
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
            // WebRTC can bypass both connect-src and WebView request interception, including in srcdoc.
            WebViewCompat.addDocumentStartJavaScript(view, """
                for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
                    Object.defineProperty(window, key, { value: undefined, writable: false, configurable: false });
                }
            """.trimIndent(), setOf("*"))
            // Wire JavaScriptReplyProxy host->guest channel solely in the trusted main-frame wrapper origin.
            WebViewCompat.addDocumentStartJavaScript(view, channel.replyBridgeScript(PORT), setOf(channel.origin))
            WebViewCompat.addWebMessageListener(view, PORT, setOf(channel.origin)) { sender, message, origin, main, proxy ->
                if (current !== this || sender !== view || !channel.accepts(origin.toString(), main) ||
                    message.type != WebMessageCompat.TYPE_STRING || !message.ports.isNullOrEmpty()) {
                    return@addWebMessageListener
                }
                val payload = message.data
                if (channel.isHandshake(payload)) {
                    if (replyProxy == null) {
                        replyProxy = proxy
                        finishOpenIfReady()
                    }
                    return@addWebMessageListener
                }
                val json = ProjectFrameChannel.message(payload) ?: return@addWebMessageListener
                notifyListeners("message", JSObject().put("id", channel.id).put("json", json))
            }
            content.addView(view)
            layout(bounds)
            applyLifecycleState(paused)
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
            pageFinished = true
            finishOpenIfReady()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) dispose("Project sandbox failed to load (" + error.errorCode + ")")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            val crashedId = channel.id
            val didCrash = detail.didCrash()
            val priority = detail.rendererPriorityAtExit()
            dispose("Project renderer stopped")
            notifyListeners(
                "renderProcessGone",
                JSObject()
                    .put("id", crashedId)
                    .put("didCrash", didCrash)
                    .put("rendererPriorityAtExit", priority),
            )
            return true
        }

        fun dispose(reason: String) {
            if (current !== this) return
            current = null
            replyProxy = null
            view.removeCallbacks(timeout)
            runCatching { view.stopLoading() }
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
