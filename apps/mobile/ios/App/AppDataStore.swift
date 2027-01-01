import CryptoKit
import Foundation
import SQLite3

final class AppDataStore {
    static let personalPartition = "personal"
    static let maxKeyChars = 512
    static let maxBundleBytes = 2 * 1024 * 1024
    static let maxRecordBytes = 2 * 1024 * 1024
    static let maxFileBytes = 8 * 1024 * 1024
    static let maxInstallationFileBytes: Int64 = 64 * 1024 * 1024
    static let fileStreamChunkBytes = 64 * 1024
    static let maxFilePathChars = 512
    static let maxFilePathDepth = 16
    static let maxBatchOps = 256
    static let maxSafeRevision: Int64 = 9_007_199_254_740_991

    enum Failure: Error, Equatable {
        case invalidArgument(String)
        case partitionStashed(String)
        case notFound(String)
        case conflict(String)
        case immutableReleaseConflict(String)
        case corruptRelease(String)
        case corruptFile(String)
        case quotaExceeded(String)
        case tooLarge(String)
        case unavailable(String)

        var code: String {
            switch self {
            case .invalidArgument: return "INVALID_ARGUMENT"
            case .partitionStashed: return "PARTITION_STASHED"
            case .notFound: return "NOT_FOUND"
            case .conflict: return "CONFLICT"
            case .immutableReleaseConflict: return "IMMUTABLE_RELEASE_CONFLICT"
            case .corruptRelease: return "CORRUPT_RELEASE"
            case .corruptFile: return "CORRUPT_FILE"
            case .quotaExceeded: return "QUOTA_EXCEEDED"
            case .tooLarge: return "TOO_LARGE"
            case .unavailable: return "UNAVAILABLE"
            }
        }

        var message: String {
            switch self {
            case let .invalidArgument(m), let .partitionStashed(m), let .notFound(m),
                 let .conflict(m), let .immutableReleaseConflict(m), let .corruptRelease(m),
                 let .corruptFile(m), let .quotaExceeded(m), let .tooLarge(m), let .unavailable(m):
                return m
            }
        }
    }

    private enum SqlValue {
        case null
        case int64(Int64)
        case text(String)
    }

    private let db: OpaquePointer
    private let filesDirectory: URL
    private let maxFileBytesLimit: Int
    private let maxInstallationFileBytesLimit: Int64
    private let now: () -> Int64
    private var inTransaction = false

    private static let mimeByExtension: [String: String] = [
        "txt": "text/plain; charset=utf-8",
        "md": "text/markdown; charset=utf-8",
        "csv": "text/csv; charset=utf-8",
        "json": "application/json; charset=utf-8",
        "html": "text/html; charset=utf-8",
        "css": "text/css; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "svg": "image/svg+xml",
        "pdf": "application/pdf",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "parquet": "application/vnd.apache.parquet",
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "webp": "image/webp",
        "wav": "audio/wav",
        "mp3": "audio/mpeg",
        "webm": "audio/webm",
        "m4a": "audio/mp4",
    ]

    private static let schemaSQL = """
        CREATE TABLE IF NOT EXISTS app_partitions (
            partition_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('personal', 'account')),
            state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'stashed')),
            sync_cursor INTEGER NOT NULL DEFAULT 0 CHECK (sync_cursor >= 0),
            stashed_at INTEGER,
            revoked_reason TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_releases (
            release_id TEXT PRIMARY KEY,
            app_id TEXT NOT NULL,
            version INTEGER NOT NULL CHECK (version >= 1),
            html TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            lock_json TEXT NOT NULL DEFAULT '{}',
            manifest_json TEXT NOT NULL DEFAULT '{}',
            byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_app_releases_app ON app_releases (app_id, version);

        CREATE TABLE IF NOT EXISTS app_installations (
            partition_key TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            app_id TEXT NOT NULL,
            title TEXT NOT NULL,
            release_id TEXT,
            generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
            permissions_json TEXT NOT NULL DEFAULT '{}',
            pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (partition_key, installation_id),
            FOREIGN KEY (partition_key) REFERENCES app_partitions(partition_key) ON DELETE CASCADE,
            FOREIGN KEY (release_id) REFERENCES app_releases(release_id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_app_installations_app ON app_installations (partition_key, app_id);

        CREATE TABLE IF NOT EXISTS app_records (
            partition_key TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_key TEXT NOT NULL,
            value_json TEXT,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (partition_key, installation_id, collection, record_key),
            FOREIGN KEY (partition_key, installation_id) REFERENCES app_installations(partition_key, installation_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_app_records_collection
            ON app_records (partition_key, installation_id, collection, deleted);

        CREATE TABLE IF NOT EXISTS app_changes (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            partition_key TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_key TEXT NOT NULL,
            op TEXT NOT NULL CHECK (op IN ('put', 'delete')),
            revision INTEGER NOT NULL,
            value_json TEXT,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (partition_key) REFERENCES app_partitions(partition_key) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_app_changes_partition_seq
            ON app_changes (partition_key, seq);

        CREATE TABLE IF NOT EXISTS app_outbox (
            outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
            partition_key TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            client_op_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_key TEXT NOT NULL,
            op TEXT NOT NULL CHECK (op IN ('put', 'delete')),
            base_revision INTEGER NOT NULL CHECK (base_revision >= 0),
            payload_json TEXT,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'inflight', 'failed')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (partition_key, client_op_id),
            FOREIGN KEY (partition_key) REFERENCES app_partitions(partition_key) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_app_outbox_partition_status
            ON app_outbox (partition_key, status, outbox_id);

        CREATE TABLE IF NOT EXISTS app_files (
            partition_key TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            path TEXT NOT NULL,
            mime TEXT NOT NULL DEFAULT 'application/octet-stream',
            size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
            sha256 TEXT NOT NULL,
            content_path TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (partition_key, installation_id, path),
            FOREIGN KEY (partition_key, installation_id) REFERENCES app_installations(partition_key, installation_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_app_files_installation
            ON app_files (partition_key, installation_id, path);
        """

    init(
        file: URL,
        filesDirectory: URL? = nil,
        maxFileBytes: Int = AppDataStore.maxFileBytes,
        maxInstallationFileBytes: Int64 = AppDataStore.maxInstallationFileBytes,
        now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) }
    ) throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(file.path, &handle, flags, nil) == SQLITE_OK, let handle else {
            sqlite3_close(handle)
            throw Failure.unavailable("Unable to open fioly-apps.db")
        }
        sqlite3_busy_timeout(handle, 5000)
        let setup = """
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            \(Self.schemaSQL)
            """
        guard sqlite3_exec(handle, setup, nil, nil, nil) == SQLITE_OK else {
            let reason = sqlite3_errmsg(handle).map { String(cString: $0) } ?? "Schema error"
            sqlite3_close(handle)
            throw Failure.unavailable(reason)
        }
        let resolvedFilesDir = (filesDirectory ?? file.deletingLastPathComponent().appendingPathComponent("app-files", isDirectory: true)).standardizedFileURL
        try FileManager.default.createDirectory(at: resolvedFilesDir, withIntermediateDirectories: true)
        #if os(iOS)
        _ = try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: resolvedFilesDir.path)
        var backupFlags = URLResourceValues()
        backupFlags.isExcludedFromBackup = true
        var mutableDir = resolvedFilesDir
        _ = try? mutableDir.setResourceValues(backupFlags)
        #endif
        self.db = handle
        self.filesDirectory = resolvedFilesDir
        self.maxFileBytesLimit = max(1, maxFileBytes)
        self.maxInstallationFileBytesLimit = max(1, maxInstallationFileBytes)
        self.now = now
    }

    deinit { sqlite3_close(db) }

    static func sha256Hex(_ text: String) -> String {
        let digest = SHA256.hash(data: Data(text.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    static func accountPartitionKey(server: String, serverId: String, userId: String) throws -> String {
        let s = try requireId(server, field: "server")
        let id = try requireId(serverId, field: "serverId")
        let u = try requireId(userId, field: "userId")
        return "instance:\(s)|\(id)|\(u)"
    }

    private static func requireId(_ value: Any?, field: String, maxChars: Int = maxKeyChars) throws -> String {
        guard let raw = value as? String else { throw Failure.invalidArgument("Invalid \(field)") }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed == raw, trimmed.count <= maxChars, !trimmed.contains("\0") else {
            throw Failure.invalidArgument("Invalid \(field)")
        }
        return trimmed
    }

    private static func hasForbiddenPathScalars(_ text: String) -> Bool {
        let forbidden: Set<Unicode.Scalar> = ["\\", ":", "*", "?", "\"", "<", ">", "|", "%", "#"]
        for scalar in text.unicodeScalars {
            if scalar.value == 0 || forbidden.contains(scalar) { return true }
            let cat = scalar.properties.generalCategory
            if cat == .control || cat == .format { return true }
        }
        return false
    }

    private static func isWindowsReservedSegment(_ segment: String) -> Bool {
        let lower = segment.lowercased()
        let stem = lower.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? lower
        switch stem {
        case "con", "prn", "aux", "nul",
             "com0", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
             "lpt0", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9":
            return true
        default:
            return false
        }
    }

    static func requireRelativeFilePath(_ value: Any?, field: String = "path") throws -> String {
        guard let raw = value as? String, !raw.isEmpty, raw.count <= maxFilePathChars, !hasForbiddenPathScalars(raw) else {
            throw Failure.invalidArgument("Invalid \(field)")
        }
        let normalized = raw.precomposedStringWithCompatibilityMapping
        guard !normalized.isEmpty, normalized.count <= maxFilePathChars,
              !normalized.hasPrefix("/"), !normalized.hasSuffix("/"),
              !hasForbiddenPathScalars(normalized) else {
            throw Failure.invalidArgument("Invalid \(field)")
        }
        let rawParts = raw.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let normParts = normalized.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard rawParts.count == normParts.count, !rawParts.isEmpty, rawParts.count <= maxFilePathDepth else {
            throw Failure.invalidArgument("Invalid \(field)")
        }
        for (rawSeg, normSeg) in zip(rawParts, normParts) {
            guard !rawSeg.isEmpty, !normSeg.isEmpty,
                  rawSeg == rawSeg.trimmingCharacters(in: .whitespacesAndNewlines),
                  normSeg == normSeg.trimmingCharacters(in: .whitespacesAndNewlines),
                  normSeg != ".", normSeg != "..",
                  !normSeg.hasPrefix("."), !normSeg.hasSuffix("."),
                  !isWindowsReservedSegment(normSeg),
                  !normSeg.lowercased().hasSuffix(".asar") else {
                throw Failure.invalidArgument("Invalid \(field)")
            }
        }
        return raw
    }

    private static func inferMime(forPath path: String, fallback: String = "application/octet-stream") -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        guard !ext.isEmpty else { return fallback }
        return mimeByExtension[ext] ?? fallback
    }

    private static func resolveMime(_ raw: Any?, path: String, fallback: String) throws -> String {
        guard let raw, !(raw is NSNull) else { return inferMime(forPath: path, fallback: fallback) }
        guard let str = raw as? String else { throw Failure.invalidArgument("Invalid mime") }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return inferMime(forPath: path, fallback: fallback) }
        guard trimmed.count <= 255, !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else {
            throw Failure.invalidArgument("Invalid mime")
        }
        return trimmed
    }

    private static func isValidOpaqueBlobName(_ name: String) -> Bool {
        guard name.hasSuffix(".blob"), name.count == 41 else { return false }
        let uuidPart = String(name.dropLast(5))
        return UUID(uuidString: uuidPart) != nil
    }

    private static func partitionKind(_ key: String) -> String {
        key == personalPartition ? "personal" : "account"
    }

    private static func validateJsonPayload(_ raw: Any?, field: String, maxBytes: Int = maxRecordBytes) throws -> String {
        let encoded: String
        if let str = raw as? String {
            guard let data = str.data(using: .utf8),
                  (try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) != nil else {
                throw Failure.invalidArgument("\(field) must be valid JSON")
            }
            encoded = str
        } else if raw == nil || raw is NSNull {
            encoded = "null"
        } else if JSONSerialization.isValidJSONObject(raw as Any) {
            let data = try JSONSerialization.data(withJSONObject: raw as Any, options: [])
            guard let str = String(data: data, encoding: .utf8) else {
                throw Failure.invalidArgument("\(field) must be UTF-8 JSON")
            }
            encoded = str
        } else if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                encoded = num.boolValue ? "true" : "false"
            } else {
                guard num.doubleValue.isFinite else {
                    throw Failure.invalidArgument("\(field) must be finite JSON number")
                }
                encoded = num.stringValue
            }
        } else {
            throw Failure.invalidArgument("\(field) must be JSON-serializable")
        }
        guard encoded.utf8.count <= maxBytes else {
            throw Failure.tooLarge("\(field) exceeds \(maxBytes) bytes")
        }
        return encoded
    }

    private static func parseInt64(_ raw: Any?, field: String, min: Int64, max: Int64 = maxSafeRevision) throws -> Int64 {
        guard let num = raw as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            throw Failure.invalidArgument("Invalid \(field)")
        }
        let value = num.int64Value
        guard value >= min, value <= max, Double(value) == num.doubleValue else {
            throw Failure.invalidArgument("Invalid \(field)")
        }
        return value
    }

    private static func parseOptionalRevision(_ raw: Any?) throws -> Int64? {
        guard let raw, !(raw is NSNull) else { return nil }
        return try parseInt64(raw, field: "expectedRevision", min: 0, max: maxSafeRevision - 1)
    }

    private func exec(_ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
            let reason = sqlite3_errmsg(db).map { String(cString: $0) } ?? "SQLite error"
            throw Failure.unavailable(reason)
        }
    }

    private func bind(_ args: [SqlValue], in statement: OpaquePointer) throws {
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (offset, value) in args.enumerated() {
            let index = Int32(offset + 1)
            let code: Int32
            switch value {
            case .null:
                code = sqlite3_bind_null(statement, index)
            case let .int64(v):
                code = sqlite3_bind_int64(statement, index, v)
            case let .text(s):
                guard let len = Int32(exactly: s.utf8.count) else { throw Failure.tooLarge("Text too large") }
                code = sqlite3_bind_text(statement, index, s, len, transient)
            }
            guard code == SQLITE_OK else { throw Failure.unavailable("Failed to bind SQLite parameter") }
        }
    }

    private func columnText(_ statement: OpaquePointer, _ index: Int32) -> String? {
        if sqlite3_column_type(statement, index) == SQLITE_NULL { return nil }
        guard let ptr = sqlite3_column_text(statement, index) else { return nil }
        let bytes = UnsafeBufferPointer(start: ptr, count: Int(sqlite3_column_bytes(statement, index)))
        return String(bytes: bytes, encoding: .utf8)
    }

    private func columnInt64(_ statement: OpaquePointer, _ index: Int32) -> Int64? {
        if sqlite3_column_type(statement, index) == SQLITE_NULL { return nil }
        return sqlite3_column_int64(statement, index)
    }

    private func query<T>(_ sql: String, args: [SqlValue] = [], map: (OpaquePointer) throws -> T) throws -> [T] {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw Failure.unavailable("Failed to prepare SQLite query")
        }
        defer { sqlite3_finalize(statement) }
        try bind(args, in: statement)
        var results: [T] = []
        while true {
            let step = sqlite3_step(statement)
            if step == SQLITE_ROW {
                results.append(try map(statement))
            } else if step == SQLITE_DONE {
                return results
            } else {
                throw Failure.unavailable("SQLite query failed")
            }
        }
    }

    @discardableResult
    private func executeUpdate(_ sql: String, args: [SqlValue] = []) throws -> Int {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw Failure.unavailable("Failed to prepare SQLite statement")
        }
        defer { sqlite3_finalize(statement) }
        try bind(args, in: statement)
        guard sqlite3_step(statement) == SQLITE_DONE else {
            throw Failure.unavailable("SQLite statement execution failed")
        }
        return Int(sqlite3_changes(db))
    }

    private func executeInsert(_ sql: String, args: [SqlValue] = []) throws -> Int64 {
        _ = try executeUpdate(sql, args: args)
        return sqlite3_last_insert_rowid(db)
    }

    private func inImmediateTransaction<T>(_ body: () throws -> T) throws -> T {
        if inTransaction { return try body() }
        try exec("BEGIN IMMEDIATE")
        inTransaction = true
        do {
            let value = try body()
            try exec("COMMIT")
            inTransaction = false
            return value
        } catch {
            _ = try? exec("ROLLBACK")
            inTransaction = false
            throw error
        }
    }

    func getPragmas() throws -> [String: Any] {
        let journal = try query("PRAGMA journal_mode") { self.columnText($0, 0)?.lowercased() ?? "" }.first ?? ""
        let sync = try query("PRAGMA synchronous") { self.columnInt64($0, 0) ?? 0 }.first ?? 0
        let fk = try query("PRAGMA foreign_keys") { self.columnInt64($0, 0) ?? 0 }.first ?? 0
        let busy = try query("PRAGMA busy_timeout") { self.columnInt64($0, 0) ?? 0 }.first ?? 0
        return [
            "journalMode": journal,
            "synchronous": Int(sync),
            "foreignKeys": Int(fk),
            "busyTimeout": Int(busy),
        ]
    }

    private func formatPartition(_ stmt: OpaquePointer) -> [String: Any] {
        [
            "partitionKey": columnText(stmt, 0) ?? "",
            "kind": columnText(stmt, 1) ?? "",
            "state": columnText(stmt, 2) ?? "",
            "syncCursor": Int(columnInt64(stmt, 3) ?? 0),
            "stashedAt": columnInt64(stmt, 4).map { Int($0) } ?? NSNull(),
            "revokedReason": columnText(stmt, 5) ?? NSNull(),
            "createdAt": Int(columnInt64(stmt, 6) ?? 0),
            "updatedAt": Int(columnInt64(stmt, 7) ?? 0),
        ]
    }

    @discardableResult
    private func assertNotStashed(_ partitionKey: String) throws -> Bool {
        let rows = try query(
            "SELECT state, revoked_reason FROM app_partitions WHERE partition_key = ?1",
            args: [.text(partitionKey)]
        ) { stmt -> (String, String?) in
            (self.columnText(stmt, 0) ?? "", self.columnText(stmt, 1))
        }
        guard let first = rows.first else { return false }
        if first.0 == "stashed" {
            throw Failure.partitionStashed("Partition \(partitionKey) is stashed (\(first.1 ?? "revoked"))")
        }
        return true
    }

    private func ensureActivePartition(_ partitionKey: String, timestamp: Int64) throws {
        if try assertNotStashed(partitionKey) { return }
        _ = try executeInsert(
            """
            INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, created_at, updated_at)
            VALUES (?1, ?2, 'active', 0, ?3, ?4)
            """,
            args: [.text(partitionKey), .text(Self.partitionKind(partitionKey)), .int64(timestamp), .int64(timestamp)]
        )
    }

    private func assertInstallationExists(_ partitionKey: String, _ installationId: String) throws {
        let rows = try query(
            "SELECT installation_id FROM app_installations WHERE partition_key = ?1 AND installation_id = ?2",
            args: [.text(partitionKey), .text(installationId)]
        ) { self.columnText($0, 0) ?? "" }
        guard !rows.isEmpty else {
            throw Failure.notFound("Installation \(installationId) not found in partition")
        }
    }

    func getPartition(_ partitionKey: String) throws -> [String: Any]? {
        let key = try Self.requireId(partitionKey, field: "partitionKey")
        return try query(
            """
            SELECT partition_key, kind, state, sync_cursor, stashed_at, revoked_reason, created_at, updated_at
            FROM app_partitions WHERE partition_key = ?1
            """,
            args: [.text(key)],
            map: formatPartition
        ).first
    }

    // C12: 401 revoked — lock partition while preserving all local installations, records, changes and outbox.
    func stashRevoked(_ partitionKey: String, reason: String = "401_revoked") throws -> [String: Any] {
        let key = try Self.requireId(partitionKey, field: "partitionKey")
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let reasonText = String((trimmed.isEmpty ? "401_revoked" : trimmed).prefix(256))
        return try inImmediateTransaction {
            let ts = now()
            let existing = try query(
                "SELECT partition_key FROM app_partitions WHERE partition_key = ?1",
                args: [.text(key)]
            ) { self.columnText($0, 0) ?? "" }
            if existing.isEmpty {
                _ = try executeInsert(
                    """
                    INSERT INTO app_partitions
                    (partition_key, kind, state, sync_cursor, stashed_at, revoked_reason, created_at, updated_at)
                    VALUES (?1, ?2, 'stashed', 0, ?3, ?4, ?5, ?6)
                    """,
                    args: [.text(key), .text(Self.partitionKind(key)), .int64(ts), .text(reasonText), .int64(ts), .int64(ts)]
                )
            } else {
                _ = try executeUpdate(
                    """
                    UPDATE app_partitions
                    SET state = 'stashed', stashed_at = ?1, revoked_reason = ?2, updated_at = ?3
                    WHERE partition_key = ?4
                    """,
                    args: [.int64(ts), .text(reasonText), .int64(ts), .text(key)]
                )
            }
            let installations = try query(
                "SELECT COUNT(*) FROM app_installations WHERE partition_key = ?1",
                args: [.text(key)]
            ) { Int(self.columnInt64($0, 0) ?? 0) }.first ?? 0
            let records = try query(
                "SELECT COUNT(*) FROM app_records WHERE partition_key = ?1",
                args: [.text(key)]
            ) { Int(self.columnInt64($0, 0) ?? 0) }.first ?? 0
            let outbox = try query(
                "SELECT COUNT(*) FROM app_outbox WHERE partition_key = ?1",
                args: [.text(key)]
            ) { Int(self.columnInt64($0, 0) ?? 0) }.first ?? 0
            let partition = try getPartition(key)!
            return [
                "partition": partition,
                "preserved": [
                    "installations": installations,
                    "records": records,
                    "outbox": outbox,
                ],
            ]
        }
    }

    func restorePartition(_ partitionKey: String) throws -> [String: Any] {
        let key = try Self.requireId(partitionKey, field: "partitionKey")
        return try inImmediateTransaction {
            let ts = now()
            let existing = try query(
                "SELECT partition_key FROM app_partitions WHERE partition_key = ?1",
                args: [.text(key)]
            ) { self.columnText($0, 0) ?? "" }
            if existing.isEmpty {
                _ = try executeInsert(
                    """
                    INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, created_at, updated_at)
                    VALUES (?1, ?2, 'active', 0, ?3, ?4)
                    """,
                    args: [.text(key), .text(Self.partitionKind(key)), .int64(ts), .int64(ts)]
                )
            } else {
                _ = try executeUpdate(
                    """
                    UPDATE app_partitions
                    SET state = 'active', stashed_at = NULL, revoked_reason = NULL, updated_at = ?1
                    WHERE partition_key = ?2
                    """,
                    args: [.int64(ts), .text(key)]
                )
            }
            return try getPartition(key)!
        }
    }

    // C12: 401 deleted — permanently purge all local data for the deleted account partition.
    func wipeDeleted(_ partitionKey: String) throws -> [String: Any] {
        let key = try Self.requireId(partitionKey, field: "partitionKey")
        var blobPaths: [String] = []
        let result: [String: Any] = try inImmediateTransaction {
            blobPaths = try query(
                "SELECT content_path FROM app_files WHERE partition_key = ?1",
                args: [.text(key)]
            ) { self.columnText($0, 0) ?? "" }
            let deletedFiles = try executeUpdate("DELETE FROM app_files WHERE partition_key = ?1", args: [.text(key)])
            let deletedOutbox = try executeUpdate("DELETE FROM app_outbox WHERE partition_key = ?1", args: [.text(key)])
            let deletedChanges = try executeUpdate("DELETE FROM app_changes WHERE partition_key = ?1", args: [.text(key)])
            let deletedRecords = try executeUpdate("DELETE FROM app_records WHERE partition_key = ?1", args: [.text(key)])
            let deletedInstallations = try executeUpdate("DELETE FROM app_installations WHERE partition_key = ?1", args: [.text(key)])
            let deletedPartition = try executeUpdate("DELETE FROM app_partitions WHERE partition_key = ?1", args: [.text(key)])
            let prunedReleases = try executeUpdate(
                """
                DELETE FROM app_releases
                WHERE release_id NOT IN (
                    SELECT DISTINCT release_id FROM app_installations WHERE release_id IS NOT NULL
                )
                """
            )
            return [
                "wiped": true,
                "partitionKey": key,
                "deletedPartition": deletedPartition,
                "deletedInstallations": deletedInstallations,
                "deletedRecords": deletedRecords,
                "deletedFiles": deletedFiles,
                "deletedChanges": deletedChanges,
                "deletedOutbox": deletedOutbox,
                "prunedReleases": prunedReleases,
            ]
        }
        deleteOpaqueBlobs(blobPaths)
        return result
    }

    func clearPartition(_ partitionKey: String) throws -> [String: Any] {
        try wipeDeleted(partitionKey)
    }

    func putRelease(_ request: [String: Any]) throws -> [String: Any] {
        let releaseId = try Self.requireId(request["releaseId"], field: "releaseId")
        let appId = try Self.requireId(request["appId"], field: "appId")
        let version = try Self.parseInt64(request["version"], field: "version", min: 1)
        guard let html = request["html"] as? String, !html.isEmpty else {
            throw Failure.invalidArgument("html must be a non-empty string")
        }
        let byteSize = html.utf8.count
        guard byteSize <= Self.maxBundleBytes else {
            throw Failure.tooLarge("Release HTML exceeds \(Self.maxBundleBytes) bytes")
        }
        let digest = Self.sha256Hex(html)
        if let expectedSha = request["sha256"], !(expectedSha is NSNull) {
            guard let s = expectedSha as? String, s.lowercased() == digest else {
                throw Failure.invalidArgument("Release sha256 mismatch")
            }
        }
        let lockJson = request["lockJson"] != nil && !(request["lockJson"] is NSNull)
            ? try Self.validateJsonPayload(request["lockJson"], field: "lockJson", maxBytes: 256 * 1024)
            : "{}"
        let manifestJson = request["manifestJson"] != nil && !(request["manifestJson"] is NSNull)
            ? try Self.validateJsonPayload(request["manifestJson"], field: "manifestJson", maxBytes: 256 * 1024)
            : "{}"

        return try inImmediateTransaction {
            let existing = try query(
                """
                SELECT release_id, app_id, version, sha256, lock_json, manifest_json, byte_size, created_at
                FROM app_releases WHERE release_id = ?1
                """,
                args: [.text(releaseId)]
            ) { stmt -> [String: Any] in
                [
                    "releaseId": self.columnText(stmt, 0) ?? "",
                    "appId": self.columnText(stmt, 1) ?? "",
                    "version": Int(self.columnInt64(stmt, 2) ?? 0),
                    "sha256": self.columnText(stmt, 3) ?? "",
                    "lockJson": self.columnText(stmt, 4) ?? "{}",
                    "manifestJson": self.columnText(stmt, 5) ?? "{}",
                    "byteSize": Int(self.columnInt64(stmt, 6) ?? 0),
                    "createdAt": Int(self.columnInt64(stmt, 7) ?? 0),
                ]
            }.first
            if var found = existing {
                guard (found["sha256"] as? String) == digest else {
                    throw Failure.immutableReleaseConflict("Immutable release \(releaseId) already exists with different content")
                }
                found["created"] = false
                return found
            }
            let ts = now()
            _ = try executeInsert(
                """
                INSERT INTO app_releases
                (release_id, app_id, version, html, sha256, lock_json, manifest_json, byte_size, created_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                """,
                args: [
                    .text(releaseId), .text(appId), .int64(version), .text(html),
                    .text(digest), .text(lockJson), .text(manifestJson), .int64(Int64(byteSize)), .int64(ts),
                ]
            )
            return [
                "created": true,
                "releaseId": releaseId,
                "appId": appId,
                "version": Int(version),
                "sha256": digest,
                "lockJson": lockJson,
                "manifestJson": manifestJson,
                "byteSize": byteSize,
                "createdAt": Int(ts),
            ]
        }
    }

    func getRelease(_ releaseId: String) throws -> [String: Any]? {
        let id = try Self.requireId(releaseId, field: "releaseId")
        guard let release = try query(
            """
            SELECT release_id, app_id, version, html, sha256, lock_json, manifest_json, byte_size, created_at
            FROM app_releases WHERE release_id = ?1
            """,
            args: [.text(id)]
        ) { stmt -> [String: Any] in
            [
                "releaseId": self.columnText(stmt, 0) ?? "",
                "appId": self.columnText(stmt, 1) ?? "",
                "version": Int(self.columnInt64(stmt, 2) ?? 0),
                "html": self.columnText(stmt, 3) ?? "",
                "sha256": self.columnText(stmt, 4) ?? "",
                "lockJson": self.columnText(stmt, 5) ?? "{}",
                "manifestJson": self.columnText(stmt, 6) ?? "{}",
                "byteSize": Int(self.columnInt64(stmt, 7) ?? 0),
                "createdAt": Int(self.columnInt64(stmt, 8) ?? 0),
            ]
        }.first else { return nil }
        guard let html = release["html"] as? String, let sha = release["sha256"] as? String,
              Self.sha256Hex(html) == sha else {
            throw Failure.corruptRelease("Release \(id) failed SHA-256 verification")
        }
        return release
    }

    private func formatInstallation(_ stmt: OpaquePointer) -> [String: Any] {
        [
            "partitionKey": columnText(stmt, 0) ?? "",
            "installationId": columnText(stmt, 1) ?? "",
            "appId": columnText(stmt, 2) ?? "",
            "title": columnText(stmt, 3) ?? "",
            "releaseId": columnText(stmt, 4) ?? NSNull(),
            "generation": Int(columnInt64(stmt, 5) ?? 1),
            "permissionsJson": columnText(stmt, 6) ?? "{}",
            "pinned": (columnInt64(stmt, 7) ?? 0) == 1,
            "status": columnText(stmt, 8) ?? "active",
            "createdAt": Int(columnInt64(stmt, 9) ?? 0),
            "updatedAt": Int(columnInt64(stmt, 10) ?? 0),
        ]
    }

    func putInstallation(_ request: [String: Any]) throws -> [String: Any] {
        let pKey = try Self.requireId(request["partitionKey"], field: "partitionKey")
        let instId = try Self.requireId(request["installationId"], field: "installationId")
        let appId = try Self.requireId(request["appId"], field: "appId")
        let title = try Self.requireId(request["title"], field: "title", maxChars: 256)
        let releaseId: String? = if let raw = request["releaseId"], !(raw is NSNull) {
            try Self.requireId(raw, field: "releaseId")
        } else { nil }
        let status = (request["status"] as? String) ?? "active"
        guard status == "active" || status == "archived" else {
            throw Failure.invalidArgument("Invalid installation status")
        }
        let permsJson = request["permissionsJson"] != nil && !(request["permissionsJson"] is NSNull)
            ? try Self.validateJsonPayload(request["permissionsJson"], field: "permissionsJson", maxBytes: 64 * 1024)
            : "{}"
        let pinned: Int64 = (request["pinned"] as? Bool == true) ? 1 : 0

        return try inImmediateTransaction {
            let ts = now()
            try ensureActivePartition(pKey, timestamp: ts)
            if let releaseId {
                let exists = try query(
                    "SELECT release_id FROM app_releases WHERE release_id = ?1",
                    args: [.text(releaseId)]
                ) { self.columnText($0, 0) ?? "" }
                guard !exists.isEmpty else { throw Failure.notFound("Release \(releaseId) not found") }
            }
            let existing = try query(
                "SELECT generation FROM app_installations WHERE partition_key = ?1 AND installation_id = ?2",
                args: [.text(pKey), .text(instId)]
            ) { self.columnInt64($0, 0) ?? 1 }
            let relVal: SqlValue = releaseId.map(SqlValue.text) ?? .null
            if existing.isEmpty {
                _ = try executeInsert(
                    """
                    INSERT INTO app_installations
                    (partition_key, installation_id, app_id, title, release_id, generation, permissions_json, pinned, status, created_at, updated_at)
                    VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, ?9, ?10)
                    """,
                    args: [.text(pKey), .text(instId), .text(appId), .text(title), relVal, .text(permsJson), .int64(pinned), .text(status), .int64(ts), .int64(ts)]
                )
            } else {
                _ = try executeUpdate(
                    """
                    UPDATE app_installations
                    SET app_id = ?1, title = ?2, release_id = ?3, permissions_json = ?4, pinned = ?5, status = ?6, updated_at = ?7
                    WHERE partition_key = ?8 AND installation_id = ?9
                    """,
                    args: [.text(appId), .text(title), relVal, .text(permsJson), .int64(pinned), .text(status), .int64(ts), .text(pKey), .text(instId)]
                )
            }
            return try getInstallation(partitionKey: pKey, installationId: instId)!
        }
    }

    func getInstallation(partitionKey: String, installationId: String) throws -> [String: Any]? {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        try assertNotStashed(pKey)
        return try query(
            """
            SELECT partition_key, installation_id, app_id, title, release_id, generation, permissions_json, pinned, status, created_at, updated_at
            FROM app_installations WHERE partition_key = ?1 AND installation_id = ?2
            """,
            args: [.text(pKey), .text(instId)],
            map: formatInstallation
        ).first
    }

    func listInstallations(partitionKey: String, includeArchived: Bool = false) throws -> [[String: Any]] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        try assertNotStashed(pKey)
        let sql = includeArchived
            ? """
              SELECT partition_key, installation_id, app_id, title, release_id, generation, permissions_json, pinned, status, created_at, updated_at
              FROM app_installations WHERE partition_key = ?1 ORDER BY updated_at DESC, installation_id ASC
              """
            : """
              SELECT partition_key, installation_id, app_id, title, release_id, generation, permissions_json, pinned, status, created_at, updated_at
              FROM app_installations WHERE partition_key = ?1 AND status = 'active' ORDER BY updated_at DESC, installation_id ASC
              """
        return try query(sql, args: [.text(pKey)], map: formatInstallation)
    }

    func deleteInstallation(partitionKey: String, installationId: String) throws -> [String: Any] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        var blobPaths: [String] = []
        let result: [String: Any] = try inImmediateTransaction {
            try assertNotStashed(pKey)
            blobPaths = try query(
                "SELECT content_path FROM app_files WHERE partition_key = ?1 AND installation_id = ?2",
                args: [.text(pKey), .text(instId)]
            ) { self.columnText($0, 0) ?? "" }
            _ = try executeUpdate(
                "DELETE FROM app_outbox WHERE partition_key = ?1 AND installation_id = ?2",
                args: [.text(pKey), .text(instId)]
            )
            let deleted = try executeUpdate(
                "DELETE FROM app_installations WHERE partition_key = ?1 AND installation_id = ?2",
                args: [.text(pKey), .text(instId)]
            )
            return ["deleted": deleted > 0]
        }
        deleteOpaqueBlobs(blobPaths)
        return result
    }

    private func resolveOpaqueURL(_ opaqueName: String) throws -> URL {
        guard Self.isValidOpaqueBlobName(opaqueName) else {
            throw Failure.corruptFile("Invalid opaque file reference")
        }
        let target = filesDirectory.appendingPathComponent(opaqueName, isDirectory: false).standardizedFileURL
        guard target.deletingLastPathComponent().path == filesDirectory.path else {
            throw Failure.corruptFile("Opaque file reference escaped sandbox directory")
        }
        return target
    }

    private func writeOpaqueStream(_ stream: InputStream) throws -> (opaqueName: String, sizeBytes: Int64, sha256: String) {
        let opaqueName = "\(UUID().uuidString.lowercased()).blob"
        let tmpURL = filesDirectory.appendingPathComponent(".tmp-\(UUID().uuidString.lowercased())")
        let targetURL = try resolveOpaqueURL(opaqueName)
        let fm = FileManager.default
        try fm.createDirectory(at: filesDirectory, withIntermediateDirectories: true)
        guard fm.createFile(atPath: tmpURL.path, contents: nil) else {
            throw Failure.unavailable("Unable to create temporary file")
        }
        do {
            let handle = try FileHandle(forWritingTo: tmpURL)
            defer { try? handle.close() }
            stream.open()
            defer { stream.close() }
            var hasher = SHA256()
            var totalBytes = 0
            let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: Self.fileStreamChunkBytes)
            defer { buffer.deallocate() }
            while true {
                let read = stream.read(buffer, maxLength: Self.fileStreamChunkBytes)
                if read < 0 {
                    throw Failure.unavailable("Failed to read file stream")
                }
                if read == 0 { break }
                totalBytes += read
                if totalBytes > maxFileBytesLimit {
                    throw Failure.tooLarge("File exceeds \(maxFileBytesLimit) byte limit")
                }
                let chunk = Data(bytes: buffer, count: read)
                hasher.update(data: chunk)
                try handle.write(contentsOf: chunk)
            }
            try handle.synchronize()
            try handle.close()
            #if os(iOS)
            _ = try? fm.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: tmpURL.path)
            #endif
            if fm.fileExists(atPath: targetURL.path) {
                try fm.removeItem(at: targetURL)
            }
            try fm.moveItem(at: tmpURL, to: targetURL)
            let digestHex = hasher.finalize().map { String(format: "%02x", $0) }.joined()
            return (opaqueName, Int64(totalBytes), digestHex)
        } catch {
            _ = try? fm.removeItem(at: tmpURL)
            _ = try? fm.removeItem(at: targetURL)
            throw error
        }
    }

    private func readOpaqueData(_ opaqueName: String, expectedSize: Int64, expectedSha256: String) throws -> Data {
        let targetURL = try resolveOpaqueURL(opaqueName)
        guard FileManager.default.fileExists(atPath: targetURL.path) else {
            throw Failure.corruptFile("Missing opaque file blob")
        }
        let handle = try FileHandle(forReadingFrom: targetURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        var out = Data()
        while true {
            let chunk = try handle.read(upToCount: Self.fileStreamChunkBytes) ?? Data()
            if chunk.isEmpty { break }
            if out.count + chunk.count > maxFileBytesLimit {
                throw Failure.tooLarge("File exceeds \(maxFileBytesLimit) byte limit")
            }
            hasher.update(data: chunk)
            out.append(chunk)
        }
        let digestHex = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard Int64(out.count) == expectedSize, digestHex == expectedSha256 else {
            throw Failure.corruptFile("File failed SHA-256 integrity verification")
        }
        return out
    }

    private func deleteOpaqueBlobs(_ names: [String]) {
        let fm = FileManager.default
        for name in names {
            guard let url = try? resolveOpaqueURL(name) else { continue }
            _ = try? fm.removeItem(at: url)
        }
    }

    private func formatFileMeta(_ stmt: OpaquePointer) -> [String: Any] {
        [
            "partitionKey": columnText(stmt, 0) ?? "",
            "installationId": columnText(stmt, 1) ?? "",
            "path": columnText(stmt, 2) ?? "",
            "mime": columnText(stmt, 3) ?? "application/octet-stream",
            "sizeBytes": Int(columnInt64(stmt, 4) ?? 0),
            "sha256": columnText(stmt, 5) ?? "",
            "updatedAt": Int(columnInt64(stmt, 6) ?? 0),
        ]
    }

    func filesList(partitionKey: String, installationId: String, prefix: String? = nil, limit: Int = 500, offset: Int = 0) throws -> [[String: Any]] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let lim = try Self.parseInt64(limit, field: "limit", min: 1, max: 2000)
        let off = try Self.parseInt64(offset, field: "offset", min: 0)
        try assertNotStashed(pKey)
        if let prefix, !prefix.isEmpty {
            guard prefix.count <= Self.maxFilePathChars, !prefix.contains("\0"), !prefix.contains("\\") else {
                throw Failure.invalidArgument("Invalid prefix")
            }
            return try query(
                """
                SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at
                FROM app_files
                WHERE partition_key = ?1 AND installation_id = ?2 AND substr(path, 1, ?3) = ?4
                ORDER BY path ASC LIMIT ?5 OFFSET ?6
                """,
                args: [.text(pKey), .text(instId), .int64(Int64(prefix.unicodeScalars.count)), .text(prefix), .int64(lim), .int64(off)],
                map: formatFileMeta
            )
        }
        return try query(
            """
            SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at
            FROM app_files
            WHERE partition_key = ?1 AND installation_id = ?2
            ORDER BY path ASC LIMIT ?3 OFFSET ?4
            """,
            args: [.text(pKey), .text(instId), .int64(lim), .int64(off)],
            map: formatFileMeta
        )
    }

    func filesStat(partitionKey: String, installationId: String, path: String) throws -> [String: Any]? {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let relPath = try Self.requireRelativeFilePath(path, field: "path")
        try assertNotStashed(pKey)
        return try query(
            """
            SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at
            FROM app_files
            WHERE partition_key = ?1 AND installation_id = ?2 AND path = ?3
            """,
            args: [.text(pKey), .text(instId), .text(relPath)],
            map: formatFileMeta
        ).first
    }

    func filesWriteStream(
        partitionKey: String,
        installationId: String,
        path: String,
        stream: InputStream,
        mime: String? = nil,
        fallbackMime: String = "application/octet-stream"
    ) throws -> [String: Any] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let relPath = try Self.requireRelativeFilePath(path, field: "path")
        let resolvedMime = try Self.resolveMime(mime, path: relPath, fallback: fallbackMime)
        try assertNotStashed(pKey)
        try assertInstallationExists(pKey, instId)

        var newBlobName: String?
        var oldBlobName: String?
        do {
            let written = try writeOpaqueStream(stream)
            newBlobName = written.opaqueName
            let result: [String: Any] = try inImmediateTransaction {
                try assertNotStashed(pKey)
                try assertInstallationExists(pKey, instId)
                let existing = try query(
                    """
                    SELECT content_path, size_bytes FROM app_files
                    WHERE partition_key = ?1 AND installation_id = ?2 AND path = ?3
                    """,
                    args: [.text(pKey), .text(instId), .text(relPath)]
                ) { stmt -> (String, Int64) in
                    (self.columnText(stmt, 0) ?? "", self.columnInt64(stmt, 1) ?? 0)
                }.first
                let currentTotal = try query(
                    """
                    SELECT COALESCE(SUM(size_bytes), 0) FROM app_files
                    WHERE partition_key = ?1 AND installation_id = ?2
                    """,
                    args: [.text(pKey), .text(instId)]
                ) { self.columnInt64($0, 0) ?? 0 }.first ?? 0
                let existingSize = existing?.1 ?? 0
                let projected = currentTotal - existingSize + written.sizeBytes
                guard projected <= maxInstallationFileBytesLimit else {
                    throw Failure.quotaExceeded("Installation file quota exceeded (\(projected) > \(maxInstallationFileBytesLimit) bytes)")
                }
                let ts = now()
                if let existing {
                    oldBlobName = existing.0
                    _ = try executeUpdate(
                        """
                        UPDATE app_files
                        SET mime = ?1, size_bytes = ?2, sha256 = ?3, content_path = ?4, updated_at = ?5
                        WHERE partition_key = ?6 AND installation_id = ?7 AND path = ?8
                        """,
                        args: [
                            .text(resolvedMime), .int64(written.sizeBytes), .text(written.sha256),
                            .text(written.opaqueName), .int64(ts), .text(pKey), .text(instId), .text(relPath),
                        ]
                    )
                } else {
                    _ = try executeInsert(
                        """
                        INSERT INTO app_files
                        (partition_key, installation_id, path, mime, size_bytes, sha256, content_path, updated_at)
                        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                        """,
                        args: [
                            .text(pKey), .text(instId), .text(relPath), .text(resolvedMime),
                            .int64(written.sizeBytes), .text(written.sha256), .text(written.opaqueName), .int64(ts),
                        ]
                    )
                }
                return [
                    "partitionKey": pKey,
                    "installationId": instId,
                    "path": relPath,
                    "mime": resolvedMime,
                    "sizeBytes": Int(written.sizeBytes),
                    "sha256": written.sha256,
                    "updatedAt": Int(ts),
                ]
            }
            if let oldBlobName { deleteOpaqueBlobs([oldBlobName]) }
            return result
        } catch {
            if let newBlobName { deleteOpaqueBlobs([newBlobName]) }
            throw error
        }
    }

    func filesWriteData(partitionKey: String, installationId: String, path: String, data: Data, mime: String? = nil) throws -> [String: Any] {
        guard data.count <= maxFileBytesLimit else {
            throw Failure.tooLarge("File exceeds \(maxFileBytesLimit) byte limit")
        }
        return try filesWriteStream(
            partitionKey: partitionKey,
            installationId: installationId,
            path: path,
            stream: InputStream(data: data),
            mime: mime
        )
    }

    func filesWrite(_ request: [String: Any]) throws -> [String: Any] {
        let pKey = try Self.requireId(request["partitionKey"], field: "partitionKey")
        let instId = try Self.requireId(request["installationId"], field: "installationId")
        let relPath = try Self.requireRelativeFilePath(request["path"], field: "path")
        let encoding = (request["encoding"] as? String) ?? "utf8"
        let mime = request["mime"] as? String
        guard let content = request["content"] as? String else {
            throw Failure.invalidArgument("File content must be a string")
        }
        let data: Data
        let fallbackMime: String
        switch encoding {
        case "utf8":
            fallbackMime = "text/plain; charset=utf-8"
            guard let utf8Data = content.data(using: .utf8) else {
                throw Failure.invalidArgument("File content must be valid UTF-8")
            }
            guard utf8Data.count <= maxFileBytesLimit else {
                throw Failure.tooLarge("File exceeds \(maxFileBytesLimit) byte limit")
            }
            data = utf8Data
        case "base64":
            fallbackMime = "application/octet-stream"
            guard let decoded = Data(base64Encoded: content, options: .ignoreUnknownCharacters) else {
                throw Failure.invalidArgument("Invalid base64 content")
            }
            guard decoded.count <= maxFileBytesLimit else {
                throw Failure.tooLarge("File exceeds \(maxFileBytesLimit) byte limit")
            }
            data = decoded
        default:
            throw Failure.invalidArgument("Unsupported file encoding")
        }
        return try filesWriteStream(
            partitionKey: pKey,
            installationId: instId,
            path: relPath,
            stream: InputStream(data: data),
            mime: mime,
            fallbackMime: fallbackMime
        )
    }

    func filesRead(partitionKey: String, installationId: String, path: String, encoding: String = "utf8") throws -> [String: Any]? {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let relPath = try Self.requireRelativeFilePath(path, field: "path")
        guard encoding == "utf8" || encoding == "base64" else {
            throw Failure.invalidArgument("Unsupported file encoding")
        }
        try assertNotStashed(pKey)
        let rows = try query(
            """
            SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at, content_path
            FROM app_files
            WHERE partition_key = ?1 AND installation_id = ?2 AND path = ?3
            """,
            args: [.text(pKey), .text(instId), .text(relPath)]
        ) { stmt -> ([String: Any], Int64, String, String) in
            (
                self.formatFileMeta(stmt),
                self.columnInt64(stmt, 4) ?? 0,
                self.columnText(stmt, 5) ?? "",
                self.columnText(stmt, 7) ?? ""
            )
        }
        guard let found = rows.first else { return nil }
        let data = try readOpaqueData(found.3, expectedSize: found.1, expectedSha256: found.2)
        var result = found.0
        result["encoding"] = encoding
        if encoding == "base64" {
            result["content"] = data.base64EncodedString()
        } else {
            guard let text = String(data: data, encoding: .utf8) else {
                throw Failure.corruptFile("File is not valid UTF-8")
            }
            result["content"] = text
        }
        return result
    }

    func filesReadURL(partitionKey: String, installationId: String, path: String) throws -> URL? {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let relPath = try Self.requireRelativeFilePath(path, field: "path")
        try assertNotStashed(pKey)
        guard let opaqueName = try query(
            """
            SELECT content_path FROM app_files
            WHERE partition_key = ?1 AND installation_id = ?2 AND path = ?3
            """,
            args: [.text(pKey), .text(instId), .text(relPath)]
        ) { self.columnText($0, 0) ?? "" }.first else { return nil }
        let url = try resolveOpaqueURL(opaqueName)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func filesRemove(partitionKey: String, installationId: String, path: String) throws -> [String: Any] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let relPath = try Self.requireRelativeFilePath(path, field: "path")
        var removedBlob: String?
        let removed: Bool = try inImmediateTransaction {
            try assertNotStashed(pKey)
            guard let opaqueName = try query(
                """
                SELECT content_path FROM app_files
                WHERE partition_key = ?1 AND installation_id = ?2 AND path = ?3
                """,
                args: [.text(pKey), .text(instId), .text(relPath)]
            ) { self.columnText($0, 0) ?? "" }.first else {
                return false
            }
            _ = try executeUpdate(
                "DELETE FROM app_files WHERE partition_key = ?1 AND installation_id = ?2 AND path = ?3",
                args: [.text(pKey), .text(instId), .text(relPath)]
            )
            removedBlob = opaqueName
            return true
        }
        if let removedBlob { deleteOpaqueBlobs([removedBlob]) }
        return ["removed": removed]
    }

    private func formatRecord(_ stmt: OpaquePointer) -> [String: Any] {
        [
            "partitionKey": columnText(stmt, 0) ?? "",
            "installationId": columnText(stmt, 1) ?? "",
            "collection": columnText(stmt, 2) ?? "",
            "recordKey": columnText(stmt, 3) ?? "",
            "valueJson": columnText(stmt, 4) ?? NSNull(),
            "revision": Int(columnInt64(stmt, 5) ?? 0),
            "deleted": (columnInt64(stmt, 6) ?? 0) == 1,
            "updatedAt": Int(columnInt64(stmt, 7) ?? 0),
        ]
    }

    func getRecord(partitionKey: String, installationId: String, collection: String, recordKey: String, includeDeleted: Bool = false) throws -> [String: Any]? {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let col = try Self.requireId(collection, field: "collection")
        let recKey = try Self.requireId(recordKey, field: "recordKey")
        try assertNotStashed(pKey)
        guard let row = try query(
            """
            SELECT partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at
            FROM app_records WHERE partition_key = ?1 AND installation_id = ?2 AND collection = ?3 AND record_key = ?4
            """,
            args: [.text(pKey), .text(instId), .text(col), .text(recKey)],
            map: formatRecord
        ).first else { return nil }
        if (row["deleted"] as? Bool) == true && !includeDeleted { return nil }
        return row
    }

    func listRecords(partitionKey: String, installationId: String, collection: String, includeDeleted: Bool = false, limit: Int = 500, offset: Int = 0) throws -> [[String: Any]] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let instId = try Self.requireId(installationId, field: "installationId")
        let col = try Self.requireId(collection, field: "collection")
        let lim = try Self.parseInt64(limit, field: "limit", min: 1, max: 2000)
        let off = try Self.parseInt64(offset, field: "offset", min: 0)
        try assertNotStashed(pKey)
        let sql = includeDeleted
            ? """
              SELECT partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at
              FROM app_records WHERE partition_key = ?1 AND installation_id = ?2 AND collection = ?3
              ORDER BY record_key ASC LIMIT ?4 OFFSET ?5
              """
            : """
              SELECT partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at
              FROM app_records WHERE partition_key = ?1 AND installation_id = ?2 AND collection = ?3 AND deleted = 0
              ORDER BY record_key ASC LIMIT ?4 OFFSET ?5
              """
        return try query(sql, args: [.text(pKey), .text(instId), .text(col), .int64(lim), .int64(off)], map: formatRecord)
    }

    private func insertOutboxInternal(
        partitionKey: String, installationId: String, clientOpId: String?, collection: String,
        recordKey: String, op: String, baseRevision: Int64, payloadJson: String?, timestamp: Int64
    ) throws -> Int64 {
        let opId = try clientOpId.map { try Self.requireId($0, field: "clientOpId") } ?? UUID().uuidString
        let existing = try query(
            "SELECT outbox_id FROM app_outbox WHERE partition_key = ?1 AND client_op_id = ?2",
            args: [.text(partitionKey), .text(opId)]
        ) { self.columnInt64($0, 0) ?? 0 }
        if let found = existing.first { return found }
        return try executeInsert(
            """
            INSERT INTO app_outbox
            (partition_key, installation_id, client_op_id, collection, record_key, op, base_revision, payload_json, status, attempts, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', 0, ?9, ?10)
            """,
            args: [
                .text(partitionKey), .text(installationId), .text(opId), .text(collection),
                .text(recordKey), .text(op), .int64(baseRevision),
                payloadJson.map(SqlValue.text) ?? .null, .int64(timestamp), .int64(timestamp),
            ]
        )
    }

    private func applyWriteOp(_ pKey: String, _ instId: String, _ opObj: [String: Any], defaultEnqueue: Bool) throws -> [String: Any] {
        let opType = (opObj["op"] as? String) == "delete" ? "delete" : "put"
        let col = try Self.requireId(opObj["collection"], field: "collection")
        let recKey = try Self.requireId(opObj["recordKey"], field: "recordKey")
        let expected = try Self.parseOptionalRevision(opObj["expectedRevision"])
        let enqueue = (opObj["enqueueOutbox"] as? Bool) ?? defaultEnqueue
        let valueJson: String? = if opType == "put" {
            if opObj["valueJson"] == nil { throw Failure.invalidArgument("Missing valueJson") }
            else { try Self.validateJsonPayload(opObj["valueJson"], field: "valueJson", maxBytes: Self.maxRecordBytes) }
        } else { nil }
        let valueSql: SqlValue = valueJson.map(SqlValue.text) ?? .null
        let deletedFlag: Int64 = opType == "delete" ? 1 : 0
        let ts = now()

        let baseRevision: Int64
        let nextRevision: Int64
        if expected == 0 {
            baseRevision = 0
            let inserted = try executeUpdate(
                """
                INSERT OR IGNORE INTO app_records
                (partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)
                """,
                args: [.text(pKey), .text(instId), .text(col), .text(recKey), valueSql, .int64(deletedFlag), .int64(ts)]
            )
            guard inserted == 1 else {
                throw Failure.conflict("Record \(col)/\(recKey) already exists (expected revision 0)")
            }
            nextRevision = 1
        } else if let expected {
            baseRevision = expected
            let updated = try executeUpdate(
                """
                UPDATE app_records
                SET value_json = ?1, revision = revision + 1, deleted = ?2, updated_at = ?3
                WHERE partition_key = ?4 AND installation_id = ?5 AND collection = ?6 AND record_key = ?7 AND revision = ?8
                """,
                args: [valueSql, .int64(deletedFlag), .int64(ts), .text(pKey), .text(instId), .text(col), .text(recKey), .int64(expected)]
            )
            guard updated == 1 else {
                throw Failure.conflict("Record \(col)/\(recKey) revision conflict (expected \(expected))")
            }
            nextRevision = expected + 1
        } else {
            let existing = try query(
                """
                SELECT revision FROM app_records
                WHERE partition_key = ?1 AND installation_id = ?2 AND collection = ?3 AND record_key = ?4
                """,
                args: [.text(pKey), .text(instId), .text(col), .text(recKey)]
            ) { self.columnInt64($0, 0) ?? 0 }
            if let currentRev = existing.first {
                guard currentRev < Self.maxSafeRevision else { throw Failure.conflict("Revision limit reached") }
                baseRevision = currentRev
                nextRevision = currentRev + 1
                _ = try executeUpdate(
                    """
                    UPDATE app_records
                    SET value_json = ?1, revision = ?2, deleted = ?3, updated_at = ?4
                    WHERE partition_key = ?5 AND installation_id = ?6 AND collection = ?7 AND record_key = ?8
                    """,
                    args: [valueSql, .int64(nextRevision), .int64(deletedFlag), .int64(ts), .text(pKey), .text(instId), .text(col), .text(recKey)]
                )
            } else {
                baseRevision = 0
                nextRevision = 1
                _ = try executeInsert(
                    """
                    INSERT INTO app_records
                    (partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at)
                    VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)
                    """,
                    args: [.text(pKey), .text(instId), .text(col), .text(recKey), valueSql, .int64(deletedFlag), .int64(ts)]
                )
            }
        }

        let changeSeq = try executeInsert(
            """
            INSERT INTO app_changes
            (partition_key, installation_id, collection, record_key, op, revision, value_json, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            """,
            args: [.text(pKey), .text(instId), .text(col), .text(recKey), .text(opType), .int64(nextRevision), valueSql, .int64(ts)]
        )

        let outboxId: Int64? = if enqueue {
            try insertOutboxInternal(
                partitionKey: pKey, installationId: instId, clientOpId: opObj["clientOpId"] as? String,
                collection: col, recordKey: recKey, op: opType, baseRevision: baseRevision,
                payloadJson: valueJson, timestamp: ts
            )
        } else { nil }

        return [
            "partitionKey": pKey,
            "installationId": instId,
            "collection": col,
            "recordKey": recKey,
            "valueJson": valueJson ?? NSNull(),
            "revision": Int(nextRevision),
            "deleted": opType == "delete",
            "updatedAt": Int(ts),
            "changeSeq": Int(changeSeq),
            "outboxId": outboxId.map { Int($0) } ?? NSNull(),
        ]
    }

    func putRecord(_ request: [String: Any]) throws -> [String: Any] {
        let pKey = try Self.requireId(request["partitionKey"], field: "partitionKey")
        let instId = try Self.requireId(request["installationId"], field: "installationId")
        var op = request
        op["op"] = "put"
        return try inImmediateTransaction {
            try assertNotStashed(pKey)
            try assertInstallationExists(pKey, instId)
            return try applyWriteOp(pKey, instId, op, defaultEnqueue: (request["enqueueOutbox"] as? Bool) ?? false)
        }
    }

    func deleteRecord(_ request: [String: Any]) throws -> [String: Any] {
        let pKey = try Self.requireId(request["partitionKey"], field: "partitionKey")
        let instId = try Self.requireId(request["installationId"], field: "installationId")
        var op = request
        op["op"] = "delete"
        return try inImmediateTransaction {
            try assertNotStashed(pKey)
            try assertInstallationExists(pKey, instId)
            return try applyWriteOp(pKey, instId, op, defaultEnqueue: (request["enqueueOutbox"] as? Bool) ?? false)
        }
    }

    func batchWrite(_ request: [String: Any]) throws -> [[String: Any]] {
        let pKey = try Self.requireId(request["partitionKey"], field: "partitionKey")
        let instId = try Self.requireId(request["installationId"], field: "installationId")
        guard let ops = request["ops"] as? [[String: Any]], !ops.isEmpty, ops.count <= Self.maxBatchOps else {
            throw Failure.invalidArgument("ops must contain 1..\(Self.maxBatchOps) operations")
        }
        let defaultEnqueue = (request["enqueueOutbox"] as? Bool) ?? false
        return try inImmediateTransaction {
            try assertNotStashed(pKey)
            try assertInstallationExists(pKey, instId)
            var results: [[String: Any]] = []
            for op in ops {
                guard let kind = op["op"] as? String, kind == "put" || kind == "delete" else {
                    throw Failure.invalidArgument("Each batch op must specify op put or delete")
                }
                results.append(try applyWriteOp(pKey, instId, op, defaultEnqueue: defaultEnqueue))
            }
            return results
        }
    }

    func listChanges(partitionKey: String, afterSeq: Int64 = 0, limit: Int = 100, installationId: String? = nil) throws -> [[String: Any]] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let after = try Self.parseInt64(afterSeq, field: "afterSeq", min: 0)
        let lim = try Self.parseInt64(limit, field: "limit", min: 1, max: 1000)
        try assertNotStashed(pKey)
        let mapChange: (OpaquePointer) -> [String: Any] = { stmt in
            [
                "seq": Int(self.columnInt64(stmt, 0) ?? 0),
                "partitionKey": self.columnText(stmt, 1) ?? "",
                "installationId": self.columnText(stmt, 2) ?? "",
                "collection": self.columnText(stmt, 3) ?? "",
                "recordKey": self.columnText(stmt, 4) ?? "",
                "op": self.columnText(stmt, 5) ?? "",
                "revision": Int(self.columnInt64(stmt, 6) ?? 0),
                "valueJson": self.columnText(stmt, 7) ?? NSNull(),
                "createdAt": Int(self.columnInt64(stmt, 8) ?? 0),
            ]
        }
        if let installationId {
            let instId = try Self.requireId(installationId, field: "installationId")
            return try query(
                """
                SELECT seq, partition_key, installation_id, collection, record_key, op, revision, value_json, created_at
                FROM app_changes WHERE partition_key = ?1 AND installation_id = ?2 AND seq > ?3
                ORDER BY seq ASC LIMIT ?4
                """,
                args: [.text(pKey), .text(instId), .int64(after), .int64(lim)],
                map: mapChange
            )
        }
        return try query(
            """
            SELECT seq, partition_key, installation_id, collection, record_key, op, revision, value_json, created_at
            FROM app_changes WHERE partition_key = ?1 AND seq > ?2
            ORDER BY seq ASC LIMIT ?3
            """,
            args: [.text(pKey), .int64(after), .int64(lim)],
            map: mapChange
        )
    }

    private func formatOutbox(_ stmt: OpaquePointer) -> [String: Any] {
        [
            "outboxId": Int(columnInt64(stmt, 0) ?? 0),
            "partitionKey": columnText(stmt, 1) ?? "",
            "installationId": columnText(stmt, 2) ?? "",
            "clientOpId": columnText(stmt, 3) ?? "",
            "collection": columnText(stmt, 4) ?? "",
            "recordKey": columnText(stmt, 5) ?? "",
            "op": columnText(stmt, 6) ?? "",
            "baseRevision": Int(columnInt64(stmt, 7) ?? 0),
            "payloadJson": columnText(stmt, 8) ?? NSNull(),
            "status": columnText(stmt, 9) ?? "pending",
            "attempts": Int(columnInt64(stmt, 10) ?? 0),
            "lastError": columnText(stmt, 11) ?? NSNull(),
            "createdAt": Int(columnInt64(stmt, 12) ?? 0),
            "updatedAt": Int(columnInt64(stmt, 13) ?? 0),
        ]
    }

    func enqueueOutbox(_ request: [String: Any]) throws -> [String: Any] {
        let pKey = try Self.requireId(request["partitionKey"], field: "partitionKey")
        let instId = try Self.requireId(request["installationId"], field: "installationId")
        let col = try Self.requireId(request["collection"], field: "collection")
        let recKey = try Self.requireId(request["recordKey"], field: "recordKey")
        guard let op = request["op"] as? String, op == "put" || op == "delete" else {
            throw Failure.invalidArgument("Invalid outbox op")
        }
        let baseRev = request["baseRevision"] != nil && !(request["baseRevision"] is NSNull)
            ? try Self.parseInt64(request["baseRevision"], field: "baseRevision", min: 0)
            : 0
        let payload: String? = if let raw = request["payloadJson"], !(raw is NSNull) {
            try Self.validateJsonPayload(raw, field: "payloadJson", maxBytes: Self.maxRecordBytes)
        } else { nil }
        return try inImmediateTransaction {
            try assertNotStashed(pKey)
            try assertInstallationExists(pKey, instId)
            let id = try insertOutboxInternal(
                partitionKey: pKey, installationId: instId, clientOpId: request["clientOpId"] as? String,
                collection: col, recordKey: recKey, op: op, baseRevision: baseRev, payloadJson: payload, timestamp: now()
            )
            return try query(
                """
                SELECT outbox_id, partition_key, installation_id, client_op_id, collection, record_key, op, base_revision, payload_json, status, attempts, last_error, created_at, updated_at
                FROM app_outbox WHERE outbox_id = ?1
                """,
                args: [.int64(id)],
                map: formatOutbox
            ).first!
        }
    }

    func peekOutbox(partitionKey: String, limit: Int = 50, installationId: String? = nil, includeFailed: Bool = true) throws -> [[String: Any]] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        let lim = try Self.parseInt64(limit, field: "limit", min: 1, max: 500)
        try assertNotStashed(pKey)
        let statusClause = includeFailed ? "status IN ('pending', 'failed')" : "status = 'pending'"
        if let installationId {
            let instId = try Self.requireId(installationId, field: "installationId")
            return try query(
                """
                SELECT outbox_id, partition_key, installation_id, client_op_id, collection, record_key, op, base_revision, payload_json, status, attempts, last_error, created_at, updated_at
                FROM app_outbox WHERE partition_key = ?1 AND installation_id = ?2 AND \(statusClause)
                ORDER BY outbox_id ASC LIMIT ?3
                """,
                args: [.text(pKey), .text(instId), .int64(lim)],
                map: formatOutbox
            )
        }
        return try query(
            """
            SELECT outbox_id, partition_key, installation_id, client_op_id, collection, record_key, op, base_revision, payload_json, status, attempts, last_error, created_at, updated_at
            FROM app_outbox WHERE partition_key = ?1 AND \(statusClause)
            ORDER BY outbox_id ASC LIMIT ?2
            """,
            args: [.text(pKey), .int64(lim)],
            map: formatOutbox
        )
    }

    func ackOutbox(partitionKey: String, outboxIds: [Int64]) throws -> [String: Any] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        return try inImmediateTransaction {
            try assertNotStashed(pKey)
            var acked = 0
            for id in outboxIds {
                guard id >= 1 else { throw Failure.invalidArgument("Invalid outboxId") }
                acked += try executeUpdate(
                    "DELETE FROM app_outbox WHERE partition_key = ?1 AND outbox_id = ?2",
                    args: [.text(pKey), .int64(id)]
                )
            }
            return ["acked": acked]
        }
    }

    func failOutbox(partitionKey: String, outboxId: Int64, errorMessage: String) throws -> [String: Any] {
        let pKey = try Self.requireId(partitionKey, field: "partitionKey")
        guard outboxId >= 1 else { throw Failure.invalidArgument("Invalid outboxId") }
        let msg = String(errorMessage.prefix(512))
        return try inImmediateTransaction {
            try assertNotStashed(pKey)
            let updated = try executeUpdate(
                """
                UPDATE app_outbox
                SET status = 'failed', attempts = attempts + 1, last_error = ?1, updated_at = ?2
                WHERE partition_key = ?3 AND outbox_id = ?4
                """,
                args: [.text(msg), .int64(now()), .text(pKey), .int64(outboxId)]
            )
            return ["updated": updated == 1]
        }
    }
}
