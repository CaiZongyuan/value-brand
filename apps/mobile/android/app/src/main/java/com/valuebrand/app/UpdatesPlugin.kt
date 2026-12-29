package com.valuebrand.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.edit
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@CapacitorPlugin(name = "VivianUpdates")
class UpdatesPlugin : Plugin() {
    private val current = UpdateVersion.parse(BuildConfig.VERSION_NAME).takeUnless {
        BuildConfig.DEBUG || BuildConfig.UPDATE_REPOSITORY.isEmpty()
    }
    private val source = "${BuildConfig.UPDATE_REPOSITORY}/${BuildConfig.ASSET_PREFIX}"
    private val prefs by lazy { context.getSharedPreferences("updates", Context.MODE_PRIVATE) }
    private val apk by lazy { UpdatePackage(context) }
    private lateinit var installer: ActivityResultLauncher<Intent>
    private var automatic = false
    private var release: UpdateRelease? = null
    private var sha: String? = null
    private var state = UpdateState(if (current == null) "unsupported" else "idle")
    @Volatile private var percent = 0

    override fun load() {
        val installed = current ?: return
        installer = bridge.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            state = state.returnedFromSystem(
                granted = context.packageManager.canRequestPackageInstalls(),
                failed = result.resultCode == Activity.RESULT_FIRST_USER
            )
        }
        automatic = prefs.getBoolean("automatic", false)
        if (prefs.getString("source", null) != source) {
            apk.discard()
            prefs.edit {
                clear()
                putString("source", source)
                putBoolean("automatic", automatic)
            }
        }
        val version = UpdateVersion.parse(prefs.getString("version", null).orEmpty())
        val size = prefs.getLong("size", 0)
        if (version != null && installed.accepts(version) && size in 1..MAX_APK_BYTES) {
            val cached = UpdateRelease(version, size, prefs.getString("notes", null))
            release = cached
            if (apk.exists(cached)) sha = prefs.getString("sha", null)
        }
        if (sha == null) apk.discard()
        val last = prefs.getLong("attempt", 0)
        val success = prefs.getLong("success", 0) == last && last != 0L
        if (prefs.getString("current", null) != installed.name || checkDue(last, success, System.currentTimeMillis())) {
            checkUpdates()
        } else {
            state = UpdateState.known(release, sha, prefs.getString("message", null), success)
        }
    }

    @PluginMethod
    fun update(call: PluginCall) {
        // Activity callbacks, requests and completed IO all mutate state on the main thread.
        activity.lifecycleScope.launch {
            if (current == null) return@launch call.resolve(status())
            if (call.data.keys().asSequence().any { it != "action" && it != "enabled" }) {
                return@launch call.resolve(status(UpdateState("error", "verification")))
            }
            when (call.getString("action")) {
                "status" -> Unit
                "check" -> if (!state.busy) checkUpdates()
                "download" -> if (!state.busy) download()
                "install" -> if (!state.busy) install()
                "automatic" -> {
                    automatic = call.getBoolean("enabled") ?: return@launch call.resolve(status(UpdateState("error", "settings")))
                    prefs.edit { putBoolean("automatic", automatic) }
                    if (automatic && state.phase == "available") download()
                }
                else -> return@launch call.resolve(status(UpdateState("error", "settings")))
            }
            call.resolve(status())
        }
    }

    private fun status(snapshot: UpdateState = state) = JSObject().apply {
        put("phase", snapshot.phase)
        put("current", BuildConfig.VERSION_NAME)
        put("autoDownload", automatic)
        release?.let {
            put("version", it.version.name)
            put("notes", it.notes)
        }
        if (snapshot.phase == "downloading") put("percent", percent)
        if (snapshot.phase == "ready") put("percent", 100)
        put("message", snapshot.message)
    }

    private fun transition(phase: String, detail: String? = null) {
        state = UpdateState(phase, detail)
    }

    private fun start(phase: String, failure: String, operation: suspend () -> Unit) {
        transition(phase)
        activity.lifecycleScope.launch {
            try {
                operation()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: IllegalArgumentException) {
                transition("error", "verification")
            } catch (_: Exception) {
                transition("error", failure)
            }
        }
    }

    private fun checkUpdates() {
        val installed = current ?: return
        val attempt = System.currentTimeMillis()
        prefs.edit {
            putString("current", installed.name)
            putLong("attempt", attempt)
        }
        start("checking", "network") {
            val result = withContext(Dispatchers.IO) { GitHubUpdates.check(installed) }
            val next = result.release
            if (next == null || next.version.name != release?.version?.name || !apk.exists(next)) {
                sha = null
                apk.discard()
            }
            release = next
            prefs.edit {
                putLong("success", attempt)
                putString("message", result.message)
                putString("version", next?.version?.name)
                putLong("size", next?.size ?: 0)
                putString("notes", next?.notes)
                putString("sha", sha)
            }
            state = UpdateState.known(next, sha, result.message)
            if (automatic && state.phase == "available") download()
        }
    }

    private fun download() {
        val target = release ?: return checkUpdates()
        if (sha != null && apk.exists(target)) return transition("ready")
        percent = 0
        start("downloading", "download") {
            sha = withContext(Dispatchers.IO) { apk.download(target) { percent = it } }
            prefs.edit { putString("sha", sha) }
            transition("ready")
        }
    }

    private suspend fun install() {
        val target = release ?: return transition("error", "install")
        val digest = sha ?: return transition("error", "install")
        transition("installing")
        try {
            withContext(Dispatchers.IO) { apk.verify(target, digest) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            sha = null
            prefs.edit { remove("sha") }
            apk.discard()
            return transition("error", "verification")
        }
        if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return transition("error", "install")
        try {
            if (context.packageManager.canRequestPackageInstalls()) {
                installer.launch(apk.installIntent())
            } else {
                transition("error", "settings")
                val uri = Uri.fromParts("package", context.packageName, null)
                installer.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, uri))
            }
        } catch (_: Exception) {
            transition("error", "install")
        }
    }
}

internal data class UpdateState(val phase: String, val message: String? = null) {
    val busy get() = phase == "checking" || phase == "downloading" || phase == "installing"

    // Returning from Settings never starts an installation. It needs another user action.
    fun returnedFromSystem(granted: Boolean, failed: Boolean): UpdateState = when {
        message == "settings" && granted -> UpdateState("ready")
        phase != "installing" -> this
        failed -> UpdateState("error", "install")
        else -> UpdateState("ready")
    }

    companion object {
        fun known(release: UpdateRelease?, sha: String?, message: String?, success: Boolean = true) = when {
            release != null && sha != null -> UpdateState("ready")
            release != null -> UpdateState("available")
            success -> UpdateState("current", message)
            else -> UpdateState("error", "network")
        }
    }
}

internal fun checkDue(last: Long, success: Boolean, now: Long): Boolean {
    val interval = if (success) 6 * 60 * 60_000L else 15 * 60_000L
    return last <= 0 || now < last || now - last >= interval
}
