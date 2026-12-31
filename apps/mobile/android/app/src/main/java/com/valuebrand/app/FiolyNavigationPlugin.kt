package com.valuebrand.app

import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.unit.dp
import androidx.core.view.doOnLayout
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "FiolyNavigation")
class FiolyNavigationPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private val pages = NavigationPages()
    private val pending = mutableListOf<PluginCall>()
    private var bar: ComposeView? = null
    private var resumed = false
    @Volatile private var document = 0L
    private val timeout = Runnable { pages.current?.let { remove(it.pageId) } }

    private fun available(): Boolean {
        val chat = (activity as MainActivity).chat
        return resumed && !activity.isDestroyed && !activity.isFinishing && !chat.keyboardVisible
    }

    private fun interactive() = available() && !(activity as MainActivity).chat.visible

    @PluginMethod
    fun show(call: PluginCall) {
        val source = document
        val generation = session.generation ?: return call.reject("No active session")
        val frame = try {
            NavigationFrame.decode(call.data)
        } catch (_: Exception) {
            return call.reject("Unsupported navigation frame")
        }
        activity.runOnUiThread {
            if (source != document || generation != session.generation || !available() || !pages.show(frame, generation)) {
                return@runOnUiThread call.reject("Navigation unavailable or expired")
            }
            val measured = pages.height
            if (measured != null) return@runOnUiThread call.resolve(JSObject().put("height", measured))
            if (pages.current !== frame) {
                pending.add(call)
                return@runOnUiThread
            }
            rejectPending()
            pending.add(call)
            try {
                val view = bar ?: mount()
                check(view.isAttachedToWindow && view.postDelayed(timeout, 1000L))
                view.doOnLayout { measured(view, frame) }
            } catch (_: Exception) {
                remove(frame.pageId)
            }
        }
    }

    @PluginMethod
    fun dismiss(call: PluginCall) {
        val pageId = call.data.opt("pageId") as? String ?: return call.reject("Missing pageId")
        activity.runOnUiThread {
            remove(pageId)
            call.resolve()
        }
    }

    private fun mount(): ComposeView {
        val content = activity.findViewById<FrameLayout>(android.R.id.content)
        var host: View = bridge.webView
        while (host.parent !== content) host = checkNotNull(host.parent as? View)
        val view = ComposeView(activity).apply {
            visibility = View.INVISIBLE
            isSaveEnabled = false
            isFocusable = false
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            setContent {
                val frame = pages.current ?: return@setContent
                MaterialTheme(colorScheme = chatPalette(frame.garden, frame.dark, frame.light).colors) {
                    Box(contentAlignment = Alignment.BottomCenter) {
                        ChatTabBar(frame.tabs, frame.locale, Modifier.padding(top = 8.dp)) { tab ->
                            navigate(this@apply, frame, tab)
                        }
                    }
                }
            }
        }
        bar = view
        // Keep chat and isolated project views above the bar, including when they mounted first.
        content.addView(view, content.indexOfChild(host) + 1, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM,
        ))
        return view
    }

    private fun measured(view: ComposeView, frame: NavigationFrame) {
        if (bar !== view || pages.current !== frame || pending.isEmpty()) return
        val height = pages.measured(frame, session.generation, view.height, view.resources.displayMetrics.density)
        if (height == null || !available() || !view.isAttachedToWindow) return remove(frame.pageId)
        view.removeCallbacks(timeout)
        for (call in pending) call.resolve(JSObject().put("height", height))
        pending.clear()
        view.postOnAnimation { if (bar === view) refreshVisibility() }
    }

    private fun navigate(view: ComposeView, frame: NavigationFrame, tab: MobileTab) {
        if (view !== bar || !view.isShown || !view.hasWindowFocus() || !interactive()) return
        val event = pages.select(frame, session.generation, tab, SystemClock.uptimeMillis()) ?: return
        notifyListeners("navigate", JSObject.fromJSONObject(event))
    }

    internal fun refreshVisibility() {
        val frame = pages.current ?: return
        if (!pages.accepts(frame, session.generation)) return remove(frame.pageId)
        val show = interactive() && pages.height != null
        bar?.apply {
            visibility = if (show) View.VISIBLE else View.INVISIBLE
            importantForAccessibility = if (show) View.IMPORTANT_FOR_ACCESSIBILITY_NO
                else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }
    }

    private fun rejectPending() {
        bar?.removeCallbacks(timeout)
        for (call in pending) call.reject("Navigation layout unavailable or superseded")
        pending.clear()
    }

    private fun remove(pageId: String) {
        if (!pages.dismiss(pageId)) return
        rejectPending()
        val view = bar ?: return
        bar = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.disposeComposition()
    }

    internal fun invalidate() {
        document++
        pages.current?.let { remove(it.pageId) }
    }

    override fun handleOnResume() {
        resumed = true
        refreshVisibility()
    }

    override fun handleOnPause() {
        resumed = false
        refreshVisibility()
    }

    override fun handleOnDestroy() = invalidate()
}
