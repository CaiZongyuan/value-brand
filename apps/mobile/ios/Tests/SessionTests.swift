import Foundation
import SQLite3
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
        try cursorMigration()
        await verify()
        await syncPage()
        print("Session verification, sync and SQLite tests passed")
    }

    static func cursorMigration() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("drafts.sqlite")
        var legacy: OpaquePointer?
        precondition(sqlite3_open(file.path, &legacy) == SQLITE_OK)
        let schema = """
            CREATE TABLE drafts (
                server TEXT NOT NULL, instance TEXT NOT NULL, user TEXT NOT NULL, room TEXT NOT NULL,
                revision INTEGER NOT NULL, value TEXT, PRIMARY KEY (server, instance, user, room)
            ) WITHOUT ROWID;
            INSERT INTO drafts VALUES ('https://fioly.test:8443', 'instance', 'alice', 'main', 7, '{"text":"晚安"}');
            """
        precondition(sqlite3_exec(legacy, schema, nil, nil, nil) == SQLITE_OK)
        precondition(sqlite3_close(legacy) == SQLITE_OK)
        let first = try DraftDatabase(file: file)
        let other = try DraftDatabase(file: file)
        let empty = try first.cursor(for: owner)
        precondition(empty == 0)
        let committed = try first.commitSync(for: owner, expected: 0, cursor: 18)
        let conflict = try other.commitSync(for: owner, expected: 0, cursor: 99)
        let stale = try other.commitSync(for: owner, expected: 13, cursor: 25)
        precondition(committed && !conflict && !stale)
        let reopened = try DraftDatabase(file: file).cursor(for: owner)
        precondition(reopened == 18)
        for different in [SessionOwner(server: "https://example.test", serverId: "instance", userId: "alice"),
                          SessionOwner(server: owner.server, serverId: "elsewhere", userId: "alice"),
                          SessionOwner(server: owner.server, serverId: "instance", userId: "bob")] {
            let isolated = try first.cursor(for: different)
            precondition(isolated == 0)
        }
        let advance = try other.commitSync(for: owner, expected: 18, cursor: 9_007_199_254_740_991)
        let reset = try first.commitSync(for: owner, expected: 9_007_199_254_740_991, cursor: 0)
        let resumed = try other.commitSync(for: owner, expected: 0, cursor: 1)
        let invalid = try first.commitSync(for: owner, expected: 1, cursor: 9_007_199_254_740_992)
        precondition(advance && reset && resumed && !invalid)
        let draft = try other.open(.init(owner: owner, roomId: "main"))
        precondition(draft == .init(revision: 7, value: #"{"text":"晚安"}"#))
    }

    static func syncPage() async {
        for invalid: Any in [true, -1, 1.5, "100", NSNull(), 9_007_199_254_740_992] as [Any] {
            precondition(SyncCursor.parse(invalid) == nil)
        }
        precondition(SyncCursor.parse(0) == 0)
        precondition(SyncCursor.parse(9_007_199_254_740_991) == 9_007_199_254_740_991)
        let body = #"{"changes":[{"seq":19,"kind":"conversation","key":"room","extra":1}],"cursor":19,"more":true,"token":"omit"}"#
        var requests: [URLRequest] = []
        func check(_ expected: Int, status: Int = 200, json: String? = nil, after: Int = 17,
                   caller: SessionOwner = owner, switchAfter: Bool = false) async -> [String: Any] {
            requests.removeAll()
            let result = await SessionVerifier.syncPage(login, caller: caller, after: after, isCurrent: {
                !switchAfter || requests.isEmpty
            }, load: { request in
                requests.append(request)
                return (Data((json ?? body).utf8), HTTPURLResponse(url: request.url!, statusCode: status,
                                                                  httpVersion: nil, headerFields: nil)!)
            })
            precondition(result["status"] as? Int == expected)
            precondition(result.count == (expected == 200 ? 2 : 1))
            return result
        }
        let result = await check(200)
        let page = result["page"] as! [String: Any]
        let changes = page["changes"] as! [[String: Any]]
        precondition(page.count == 3 && page["cursor"] as? Int == 19 && page["more"] as? Bool == true)
        precondition(changes.count == 1 && changes[0].count == 3 && changes[0]["seq"] as? Int == 19)
        let request = requests[0]
        precondition(request.httpMethod == "GET" && request.url?.absoluteString == owner.server + "/api/sync?after=17&compact=1")
        precondition(!request.httpShouldHandleCookies && request.cachePolicy == .reloadIgnoringLocalCacheData)
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + login.token)
        precondition(request.value(forHTTPHeaderField: "X-Expected-User") == owner.userId)
        _ = await check(200, json: #"{"changes":[],"cursor":17,"more":false}"#)
        _ = await check(503, json: #"{"changes":[],"cursor":17,"more":true}"#)
        _ = await check(503, json: #"{"changes":[],"cursor":9007199254740992,"more":false}"#)
        _ = await check(503, json: #"{"changes":[{"seq":20,"kind":"x","key":"y"}],"cursor":19,"more":false}"#)
        _ = await check(503, json: "not JSON")
        for code in [401, 403, 409] { _ = await check(code, status: code) }
        for code in [302, 404, 500, 503] { _ = await check(503, status: code) }
        _ = await check(503, switchAfter: true)
        _ = await check(503, status: 401, switchAfter: true)
        _ = await check(503, after: -1)
        precondition(requests.isEmpty)
        _ = await check(503, caller: .init(server: "https://other.test", serverId: owner.serverId, userId: owner.userId))
        precondition(requests.isEmpty)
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
