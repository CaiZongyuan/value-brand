package com.valuebrand.app

import android.Manifest
import android.content.pm.PackageManager
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "FiolyChat")
class FiolyChatPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private var owner: String? = null
    @Volatile private var document = 0L
    private val pages = ChatPages(::microphone) { action ->
        if (owner != null && owner == session.generation) {
            notifyListeners("action", JSObject.fromJSONObject(action))
        }
    }
    private var overlay: ComposeView? = null
    private var pendingDismiss: PaintDismiss? = null
    private lateinit var recordAudio: ActivityResultLauncher<String>
    private var permission: MicRequest? = null
    private var grantedCall by mutableStateOf<MicRequest?>(null)
    private var resumed by mutableStateOf(false)
    internal var keyboardVisible by mutableStateOf(false)
    private var webAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    private var webFocusable = View.FOCUSABLE_AUTO
    private var webTouchFocus = false
    private var webHadFocus = false
    internal val visible get() = overlay != null

    private data class MicRequest(val pageId: String, val roomKind: String, val home: Boolean, val live: Boolean) {
        fun matches(frame: ChatFrame) = frame.pageId == pageId && frame.roomKind == roomKind && (frame.home != null) == home
    }

    override fun load() {
        recordAudio = bridge.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val request = permission ?: return@registerForActivityResult
            permission = null
            val page = pages.current ?: return@registerForActivityResult
            if (!request.matches(page.frame) || owner != session.generation || page.closing || !page.frame.personal) {
                return@registerForActivityResult
            }
            when {
                !granted -> microphoneDenied(page)
                request.live -> grantedCall = request
                else -> Toast.makeText(context, page.frame.t("麦克风已启用，请重新按住说话", "Microphone enabled. Hold to talk again."),
                    Toast.LENGTH_SHORT).show()
            }
        }
    }

    // Android's first permission dialog blurs the WebView, which cancels an already running voice session.
    private fun microphone(page: ChatPage, live: Boolean): Boolean {
        if (!resumed || page !== pages.current || owner != session.generation || permission != null) return false
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return true
        permission = MicRequest(page.frame.pageId, page.frame.roomKind, page.frame.home != null, live)
        try {
            recordAudio.launch(Manifest.permission.RECORD_AUDIO)
        } catch (_: Exception) {
            permission = null
            microphoneDenied(page)
        }
        return false
    }

    private fun microphoneDenied(page: ChatPage) {
        if (page.holdMode) page.showKeyboard()
        Toast.makeText(context, page.frame.t("请在系统设置中允许麦克风访问后重试。", "Allow microphone access in Settings and try again."),
            Toast.LENGTH_LONG).show()
    }

    @PluginMethod
    fun capabilities(call: PluginCall) {
        call.resolve(JSObject().put("checklist", 1).put("garden", 1).put("voice", 1))
    }

    @PluginMethod
    fun present(call: PluginCall) = withFrame(call) { frame, generation ->
        val current = pages.current
        val page = pages.present(frame)
        if (current !== page) {
            unmount()
            owner = generation
            mount(page)
        }
        call.resolve()
    }

    @PluginMethod
    fun update(call: PluginCall) = withFrame(call) { frame, generation ->
        val resync = generation == owner && pages.current?.update(frame) == true
        call.resolve(JSObject().put("resync", resync))
    }

    private fun withFrame(call: PluginCall, apply: (ChatFrame, String) -> Unit) {
        val source = document
        val generation = session.generation ?: return call.reject("No active session")
        val frame = try {
            ChatFrame.decode(call.data)
        } catch (_: Exception) {
            return call.reject("Unsupported chat frame")
        }
        activity.runOnUiThread {
            if (activity.isDestroyed || activity.isFinishing || source != document || generation != session.generation) {
                return@runOnUiThread call.reject("Chat session expired")
            }
            try {
                apply(frame, generation)
            } catch (_: Exception) {
                if (pages.dismiss(frame.pageId)) unmount()
                call.reject("Chat page unavailable")
            }
        }
    }

    @PluginMethod
    fun dismiss(call: PluginCall) {
        val pageId = call.data.opt("pageId") as? String ?: return call.reject("Missing pageId")
        val afterPaint = call.data.opt("afterPaint") == true
        val source = document
        val generation = session.generation
        activity.runOnUiThread {
            if (source != document || generation != session.generation) return@runOnUiThread call.resolve()
            val view = overlay
            if (!afterPaint || generation == null || generation != owner || !resumed || keyboardVisible ||
                view == null || !view.isAttachedToWindow || !bridge.webView.isShown || activity.isFinishing || activity.isDestroyed) {
                if (pages.dismiss(pageId) || pendingDismiss?.pageId == pageId) unmount()
                return@runOnUiThread call.resolve()
            }
            // Retire actions immediately. Only the outgoing view waits for the WebView's next drawable frame.
            if (!pages.dismiss(pageId)) return@runOnUiThread call.resolve()
            view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            val pending = PaintDismiss(pageId, generation, source, call)
            pendingDismiss = pending
            try {
                check(view.postDelayed(pending, 350L))
                bridge.webView.postVisualStateCallback(source, pending)
            } catch (_: Exception) {
                unmount()
            }
        }
    }

    private inner class PaintDismiss(
        val pageId: String,
        val generation: String,
        val source: Long,
        val call: PluginCall,
    ) : WebView.VisualStateCallback(), Runnable {
        override fun onComplete(requestId: Long) {
            if (requestId == source) run()
        }

        override fun run() {
            if (pendingDismiss !== this || pages.current != null || source != document || generation != owner) return
            if (generation != session.generation) invalidate() else unmount()
        }
    }

    internal fun back(): Boolean {
        val page = pages.current ?: return visible
        page.close()
        return true
    }

    internal fun interruptVoice() = pages.current?.interruptVoice() == true

    internal fun invalidate() {
        document++
        pages.current?.let { pages.dismiss(it.frame.pageId) }
        unmount()
    }

    override fun handleOnResume() {
        resumed = true
    }

    override fun handleOnPause() {
        resumed = false
        interruptVoice()
        if (pendingDismiss != null) unmount()
    }

    override fun handleOnDestroy() = invalidate()

    private fun mount(page: ChatPage) {
        val content = activity.findViewById<ViewGroup>(android.R.id.content)
        val web = bridge.webView
        webAccessibility = web.importantForAccessibility
        webFocusable = web.focusable
        webTouchFocus = web.isFocusableInTouchMode
        webHadFocus = web.hasFocus()
        val view = ComposeView(activity).apply {
            isClickable = true
            isFocusableInTouchMode = true
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            isSaveEnabled = false
            setContent {
                val request = grantedCall
                if (request != null && resumed && LocalWindowInfo.current.isWindowFocused) {
                    LaunchedEffect(request) {
                        grantedCall = null
                        if (request.matches(page.frame)) page.compose(ComposerTool.Call)
                    }
                }
                Box {
                    ChatScreen(page, resumed, keyboardVisible)
                    if (page.closing) Box(Modifier.matchParentSize().pointerInput(Unit) {
                        awaitPointerEventScope {
                            while (true) awaitPointerEvent().changes.forEach { it.consume() }
                        }
                    })
                }
            }
        }
        overlay = view
        (activity as MainActivity).navigation.refreshVisibility()
        web.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        web.clearFocus()
        web.isFocusable = false
        content.addView(view, MATCH_PARENT, MATCH_PARENT)
        view.requestFocus()
    }

    private fun unmount() {
        val view = overlay ?: return
        val pending = pendingDismiss
        if (pending != null) view.removeCallbacks(pending)
        pendingDismiss = null
        overlay = null
        grantedCall = null
        owner = null
        if (view.hasFocus()) {
            WindowCompat.getInsetsController(activity.window, view).hide(WindowInsetsCompat.Type.ime())
        }
        (view.parent as? ViewGroup)?.removeView(view)
        view.disposeComposition()
        bridge.webView.apply {
            importantForAccessibility = webAccessibility
            focusable = webFocusable
            isFocusableInTouchMode = webTouchFocus
            if (webHadFocus && !activity.isDestroyed) requestFocus()
        }
        (activity as MainActivity).navigation.refreshVisibility()
        pending?.call?.resolve()
    }
}
