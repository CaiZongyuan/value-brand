package com.valuebrand.app

import android.Manifest
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject

@CapacitorPlugin(name = "ValueBrandCalendar", permissions = [
    Permission(alias = "calendar", strings = [Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR])
])
class CalendarPlugin : Plugin() {
    private val store by lazy { CalendarStore(context) }
    private val session by lazy { SessionStore(context) }
    private var waiting = false
    private var generation: String? = null

    @PluginMethod
    fun writeCalendar(call: PluginCall) {
        if (waiting) return call.reject("请先完成日历授权")
        if (getPermissionState("calendar") == PermissionState.GRANTED) return write(call)
        waiting = true
        generation = session.generation
        requestPermissionForAlias("calendar", call, "calendarPermission")
    }

    @PermissionCallback
    private fun calendarPermission(call: PluginCall) {
        bridge.execute {
            waiting = false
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
