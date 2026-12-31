import Foundation
import CoreFoundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct SessionOwner: Equatable, Decodable {
    let server: String
    let serverId: String
    let userId: String
}

enum SyncCursor {
    static let range = 0...9_007_199_254_740_991

    static func parse(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let integer = number as? Int, range.contains(integer) else { return nil }
        return integer
    }
}

private struct SyncPage: Decodable {
    struct Change: Decodable {
        let seq: Int
        let kind: String
        let key: String
    }

    let changes: [Change]
    let cursor: Int
    let more: Bool

    func response(after: Int) -> [String: Any]? {
        guard SyncCursor.range.contains(cursor), cursor >= after, !more || cursor > after else { return nil }
        var previous = after
        var items: [[String: Any]] = []
        for change in changes {
            guard change.seq > previous, change.seq <= cursor else { return nil }
            items.append(["seq": change.seq, "kind": change.kind, "key": change.key])
            previous = change.seq
        }
        return ["status": 200, "page": ["changes": items, "cursor": cursor, "more": more] as [String: Any]]
    }
}

struct StoredLogin: Decodable {
    struct User: Decodable { let id: String }
    let server: String
    let serverId: String
    let user: User
    let token: String

    var owner: SessionOwner? {
        guard !server.contains("%"), !server.contains("\\"),
              let url = URLComponents(string: server), url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(), !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/", !serverId.isEmpty, !user.id.isEmpty, !token.isEmpty,
              user.id.rangeOfCharacter(from: .controlCharacters) == nil,
              token.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        let port = url.port ?? 443
        guard (1...65535).contains(port) else { return nil }
        let origin = "https://" + host + (port == 443 ? "" : ":\(port)")
        let stored = (server.hasSuffix("/") ? String(server.dropLast()) : server).lowercased()
        guard stored == origin || (port == 443 && stored == origin + ":443") else { return nil }
        return SessionOwner(server: origin, serverId: serverId, userId: user.id)
    }
}

enum SessionVerification {
    case verified(info: [String: Any], user: [String: Any])
    case changed, unavailable, offline, expired

    var response: [String: Any] {
        switch self {
        case let .verified(info, user): return ["status": "verified", "info": info, "user": user]
        case .changed: return ["status": "changed"]
        case .unavailable: return ["status": "unavailable"]
        case .offline: return ["status": "offline"]
        case .expired: return ["status": "expired"]
        }
    }
}

final class SessionVerifier: NSObject, URLSessionTaskDelegate {
    static let timeout: TimeInterval = 5.5
    private enum Failure: Error { case status(Int), offline }
    private enum Endpoint { case info, me, sync(Int) }
    typealias Load = (URLRequest) async throws -> (Data, URLResponse)

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        return URLSession(configuration: config, delegate: SessionVerifier(), delegateQueue: nil)
    }

    private static func fetch(_ endpoint: Endpoint, owner: SessionOwner, token: String, load: Load) async throws -> Data {
        let path: String
        switch endpoint {
        case .info: path = "/api/server-info"
        case .me: path = "/api/me"
        case .sync(let after): path = "/api/sync?after=\(after)&compact=1"
        }
        guard let url = URL(string: owner.server + path) else { throw Failure.offline }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpShouldHandleCookies = false
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if path != "/api/server-info" {
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            request.setValue(owner.userId, forHTTPHeaderField: "X-Expected-User")
        }
        try Task.checkCancellation()
        let (data, response) = try await load(request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, http.url == url else { throw Failure.offline }
        guard http.statusCode == 200 else { throw Failure.status(http.statusCode) }
        return data
    }

    static func syncPage(_ login: StoredLogin, caller: SessionOwner, after: Int, isCurrent: () -> Bool,
                         load: Load) async -> [String: Any] {
        let unavailable = ["status": 503]
        guard let owner = login.owner, owner == caller, SyncCursor.range.contains(after), isCurrent() else {
            return unavailable
        }
        do {
            let data = try await fetch(.sync(after), owner: owner, token: login.token, load: load)
            let page = try JSONDecoder().decode(SyncPage.self, from: data)
            guard isCurrent(), let response = page.response(after: after) else { return unavailable }
            return response
        } catch Failure.status(let status) where [401, 403, 409].contains(status) && isCurrent() {
            return ["status": status]
        } catch {
            return unavailable
        }
    }

    static func verify(_ login: StoredLogin, caller: SessionOwner, isCurrent: () -> Bool,
                       load: Load) async -> SessionVerification {
        guard let owner = login.owner else { return .unavailable }
        guard owner == caller, isCurrent() else { return .changed }

        func object(_ endpoint: Endpoint) async throws -> [String: Any] {
            let data = try await fetch(endpoint, owner: owner, token: login.token, load: load)
            guard var object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw Failure.offline }
            object.removeValue(forKey: "token")
            return object
        }

        do {
            let info = try await object(.info)
            guard isCurrent() else { return .changed }
            guard let instance = info["id"] as? String, !instance.isEmpty,
                  let version = info["version"] as? NSNumber,
                  CFGetTypeID(version) != CFBooleanGetTypeID() else { return .offline }
            guard instance == owner.serverId, version == 1 else { return .expired }
            let user = try await object(.me)
            guard isCurrent() else { return .changed }
            guard let id = user["id"] as? String, !id.isEmpty else { return .offline }
            guard id == owner.userId else { return .expired }
            return .verified(info: info, user: user)
        } catch Failure.status(let status) where status == 401 || status == 403 {
            return isCurrent() ? .expired : .changed
        } catch {
            return isCurrent() ? .offline : .changed
        }
    }
}
