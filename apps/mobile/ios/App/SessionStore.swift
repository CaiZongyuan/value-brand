import Foundation
import Security

enum SessionStore {
    struct Identity {
        let generation: UUID
        let serverID: String
        let userID: String
    }

    private struct Entry: Codable {
        let generation: UUID
        let value: String

        func identity() throws -> Identity {
            struct Login: Decodable {
                struct User: Decodable { let id: String }
                let server: URL
                let serverId: String
                let user: User
                let token: String
            }
            let login = try JSONDecoder().decode(Login.self, from: Data(value.utf8))
            let url = login.server
            guard url.scheme == "https", let host = url.host, !host.isEmpty,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                  ["", "/"].contains(url.path), !login.serverId.isEmpty, !login.user.id.isEmpty,
                  !login.token.isEmpty else { throw Failure.invalid }
            return Identity(generation: generation, serverID: login.serverId, userID: login.user.id)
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

    static func read() throws -> String? {
        try queue.sync {
            var search = query
            search[kSecReturnData as String] = true
            var item: CFTypeRef?
            let status = SecItemCopyMatching(search as CFDictionary, &item)
            if status == errSecItemNotFound {
                active = nil
                return nil
            }
            guard status == errSecSuccess, let data = item as? Data else { throw Failure.unavailable }
            let entry = try JSONDecoder().decode(Entry.self, from: data)
            active = try entry.identity()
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
            let identity = try entry.identity()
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
