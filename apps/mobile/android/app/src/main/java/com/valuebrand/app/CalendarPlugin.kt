package com.valuebrand.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.CancellationSignal
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.lifecycleScope
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.time.ZoneId
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

@CapacitorPlugin(name = "ValueBrandCalendar", permissions = [
    Permission(alias = "calendar", strings = [Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR])
])
class CalendarPlugin : Plugin() {
    private val store by lazy { CalendarStore(context) }
    private val session by lazy { SessionStore(context) }
    // Writes run on the bridge thread, while the read permission launcher runs on the main thread.
    private val waiting = AtomicBoolean()
    private var generation: String? = null
    private lateinit var readPermission: ActivityResultLauncher<String>
    private var requesting: CompletableDeferred<Boolean>? = null
    private var reading: Job? = null
    private var query: CancellationSignal? = null

    override fun load() {
        readPermission = bridge.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val pending = requesting ?: return@registerForActivityResult
            requesting = null
            waiting.set(false)
            pending.complete(granted)
        }
    }

    private fun canRead() = context.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED

    private suspend fun requestReadAccess() {
        if (!waiting.compareAndSet(false, true)) throw CancellationException()
        val response = CompletableDeferred<Boolean>()
        requesting = response
        try {
            readPermission.launch(Manifest.permission.READ_CALENDAR)
        } catch (error: Exception) {
            requesting = null
            waiting.set(false)
            throw error
        }
        if (!response.await()) throw SecurityException()
        // The system dialog can deliver its result just before the activity resumes.
        val resumed = CompletableDeferred<Unit>()
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) resumed.complete(Unit)
        }
        activity.lifecycle.addObserver(observer)
        try {
            resumed.await()
        } finally {
            activity.lifecycle.removeObserver(observer)
        }
    }

    private fun checkContext(day: CalendarDay, owner: String) {
        if (session.generation != owner || day.zone != ZoneId.systemDefault() ||
            activity.lifecycle.currentState != Lifecycle.State.RESUMED) throw CancellationException()
    }

    @PluginMethod
    fun readBusy(call: PluginCall) {
        val owner = session.generation ?: return call.reject("请先登录", "SESSION_CHANGED")
        val day = CalendarDay.parse(call.getString("date").orEmpty())
            ?: return call.reject("请检查本地日期", "INVALID_DATE")
        activity.lifecycleScope.launch {
            if (waiting.get() || reading != null) {
                return@launch call.reject("请在前台重新确认读取日历", "READ_INTERRUPTED")
            }
            reading = coroutineContext.job
            try {
                checkContext(day, owner)
                if (!canRead()) {
                    requestReadAccess()
                    checkContext(day, owner)
                    if (!canRead()) throw SecurityException()
                }
                val signal = CancellationSignal()
                query = signal
                val busy = withContext(Dispatchers.IO) {
                    val times = JSArray()
                    for (interval in store.readBusy(day, signal)) {
                        times.put(JSObject().put("start", interval.start).put("end", interval.end))
                    }
                    times
                }
                ensureActive()
                checkContext(day, owner)
                if (!canRead()) throw SecurityException()
                call.resolve(JSObject().put("busy", busy))
            } catch (_: SecurityException) {
                call.reject("请在系统设置中允许读取日历", "PERMISSION_DENIED")
            } catch (_: CancellationException) {
                call.reject("读取已中断，请重新确认", "READ_INTERRUPTED")
            } catch (_: Exception) {
                call.reject("暂时无法读取日历", "UNAVAILABLE")
            } finally {
                query = null
                reading = null
            }
        }
    }

    override fun handleOnPause() {
        if (requesting == null) reading?.cancel()
        query?.cancel()
    }

    override fun handleOnStop() {
        reading?.cancel()
    }

    @PluginMethod
    fun writeCalendar(call: PluginCall) {
        if (getPermissionState("calendar") == PermissionState.GRANTED) return write(call)
        if (!waiting.compareAndSet(false, true)) return call.reject("请先完成日历授权")
        generation = session.generation
        try {
            requestPermissionForAlias("calendar", call, "calendarPermission")
        } catch (_: Exception) {
            waiting.set(false)
            call.reject("暂时无法申请日历权限")
        }
    }

    @PermissionCallback
    private fun calendarPermission(call: PluginCall) {
        bridge.execute {
            waiting.set(false)
            when {
                getPermissionState("calendar") != PermissionState.GRANTED -> call.reject("请在系统设置中允许读取和写入日历后重试")
                generation != session.generation -> call.reject("登录状态已改变，请重新确认日程")
                else -> write(call)
            }
        }
    }

    private fun write(call: PluginCall) {
        if (call.data.optLong("expires", Long.MAX_VALUE) <= System.currentTimeMillis()) {
            return call.reject("日程确认已过期，请重新确认")
        }
        val event = Appointment(
            call.getString("id").orEmpty(), call.getString("title").orEmpty(),
            call.data.optLong("start"), call.data.optLong("end"), call.getString("location").orEmpty()
        )
        if (event.id.isBlank() || event.title.isBlank() || event.start >= event.end) {
            return call.reject("请检查日程编号、标题与起止时间")
        }
        try {
            val current = JSONObject(session.read() ?: return call.reject("请登录后重新确认日程"))
            val id = store.write(current.getString("serverId"), current.getJSONObject("user").getString("id"), event)
            val calendar = context.getString(R.string.local_calendar)
            call.resolve(JSObject().put("receipt", "$calendar · 日程 #$id"))
        } catch (_: SecurityException) {
            call.reject("系统拒绝访问日历，请检查读写权限并核对日程")
        } catch (failure: CalendarFailure) {
            call.reject(failure.message)
        } catch (_: Exception) {
            call.reject("暂时无法核实日历，请核对日程后重试")
        }
    }
}
