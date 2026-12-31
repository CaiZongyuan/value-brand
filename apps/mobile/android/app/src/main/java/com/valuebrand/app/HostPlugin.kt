package com.valuebrand.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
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
import java.util.UUID

@CapacitorPlugin(name = "ValueBrand", permissions = [
    Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])
])
class HostPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private val manager by lazy { context.getSystemService(NotificationManager::class.java) }
    private val channelId = "updates"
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
            manager.cancelAll()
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
        val generation = session.generation ?: return result(call, false)
        val room = call.getString("roomId") ?: return result(call, false)
        val english = call.getString("locale") == "en"
        val channel = NotificationChannel(channelId, if (english) "Messages" else context.getString(R.string.notifications), NotificationManager.IMPORTANCE_DEFAULT)
        manager.createNotificationChannel(channel)
        if (!manager.areNotificationsEnabled() || manager.getNotificationChannel(channelId).importance == NotificationManager.IMPORTANCE_NONE) {
            return result(call, false)
        }
        val target = Intent(context, MainActivity::class.java)
            .setAction(UUID.randomUUID().toString())
            .putExtra("generation", generation)
            .putExtra("room", room)
        val intent = PendingIntent.getActivity(context, 0, target, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT)
        val notification = Notification.Builder(context, channelId)
            .setSmallIcon(BuildConfig.NOTIFICATION_ICON)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(if (english) "You have a new message." else context.getString(R.string.notification_body))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(intent)
            .setAutoCancel(true)
            .build()
        try {
            manager.notify(room, 1, notification)
            result(call, true)
        } catch (_: SecurityException) {
            result(call, false)
        }
    }

    private fun result(call: PluginCall, shown: Boolean) {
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
