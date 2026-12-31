package com.valuebrand.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

internal data class PushWakeup(val generation: String, val roomId: String, val seq: Long) {
    fun isNew(current: String?, previous: Long) = current == generation && seq > previous

    companion object {
        fun parse(data: Map<String, String>): PushWakeup? {
            val generation = data["generation"]?.takeIf { it.isNotBlank() } ?: return null
            val room = data["roomId"]?.takeIf { it.isNotBlank() && it.none(Char::isISOControl) } ?: return null
            val seq = data["seq"]?.toLongOrNull() ?: return null
            if (seq !in 1..9007199254740991L || seq.toString() != data["seq"]) return null
            return PushWakeup(generation, room, seq)
        }
    }
}

private val tokenPattern = Regex("[a-zA-Z0-9_:-]{32,4096}")

internal suspend fun pushStatus(
    caller: MobileOwner,
    login: StoredLogin,
    generation: String,
    current: () -> String?,
    enabled: () -> Boolean,
    token: suspend () -> String?,
): JSONObject {
    check(caller == login.owner && generation == current())
    val received = if (enabled()) withTimeoutOrNull(8000) { token() } else null
    check(generation == current())
    if (received == null || !tokenPattern.matches(received) || !enabled()) return JSONObject().put("enabled", false)
    return JSONObject().put("enabled", true).put("token", received).put("generation", generation)
}

@CapacitorPlugin(name = "FiolyPush")
class FiolyPushPlugin : Plugin() {
    internal companion object {
        val tokenChanged = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    }

    private val session by lazy { SessionStore(context) }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @Volatile private var destroyed = false

    override fun load() {
        scope.launch {
            tokenChanged.collect {
                bridge.execute { if (!destroyed) notifyListeners("changed", JSObject()) }
            }
        }
    }

    @PluginMethod
    fun status(call: PluginCall) {
        val generation = session.generation ?: return call.reject("No active session")
        scope.launch {
            val result = try {
                val login = StoredLogin.decode(checkNotNull(session.read()), BuildConfig.DEBUG)
                val notifications = MessageNotifications(context)
                pushStatus(MobileOwner.from(call.data), login, generation, { session.generation }, notifications::enabled) {
                    AndroidPush.token(context.applicationContext)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                null
            }
            bridge.execute {
                if (destroyed) return@execute
                if (result == null || generation != session.generation) call.reject("Push status unavailable")
                else call.resolve(JSObject.fromJSONObject(result))
            }
        }
    }

    override fun handleOnDestroy() {
        destroyed = true
        scope.cancel()
    }
}
