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
    private enum Failure: Error { case expired, offline }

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

    static func verify(_ login: StoredLogin, caller: SessionOwner, isCurrent: () -> Bool,
                       load: (URLRequest) async throws -> (Data, URLResponse)) async -> SessionVerification {
        guard let owner = login.owner else { return .unavailable }
        guard owner == caller, isCurrent() else { return .changed }

        func fetch(_ path: String) async throws -> [String: Any] {
            guard let url = URL(string: owner.server + path) else { throw Failure.offline }
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
            request.httpShouldHandleCookies = false
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            if path == "/api/me" {
                request.setValue("Bearer " + login.token, forHTTPHeaderField: "Authorization")
                request.setValue(owner.userId, forHTTPHeaderField: "X-Expected-User")
            }
            try Task.checkCancellation()
            let (data, response) = try await load(request)
            try Task.checkCancellation()
            guard let http = response as? HTTPURLResponse, http.url == url else { throw Failure.offline }
            if http.statusCode == 401 || http.statusCode == 403 { throw Failure.expired }
            guard http.statusCode == 200,
                  var object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw Failure.offline }
            object.removeValue(forKey: "token")
            return object
        }

        do {
            let info = try await fetch("/api/server-info")
            guard isCurrent() else { return .changed }
            guard let instance = info["id"] as? String, !instance.isEmpty,
                  let version = info["version"] as? NSNumber,
                  CFGetTypeID(version) != CFBooleanGetTypeID() else { return .offline }
            guard instance == owner.serverId, version == 1 else { return .expired }
            let user = try await fetch("/api/me")
            guard isCurrent() else { return .changed }
            guard let id = user["id"] as? String, !id.isEmpty else { return .offline }
            guard id == owner.userId else { return .expired }
            return .verified(info: info, user: user)
        } catch {
            guard isCurrent() else { return .changed }
            return error as? Failure == .expired ? .expired : .offline
        }
    }
}
