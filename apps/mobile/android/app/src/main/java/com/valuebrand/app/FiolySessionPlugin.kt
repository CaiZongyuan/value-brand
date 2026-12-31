package com.valuebrand.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

@CapacitorPlugin(name = "FiolySession")
class FiolySessionPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private val database = lazy { DraftStore(context.applicationContext) }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @Volatile private var destroyed = false

    private fun login(): StoredLogin = StoredLogin.decode(checkNotNull(session.read()), BuildConfig.DEBUG)

    @PluginMethod
    fun verify(call: PluginCall) {
        val generation = session.generation ?: return call.resolve(JSObject().put("status", "changed"))
        val caller = try {
            MobileOwner.from(call.data)
        } catch (_: Exception) {
            return call.resolve(JSObject().put("status", "unavailable"))
        }
        val saved = scope.async { login() }
        scope.launch {
            val result = SessionVerifier.verify(caller, { saved.await() }) {
                !destroyed && session.generation == generation
            }
            saved.cancel()
            bridge.execute {
                if (destroyed) return@execute
                if (session.generation != generation) call.resolve(JSObject().put("status", "changed"))
                else call.resolve(JSObject.fromJSONObject(result))
            }
        }
    }

    @PluginMethod
    fun openSync(call: PluginCall) {
        try {
            session.withCurrentSession { generation ->
                val owner = login().owner
                check(!destroyed && MobileOwner.from(call.data) == owner)
                val cursor = database.value.cursor(owner)
                call.resolve(JSObject().put("generation", generation).put("cursor", cursor))
            }
        } catch (_: Exception) {
            call.reject("Sync unavailable or session changed")
        }
    }

    @PluginMethod
    fun syncPage(call: PluginCall) {
        val generation = call.data.opt("generation") as? String ?: return call.resolve(JSObject().put("status", 503))
        scope.launch {
            val result = SessionVerifier.syncPage(call.data, ::login) { session.generation }
            bridge.execute {
                if (destroyed) return@execute
                if (session.generation != generation) call.resolve(JSObject().put("status", 503))
                else call.resolve(JSObject.fromJSONObject(result))
            }
        }
    }

    @PluginMethod
    fun commitSync(call: PluginCall) {
        val committed = try {
            session.withCurrentSession { generation ->
                !destroyed && database.value.commitSync(call.data, login(), generation)
            }
        } catch (_: Exception) {
            false
        }
        call.resolve(JSObject().put("committed", committed))
    }

    @PluginMethod
    fun openDraft(call: PluginCall) = accessDraft(call, writing = false)

    @PluginMethod
    fun saveDraft(call: PluginCall) = accessDraft(call, writing = true)

    private fun accessDraft(call: PluginCall, writing: Boolean) {
        try {
            val request = call.data
            session.withCurrentSession { generation ->
                check(!destroyed)
                val key = DraftKey.from(request, login())
                val result = if (writing) {
                    database.value.save(DraftChange(key, request, generation))
                } else database.value.open(key, generation)
                call.resolve(JSObject.fromJSONObject(result))
            }
        } catch (_: Exception) {
            call.reject("Draft unavailable or changed")
        }
    }

    override fun handleOnDestroy() {
        destroyed = true
        scope.cancel()
        if (database.isInitialized()) database.value.close()
    }
}
