import Foundation
import Security

enum SessionStore {
    struct Identity {
        let generation: UUID
        let serverID: String
        let userID: String
        var verifiedOwner: SessionOwner?
    }

    private struct Entry: Codable {
        let generation: UUID
        let value: String

        func login() throws -> StoredLogin {
            let login = try JSONDecoder().decode(StoredLogin.self, from: Data(value.utf8))
            guard let url = URL(string: login.server), url.scheme == "https", let host = url.host, !host.isEmpty,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                  ["", "/"].contains(url.path), !login.serverId.isEmpty, !login.user.id.isEmpty,
                  !login.token.isEmpty else { throw Failure.invalid }
            return login
        }

        func identity(verified: Bool) throws -> Identity {
            let login = try login()
            return Identity(generation: generation, serverID: login.serverId, userID: login.user.id,
                            verifiedOwner: verified ? login.owner : nil)
        }
    }

    private enum Failure: Error { case invalid, unavailable }
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: Bundle.main.bundleIdentifier! + ".session",
        kSecAttrAccount as String: "current"
    ]
    private static let queue = DispatchQueue(label: "Vivian.Session")
    private static var active: Identity?

    static var current: Identity? { queue.sync { active } }

    // Serialize the final device write with account changes, including after a permission dialog.
    static func whileCurrent<T>(_ generation: UUID, perform: () throws -> T) rethrows -> T? {
        try queue.sync {
            guard active?.generation == generation else { return nil }
            return try perform()
        }
    }

    private static func storedEntry() throws -> Entry? {
        var search = query
        search[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(search as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw Failure.unavailable }
        return try JSONDecoder().decode(Entry.self, from: data)
    }

    static func credentials(for generation: UUID) throws -> StoredLogin? {
        try queue.sync {
            guard active?.generation == generation, let entry = try storedEntry(),
                  entry.generation == generation else { return nil }
            return try entry.login()
        }
    }

    static func finishVerification(_ result: SessionVerification, owner: SessionOwner, generation: UUID,
                                   respond: (SessionVerification) -> Void) {
        queue.sync {
            guard active?.generation == generation else { return respond(.changed) }
            switch result {
            case .verified: active?.verifiedOwner = owner
            case .expired: active?.verifiedOwner = nil
            default: break
            }
            respond(result)
        }
    }

    static func withVerifiedOwner<T>(_ owner: SessionOwner, generation: String? = nil,
                                     perform: (UUID) throws -> T) throws -> T {
        try queue.sync {
            guard let identity = active, identity.verifiedOwner == owner,
                  generation == nil || generation == identity.generation.uuidString else { throw Failure.invalid }
            return try perform(identity.generation)
        }
    }

    static func read() throws -> String? {
        try queue.sync {
            guard let entry = try storedEntry() else {
                active = nil
                return nil
            }
            let verified = active?.generation == entry.generation && active?.verifiedOwner != nil
            active = try entry.identity(verified: verified)
            return entry.value
        }
    }

    static func save(_ value: String?) throws {
        try queue.sync {
            guard let value else {
                active = nil
                let status = SecItemDelete(query as CFDictionary)
                guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.unavailable }
                return
            }
            let entry = Entry(generation: UUID(), value: value)
            // A fresh login was authenticated before save. Restored entries wait for /api/me.
            let identity = try entry.identity(verified: true)
            let attributes: [String: Any] = [
                kSecValueData as String: try JSONEncoder().encode(entry),
                kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            ]
            var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
            if status == errSecItemNotFound {
                let item = query.merging(attributes) { _, new in new }
                status = SecItemAdd(item as CFDictionary, nil)
            }
            guard status == errSecSuccess else { throw Failure.unavailable }
            active = identity
        }
    }
}
