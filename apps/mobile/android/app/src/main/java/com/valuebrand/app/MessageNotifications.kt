package com.valuebrand.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import java.util.UUID

internal class MessageNotifications(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val channelId = "updates"

    fun cancelAll() = manager.cancelAll()

    fun enabled(): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        return manager.areNotificationsEnabled() && manager.getNotificationChannel(channelId)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    fun show(generation: String, room: String, english: Boolean = false): Boolean {
        if (!enabled()) return false
        val name = if (english) "Messages" else context.getString(R.string.notifications)
        manager.createNotificationChannel(NotificationChannel(channelId, name, NotificationManager.IMPORTANCE_DEFAULT))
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
        return try {
            manager.notify(room, 1, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }
}
