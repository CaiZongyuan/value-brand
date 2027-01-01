import Capacitor
import Foundation

@objc(FiolyAppData)
final class FiolyAppDataPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "FiolyAppData"
    let jsName = "FiolyAppData"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "putRelease", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getRelease", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "putInstallation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getInstallation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listInstallations", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteInstallation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getRecord", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "putRecord", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteRecord", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listRecords", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "batchWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listChanges", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enqueueOutbox", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "peekOutbox", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "ackOutbox", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "failOutbox", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getPartition", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stashRevoked", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restorePartition", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wipeDeleted", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(label: "Vivian.AppData")
    private var database: AppDataStore?

    private func store() throws -> AppDataStore {
        if let database { return database }
        var directory = URL.applicationSupportDirectory.appendingPathComponent("FiolyApps", isDirectory: true)
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.complete]
        )
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try directory.setResourceValues(flags)
        let opened = try AppDataStore(file: directory.appendingPathComponent("fioly-apps.db"))
        database = opened
        return opened
    }

    private func runStore(_ call: CAPPluginCall, operation: @escaping (AppDataStore) throws -> [String: Any]) {
        queue.async {
            do {
                let db = try self.store()
                let result = try operation(db)
                call.resolve(result)
            } catch let error as AppDataStore.Failure {
                call.reject(error.message, error.code)
            } catch {
                call.reject("App data unavailable", "UNAVAILABLE")
            }
        }
    }

    private func payload(_ call: CAPPluginCall) -> [String: Any] {
        (call.jsObjectRepresentation as? [String: Any]) ?? [:]
    }

    @objc func putRelease(_ call: CAPPluginCall) {
        let data = payload(call)
        runStore(call) { try $0.putRelease(data) }
    }

    @objc func getRelease(_ call: CAPPluginCall) {
        guard let releaseId = call.getString("releaseId") else {
            return call.reject("Missing releaseId", "INVALID_ARGUMENT")
        }
        runStore(call) { ["release": try $0.getRelease(releaseId) ?? NSNull()] }
    }

    @objc func putInstallation(_ call: CAPPluginCall) {
        let data = payload(call)
        runStore(call) { try $0.putInstallation(data) }
    }

    @objc func getInstallation(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey"), let instId = call.getString("installationId") else {
            return call.reject("Missing partitionKey or installationId", "INVALID_ARGUMENT")
        }
        runStore(call) { ["installation": try $0.getInstallation(partitionKey: pKey, installationId: instId) ?? NSNull()] }
    }

    @objc func listInstallations(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        let includeArchived = call.getBool("includeArchived") ?? false
        runStore(call) { ["installations": try $0.listInstallations(partitionKey: pKey, includeArchived: includeArchived)] }
    }

    @objc func deleteInstallation(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey"), let instId = call.getString("installationId") else {
            return call.reject("Missing partitionKey or installationId", "INVALID_ARGUMENT")
        }
        runStore(call) { try $0.deleteInstallation(partitionKey: pKey, installationId: instId) }
    }

    @objc func getRecord(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey"), let instId = call.getString("installationId"),
              let collection = call.getString("collection"), let recordKey = call.getString("recordKey") else {
            return call.reject("Missing record coordinates", "INVALID_ARGUMENT")
        }
        let includeDeleted = call.getBool("includeDeleted") ?? false
        runStore(call) {
            ["record": try $0.getRecord(partitionKey: pKey, installationId: instId, collection: collection, recordKey: recordKey, includeDeleted: includeDeleted) ?? NSNull()]
        }
    }

    @objc func putRecord(_ call: CAPPluginCall) {
        let data = payload(call)
        runStore(call) { try $0.putRecord(data) }
    }

    @objc func deleteRecord(_ call: CAPPluginCall) {
        let data = payload(call)
        runStore(call) { try $0.deleteRecord(data) }
    }

    @objc func listRecords(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey"), let instId = call.getString("installationId"),
              let collection = call.getString("collection") else {
            return call.reject("Missing listRecords parameters", "INVALID_ARGUMENT")
        }
        let includeDeleted = call.getBool("includeDeleted") ?? false
        let limit = call.getInt("limit") ?? 500
        let offset = call.getInt("offset") ?? 0
        runStore(call) {
            ["records": try $0.listRecords(partitionKey: pKey, installationId: instId, collection: collection, includeDeleted: includeDeleted, limit: limit, offset: offset)]
        }
    }

    @objc func batchWrite(_ call: CAPPluginCall) {
        let data = payload(call)
        runStore(call) { ["results": try $0.batchWrite(data)] }
    }

    @objc func listChanges(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        let afterSeq = Int64(call.getInt("afterSeq") ?? 0)
        let limit = call.getInt("limit") ?? 100
        let instId = call.getString("installationId")
        runStore(call) {
            ["changes": try $0.listChanges(partitionKey: pKey, afterSeq: afterSeq, limit: limit, installationId: instId)]
        }
    }

    @objc func enqueueOutbox(_ call: CAPPluginCall) {
        let data = payload(call)
        runStore(call) { try $0.enqueueOutbox(data) }
    }

    @objc func peekOutbox(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        let limit = call.getInt("limit") ?? 50
        let instId = call.getString("installationId")
        let includeFailed = call.getBool("includeFailed") ?? true
        runStore(call) {
            ["items": try $0.peekOutbox(partitionKey: pKey, limit: limit, installationId: instId, includeFailed: includeFailed)]
        }
    }

    @objc func ackOutbox(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey"),
              let rawIds = call.jsObjectRepresentation["outboxIds"] as? [NSNumber] else {
            return call.reject("Missing partitionKey or outboxIds", "INVALID_ARGUMENT")
        }
        let ids = rawIds.map { $0.int64Value }
        runStore(call) { try $0.ackOutbox(partitionKey: pKey, outboxIds: ids) }
    }

    @objc func failOutbox(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey"), let id = call.getInt("outboxId") else {
            return call.reject("Missing partitionKey or outboxId", "INVALID_ARGUMENT")
        }
        let message = call.getString("error") ?? "Sync failed"
        runStore(call) { try $0.failOutbox(partitionKey: pKey, outboxId: Int64(id), errorMessage: message) }
    }

    @objc func getPartition(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        runStore(call) { ["partition": try $0.getPartition(pKey) ?? NSNull()] }
    }

    @objc func stashRevoked(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        let reason = call.getString("reason") ?? "401_revoked"
        runStore(call) { try $0.stashRevoked(pKey, reason: reason) }
    }

    @objc func restorePartition(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        runStore(call) { ["partition": try $0.restorePartition(pKey)] }
    }

    @objc func wipeDeleted(_ call: CAPPluginCall) {
        guard let pKey = call.getString("partitionKey") else {
            return call.reject("Missing partitionKey", "INVALID_ARGUMENT")
        }
        runStore(call) { try $0.wipeDeleted(pKey) }
    }
}
