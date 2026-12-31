import Foundation

enum SessionKeychain {
    enum Failure: Error { case locked }
    static let directory = CommandLine.arguments.count == 2
        ? URL(fileURLWithPath: CommandLine.arguments[1])
        : FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    static var data: Data?
    static var locked = false
    static var deletes = 0

    static func read() throws -> Data? { data }

    static func write(_ value: Data) throws {
        guard !locked else { throw Failure.locked }
        data = value
    }

    static func delete() throws {
        deletes += 1
        guard !locked else { throw Failure.locked }
        data = nil
    }
}

@main
enum SessionStoreTests {
    static let login = #"{"server":"https://one.test","serverId":"one","user":{"id":"alice"},"token":"fixture"}"#

    static func main() throws {
        let directory = SessionKeychain.directory
        let fixture = directory.appendingPathComponent("keychain")
        if CommandLine.arguments.count == 2 {
            SessionKeychain.data = try Data(contentsOf: fixture)
            let restored = try SessionStore.read()
            precondition(restored == nil && SessionStore.current == nil && SessionKeychain.deletes == 1)
            return
        }
        defer { try? FileManager.default.removeItem(at: directory) }
        try SessionStore.save(login)
        let first = SessionStore.current!
        let owner = first.verifiedOwner!
        SessionKeychain.locked = true
        do {
            try SessionStore.save(nil)
            preconditionFailure("Failed delete reported success")
        } catch SessionKeychain.Failure.locked {}
        precondition(SessionStore.current == nil && SessionKeychain.data != nil)
        let credentials = try SessionStore.credentials(for: first.generation)
        precondition(credentials == nil)
        do {
            try SessionStore.save(login)
            preconditionFailure("Failed replacement reported success")
        } catch SessionKeychain.Failure.locked {}
        let blocked = try SessionStore.read()
        precondition(blocked == nil && SessionStore.current == nil && SessionKeychain.deletes == 2)
        try SessionKeychain.data!.write(to: fixture)
        let restart = Process()
        restart.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        restart.arguments = [directory.path]
        try restart.run()
        restart.waitUntilExit()
        precondition(restart.terminationStatus == 0)
        SessionKeychain.locked = false
        let retried = try SessionStore.read()
        precondition(retried == nil && SessionKeychain.data == nil && SessionKeychain.deletes == 3)

        try SessionStore.save(login)
        let next = SessionStore.current!
        precondition(first.generation != next.generation)
        SessionStore.finishVerification(.expired, owner: owner, generation: first.generation, timedOut: true) {
            precondition($0.response["status"] as? String == "changed")
        }
        precondition(SessionStore.current?.verifiedOwner == owner)
        SessionStore.finishVerification(.expired, owner: owner, generation: next.generation, timedOut: true) {
            precondition($0.response["status"] as? String == "expired")
        }
        precondition(SessionStore.current == nil)
        SessionKeychain.locked = true
        let expired = try SessionStore.read()
        precondition(expired == nil && SessionStore.current == nil)
        SessionKeychain.locked = false
        try SessionStore.save(login)
        let restored = try SessionStore.read()
        precondition(restored == login && SessionStore.current?.verifiedOwner == owner)
        precondition(SessionKeychain.deletes == 4)

        let generation = SessionStore.current!.generation
        SessionStore.finishVerification(.verified(info: [:], user: [:]), owner: owner,
                                        generation: generation, timedOut: true) {
            precondition($0.response["status"] as? String == "offline")
        }
        try SessionStore.save(nil)
        print("Session deletion, replacement and verification deadline tests passed")
    }
}
