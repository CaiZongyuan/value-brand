import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

@main
enum SessionTests {
    static let owner = SessionOwner(server: "https://fioly.test:8443", serverId: "instance", userId: "alice")
    static let login = StoredLogin(server: "https://FIOLY.test:8443/", serverId: "instance",
                                   user: .init(id: "alice"), token: "example-session")

    static func main() async throws {
        try drafts()
        await verify()
        print("Session verification and SQLite draft tests passed")
    }

    static func drafts() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("drafts.sqlite")
        let key = DraftDatabase.Key(owner: owner, roomId: "room'🍵")
        let payload = #"{ "text": "🍵 展览\n明天", "clientMessageId":"a'", "unknown": true }"#
        let first = try DraftDatabase(file: file)
        let other = try DraftDatabase(file: file)
        let empty = try first.open(key)
        precondition(empty == .init(revision: 0, value: nil))
        let revision = try first.save(key, revision: 0, value: payload)
        precondition(revision == 1)
        let saved = try other.open(key)
        precondition(saved == .init(revision: 1, value: payload))
        for stale in [0, 2] {
            do {
                _ = try other.save(key, revision: stale, value: "{}")
                preconditionFailure("Accepted stale revision")
            } catch DraftDatabase.Failure.conflict {}
        }
        for otherOwner in [SessionOwner(server: "https://elsewhere.test", serverId: "instance", userId: "alice"),
                           SessionOwner(server: owner.server, serverId: "different", userId: "alice"),
                           SessionOwner(server: owner.server, serverId: "instance", userId: "bob")] {
            let separate = try other.open(.init(owner: otherOwner, roomId: key.roomId))
            precondition(separate == empty)
        }
        let otherRoom = try other.open(.init(owner: owner, roomId: "other"))
        precondition(otherRoom == empty)
        let tombstone = try other.save(key, revision: 1, value: nil)
        precondition(tombstone == 2)
        do {
            _ = try first.save(key, revision: 1, value: payload)
            preconditionFailure("Resurrected deleted draft")
        } catch DraftDatabase.Failure.conflict {}
        let reopened = try DraftDatabase(file: file).open(key)
        precondition(reopened == .init(revision: 2, value: nil))
        let next = try first.save(key, revision: 2, value: payload)
        precondition(next == 3)
    }

    static func verify() async {
        let session = SessionVerifier.makeSession()
        defer { session.invalidateAndCancel() }
        let config = session.configuration
        precondition(config.httpCookieStorage == nil && !config.httpShouldSetCookies)
        precondition(config.urlCache == nil && config.urlCredentialStorage == nil)
        precondition(config.timeoutIntervalForResource < 6.5)
        precondition(login.owner == owner)
        let local = StoredLogin(server: "https://[::1]:443/", serverId: "i", user: login.user, token: "test")
        precondition(local.owner?.server == "https://[::1]")
        for address in ["http://fioly.test", "https://alice@fioly.test", "https://fioly.test/path",
                        "https://fioly.test?x=1", "https://fioly.test/#fragment", "https://fioly.test:0"] {
            precondition(StoredLogin(server: address, serverId: "i", user: login.user, token: "test").owner == nil)
        }
        let info = #"{"id":"instance","version":1,"capabilities":{"future":true},"model":null}"#
        let me = #"{"id":"alice","name":"A","extra":42,"token":"discard"}"#
        var requests: [URLRequest] = []
        func check(_ expected: String, caller: SessionOwner = owner, first: String? = nil,
                   second: String? = nil, code: Int = 200, switchAt: Int? = nil) async -> [String: Any] {
            requests.removeAll()
            let result = await SessionVerifier.verify(login, caller: caller, isCurrent: {
                requests.count != switchAt
            }, load: { request in
                requests.append(request)
                let body = requests.count == 1 ? first ?? info : second ?? me
                return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: code,
                                                        httpVersion: nil, headerFields: nil)!)
            })
            precondition(result.response["status"] as? String == expected, "Unexpected verification status")
            return result.response
        }
        let result = await check("verified")
        let server = result["info"] as! [String: Any]
        let user = result["user"] as! [String: Any]
        precondition(server["capabilities"] != nil && server["model"] is NSNull)
        precondition(user["extra"] as? Int == 42 && user["token"] == nil && result["token"] == nil)
        precondition(requests.map { $0.url!.absoluteString } == [owner.server + "/api/server-info", owner.server + "/api/me"])
        precondition(requests.allSatisfy { !$0.httpShouldHandleCookies && $0.cachePolicy == .reloadIgnoringLocalCacheData })
        precondition(requests[0].value(forHTTPHeaderField: "Authorization") == nil)
        precondition(requests[1].value(forHTTPHeaderField: "Authorization") == "Bearer " + login.token)
        precondition(requests[1].value(forHTTPHeaderField: "X-Expected-User") == owner.userId)
        _ = await check("changed", caller: .init(server: "https://other.test", serverId: "instance", userId: "alice"))
        precondition(requests.isEmpty)
        _ = await check("changed", caller: .init(server: owner.server, serverId: "other", userId: "alice"))
        precondition(requests.isEmpty)
        _ = await check("changed", caller: .init(server: owner.server, serverId: owner.serverId, userId: "bob"))
        precondition(requests.isEmpty)
        _ = await check("changed", switchAt: 1)
        precondition(requests.count == 1)
        _ = await check("changed", switchAt: 2)
        _ = await check("expired", first: #"{"id":"other","version":1}"#)
        precondition(requests.count == 1)
        _ = await check("expired", first: #"{"id":"instance","version":2}"#)
        _ = await check("expired", second: #"{"id":"bob"}"#)
        for status in [401, 403] { _ = await check("expired", code: status) }
        for status in [301, 307, 404, 429, 500, 503] { _ = await check("offline", code: status) }
        _ = await check("offline", first: "<html>")
        _ = await check("offline", second: "{}")
        let timeout = await SessionVerifier.verify(login, caller: owner, isCurrent: { true }, load: { _ in
            throw URLError(.timedOut)
        })
        precondition(timeout.response["status"] as? String == "offline")
    }
}
