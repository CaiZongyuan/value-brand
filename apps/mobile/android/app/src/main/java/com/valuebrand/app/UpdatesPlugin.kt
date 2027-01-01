package com.valuebrand.app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.provider.Settings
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
    private var current = UpdateVersion.parse(BuildConfig.VERSION_NAME).takeUnless {
        BuildConfig.DEBUG || !BuildConfig.ALLOW_SELF_UPDATE || BuildConfig.UPDATE_REPOSITORY.isEmpty()
    }
    private val source = "${BuildConfig.UPDATE_REPOSITORY}/${BuildConfig.ASSET_PREFIX}"
    private val prefs by lazy { context.getSharedPreferences("updates", Context.MODE_PRIVATE) }
    private val apk by lazy { UpdatePackage(context) }
    private var automatic = false
    private var release: UpdateRelease? = null
    private var sha: String? = null
    private var state = UpdateState(if (current == null) "unsupported" else "idle")
    @Volatile private var percent = 0

    override fun load() {
        val installed = current ?: return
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
        apk.discard(except = release?.takeIf { sha != null })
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
                "install" -> if (state.phase == "ready") install()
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
        put("current", current?.name ?: BuildConfig.VERSION_NAME)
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

    override fun handleOnResume() {
        if (state.message != "settings") return
        // Capacitor calls this before the activity reaches RESUMED.
        activity.window.decorView.post {
            if (state.message != "settings") return@post
            if (context.packageManager.canRequestPackageInstalls()) install()
            else transition("ready", "permission")
        }
    }

    private fun install() {
        val target = release ?: return transition("error", "install")
        val digest = sha ?: return transition("error", "install")
        if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return transition("error", "install")
        if (!context.packageManager.canRequestPackageInstalls()) {
            transition("installing", "settings")
            try {
                val uri = Uri.fromParts("package", context.packageName, null)
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, uri))
            } catch (_: Exception) {
                transition("ready", "permission")
            }
            return
        }
        start("installing", "install") {
            val result = try {
                UpdateInstaller(activity).install(apk, target, digest)
            } catch (invalid: IllegalArgumentException) {
                sha = null
                prefs.edit { remove("sha") }
                apk.discard()
                throw invalid
            }
            when (result) {
                PackageInstaller.STATUS_FAILURE_ABORTED -> transition("ready")
                PackageInstaller.STATUS_SUCCESS -> {
                    if (apk.isInstalled(target)) {
                        current = target.version
                        release = null
                        sha = null
                        prefs.edit {
                            remove("version")
                            remove("size")
                            remove("sha")
                            remove("notes")
                        }
                        apk.discard()
                        transition("current")
                    } else transition("error", "unchanged")
                }
                else -> transition("error", "install")
            }
        }
    }
}

internal data class UpdateState(val phase: String, val message: String? = null) {
    val busy get() = phase == "checking" || phase == "downloading" || phase == "installing"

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
