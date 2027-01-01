package com.valuebrand.app

import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

@CapacitorPlugin(name = "FiolyAppData")
class FiolyAppDataPlugin : Plugin() {
    private val store = lazy { AppDataStore(context.applicationContext) }
    private val shortcuts by lazy { AppShortcutHelper(context.applicationContext) }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mutex = Mutex()
    @Volatile private var destroyed = false
    @Volatile private var pendingAppLaunch: String? = null

    internal fun onDeepLink(installationId: String) {
        if (!isValidShortcutInstallationId(installationId)) return
        pendingAppLaunch = installationId
        val activeBridge = bridge ?: return
        activeBridge.execute {
            if (!destroyed) {
                notifyListeners("appLaunch", JSObject().put("installationId", installationId))
            }
        }
    }

    private fun runStore(call: PluginCall, operation: (AppDataEngine) -> JSONObject) {
        scope.launch {
            try {
                val result = mutex.withLock {
                    check(!destroyed) { "Plugin destroyed" }
                    operation(store.value.engine)
                }
                bridge.execute {
                    if (!destroyed) call.resolve(JSObject.fromJSONObject(result))
                }
            } catch (error: AppStoreException) {
                bridge.execute {
                    if (!destroyed) call.reject(error.message ?: "App data error", error.code)
                }
            } catch (_: Exception) {
                bridge.execute {
                    if (!destroyed) call.reject("App data unavailable", "UNAVAILABLE")
                }
            }
        }
    }

    @PluginMethod
    fun putRelease(call: PluginCall) = runStore(call) { it.putRelease(call.data) }

    @PluginMethod
    fun getRelease(call: PluginCall) = runStore(call) { engine ->
        val id = call.getString("releaseId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing releaseId")
        val release = engine.getRelease(id)
        JSONObject().put("release", release ?: JSONObject.NULL)
    }

    @PluginMethod
    fun putInstallation(call: PluginCall) = runStore(call) { it.putInstallation(call.data) }

    @PluginMethod
    fun getInstallation(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val item = engine.getInstallation(pKey, instId)
        JSONObject().put("installation", item ?: JSONObject.NULL)
    }

    @PluginMethod
    fun listInstallations(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val includeArchived = call.getBoolean("includeArchived", false) == true
        JSONObject().put("installations", engine.listInstallations(pKey, includeArchived))
    }

    @PluginMethod
    fun deleteInstallation(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        engine.deleteInstallation(pKey, instId)
    }

    @PluginMethod
    fun getRecord(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val collection = call.getString("collection") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing collection")
        val recordKey = call.getString("recordKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing recordKey")
        val includeDeleted = call.getBoolean("includeDeleted", false) == true
        val record = engine.getRecord(pKey, instId, collection, recordKey, includeDeleted)
        JSONObject().put("record", record ?: JSONObject.NULL)
    }

    @PluginMethod
    fun putRecord(call: PluginCall) = runStore(call) { it.putRecord(call.data) }

    @PluginMethod
    fun deleteRecord(call: PluginCall) = runStore(call) { it.deleteRecord(call.data) }

    @PluginMethod
    fun listRecords(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val collection = call.getString("collection") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing collection")
        val includeDeleted = call.getBoolean("includeDeleted", false) == true
        val limit = call.getInt("limit", 500) ?: 500
        val offset = call.getInt("offset", 0) ?: 0
        JSONObject().put("records", engine.listRecords(pKey, instId, collection, includeDeleted, limit, offset))
    }

    @PluginMethod
    fun batchWrite(call: PluginCall) = runStore(call) { engine ->
        JSONObject().put("results", engine.batchWrite(call.data))
    }

    @PluginMethod
    fun listChanges(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val afterSeq = call.data.optLong("afterSeq", 0L)
        val limit = call.getInt("limit", 100) ?: 100
        val instId = call.getString("installationId")
        JSONObject().put("changes", engine.listChanges(pKey, afterSeq, limit, instId))
    }

    @PluginMethod
    fun enqueueOutbox(call: PluginCall) = runStore(call) { it.enqueueOutbox(call.data) }

    @PluginMethod
    fun peekOutbox(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val limit = call.getInt("limit", 50) ?: 50
        val instId = call.getString("installationId")
        val includeFailed = call.getBoolean("includeFailed", true) == true
        JSONObject().put("items", engine.peekOutbox(pKey, limit, instId, includeFailed))
    }

    @PluginMethod
    fun ackOutbox(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val rawIds = call.data.optJSONArray("outboxIds")
            ?: throw AppStoreException("INVALID_ARGUMENT", "Missing outboxIds")
        val ids = ArrayList<Long>(rawIds.length())
        for (i in 0 until rawIds.length()) ids.add(rawIds.getLong(i))
        engine.ackOutbox(pKey, ids)
    }

    @PluginMethod
    fun failOutbox(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val id = call.data.optLong("outboxId", -1L)
        val message = call.getString("error") ?: "Sync failed"
        engine.failOutbox(pKey, id, message)
    }

    @PluginMethod
    fun getPartition(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val partition = engine.getPartition(pKey)
        JSONObject().put("partition", partition ?: JSONObject.NULL)
    }

    @PluginMethod
    fun stashRevoked(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val reason = call.getString("reason") ?: "401_revoked"
        engine.stashRevoked(pKey, reason)
    }

    @PluginMethod
    fun restorePartition(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        JSONObject().put("partition", engine.restorePartition(pKey))
    }

    @PluginMethod
    fun wipeDeleted(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        engine.wipeDeleted(pKey)
    }

    @PluginMethod
    fun clearPartition(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        engine.clearPartition(pKey)
    }

    @PluginMethod
    fun filesList(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val prefix = call.getString("prefix")
        val limit = call.getInt("limit", 500) ?: 500
        val offset = call.getInt("offset", 0) ?: 0
        JSONObject().put("files", engine.filesList(pKey, instId, prefix, limit, offset))
    }

    @PluginMethod
    fun filesRead(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val path = call.getString("path") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing path")
        val encoding = call.getString("encoding") ?: "utf8"
        val file = engine.filesRead(pKey, instId, path, encoding)
        JSONObject().put("file", file ?: JSONObject.NULL)
    }

    @PluginMethod
    fun filesWrite(call: PluginCall) = runStore(call) { it.filesWrite(call.data) }

    @PluginMethod
    fun filesRemove(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val path = call.getString("path") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing path")
        engine.filesRemove(pKey, instId, path)
    }

    @PluginMethod
    fun filesStat(call: PluginCall) = runStore(call) { engine ->
        val pKey = call.getString("partitionKey") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing partitionKey")
        val instId = call.getString("installationId") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing installationId")
        val path = call.getString("path") ?: throw AppStoreException("INVALID_ARGUMENT", "Missing path")
        val stat = engine.filesStat(pKey, instId, path)
        JSONObject().put("file", stat ?: JSONObject.NULL)
    }

    @PluginMethod
    fun pinShortcut(call: PluginCall) {
        val instId = call.getString("installationId")
            ?: return call.reject("Missing installationId", "INVALID_ARGUMENT")
        val title = call.getString("title")
            ?: return call.reject("Missing title", "INVALID_ARGUMENT")
        val supported = shortcuts.isPinShortcutSupported()
        val requested = supported && shortcuts.requestPinShortcut(instId, title)
        call.resolve(JSObject().put("supported", supported).put("requested", requested))
    }

    @PluginMethod
    fun takePendingAppLaunch(call: PluginCall) {
        val next = pendingAppLaunch
        pendingAppLaunch = null
        call.resolve(JSObject().put("installationId", next ?: JSONObject.NULL))
    }

    override fun handleOnDestroy() {
        destroyed = true
        scope.cancel()
        if (store.isInitialized()) store.value.close()
    }
}
