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
        CAPPluginMethod(name: "saveDraft", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSync", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncPage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "commitSync", returnType: CAPPluginReturnPromise)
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

    private func store() throws -> DraftDatabase {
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
            try SessionStore.withVerifiedOwner(owner) { generation in
                let draft = try store().open(.init(owner: owner, roomId: room))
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
            try SessionStore.withVerifiedOwner(owner, generation: generation) { _ in
                let next = try store().save(.init(owner: owner, roomId: room), revision: revision, value: value as? String)
                call.resolve(["revision": next])
            }
        } catch DraftDatabase.Failure.conflict {
            call.reject("Draft revision changed", "CONFLICT")
        } catch {
            call.reject("Draft unavailable")
        }
    }

    @objc func openSync(_ call: CAPPluginCall) {
        do {
            let owner = try call.decode(SessionOwner.self)
            try SessionStore.withVerifiedOwner(owner) { generation in
                let cursor = try store().cursor(for: owner)
                call.resolve(["generation": generation.uuidString, "cursor": cursor])
            }
        } catch {
            call.reject("Sync cursor unavailable")
        }
    }

    @objc func syncPage(_ call: CAPPluginCall) {
        guard let owner = try? call.decode(SessionOwner.self), let generation = call.getString("generation"),
              let after = SyncCursor.parse(call.jsObjectRepresentation["after"]),
              let identity = SessionStore.current, identity.verifiedOwner == owner,
              identity.generation.uuidString == generation,
              let login = try? SessionStore.credentials(for: identity.generation) else {
            return call.resolve(["status": 503])
        }
        Task {
            let session = SessionVerifier.makeSession()
            defer { session.invalidateAndCancel() }
            let result = await SessionVerifier.syncPage(login, caller: owner, after: after, isCurrent: {
                guard let current = SessionStore.current else { return false }
                return current.generation == identity.generation && current.verifiedOwner == owner
            }, load: { try await session.data(for: $0) })
            do {
                try SessionStore.withVerifiedOwner(owner, generation: generation) { _ in call.resolve(result) }
            } catch {
                call.resolve(["status": 503])
            }
        }
    }

    @objc func commitSync(_ call: CAPPluginCall) {
        guard let owner = try? call.decode(SessionOwner.self), let generation = call.getString("generation"),
              let expected = SyncCursor.parse(call.jsObjectRepresentation["expected"]),
              let cursor = SyncCursor.parse(call.jsObjectRepresentation["cursor"]) else {
            return call.resolve(["committed": false])
        }
        do {
            try SessionStore.withVerifiedOwner(owner, generation: generation) { _ in
                let committed = try store().commitSync(for: owner, expected: expected, cursor: cursor)
                call.resolve(["committed": committed])
            }
        } catch DraftDatabase.Failure.unavailable {
            call.reject("Sync cursor unavailable")
        } catch {
            call.resolve(["committed": false])
        }
    }
}
