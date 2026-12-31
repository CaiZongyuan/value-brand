import Foundation
import SQLite3

final class DraftDatabase {
    struct Key {
        let owner: SessionOwner
        let roomId: String
    }

    struct Draft: Equatable {
        let revision: Int
        let value: String?
    }

    enum Failure: Error { case unavailable, invalid, conflict }
    private let db: OpaquePointer

    init(file: URL) throws {
        var handle: OpaquePointer?
        let result = sqlite3_open_v2(file.path, &handle, SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE, nil)
        guard result == SQLITE_OK, let handle else {
            sqlite3_close(handle)
            throw Failure.unavailable
        }
        sqlite3_busy_timeout(handle, 500)
        let schema = """
            BEGIN;
            CREATE TABLE IF NOT EXISTS drafts (
                server TEXT NOT NULL, instance TEXT NOT NULL, user TEXT NOT NULL, room TEXT NOT NULL,
                revision INTEGER NOT NULL, value TEXT,
                PRIMARY KEY (server, instance, user, room)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS sync_cursors (
                server TEXT NOT NULL, instance TEXT NOT NULL, user TEXT NOT NULL,
                cursor INTEGER NOT NULL CHECK (cursor BETWEEN 0 AND 9007199254740991),
                PRIMARY KEY (server, instance, user)
            ) WITHOUT ROWID;
            COMMIT;
            """
        guard sqlite3_exec(handle, schema, nil, nil, nil) == SQLITE_OK else {
            sqlite3_close(handle)
            throw Failure.unavailable
        }
        db = handle
    }

    deinit { sqlite3_close(db) }

    private func bind(_ text: String, at index: Int32, in statement: OpaquePointer) throws {
        guard let length = Int32(exactly: text.utf8.count) else { throw Failure.invalid }
        let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        guard sqlite3_bind_text(statement, index, text, length, copy) == SQLITE_OK else { throw Failure.unavailable }
    }

    private func query<T>(_ sql: String, owner: SessionOwner, roomId: String? = nil,
                          perform: (OpaquePointer) throws -> T) throws -> T {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw Failure.unavailable
        }
        defer { sqlite3_finalize(statement) }
        try bind(owner.server, at: 1, in: statement)
        try bind(owner.serverId, at: 2, in: statement)
        try bind(owner.userId, at: 3, in: statement)
        if let roomId {
            guard !roomId.isEmpty else { throw Failure.invalid }
            try bind(roomId, at: 4, in: statement)
        }
        return try perform(statement)
    }

    func cursor(for owner: SessionOwner) throws -> Int {
        let sql = "SELECT cursor FROM sync_cursors WHERE server=?1 AND instance=?2 AND user=?3"
        return try query(sql, owner: owner) { statement in
            switch sqlite3_step(statement) {
            case SQLITE_DONE: return 0
            case SQLITE_ROW: return Int(sqlite3_column_int64(statement, 0))
            default: throw Failure.unavailable
            }
        }
    }

    func commitSync(for owner: SessionOwner, expected: Int, cursor: Int) throws -> Bool {
        guard SyncCursor.range.contains(expected), SyncCursor.range.contains(cursor),
              cursor == 0 || cursor >= expected else { return false }
        // A reset cursor and a brand-new account both accept an expected value of zero.
        let sql = expected == 0 ? """
            INSERT INTO sync_cursors (server, instance, user, cursor) VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT (server, instance, user) DO UPDATE SET cursor=excluded.cursor WHERE cursor=0
            """ : """
            UPDATE sync_cursors SET cursor=?4 WHERE server=?1 AND instance=?2 AND user=?3 AND cursor=?5
            """
        return try query(sql, owner: owner) { statement in
            guard sqlite3_bind_int64(statement, 4, Int64(cursor)) == SQLITE_OK,
                  expected == 0 || sqlite3_bind_int64(statement, 5, Int64(expected)) == SQLITE_OK,
                  sqlite3_step(statement) == SQLITE_DONE else { throw Failure.unavailable }
            return sqlite3_changes(db) == 1
        }
    }

    func open(_ key: Key) throws -> Draft {
        let sql = "SELECT revision, value FROM drafts WHERE server=?1 AND instance=?2 AND user=?3 AND room=?4"
        return try query(sql, owner: key.owner, roomId: key.roomId) { statement in
            let result = sqlite3_step(statement)
            if result == SQLITE_DONE { return Draft(revision: 0, value: nil) }
            guard result == SQLITE_ROW else { throw Failure.unavailable }
            let revision = Int(sqlite3_column_int64(statement, 0))
            if sqlite3_column_type(statement, 1) == SQLITE_NULL { return Draft(revision: revision, value: nil) }
            guard let text = sqlite3_column_text(statement, 1) else { throw Failure.unavailable }
            let bytes = UnsafeBufferPointer(start: text, count: Int(sqlite3_column_bytes(statement, 1)))
            guard let value = String(bytes: bytes, encoding: .utf8) else { throw Failure.invalid }
            return Draft(revision: revision, value: value)
        }
    }

    func save(_ key: Key, revision: Int, value: String?) throws -> Int {
        guard (0..<9_007_199_254_740_991).contains(revision) else { throw Failure.invalid }
        // Absence means revision zero. A cleared draft keeps its revision to reject late writes.
        let sql = revision == 0 ? """
            INSERT INTO drafts (server, instance, user, room, revision, value)
            VALUES (?1, ?2, ?3, ?4, 1, ?5) ON CONFLICT DO NOTHING
            """ : """
            UPDATE drafts SET revision=revision+1, value=?5
            WHERE server=?1 AND instance=?2 AND user=?3 AND room=?4 AND revision=?6
            """
        return try query(sql, owner: key.owner, roomId: key.roomId) { statement in
            if let value { try bind(value, at: 5, in: statement) }
            if revision > 0 && sqlite3_bind_int64(statement, 6, Int64(revision)) != SQLITE_OK {
                throw Failure.unavailable
            }
            guard sqlite3_step(statement) == SQLITE_DONE else { throw Failure.unavailable }
            guard sqlite3_changes(db) == 1 else { throw Failure.conflict }
            return revision + 1
        }
    }
}
