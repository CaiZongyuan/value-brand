package com.valuebrand.app

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.View
import androidx.core.view.WindowCompat
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(name = "ValueBrand", permissions = [
    Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])
])
class HostPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private val notifications by lazy { MessageNotifications(context) }
    private var pendingRoom: String? = null
    private var requesting = false

    override fun shouldOverrideLoad(url: Uri): Boolean? {
        if (url.authority == "localhost" && url.scheme == Uri.parse(bridge.appUrl).scheme) {
            return url.path !in listOf("", "/", "/index.html")
        }
        if (url.scheme == "https" && url.host != "localhost") return null
        return true
    }

    @PluginMethod
    fun updateAppearance(call: PluginCall) {
        val dark = call.getBoolean("dark") == true
        val background = runCatching { Color.parseColor(call.getString("background")) }.getOrNull()
        val bottom = call.getString("bottom")?.let { runCatching { Color.parseColor(it) }.getOrNull() }
        activity.runOnUiThread {
            val content = activity.findViewById<View>(android.R.id.content)
            if (background != null && bottom != null) {
                content.background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(background, bottom))
            } else if (background != null) content.setBackgroundColor(background)
            val bars = WindowCompat.getInsetsController(activity.window, content)
            bars.isAppearanceLightStatusBars = !dark
            bars.isAppearanceLightNavigationBars = bottom?.let { Color.luminance(it) > 0.18f } ?: !dark
            call.resolve()
        }
    }

    @PluginMethod
    fun readSession(call: PluginCall) {
        try {
            call.resolve(JSObject().put("value", session.read()))
        } catch (_: Exception) {
            call.reject("无法解锁本机会话，请重新登录")
        }
    }

    @PluginMethod
    fun saveSession(call: PluginCall) {
        try {
            session.save(call.getString("value"))
            pendingRoom = null
            notifications.cancelAll()
            activity.runOnUiThread {
                (activity as MainActivity).chat.invalidate()
                call.resolve()
            }
        } catch (_: Exception) {
            call.reject("无法保存安全会话，请重试")
        }
    }

    @PluginMethod
    fun requestNotifications(call: PluginCall) {
        if (Build.VERSION.SDK_INT < 33 || requesting || getPermissionState("notifications") != PermissionState.PROMPT) {
            return call.resolve()
        }
        requesting = true
        requestPermissionForAlias("notifications", call, "notificationPermission")
    }

    @PermissionCallback
    private fun notificationPermission(call: PluginCall) {
        bridge.execute {
            requesting = false
            call.resolve()
        }
    }

    @PluginMethod
    fun showNotification(call: PluginCall) {
        val room = call.getString("roomId") ?: return call.resolve(JSObject().put("shown", false))
        val english = call.getString("locale") == "en"
        val shown = runCatching {
            session.withCurrentSession { generation -> notifications.show(generation, room, english) }
        }.getOrDefault(false)
        call.resolve(JSObject().put("shown", shown))
    }

    override fun handleOnNewIntent(intent: Intent) {
        val generation = intent.getStringExtra("generation") ?: return
        val room = intent.getStringExtra("room") ?: return
        intent.removeExtra("room")
        bridge.execute {
            if (generation == session.generation) {
                pendingRoom = room
                notifyListeners("notification", JSObject())
            }
        }
    }

    @PluginMethod
    fun takeNotification(call: PluginCall) {
        call.resolve(JSObject().put("roomId", pendingRoom))
        pendingRoom = null
    }
}
