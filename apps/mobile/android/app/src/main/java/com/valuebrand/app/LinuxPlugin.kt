package com.valuebrand.app

import android.os.Build
import android.os.StatFs
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.util.Locale
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

@CapacitorPlugin(name = "FiolyLinux")
class LinuxPlugin : Plugin() {
    private companion object {
        // Two activities can briefly overlap during recreation. They share one private installation.
        val lock = Mutex()
    }

    private val session by lazy { SessionStore(context) }
    private val runtime by lazy {
        LinuxRuntime(
            File(context.noBackupFilesDir, "mobile-linux").canonicalFile,
            File(context.applicationInfo.nativeLibraryDir),
            { context.assets.open("mobile-linux/" + it) },
            { StatFs(context.noBackupFilesDir.path).availableBytes },
        )
    }
    private var active: Job? = null
    private var activeOwner: MobileOwner? = null
    private var requestId: String? = null
    private var dialog: AlertDialog? = null
    private var disabling = false

    @PluginMethod fun status(call: PluginCall) = start(call, "status")
    @PluginMethod fun enable(call: PluginCall) = start(call, "enable")
    @PluginMethod fun disable(call: PluginCall) = start(call, "disable")
    @PluginMethod fun run(call: PluginCall) = start(call, "run")

    @PluginMethod
    fun cancel(call: PluginCall) {
        val owner = runCatching { MobileOwner.from(call.data) }.getOrNull()
            ?: return call.reject("Missing owner", "SESSION_CHANGED")
        activity.runOnUiThread {
            val requested = call.getString("requestId")
            if (owner == activeOwner && (requested == null || requested == requestId)) invalidate()
            call.resolve()
        }
    }

    internal fun invalidate() {
        if (!disabling) active?.cancel()
        dialog?.dismiss()
    }

    override fun handleOnPause() = invalidate()
    override fun handleOnDestroy() = invalidate()

    private fun start(call: PluginCall, action: String) {
        val unavailable = when {
            !BuildConfig.MOBILE_LINUX -> LinuxStatus(false, "not_packaged")
            "arm64-v8a" !in Build.SUPPORTED_ABIS || !android.os.Process.is64Bit() -> LinuxStatus(true, "unsupported_abi")
            else -> null
        }
        if (unavailable != null) {
            if (action == "status") call.resolve(JSObject.fromJSONObject(unavailable.json()))
            else call.reject("Linux unavailable", "UNAVAILABLE")
            return
        }
        val generation = session.generation ?: return call.reject("Sign in required", "SESSION_CHANGED")
        val owner = runCatching { MobileOwner.from(call.data) }.getOrNull()
            ?: return call.reject("Missing owner", "SESSION_CHANGED")
        activity.lifecycleScope.launch {
            if (disabling || (active != null && (action != "disable" || activeOwner != owner))) {
                call.reject("Linux is busy", "BUSY")
                return@launch
            }
            if (action == "disable") invalidate()
            val job = coroutineContext.job
            active = job
            activeOwner = owner
            disabling = action == "disable"
            requestId = call.getString("requestId")
            val checkActive = {
                job.ensureActive()
                if (generation != session.generation) throw CancellationException()
            }
            try {
                check(activity.lifecycle.currentState == Lifecycle.State.RESUMED)
                val login = withContext(Dispatchers.IO) { StoredLogin.decode(checkNotNull(session.read()), BuildConfig.DEBUG) }
                check(owner == login.owner)
                checkActive()
                val response = when (action) {
                    "disable" -> withContext(NonCancellable + Dispatchers.IO) {
                        lock.withLock {
                            check(generation == session.generation)
                            runtime.disable()
                            JSObject()
                        }
                    }
                    "run" -> {
                        require(call.data.length() == 7)
                        val task = LinuxTask(call.data.requiredString("tool"), call.data.requiredString("operation"),
                            call.data.get("input") as String)
                        require(!requestId.isNullOrBlank())
                        val approved = withTimeout(60000) { confirm(owner.server, task = task) }
                        if (!approved) return@launch call.reject("Linux access denied", "DENIED")
                        withContext(Dispatchers.IO) {
                            lock.withLock { JSObject().put("text", runtime.run(generation, task, checkActive)) }
                        }
                    }
                    else -> {
                        suspend fun inspect(enable: Boolean) = withContext(Dispatchers.IO) {
                            lock.withLock { runtime.inspect(generation, enable, checkActive) }
                        }
                        var state = inspect(false)
                        if (action == "enable" && state.reason == "disabled") {
                            val approved = withTimeout(60000) { confirm(owner.server, bytes = state.requiredBytes) }
                            if (approved) state = inspect(true)
                        }
                        JSObject.fromJSONObject(state.json())
                    }
                }
                checkActive()
                call.resolve(response)
            } catch (_: CancellationException) {
                call.reject("Linux stopped", "CANCELLED")
            } catch (_: Exception) {
                call.reject("Linux unavailable", "UNAVAILABLE")
            } finally {
                if (active == job) {
                    active = null
                    activeOwner = null
                    requestId = null
                    disabling = false
                    dialog?.dismiss()
                    dialog = null
                }
            }
        }
    }

    private suspend fun confirm(server: String, task: LinuxTask? = null, bytes: Long = 0): Boolean = suspendCancellableCoroutine { result ->
        val zh = Locale.getDefault().language == "zh"
        val label = if (task?.tool == "linux_python") "Python" else "Shell"
        val size = (bytes + 1048575) / 1048576
        val detail = if (task == null) {
            if (zh) "需要 $size MiB 可用空间。仅处理逐次确认的文本或数字。"
            else "Requires $size MiB free. Only the text or numbers approved for each run are used."
        } else {
            val message = if (zh) "结果发给 $server 的当前对话和模型。临时文件用后清除。"
                else "Send the result to the current conversation and model at $server. Temporary files are cleared afterwards."
            message + "\n\n" + task.input
        }
        var alert: AlertDialog? = null
        fun finish(approved: Boolean) {
            if (dialog === alert) dialog = null
            if (result.isActive) result.resume(approved)
        }
        alert = AlertDialog.Builder(activity)
            .setTitle(if (task == null) "Linux · $server" else "$label · " + task.operation)
            .setMessage(detail)
            .setNegativeButton(android.R.string.cancel) { _, _ -> finish(false) }
            .setPositiveButton(if (zh) "允许" else "Allow") { _, _ -> finish(true) }
            .setOnCancelListener { finish(false) }
            .show()
        dialog = alert
        result.invokeOnCancellation {
            activity.runOnUiThread {
                if (dialog === alert) dialog = null
                runCatching { if (alert.isShowing) alert.dismiss() }
            }
        }
    }
}
