package com.valuebrand.app

import androidx.activity.result.ActivityResultLauncher
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.time.ZonedDateTime
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch

@CapacitorPlugin(name = "VivianHealth")
class HealthPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private lateinit var permissions: ActivityResultLauncher<Set<String>>
    private var pending: PluginCall? = null
    private var requestingSession: String? = null
    private var reading: Job? = null

    override fun load() {
        permissions = bridge.registerForActivityResult(
            PermissionController.createRequestPermissionResultContract()
        ) { granted ->
            val call = pending ?: return@registerForActivityResult
            pending = null
            val valid = requestingSession == session.generation
            requestingSession = null
            call.resolve(JSObject().put("granted", valid && granted.any { it in healthPermissions }))
        }
    }

    private fun available() = HealthConnectClient.getSdkStatus(context) == HealthConnectClient.SDK_AVAILABLE

    private fun foreground() = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)

    @PluginMethod
    fun status(call: PluginCall) {
        activity.lifecycleScope.launch {
            try {
                val available = available()
                val granted = available && HealthConnectClient.getOrCreate(context).permissionController
                    .getGrantedPermissions().any { it in healthPermissions }
                call.resolve(JSObject().put("available", available).put("granted", granted))
            } catch (_: Exception) {
                call.reject("Cannot check Health Connect access")
            }
        }
    }

    @PluginMethod
    fun requestAccess(call: PluginCall) {
        activity.runOnUiThread {
            if (!foreground() || pending != null || reading != null) {
                return@runOnUiThread call.reject("Health request unavailable")
            }
            try {
                if (!available()) return@runOnUiThread call.resolve(JSObject().put("granted", false))
                requestingSession = session.generation ?: return@runOnUiThread call.reject("Sign in required")
                pending = call
                permissions.launch(healthPermissions)
            } catch (_: Exception) {
                pending = null
                requestingSession = null
                call.reject("Cannot request Health Connect access")
            }
        }
    }

    @PluginMethod
    fun today(call: PluginCall) {
        activity.lifecycleScope.launch {
            if (!foreground() || pending != null || reading != null) {
                return@launch call.reject("Health request unavailable")
            }
            val generation = session.generation ?: return@launch call.reject("Sign in required")
            reading = coroutineContext.job
            try {
                val client = HealthConnectClient.getOrCreate(context)
                val granted = client.permissionController.getGrantedPermissions()
                val summary = readHealthToday(granted, ZonedDateTime.now()) { field, range ->
                    check(generation == session.generation && foreground())
                    field.read(client, range)
                }
                ensureActive()
                val current = client.permissionController.getGrantedPermissions()
                ensureActive()
                check(generation == session.generation && foreground())
                if (current.none { it in healthPermissions }) throw SecurityException()
                val result = JSObject()
                for ((field, value) in summary) {
                    if (field.permission in current) result.put(field.key, value)
                }
                call.resolve(result)
            } catch (_: SecurityException) {
                call.reject("Health access denied", "PERMISSION_DENIED")
            } catch (_: Exception) {
                call.reject("Cannot read Health Connect")
            } finally {
                reading = null
            }
        }
    }

    override fun handleOnPause() {
        reading?.cancel()
    }
}
