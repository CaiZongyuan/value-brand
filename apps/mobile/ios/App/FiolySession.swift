import Capacitor
import CoreFoundation
import Foundation

@objc(FiolySession)
final class FiolySession: CAPPlugin, CAPBridgedPlugin {
    let identifier = "FiolySession"
    let jsName = "FiolySession"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "verify", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openDraft", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveDraft", returnType: CAPPluginReturnPromise)
    ]
    private var database: DraftDatabase?

    @objc func verify(_ call: CAPPluginCall) {
        let deadline = DispatchTime.now() + SessionVerifier.timeout
        guard let owner = try? call.decode(SessionOwner.self), let generation = SessionStore.current?.generation else {
            return call.resolve(SessionVerification.changed.response)
        }
        let login: StoredLogin
        do {
            guard let stored = try SessionStore.credentials(for: generation) else {
                return call.resolve(SessionVerification.changed.response)
            }
            login = stored
        } catch {
            return call.resolve(SessionVerification.unavailable.response)
        }
        let task = Task {
            let session = SessionVerifier.makeSession()
            defer { session.invalidateAndCancel() }
            let result = await SessionVerifier.verify(login, caller: owner, isCurrent: {
                SessionStore.current?.generation == generation
            }, load: { try await session.data(for: $0) })
            let outcome: SessionVerification = Task.isCancelled || DispatchTime.now() >= deadline ? .offline : result
            SessionStore.finishVerification(outcome, owner: owner, generation: generation) { current in
                call.resolve(current.response)
            }
        }
        DispatchQueue.global().asyncAfter(deadline: deadline) { task.cancel() }
    }

    private func drafts() throws -> DraftDatabase {
        if let database { return database }
        var directory = URL.applicationSupportDirectory.appendingPathComponent("FiolyDrafts", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.complete])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try directory.setResourceValues(flags)
        let store = try DraftDatabase(file: directory.appendingPathComponent("drafts.sqlite"))
        database = store
        return store
    }

    @objc func openDraft(_ call: CAPPluginCall) {
        guard let owner = try? call.decode(SessionOwner.self), let room = call.getString("roomId") else {
            return call.reject("Missing draft owner or room")
        }
        do {
            try SessionStore.withDraftOwner(owner) { generation in
                let draft = try drafts().open(.init(owner: owner, roomId: room))
                var response: [String: Any] = ["generation": generation.uuidString, "revision": draft.revision]
                if let value = draft.value { response["value"] = value }
                call.resolve(response)
            }
        } catch {
            call.reject("Draft unavailable")
        }
    }

    @objc func saveDraft(_ call: CAPPluginCall) {
        guard let owner = try? call.decode(SessionOwner.self), let room = call.getString("roomId"),
              let generation = call.getString("generation"),
              let number = call.jsObjectRepresentation["revision"] as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(), let revision = call.getInt("revision"),
              let value = call.jsObjectRepresentation["value"], value is NSNull || value is String else {
            return call.reject("Invalid draft parameters")
        }
        do {
            try SessionStore.withDraftOwner(owner, generation: generation) { _ in
                let next = try drafts().save(.init(owner: owner, roomId: room), revision: revision, value: value as? String)
                call.resolve(["revision": next])
            }
        } catch DraftDatabase.Failure.conflict {
            call.reject("Draft revision changed", "CONFLICT")
        } catch {
            call.reject("Draft unavailable")
        }
    }
}
