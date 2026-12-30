package com.valuebrand.app

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.os.Build
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

internal class UpdateInstaller(private val activity: AppCompatActivity) {
    private val installer = activity.packageManager.packageInstaller

    suspend fun install(apk: UpdatePackage, release: UpdateRelease, sha: String): Int {
        val options = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(activity.packageName)
            setSize(release.size)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
        }
        var sessionId = -1
        var installed = false
        try {
            withContext(Dispatchers.IO) {
                sessionId = installer.createSession(options)
                installer.openSession(sessionId).use { apk.stage(release, sha, it) }
            }
            check(activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
            val status = commit(sessionId)
            installed = status == PackageInstaller.STATUS_SUCCESS
            return status
        } finally {
            if (!installed && sessionId >= 0) withContext(NonCancellable + Dispatchers.IO) {
                // Android also removes cancelled sessions itself.
                runCatching { installer.abandonSession(sessionId) }
            }
        }
    }

    private suspend fun commit(sessionId: Int): Int {
        val result = CompletableDeferred<Int>()
        val action = "${activity.packageName}.INSTALL_RESULT.$sessionId"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != sessionId || result.isCompleted) return
                val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                if (status != PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    result.complete(status)
                    return
                }
                val prompt = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                if (prompt == null || !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                    result.complete(PackageInstaller.STATUS_FAILURE_ABORTED)
                    return
                }
                try {
                    activity.startActivity(prompt)
                } catch (_: Exception) {
                    result.complete(PackageInstaller.STATUS_FAILURE)
                }
            }
        }
        // PackageInstaller fills the status and confirmation intent into this private callback.
        val callback = PendingIntent.getBroadcast(activity, sessionId, Intent(action).setPackage(activity.packageName),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
        ContextCompat.registerReceiver(activity, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            installer.openSession(sessionId).use { it.commit(callback.intentSender) }
            return withTimeoutOrNull(5 * 60_000L) { result.await() } ?: PackageInstaller.STATUS_FAILURE
        } finally {
            activity.unregisterReceiver(receiver)
            callback.cancel()
        }
    }
}
