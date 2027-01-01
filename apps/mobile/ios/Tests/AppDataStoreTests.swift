import Foundation

@main
enum AppDataStoreTests {
    static func main() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("fioly-apps-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("fioly-apps.db")

        let store = try AppDataStore(file: file)
        let pragmas = try store.getPragmas()
        precondition(pragmas["journalMode"] as? String == "wal")
        precondition(pragmas["synchronous"] as? Int == 1)
        precondition(pragmas["foreignKeys"] as? Int == 1)
        precondition(pragmas["busyTimeout"] as? Int == 5000)

        let html = "<!doctype html><p>iOS App</p>"
        let rel = try store.putRelease(["releaseId": "rel-1", "appId": "notes", "version": 1, "html": html])
        precondition(rel["created"] as? Bool == true)
        precondition(rel["sha256"] as? String == AppDataStore.sha256Hex(html))
        let dup = try store.putRelease(["releaseId": "rel-1", "appId": "notes", "version": 1, "html": html])
        precondition(dup["created"] as? Bool == false)
        do {
            _ = try store.putRelease(["releaseId": "rel-1", "appId": "notes", "version": 1, "html": "<p>tampered</p>"])
            preconditionFailure("Expected immutable release conflict")
        } catch AppDataStore.Failure.immutableReleaseConflict {}

        let alice = try AppDataStore.accountPartitionKey(server: "https://fioly.test", serverId: "srv", userId: "alice")
        _ = try store.putInstallation([
            "partitionKey": AppDataStore.personalPartition,
            "installationId": "inst-1",
            "appId": "notes",
            "title": "Personal Notes",
            "releaseId": "rel-1",
        ])
        _ = try store.putInstallation([
            "partitionKey": alice,
            "installationId": "inst-1",
            "appId": "notes",
            "title": "Alice Notes",
        ])

        let v1 = try store.putRecord([
            "partitionKey": alice,
            "installationId": "inst-1",
            "collection": "items",
            "recordKey": "k1",
            "valueJson": ["text": "hello"],
            "expectedRevision": 0,
            "enqueueOutbox": true,
            "clientOpId": "op-1",
        ])
        precondition(v1["revision"] as? Int == 1)
        do {
            _ = try store.putRecord([
                "partitionKey": alice,
                "installationId": "inst-1",
                "collection": "items",
                "recordKey": "k1",
                "valueJson": ["text": "stale"],
                "expectedRevision": 0,
            ])
            preconditionFailure("Expected CAS conflict")
        } catch AppDataStore.Failure.conflict {}

        // C12: 401 revoked -> stash locks partition while preserving data & outbox.
        let stashed = try store.stashRevoked(alice, reason: "401_revoked")
        precondition((stashed["partition"] as? [String: Any])?["state"] as? String == "stashed")
        do {
            _ = try store.getRecord(partitionKey: alice, installationId: "inst-1", collection: "items", recordKey: "k1")
            preconditionFailure("Expected stashed partition error")
        } catch AppDataStore.Failure.partitionStashed {}
        precondition(try store.getInstallation(partitionKey: AppDataStore.personalPartition, installationId: "inst-1") != nil)

        // Restore unlocks partition intact.
        _ = try store.restorePartition(alice)
        precondition(try store.getRecord(partitionKey: alice, installationId: "inst-1", collection: "items", recordKey: "k1") != nil)
        precondition(try store.peekOutbox(partitionKey: alice).count == 1)

        // C12: 401 deleted -> wipe removes Alice without touching personal.
        let wiped = try store.wipeDeleted(alice)
        precondition(wiped["wiped"] as? Bool == true)
        precondition(try store.getPartition(alice) == nil)
        precondition(try store.getRelease("rel-1") != nil)
        precondition(try store.getInstallation(partitionKey: AppDataStore.personalPartition, installationId: "inst-1") != nil)
        print("AppDataStore Swift tests passed")
    }
}
