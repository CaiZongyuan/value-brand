package com.valuebrand.app

import android.content.Context
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.tasks.await

internal object AndroidPush {
    suspend fun token(context: Context): String? {
        val available = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context)
        if (available != ConnectionResult.SUCCESS) return null
        val options = FirebaseApp.initializeApp(context)?.options ?: return null
        if (options.projectId != context.getString(R.string.project_id) ||
            options.applicationId != context.getString(R.string.google_app_id)) return null
        return try {
            FirebaseMessaging.getInstance().token.await()
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            null
        }
    }
}

class FiolyMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        FiolyPushPlugin.tokenChanged.tryEmit(Unit)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val wakeup = PushWakeup.parse(message.data) ?: return
        val notifications = MessageNotifications(this)
        SessionStore(this).receivePush(wakeup) {
            notifications.show(wakeup.generation, wakeup.roomId)
        }
    }
}
