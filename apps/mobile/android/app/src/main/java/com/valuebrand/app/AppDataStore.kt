package com.valuebrand.app

import android.content.Context
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.text.Normalizer
import java.util.Base64
import java.util.UUID

internal const val APP_PERSONAL_PARTITION = "personal"
internal const val APP_MAX_KEY_CHARS = 512
internal const val APP_MAX_BUNDLE_BYTES = 2 * 1024 * 1024
internal const val APP_MAX_RECORD_BYTES = 2 * 1024 * 1024
internal const val APP_MAX_FILE_BYTES = 8 * 1024 * 1024
internal const val APP_MAX_INSTALLATION_FILE_BYTES = 64L * 1024L * 1024L
internal const val APP_FILE_STREAM_CHUNK_BYTES = 64 * 1024
internal const val APP_MAX_FILE_PATH_CHARS = 512
internal const val APP_MAX_FILE_PATH_DEPTH = 16
internal const val APP_MAX_BATCH_OPS = 256
internal const val APP_MAX_SAFE_REVISION = 9_007_199_254_740_991L

internal class AppStoreException(val code: String, message: String) : RuntimeException(message)

internal data class SqlRow(private val values: Map<String, Any?>) {
    fun string(name: String): String = values[name] as String
    fun optString(name: String): String? = values[name] as? String
    fun long(name: String): Long = (values[name] as Number).toLong()
    fun optLong(name: String): Long? = (values[name] as? Number)?.toLong()
}

internal interface AppSqlBackend {
    fun exec(sql: String)
    fun query(sql: String, args: List<Any?> = emptyList()): List<SqlRow>
    fun update(sql: String, args: List<Any?> = emptyList()): Int
    fun insert(sql: String, args: List<Any?> = emptyList()): Long
    fun <T> inImmediateTransaction(block: () -> T): T
}

internal object AppDataSchema {
    val pragmas = listOf(
        "PRAGMA journal_mode = WAL",
        "PRAGMA synchronous = NORMAL",
        "PRAGMA foreign_keys = ON",
        "PRAGMA busy_timeout = 5000",
    )

    val statements = listOf(
        """CREATE TABLE IF NOT EXISTS app_partitions (
            partition_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('personal', 'account')),
            state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'stashed')),
            sync_cursor INTEGER NOT NULL DEFAULT 0 CHECK (sync_cursor >= 0),
            stashed_at INTEGER,
            revoked_reason TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS app_releases (
            release_id TEXT PRIMARY KEY,
            app_id TEXT NOT NULL,
            version INTEGER NOT NULL CHECK (version >= 1),
            html TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            lock_json TEXT NOT NULL DEFAULT '{}',
            manifest_json TEXT NOT NULL DEFAULT '{}',
            byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
            created_at INTEGER NOT NULL
        )""",
        "CREATE INDEX IF NOT EXISTS idx_app_releases_app ON app_releases (app_id, version)",
        """CREATE TABLE IF NOT EXISTS app_installations (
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
        )""",
        "CREATE INDEX IF NOT EXISTS idx_app_installations_app ON app_installations (partition_key, app_id)",
        """CREATE TABLE IF NOT EXISTS app_records (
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
        )""",
        "CREATE INDEX IF NOT EXISTS idx_app_records_collection ON app_records (partition_key, installation_id, collection, deleted)",
        """CREATE TABLE IF NOT EXISTS app_changes (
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
        )""",
        "CREATE INDEX IF NOT EXISTS idx_app_changes_partition_seq ON app_changes (partition_key, seq)",
        """CREATE TABLE IF NOT EXISTS app_outbox (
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
        )""",
        "CREATE INDEX IF NOT EXISTS idx_app_outbox_partition_status ON app_outbox (partition_key, status, outbox_id)",
        """CREATE TABLE IF NOT EXISTS app_files (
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
        )""",
        "CREATE INDEX IF NOT EXISTS idx_app_files_installation ON app_files (partition_key, installation_id, path)",
    )
}

private val OPAQUE_BLOB_NAME_REGEX = Regex("^[a-f0-9-]{36}\\.blob$", RegexOption.IGNORE_CASE)
private val WINDOWS_RESERVED_NAME_REGEX = Regex("^(con|prn|aux|nul|com\\d|lpt\\d)(\\.|$)", RegexOption.IGNORE_CASE)
private val FORBIDDEN_PATH_CHAR_SET = setOf('\\', ':', '*', '?', '"', '<', '>', '|', '%', '#')
private val MIME_BY_EXTENSION = mapOf(
    "txt" to "text/plain; charset=utf-8",
    "md" to "text/markdown; charset=utf-8",
    "csv" to "text/csv; charset=utf-8",
    "json" to "application/json; charset=utf-8",
    "html" to "text/html; charset=utf-8",
    "css" to "text/css; charset=utf-8",
    "js" to "text/javascript; charset=utf-8",
    "svg" to "image/svg+xml",
    "pdf" to "application/pdf",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "parquet" to "application/vnd.apache.parquet",
    "png" to "image/png",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "webp" to "image/webp",
    "wav" to "audio/wav",
    "mp3" to "audio/mpeg",
    "webm" to "audio/webm",
    "m4a" to "audio/mp4",
)

private fun bytesToHex(bytes: ByteArray): String = buildString(bytes.size * 2) {
    for (byte in bytes) {
        val v = byte.toInt() and 0xff
        append("0123456789abcdef"[v ushr 4])
        append("0123456789abcdef"[v and 0x0f])
    }
}

internal fun sha256Hex(text: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
    return bytesToHex(digest)
}

private fun hasForbiddenPathChars(value: String): Boolean {
    for (ch in value) {
        if (ch == '\u0000' || ch in FORBIDDEN_PATH_CHAR_SET) return true
        val type = Character.getType(ch)
        if (type == Character.CONTROL.toInt() || type == Character.FORMAT.toInt()) return true
    }
    return false
}

internal fun requireRelativeFilePath(value: Any?, field: String = "path"): String {
    val raw = value as? String ?: throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    if (raw.isEmpty() || raw.length > APP_MAX_FILE_PATH_CHARS || hasForbiddenPathChars(raw)) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    }
    val normalized = Normalizer.normalize(raw, Normalizer.Form.NFKC)
    if (
        normalized.isEmpty() ||
        normalized.length > APP_MAX_FILE_PATH_CHARS ||
        normalized.startsWith('/') ||
        normalized.endsWith('/') ||
        hasForbiddenPathChars(normalized)
    ) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    }
    val rawParts = raw.split('/')
    val normParts = normalized.split('/')
    if (rawParts.size != normParts.size || rawParts.isEmpty() || rawParts.size > APP_MAX_FILE_PATH_DEPTH) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    }
    for (index in rawParts.indices) {
        val rawSeg = rawParts[index]
        val normSeg = normParts[index]
        if (
            rawSeg.isEmpty() ||
            normSeg.isEmpty() ||
            rawSeg != rawSeg.trim() ||
            normSeg != normSeg.trim() ||
            normSeg == "." ||
            normSeg == ".." ||
            normSeg.startsWith('.') ||
            normSeg.endsWith('.') ||
            WINDOWS_RESERVED_NAME_REGEX.containsMatchIn(normSeg) ||
            normSeg.lowercase().endsWith(".asar")
        ) {
            throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
        }
    }
    return raw
}

private fun inferMimeForPath(path: String, fallback: String = "application/octet-stream"): String {
    val dot = path.lastIndexOf('.')
    if (dot <= 0 || dot == path.length - 1) return fallback
    return MIME_BY_EXTENSION[path.substring(dot + 1).lowercase()] ?: fallback
}

private fun resolveMime(rawMime: Any?, path: String, fallback: String): String {
    if (rawMime == null || rawMime === JSONObject.NULL) return inferMimeForPath(path, fallback)
    val str = rawMime as? String ?: throw AppStoreException("INVALID_ARGUMENT", "Invalid mime")
    val trimmed = str.trim()
    if (trimmed.isEmpty()) return inferMimeForPath(path, fallback)
    if (trimmed.length > 255 || trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid mime")
    }
    return trimmed
}

private fun optionalPrefix(prefix: String?): String? {
    if (prefix.isNullOrEmpty()) return null
    if (prefix.length > APP_MAX_FILE_PATH_CHARS || prefix.contains('\u0000') || prefix.contains('\\')) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid prefix")
    }
    return prefix
}

internal fun accountPartitionKey(server: String, serverId: String, userId: String): String {
    val s = requireId(server, "server")
    val id = requireId(serverId, "serverId")
    val u = requireId(userId, "userId")
    return "instance:$s|$id|$u"
}

private fun requireId(value: Any?, field: String, maxChars: Int = APP_MAX_KEY_CHARS): String {
    val raw = value as? String ?: throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed != raw || trimmed.length > maxChars || trimmed.contains('\u0000')) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    }
    return trimmed
}

private fun partitionKind(partitionKey: String) = if (partitionKey == APP_PERSONAL_PARTITION) "personal" else "account"

private fun validateJsonPayload(raw: Any?, field: String, maxBytes: Int = APP_MAX_RECORD_BYTES): String {
    val encoded = when (raw) {
        is String -> {
            try {
                val tokener = JSONTokener(raw)
                tokener.nextValue()
                if (tokener.more()) throw AppStoreException("INVALID_ARGUMENT", "$field must be valid JSON")
            } catch (err: AppStoreException) {
                throw err
            } catch (_: Exception) {
                throw AppStoreException("INVALID_ARGUMENT", "$field must be valid JSON")
            }
            raw
        }
        is JSONObject -> raw.toString()
        is JSONArray -> raw.toString()
        is Boolean, is Number -> raw.toString()
        JSONObject.NULL, null -> "null"
        else -> throw AppStoreException("INVALID_ARGUMENT", "$field must be JSON-serializable")
    }
    if (encoded.toByteArray(Charsets.UTF_8).size > maxBytes) {
        throw AppStoreException("TOO_LARGE", "$field exceeds $maxBytes bytes")
    }
    return encoded
}

private fun optionalRevision(request: JSONObject): Long? {
    if (!request.has("expectedRevision") || request.isNull("expectedRevision")) return null
    val raw = request.get("expectedRevision")
    if (raw is Boolean || raw !is Number) throw AppStoreException("INVALID_ARGUMENT", "Invalid expectedRevision")
    val value = raw.toLong()
    if (value < 0L || value >= APP_MAX_SAFE_REVISION || value.toDouble() != raw.toDouble()) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid expectedRevision")
    }
    return value
}

private fun positiveLong(raw: Any?, field: String, max: Long = APP_MAX_SAFE_REVISION): Long {
    if (raw is Boolean || raw !is Number) throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    val value = raw.toLong()
    if (value < 1L || value > max || value.toDouble() != raw.toDouble()) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    }
    return value
}

private fun nonNegativeLong(raw: Any?, field: String, max: Long = APP_MAX_SAFE_REVISION): Long {
    if (raw is Boolean || raw !is Number) throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    val value = raw.toLong()
    if (value < 0L || value > max || value.toDouble() != raw.toDouble()) {
        throw AppStoreException("INVALID_ARGUMENT", "Invalid $field")
    }
    return value
}

internal class AppDataEngine(
    private val db: AppSqlBackend,
    private val now: () -> Long = System::currentTimeMillis,
    private val filesDir: File? = null,
    private val maxFileBytes: Int = APP_MAX_FILE_BYTES,
    private val maxInstallationFileBytes: Long = APP_MAX_INSTALLATION_FILE_BYTES,
) {
    private val memoryBlobs = HashMap<String, ByteArray>()

    fun initialize() {
        for (pragma in AppDataSchema.pragmas) db.exec(pragma)
        for (statement in AppDataSchema.statements) db.exec(statement)
        filesDir?.mkdirs()
    }

    private fun formatPartition(row: SqlRow): JSONObject = JSONObject()
        .put("partitionKey", row.string("partition_key"))
        .put("kind", row.string("kind"))
        .put("state", row.string("state"))
        .put("syncCursor", row.long("sync_cursor"))
        .put("stashedAt", row.optLong("stashed_at") ?: JSONObject.NULL)
        .put("revokedReason", row.optString("revoked_reason") ?: JSONObject.NULL)
        .put("createdAt", row.long("created_at"))
        .put("updatedAt", row.long("updated_at"))

    private fun assertNotStashed(partitionKey: String): SqlRow? {
        val row = db.query(
            "SELECT state, revoked_reason FROM app_partitions WHERE partition_key = ?",
            listOf(partitionKey),
        ).firstOrNull()
        if (row != null && row.string("state") == "stashed") {
            throw AppStoreException(
                "PARTITION_STASHED",
                "Partition $partitionKey is stashed (${row.optString("revoked_reason") ?: "revoked"})",
            )
        }
        return row
    }

    private fun ensureActivePartition(partitionKey: String, timestamp: Long) {
        if (assertNotStashed(partitionKey) != null) return
        db.insert(
            """INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, created_at, updated_at)
               VALUES (?, ?, 'active', 0, ?, ?)""",
            listOf(partitionKey, partitionKind(partitionKey), timestamp, timestamp),
        )
    }

    private fun assertInstallationExists(partitionKey: String, installationId: String) {
        val exists = db.query(
            "SELECT installation_id FROM app_installations WHERE partition_key = ? AND installation_id = ?",
            listOf(partitionKey, installationId),
        ).isNotEmpty()
        if (!exists) {
            throw AppStoreException("NOT_FOUND", "Installation $installationId not found in partition")
        }
    }

    fun getPartition(partitionKey: String): JSONObject? {
        val key = requireId(partitionKey, "partitionKey")
        return db.query("SELECT * FROM app_partitions WHERE partition_key = ?", listOf(key))
            .firstOrNull()?.let(::formatPartition)
    }

    // C12: 401 revoked — lock partition and preserve all local installations, records, changes and outbox.
    fun stashRevoked(partitionKey: String, reason: String = "401_revoked"): JSONObject {
        val key = requireId(partitionKey, "partitionKey")
        val reasonText = reason.trim().ifEmpty { "401_revoked" }.take(256)
        return db.inImmediateTransaction {
            val timestamp = now()
            val exists = db.query(
                "SELECT partition_key FROM app_partitions WHERE partition_key = ?",
                listOf(key),
            ).isNotEmpty()
            if (exists) {
                db.update(
                    """UPDATE app_partitions
                       SET state = 'stashed', stashed_at = ?, revoked_reason = ?, updated_at = ?
                       WHERE partition_key = ?""",
                    listOf(timestamp, reasonText, timestamp, key),
                )
            } else {
                db.insert(
                    """INSERT INTO app_partitions
                       (partition_key, kind, state, sync_cursor, stashed_at, revoked_reason, created_at, updated_at)
                       VALUES (?, ?, 'stashed', 0, ?, ?, ?, ?)""",
                    listOf(key, partitionKind(key), timestamp, reasonText, timestamp, timestamp),
                )
            }
            val installations = db.query(
                "SELECT COUNT(*) AS c FROM app_installations WHERE partition_key = ?",
                listOf(key),
            ).first().long("c")
            val records = db.query(
                "SELECT COUNT(*) AS c FROM app_records WHERE partition_key = ?",
                listOf(key),
            ).first().long("c")
            val outbox = db.query(
                "SELECT COUNT(*) AS c FROM app_outbox WHERE partition_key = ?",
                listOf(key),
            ).first().long("c")
            val partition = db.query("SELECT * FROM app_partitions WHERE partition_key = ?", listOf(key)).first()
            JSONObject()
                .put("partition", formatPartition(partition))
                .put(
                    "preserved",
                    JSONObject()
                        .put("installations", installations)
                        .put("records", records)
                        .put("outbox", outbox),
                )
        }
    }

    fun restorePartition(partitionKey: String): JSONObject {
        val key = requireId(partitionKey, "partitionKey")
        return db.inImmediateTransaction {
            val timestamp = now()
            val exists = db.query(
                "SELECT partition_key FROM app_partitions WHERE partition_key = ?",
                listOf(key),
            ).isNotEmpty()
            if (exists) {
                db.update(
                    """UPDATE app_partitions
                       SET state = 'active', stashed_at = NULL, revoked_reason = NULL, updated_at = ?
                       WHERE partition_key = ?""",
                    listOf(timestamp, key),
                )
            } else {
                db.insert(
                    """INSERT INTO app_partitions (partition_key, kind, state, sync_cursor, created_at, updated_at)
                       VALUES (?, ?, 'active', 0, ?, ?)""",
                    listOf(key, partitionKind(key), timestamp, timestamp),
                )
            }
            formatPartition(db.query("SELECT * FROM app_partitions WHERE partition_key = ?", listOf(key)).first())
        }
    }

    // C12: 401 deleted — permanently purge all local data for the deleted account partition.
    fun wipeDeleted(partitionKey: String): JSONObject {
        val key = requireId(partitionKey, "partitionKey")
        val blobPaths = ArrayList<String>()
        val result = db.inImmediateTransaction {
            for (row in db.query("SELECT content_path FROM app_files WHERE partition_key = ?", listOf(key))) {
                blobPaths.add(row.string("content_path"))
            }
            val deletedFiles = db.update("DELETE FROM app_files WHERE partition_key = ?", listOf(key))
            val deletedOutbox = db.update("DELETE FROM app_outbox WHERE partition_key = ?", listOf(key))
            val deletedChanges = db.update("DELETE FROM app_changes WHERE partition_key = ?", listOf(key))
            val deletedRecords = db.update("DELETE FROM app_records WHERE partition_key = ?", listOf(key))
            val deletedInstallations = db.update("DELETE FROM app_installations WHERE partition_key = ?", listOf(key))
            val deletedPartition = db.update("DELETE FROM app_partitions WHERE partition_key = ?", listOf(key))
            val prunedReleases = db.update(
                """DELETE FROM app_releases
                   WHERE release_id NOT IN (
                       SELECT DISTINCT release_id FROM app_installations WHERE release_id IS NOT NULL
                   )""",
            )
            JSONObject()
                .put("wiped", true)
                .put("partitionKey", key)
                .put("deletedPartition", deletedPartition)
                .put("deletedInstallations", deletedInstallations)
                .put("deletedRecords", deletedRecords)
                .put("deletedFiles", deletedFiles)
                .put("deletedChanges", deletedChanges)
                .put("deletedOutbox", deletedOutbox)
                .put("prunedReleases", prunedReleases)
        }
        deleteOpaqueBlobs(blobPaths)
        return result
    }

    fun clearPartition(partitionKey: String): JSONObject = wipeDeleted(partitionKey)

    fun putRelease(request: JSONObject): JSONObject {
        val releaseId = requireId(request.opt("releaseId"), "releaseId")
        val appId = requireId(request.opt("appId"), "appId")
        val version = positiveLong(request.opt("version"), "version")
        val html = request.opt("html") as? String
            ?: throw AppStoreException("INVALID_ARGUMENT", "html must be a non-empty string")
        if (html.isEmpty()) throw AppStoreException("INVALID_ARGUMENT", "html must be a non-empty string")
        val byteSize = html.toByteArray(Charsets.UTF_8).size
        if (byteSize > APP_MAX_BUNDLE_BYTES) {
            throw AppStoreException("TOO_LARGE", "Release HTML exceeds $APP_MAX_BUNDLE_BYTES bytes")
        }
        val digest = sha256Hex(html)
        if (request.has("sha256") && !request.isNull("sha256")) {
            val expectedSha = request.opt("sha256") as? String
                ?: throw AppStoreException("INVALID_ARGUMENT", "Release sha256 mismatch")
            if (expectedSha.lowercase() != digest) {
                throw AppStoreException("INVALID_ARGUMENT", "Release sha256 mismatch")
            }
        }
        val lockJson = if (request.has("lockJson") && !request.isNull("lockJson")) {
            validateJsonPayload(request.get("lockJson"), "lockJson", 256 * 1024)
        } else "{}"
        val manifestJson = if (request.has("manifestJson") && !request.isNull("manifestJson")) {
            validateJsonPayload(request.get("manifestJson"), "manifestJson", 256 * 1024)
        } else "{}"

        return db.inImmediateTransaction {
            val existing = db.query("SELECT * FROM app_releases WHERE release_id = ?", listOf(releaseId)).firstOrNull()
            if (existing != null) {
                if (existing.string("sha256") != digest) {
                    throw AppStoreException(
                        "IMMUTABLE_RELEASE_CONFLICT",
                        "Immutable release $releaseId already exists with different content",
                    )
                }
                return@inImmediateTransaction JSONObject()
                    .put("created", false)
                    .put("releaseId", existing.string("release_id"))
                    .put("appId", existing.string("app_id"))
                    .put("version", existing.long("version"))
                    .put("sha256", existing.string("sha256"))
                    .put("lockJson", existing.string("lock_json"))
                    .put("manifestJson", existing.string("manifest_json"))
                    .put("byteSize", existing.long("byte_size"))
                    .put("createdAt", existing.long("created_at"))
            }
            val timestamp = now()
            db.insert(
                """INSERT INTO app_releases
                   (release_id, app_id, version, html, sha256, lock_json, manifest_json, byte_size, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                listOf(releaseId, appId, version, html, digest, lockJson, manifestJson, byteSize.toLong(), timestamp),
            )
            JSONObject()
                .put("created", true)
                .put("releaseId", releaseId)
                .put("appId", appId)
                .put("version", version)
                .put("sha256", digest)
                .put("lockJson", lockJson)
                .put("manifestJson", manifestJson)
                .put("byteSize", byteSize)
                .put("createdAt", timestamp)
        }
    }

    fun getRelease(releaseId: String): JSONObject? {
        val id = requireId(releaseId, "releaseId")
        val row = db.query("SELECT * FROM app_releases WHERE release_id = ?", listOf(id)).firstOrNull() ?: return null
        val html = row.string("html")
        val sha = row.string("sha256")
        if (sha256Hex(html) != sha) {
            throw AppStoreException("CORRUPT_RELEASE", "Release $id failed SHA-256 verification")
        }
        return JSONObject()
            .put("releaseId", row.string("release_id"))
            .put("appId", row.string("app_id"))
            .put("version", row.long("version"))
            .put("html", html)
            .put("sha256", sha)
            .put("lockJson", row.string("lock_json"))
            .put("manifestJson", row.string("manifest_json"))
            .put("byteSize", row.long("byte_size"))
            .put("createdAt", row.long("created_at"))
    }

    private fun formatInstallation(row: SqlRow): JSONObject = JSONObject()
        .put("partitionKey", row.string("partition_key"))
        .put("installationId", row.string("installation_id"))
        .put("appId", row.string("app_id"))
        .put("title", row.string("title"))
        .put("releaseId", row.optString("release_id") ?: JSONObject.NULL)
        .put("generation", row.long("generation"))
        .put("permissionsJson", row.string("permissions_json"))
        .put("pinned", row.long("pinned") == 1L)
        .put("status", row.string("status"))
        .put("createdAt", row.long("created_at"))
        .put("updatedAt", row.long("updated_at"))

    fun putInstallation(request: JSONObject): JSONObject {
        val pKey = requireId(request.opt("partitionKey"), "partitionKey")
        val instId = requireId(request.opt("installationId"), "installationId")
        val appId = requireId(request.opt("appId"), "appId")
        val title = requireId(request.opt("title"), "title", 256)
        val releaseId = if (!request.has("releaseId") || request.isNull("releaseId")) null
        else requireId(request.get("releaseId"), "releaseId")
        val status = if (request.has("status") && !request.isNull("status")) request.optString("status") else "active"
        if (status != "active" && status != "archived") {
            throw AppStoreException("INVALID_ARGUMENT", "Invalid installation status")
        }
        val permsJson = if (request.has("permissionsJson") && !request.isNull("permissionsJson")) {
            validateJsonPayload(request.get("permissionsJson"), "permissionsJson", 64 * 1024)
        } else "{}"
        val pinned = if (request.optBoolean("pinned", false)) 1L else 0L

        return db.inImmediateTransaction {
            val timestamp = now()
            ensureActivePartition(pKey, timestamp)
            if (releaseId != null && db.query("SELECT release_id FROM app_releases WHERE release_id = ?", listOf(releaseId)).isEmpty()) {
                throw AppStoreException("NOT_FOUND", "Release $releaseId not found")
            }
            val exists = db.query(
                "SELECT generation FROM app_installations WHERE partition_key = ? AND installation_id = ?",
                listOf(pKey, instId),
            ).isNotEmpty()
            if (exists) {
                db.update(
                    """UPDATE app_installations
                       SET app_id = ?, title = ?, release_id = ?, permissions_json = ?, pinned = ?, status = ?, updated_at = ?
                       WHERE partition_key = ? AND installation_id = ?""",
                    listOf(appId, title, releaseId, permsJson, pinned, status, timestamp, pKey, instId),
                )
            } else {
                db.insert(
                    """INSERT INTO app_installations
                       (partition_key, installation_id, app_id, title, release_id, generation, permissions_json, pinned, status, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)""",
                    listOf(pKey, instId, appId, title, releaseId, permsJson, pinned, status, timestamp, timestamp),
                )
            }
            val row = db.query(
                "SELECT * FROM app_installations WHERE partition_key = ? AND installation_id = ?",
                listOf(pKey, instId),
            ).first()
            formatInstallation(row)
        }
    }

    fun getInstallation(partitionKey: String, installationId: String): JSONObject? {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        assertNotStashed(pKey)
        return db.query(
            "SELECT * FROM app_installations WHERE partition_key = ? AND installation_id = ?",
            listOf(pKey, instId),
        ).firstOrNull()?.let(::formatInstallation)
    }

    fun listInstallations(partitionKey: String, includeArchived: Boolean = false): JSONArray {
        val pKey = requireId(partitionKey, "partitionKey")
        assertNotStashed(pKey)
        val sql = if (includeArchived) {
            "SELECT * FROM app_installations WHERE partition_key = ? ORDER BY updated_at DESC, installation_id ASC"
        } else {
            "SELECT * FROM app_installations WHERE partition_key = ? AND status = 'active' ORDER BY updated_at DESC, installation_id ASC"
        }
        return JSONArray().apply {
            for (row in db.query(sql, listOf(pKey))) put(formatInstallation(row))
        }
    }

    fun deleteInstallation(partitionKey: String, installationId: String): JSONObject {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val blobPaths = ArrayList<String>()
        val result = db.inImmediateTransaction {
            assertNotStashed(pKey)
            for (row in db.query(
                "SELECT content_path FROM app_files WHERE partition_key = ? AND installation_id = ?",
                listOf(pKey, instId),
            )) {
                blobPaths.add(row.string("content_path"))
            }
            db.update(
                "DELETE FROM app_outbox WHERE partition_key = ? AND installation_id = ?",
                listOf(pKey, instId),
            )
            val deleted = db.update(
                "DELETE FROM app_installations WHERE partition_key = ? AND installation_id = ?",
                listOf(pKey, instId),
            )
            JSONObject().put("deleted", deleted > 0)
        }
        deleteOpaqueBlobs(blobPaths)
        return result
    }

    private fun resolveOpaqueFile(opaqueName: String): File {
        if (!OPAQUE_BLOB_NAME_REGEX.matches(opaqueName)) {
            throw AppStoreException("CORRUPT_FILE", "Invalid opaque file reference")
        }
        val dir = filesDir ?: throw AppStoreException("UNAVAILABLE", "File storage directory is unavailable")
        val canonicalDir = dir.canonicalFile
        val target = File(canonicalDir, opaqueName).canonicalFile
        if (target.parentFile != canonicalDir) {
            throw AppStoreException("CORRUPT_FILE", "Opaque file reference escaped sandbox directory")
        }
        return target
    }

    private fun writeOpaqueStream(stream: InputStream): Triple<String, Long, String> {
        val opaqueName = "${UUID.randomUUID()}.blob"
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(APP_FILE_STREAM_CHUNK_BYTES)
        var totalBytes = 0L

        val dir = filesDir
        if (dir == null) {
            val out = ByteArrayOutputStream()
            while (true) {
                val read = stream.read(buffer)
                if (read <= 0) break
                totalBytes += read.toLong()
                if (totalBytes > maxFileBytes.toLong()) {
                    throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
                }
                digest.update(buffer, 0, read)
                out.write(buffer, 0, read)
            }
            memoryBlobs[opaqueName] = out.toByteArray()
            return Triple(opaqueName, totalBytes, bytesToHex(digest.digest()))
        }

        if (!dir.exists()) dir.mkdirs()
        val tmpFile = File(dir, ".tmp-${UUID.randomUUID()}")
        val targetFile = resolveOpaqueFile(opaqueName)
        try {
            FileOutputStream(tmpFile).use { fos ->
                while (true) {
                    val read = stream.read(buffer)
                    if (read <= 0) break
                    totalBytes += read.toLong()
                    if (totalBytes > maxFileBytes.toLong()) {
                        throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
                    }
                    digest.update(buffer, 0, read)
                    fos.write(buffer, 0, read)
                }
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            if (!tmpFile.renameTo(targetFile)) {
                tmpFile.copyTo(targetFile, overwrite = true)
                tmpFile.delete()
            }
            return Triple(opaqueName, totalBytes, bytesToHex(digest.digest()))
        } catch (error: Throwable) {
            runCatching { tmpFile.delete() }
            runCatching { targetFile.delete() }
            throw error
        }
    }

    private fun readOpaqueBytes(opaqueName: String, expectedSize: Long, expectedSha256: String): ByteArray {
        if (!OPAQUE_BLOB_NAME_REGEX.matches(opaqueName)) {
            throw AppStoreException("CORRUPT_FILE", "Invalid opaque file reference")
        }
        val digest = MessageDigest.getInstance("SHA-256")
        val dir = filesDir
        val bytes = if (dir == null) {
            val raw = memoryBlobs[opaqueName]
                ?: throw AppStoreException("CORRUPT_FILE", "Missing opaque file blob")
            if (raw.size.toLong() > maxFileBytes.toLong()) {
                throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
            }
            digest.update(raw)
            raw
        } else {
            val target = resolveOpaqueFile(opaqueName)
            if (!target.isFile) throw AppStoreException("CORRUPT_FILE", "Missing opaque file blob")
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(APP_FILE_STREAM_CHUNK_BYTES)
            var totalBytes = 0L
            FileInputStream(target).use { fis ->
                while (true) {
                    val read = fis.read(buffer)
                    if (read <= 0) break
                    totalBytes += read.toLong()
                    if (totalBytes > maxFileBytes.toLong()) {
                        throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
                    }
                    digest.update(buffer, 0, read)
                    out.write(buffer, 0, read)
                }
            }
            out.toByteArray()
        }
        if (bytes.size.toLong() != expectedSize || bytesToHex(digest.digest()) != expectedSha256) {
            throw AppStoreException("CORRUPT_FILE", "File failed SHA-256 integrity verification")
        }
        return bytes
    }

    private fun deleteOpaqueBlobs(names: List<String>) {
        for (opaqueName in names) {
            if (!OPAQUE_BLOB_NAME_REGEX.matches(opaqueName)) continue
            if (filesDir == null) {
                memoryBlobs.remove(opaqueName)
            } else {
                runCatching { resolveOpaqueFile(opaqueName).delete() }
            }
        }
    }

    private fun formatFileMeta(row: SqlRow): JSONObject = JSONObject()
        .put("partitionKey", row.string("partition_key"))
        .put("installationId", row.string("installation_id"))
        .put("path", row.string("path"))
        .put("mime", row.string("mime"))
        .put("sizeBytes", row.long("size_bytes"))
        .put("sha256", row.string("sha256"))
        .put("updatedAt", row.long("updated_at"))

    fun filesList(
        partitionKey: String,
        installationId: String,
        prefix: String? = null,
        limit: Int = 500,
        offset: Int = 0,
    ): JSONArray {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val pref = optionalPrefix(prefix)
        val lim = positiveLong(limit, "limit", 2000)
        val off = nonNegativeLong(offset, "offset")
        assertNotStashed(pKey)
        val rows = if (pref != null) {
            db.query(
                """SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at
                   FROM app_files
                   WHERE partition_key = ? AND installation_id = ? AND substr(path, 1, ?) = ?
                   ORDER BY path ASC LIMIT ? OFFSET ?""",
                listOf(pKey, instId, pref.codePointCount(0, pref.length).toLong(), pref, lim, off),
            )
        } else {
            db.query(
                """SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at
                   FROM app_files
                   WHERE partition_key = ? AND installation_id = ?
                   ORDER BY path ASC LIMIT ? OFFSET ?""",
                listOf(pKey, instId, lim, off),
            )
        }
        return JSONArray().apply { for (row in rows) put(formatFileMeta(row)) }
    }

    fun filesStat(partitionKey: String, installationId: String, path: String): JSONObject? {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val relPath = requireRelativeFilePath(path, "path")
        assertNotStashed(pKey)
        return db.query(
            """SELECT partition_key, installation_id, path, mime, size_bytes, sha256, updated_at
               FROM app_files
               WHERE partition_key = ? AND installation_id = ? AND path = ?""",
            listOf(pKey, instId, relPath),
        ).firstOrNull()?.let(::formatFileMeta)
    }

    fun filesWriteStream(
        partitionKey: String,
        installationId: String,
        path: String,
        stream: InputStream,
        mime: String? = null,
        fallbackMime: String = "application/octet-stream",
    ): JSONObject {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val relPath = requireRelativeFilePath(path, "path")
        val resolvedMime = resolveMime(mime, relPath, fallbackMime)
        assertNotStashed(pKey)
        assertInstallationExists(pKey, instId)

        var newBlobName: String? = null
        var oldBlobName: String? = null
        try {
            val (opaqueName, sizeBytes, digestHex) = writeOpaqueStream(stream)
            newBlobName = opaqueName

            val result = db.inImmediateTransaction {
                assertNotStashed(pKey)
                assertInstallationExists(pKey, instId)
                val existing = db.query(
                    """SELECT content_path, size_bytes FROM app_files
                       WHERE partition_key = ? AND installation_id = ? AND path = ?""",
                    listOf(pKey, instId, relPath),
                ).firstOrNull()
                val currentTotal = db.query(
                    """SELECT COALESCE(SUM(size_bytes), 0) AS total FROM app_files
                       WHERE partition_key = ? AND installation_id = ?""",
                    listOf(pKey, instId),
                ).first().long("total")
                val existingSize = existing?.long("size_bytes") ?: 0L
                val projected = currentTotal - existingSize + sizeBytes
                if (projected > maxInstallationFileBytes) {
                    throw AppStoreException(
                        "QUOTA_EXCEEDED",
                        "Installation file quota exceeded ($projected > $maxInstallationFileBytes bytes)",
                    )
                }

                val timestamp = now()
                if (existing != null) {
                    oldBlobName = existing.string("content_path")
                    db.update(
                        """UPDATE app_files
                           SET mime = ?, size_bytes = ?, sha256 = ?, content_path = ?, updated_at = ?
                           WHERE partition_key = ? AND installation_id = ? AND path = ?""",
                        listOf(resolvedMime, sizeBytes, digestHex, opaqueName, timestamp, pKey, instId, relPath),
                    )
                } else {
                    db.insert(
                        """INSERT INTO app_files
                           (partition_key, installation_id, path, mime, size_bytes, sha256, content_path, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                        listOf(pKey, instId, relPath, resolvedMime, sizeBytes, digestHex, opaqueName, timestamp),
                    )
                }

                JSONObject()
                    .put("partitionKey", pKey)
                    .put("installationId", instId)
                    .put("path", relPath)
                    .put("mime", resolvedMime)
                    .put("sizeBytes", sizeBytes)
                    .put("sha256", digestHex)
                    .put("updatedAt", timestamp)
            }
            oldBlobName?.let { deleteOpaqueBlobs(listOf(it)) }
            return result
        } catch (error: Throwable) {
            newBlobName?.let { deleteOpaqueBlobs(listOf(it)) }
            throw error
        }
    }

    fun filesWrite(request: JSONObject): JSONObject {
        val pKey = requireId(request.opt("partitionKey"), "partitionKey")
        val instId = requireId(request.opt("installationId"), "installationId")
        val relPath = requireRelativeFilePath(request.opt("path"), "path")
        val content = request.opt("content") as? String
            ?: throw AppStoreException("INVALID_ARGUMENT", "File content must be a string")
        val encoding = if (request.has("encoding") && !request.isNull("encoding")) {
            request.optString("encoding")
        } else "utf8"
        val rawMime = if (request.has("mime") && !request.isNull("mime")) request.optString("mime") else null

        val bytes: ByteArray
        val fallbackMime: String
        when (encoding) {
            "utf8" -> {
                fallbackMime = "text/plain; charset=utf-8"
                bytes = content.toByteArray(Charsets.UTF_8)
                if (bytes.size > maxFileBytes) {
                    throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
                }
            }
            "base64" -> {
                fallbackMime = "application/octet-stream"
                val cleaned = content.filterNot { it.isWhitespace() }
                if ((cleaned.length * 3) / 4 > maxFileBytes + 3) {
                    throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
                }
                bytes = try {
                    Base64.getDecoder().decode(cleaned)
                } catch (_: IllegalArgumentException) {
                    throw AppStoreException("INVALID_ARGUMENT", "Invalid base64 content")
                }
                if (bytes.size > maxFileBytes) {
                    throw AppStoreException("TOO_LARGE", "File exceeds $maxFileBytes byte limit")
                }
            }
            else -> throw AppStoreException("INVALID_ARGUMENT", "Unsupported file encoding")
        }
        return ByteArrayInputStream(bytes).use { stream ->
            filesWriteStream(pKey, instId, relPath, stream, rawMime, fallbackMime)
        }
    }

    fun filesRead(
        partitionKey: String,
        installationId: String,
        path: String,
        encoding: String = "utf8",
    ): JSONObject? {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val relPath = requireRelativeFilePath(path, "path")
        if (encoding != "utf8" && encoding != "base64") {
            throw AppStoreException("INVALID_ARGUMENT", "Unsupported file encoding")
        }
        assertNotStashed(pKey)
        val row = db.query(
            """SELECT partition_key, installation_id, path, mime, size_bytes, sha256, content_path, updated_at
               FROM app_files
               WHERE partition_key = ? AND installation_id = ? AND path = ?""",
            listOf(pKey, instId, relPath),
        ).firstOrNull() ?: return null
        val bytes = readOpaqueBytes(row.string("content_path"), row.long("size_bytes"), row.string("sha256"))
        val encodedContent = if (encoding == "base64") {
            Base64.getEncoder().encodeToString(bytes)
        } else {
            String(bytes, Charsets.UTF_8)
        }
        return formatFileMeta(row)
            .put("encoding", encoding)
            .put("content", encodedContent)
    }

    fun openFileStream(partitionKey: String, installationId: String, path: String): InputStream? {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val relPath = requireRelativeFilePath(path, "path")
        assertNotStashed(pKey)
        val row = db.query(
            """SELECT content_path FROM app_files
               WHERE partition_key = ? AND installation_id = ? AND path = ?""",
            listOf(pKey, instId, relPath),
        ).firstOrNull() ?: return null
        val opaqueName = row.string("content_path")
        return if (filesDir == null) {
            memoryBlobs[opaqueName]?.let(::ByteArrayInputStream)
        } else {
            val file = resolveOpaqueFile(opaqueName)
            if (file.isFile) FileInputStream(file) else null
        }
    }

    fun filesRemove(partitionKey: String, installationId: String, path: String): JSONObject {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val relPath = requireRelativeFilePath(path, "path")
        var removedBlob: String? = null
        val removed = db.inImmediateTransaction {
            assertNotStashed(pKey)
            val existing = db.query(
                """SELECT content_path FROM app_files
                   WHERE partition_key = ? AND installation_id = ? AND path = ?""",
                listOf(pKey, instId, relPath),
            ).firstOrNull() ?: return@inImmediateTransaction false
            db.update(
                "DELETE FROM app_files WHERE partition_key = ? AND installation_id = ? AND path = ?",
                listOf(pKey, instId, relPath),
            )
            removedBlob = existing.string("content_path")
            true
        }
        removedBlob?.let { deleteOpaqueBlobs(listOf(it)) }
        return JSONObject().put("removed", removed)
    }

    private fun formatRecord(row: SqlRow): JSONObject = JSONObject()
        .put("partitionKey", row.string("partition_key"))
        .put("installationId", row.string("installation_id"))
        .put("collection", row.string("collection"))
        .put("recordKey", row.string("record_key"))
        .put("valueJson", row.optString("value_json") ?: JSONObject.NULL)
        .put("revision", row.long("revision"))
        .put("deleted", row.long("deleted") == 1L)
        .put("updatedAt", row.long("updated_at"))

    fun getRecord(
        partitionKey: String,
        installationId: String,
        collection: String,
        recordKey: String,
        includeDeleted: Boolean = false,
    ): JSONObject? {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val col = requireId(collection, "collection")
        val recKey = requireId(recordKey, "recordKey")
        assertNotStashed(pKey)
        val row = db.query(
            """SELECT * FROM app_records
               WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ?""",
            listOf(pKey, instId, col, recKey),
        ).firstOrNull() ?: return null
        if (row.long("deleted") == 1L && !includeDeleted) return null
        return formatRecord(row)
    }

    fun listRecords(
        partitionKey: String,
        installationId: String,
        collection: String,
        includeDeleted: Boolean = false,
        limit: Int = 500,
        offset: Int = 0,
    ): JSONArray {
        val pKey = requireId(partitionKey, "partitionKey")
        val instId = requireId(installationId, "installationId")
        val col = requireId(collection, "collection")
        val lim = positiveLong(limit, "limit", 2000)
        val off = nonNegativeLong(offset, "offset")
        assertNotStashed(pKey)
        val sql = if (includeDeleted) {
            """SELECT * FROM app_records
               WHERE partition_key = ? AND installation_id = ? AND collection = ?
               ORDER BY record_key ASC LIMIT ? OFFSET ?"""
        } else {
            """SELECT * FROM app_records
               WHERE partition_key = ? AND installation_id = ? AND collection = ? AND deleted = 0
               ORDER BY record_key ASC LIMIT ? OFFSET ?"""
        }
        return JSONArray().apply {
            for (row in db.query(sql, listOf(pKey, instId, col, lim, off))) put(formatRecord(row))
        }
    }

    private fun insertOutboxInternal(
        partitionKey: String,
        installationId: String,
        clientOpId: String?,
        collection: String,
        recordKey: String,
        op: String,
        baseRevision: Long,
        payloadJson: String?,
        timestamp: Long,
    ): Long {
        val opId = if (clientOpId != null) requireId(clientOpId, "clientOpId") else UUID.randomUUID().toString()
        val existing = db.query(
            "SELECT outbox_id FROM app_outbox WHERE partition_key = ? AND client_op_id = ?",
            listOf(partitionKey, opId),
        ).firstOrNull()
        if (existing != null) return existing.long("outbox_id")
        return db.insert(
            """INSERT INTO app_outbox
               (partition_key, installation_id, client_op_id, collection, record_key, op, base_revision, payload_json, status, attempts, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)""",
            listOf(partitionKey, installationId, opId, collection, recordKey, op, baseRevision, payloadJson, timestamp, timestamp),
        )
    }

    private fun applyWriteOp(pKey: String, instId: String, opObj: JSONObject, defaultEnqueue: Boolean): JSONObject {
        val opType = if (opObj.optString("op") == "delete") "delete" else "put"
        val col = requireId(opObj.opt("collection"), "collection")
        val recKey = requireId(opObj.opt("recordKey"), "recordKey")
        val expected = optionalRevision(opObj)
        val enqueue = if (opObj.has("enqueueOutbox") && !opObj.isNull("enqueueOutbox")) {
            opObj.getBoolean("enqueueOutbox")
        } else defaultEnqueue
        val valueJson = if (opType == "put") {
            if (!opObj.has("valueJson")) throw AppStoreException("INVALID_ARGUMENT", "Missing valueJson")
            validateJsonPayload(opObj.get("valueJson"), "valueJson", APP_MAX_RECORD_BYTES)
        } else null
        val deletedFlag = if (opType == "delete") 1L else 0L
        val timestamp = now()

        val baseRevision: Long
        val nextRevision: Long
        when {
            expected == 0L -> {
                baseRevision = 0L
                val inserted = db.update(
                    """INSERT OR IGNORE INTO app_records
                       (partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at)
                       VALUES (?, ?, ?, ?, ?, 1, ?, ?)""",
                    listOf(pKey, instId, col, recKey, valueJson, deletedFlag, timestamp),
                )
                if (inserted != 1) {
                    throw AppStoreException("CONFLICT", "Record $col/$recKey already exists (expected revision 0)")
                }
                nextRevision = 1L
            }
            expected != null -> {
                baseRevision = expected
                val updated = db.update(
                    """UPDATE app_records
                       SET value_json = ?, revision = revision + 1, deleted = ?, updated_at = ?
                       WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ? AND revision = ?""",
                    listOf(valueJson, deletedFlag, timestamp, pKey, instId, col, recKey, expected),
                )
                if (updated != 1) {
                    throw AppStoreException("CONFLICT", "Record $col/$recKey revision conflict (expected $expected)")
                }
                nextRevision = expected + 1L
            }
            else -> {
                val existing = db.query(
                    """SELECT revision FROM app_records
                       WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ?""",
                    listOf(pKey, instId, col, recKey),
                ).firstOrNull()
                if (existing == null) {
                    baseRevision = 0L
                    nextRevision = 1L
                    db.insert(
                        """INSERT INTO app_records
                           (partition_key, installation_id, collection, record_key, value_json, revision, deleted, updated_at)
                           VALUES (?, ?, ?, ?, ?, 1, ?, ?)""",
                        listOf(pKey, instId, col, recKey, valueJson, deletedFlag, timestamp),
                    )
                } else {
                    baseRevision = existing.long("revision")
                    if (baseRevision >= APP_MAX_SAFE_REVISION) throw AppStoreException("CONFLICT", "Revision limit reached")
                    nextRevision = baseRevision + 1L
                    db.update(
                        """UPDATE app_records
                           SET value_json = ?, revision = ?, deleted = ?, updated_at = ?
                           WHERE partition_key = ? AND installation_id = ? AND collection = ? AND record_key = ?""",
                        listOf(valueJson, nextRevision, deletedFlag, timestamp, pKey, instId, col, recKey),
                    )
                }
            }
        }

        val changeSeq = db.insert(
            """INSERT INTO app_changes
               (partition_key, installation_id, collection, record_key, op, revision, value_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            listOf(pKey, instId, col, recKey, opType, nextRevision, valueJson, timestamp),
        )

        val clientOpId = if (opObj.has("clientOpId") && !opObj.isNull("clientOpId")) opObj.optString("clientOpId") else null
        val outboxId = if (enqueue) {
            insertOutboxInternal(pKey, instId, clientOpId, col, recKey, opType, baseRevision, valueJson, timestamp)
        } else null

        return JSONObject()
            .put("partitionKey", pKey)
            .put("installationId", instId)
            .put("collection", col)
            .put("recordKey", recKey)
            .put("valueJson", valueJson ?: JSONObject.NULL)
            .put("revision", nextRevision)
            .put("deleted", opType == "delete")
            .put("updatedAt", timestamp)
            .put("changeSeq", changeSeq)
            .put("outboxId", outboxId ?: JSONObject.NULL)
    }

    fun putRecord(request: JSONObject): JSONObject {
        val pKey = requireId(request.opt("partitionKey"), "partitionKey")
        val instId = requireId(request.opt("installationId"), "installationId")
        val op = JSONObject(request.toString()).put("op", "put")
        return db.inImmediateTransaction {
            assertNotStashed(pKey)
            assertInstallationExists(pKey, instId)
            applyWriteOp(pKey, instId, op, request.optBoolean("enqueueOutbox", false))
        }
    }

    fun deleteRecord(request: JSONObject): JSONObject {
        val pKey = requireId(request.opt("partitionKey"), "partitionKey")
        val instId = requireId(request.opt("installationId"), "installationId")
        val op = JSONObject(request.toString()).put("op", "delete")
        return db.inImmediateTransaction {
            assertNotStashed(pKey)
            assertInstallationExists(pKey, instId)
            applyWriteOp(pKey, instId, op, request.optBoolean("enqueueOutbox", false))
        }
    }

    fun batchWrite(request: JSONObject): JSONArray {
        val pKey = requireId(request.opt("partitionKey"), "partitionKey")
        val instId = requireId(request.opt("installationId"), "installationId")
        val ops = request.optJSONArray("ops")
            ?: throw AppStoreException("INVALID_ARGUMENT", "ops must contain 1..$APP_MAX_BATCH_OPS operations")
        if (ops.length() == 0 || ops.length() > APP_MAX_BATCH_OPS) {
            throw AppStoreException("INVALID_ARGUMENT", "ops must contain 1..$APP_MAX_BATCH_OPS operations")
        }
        val defaultEnqueue = request.optBoolean("enqueueOutbox", false)
        return db.inImmediateTransaction {
            assertNotStashed(pKey)
            assertInstallationExists(pKey, instId)
            val results = JSONArray()
            for (index in 0 until ops.length()) {
                val item = ops.optJSONObject(index)
                    ?: throw AppStoreException("INVALID_ARGUMENT", "Invalid batch op at index $index")
                val opType = item.optString("op")
                if (opType != "put" && opType != "delete") {
                    throw AppStoreException("INVALID_ARGUMENT", "Each batch op must specify op put or delete")
                }
                results.put(applyWriteOp(pKey, instId, item, defaultEnqueue))
            }
            results
        }
    }

    fun listChanges(partitionKey: String, afterSeq: Long = 0L, limit: Int = 100, installationId: String? = null): JSONArray {
        val pKey = requireId(partitionKey, "partitionKey")
        val after = nonNegativeLong(afterSeq, "afterSeq")
        val lim = positiveLong(limit, "limit", 1000)
        assertNotStashed(pKey)
        val rows = if (installationId != null) {
            val instId = requireId(installationId, "installationId")
            db.query(
                """SELECT * FROM app_changes
                   WHERE partition_key = ? AND installation_id = ? AND seq > ?
                   ORDER BY seq ASC LIMIT ?""",
                listOf(pKey, instId, after, lim),
            )
        } else {
            db.query(
                """SELECT * FROM app_changes
                   WHERE partition_key = ? AND seq > ?
                   ORDER BY seq ASC LIMIT ?""",
                listOf(pKey, after, lim),
            )
        }
        return JSONArray().apply {
            for (row in rows) {
                put(
                    JSONObject()
                        .put("seq", row.long("seq"))
                        .put("partitionKey", row.string("partition_key"))
                        .put("installationId", row.string("installation_id"))
                        .put("collection", row.string("collection"))
                        .put("recordKey", row.string("record_key"))
                        .put("op", row.string("op"))
                        .put("revision", row.long("revision"))
                        .put("valueJson", row.optString("value_json") ?: JSONObject.NULL)
                        .put("createdAt", row.long("created_at")),
                )
            }
        }
    }

    private fun formatOutbox(row: SqlRow): JSONObject = JSONObject()
        .put("outboxId", row.long("outbox_id"))
        .put("partitionKey", row.string("partition_key"))
        .put("installationId", row.string("installation_id"))
        .put("clientOpId", row.string("client_op_id"))
        .put("collection", row.string("collection"))
        .put("recordKey", row.string("record_key"))
        .put("op", row.string("op"))
        .put("baseRevision", row.long("base_revision"))
        .put("payloadJson", row.optString("payload_json") ?: JSONObject.NULL)
        .put("status", row.string("status"))
        .put("attempts", row.long("attempts"))
        .put("lastError", row.optString("last_error") ?: JSONObject.NULL)
        .put("createdAt", row.long("created_at"))
        .put("updatedAt", row.long("updated_at"))

    fun enqueueOutbox(request: JSONObject): JSONObject {
        val pKey = requireId(request.opt("partitionKey"), "partitionKey")
        val instId = requireId(request.opt("installationId"), "installationId")
        val col = requireId(request.opt("collection"), "collection")
        val recKey = requireId(request.opt("recordKey"), "recordKey")
        val op = request.optString("op")
        if (op != "put" && op != "delete") throw AppStoreException("INVALID_ARGUMENT", "Invalid outbox op")
        val baseRevision = if (request.has("baseRevision") && !request.isNull("baseRevision")) {
            nonNegativeLong(request.get("baseRevision"), "baseRevision")
        } else 0L
        val payload = if (!request.has("payloadJson") || request.isNull("payloadJson")) null
        else validateJsonPayload(request.get("payloadJson"), "payloadJson", APP_MAX_RECORD_BYTES)
        val clientOpId = if (request.has("clientOpId") && !request.isNull("clientOpId")) {
            request.optString("clientOpId")
        } else null

        return db.inImmediateTransaction {
            val timestamp = now()
            assertNotStashed(pKey)
            assertInstallationExists(pKey, instId)
            val id = insertOutboxInternal(pKey, instId, clientOpId, col, recKey, op, baseRevision, payload, timestamp)
            formatOutbox(db.query("SELECT * FROM app_outbox WHERE outbox_id = ?", listOf(id)).first())
        }
    }

    fun peekOutbox(
        partitionKey: String,
        limit: Int = 50,
        installationId: String? = null,
        includeFailed: Boolean = true,
    ): JSONArray {
        val pKey = requireId(partitionKey, "partitionKey")
        val lim = positiveLong(limit, "limit", 500)
        assertNotStashed(pKey)
        val statusClause = if (includeFailed) "status IN ('pending', 'failed')" else "status = 'pending'"
        val rows = if (installationId != null) {
            val instId = requireId(installationId, "installationId")
            db.query(
                """SELECT * FROM app_outbox
                   WHERE partition_key = ? AND installation_id = ? AND $statusClause
                   ORDER BY outbox_id ASC LIMIT ?""",
                listOf(pKey, instId, lim),
            )
        } else {
            db.query(
                """SELECT * FROM app_outbox
                   WHERE partition_key = ? AND $statusClause
                   ORDER BY outbox_id ASC LIMIT ?""",
                listOf(pKey, lim),
            )
        }
        return JSONArray().apply { for (row in rows) put(formatOutbox(row)) }
    }

    fun ackOutbox(partitionKey: String, outboxIds: List<Long>): JSONObject {
        val pKey = requireId(partitionKey, "partitionKey")
        return db.inImmediateTransaction {
            assertNotStashed(pKey)
            var acked = 0
            for (rawId in outboxIds) {
                val id = positiveLong(rawId, "outboxId")
                acked += db.update(
                    "DELETE FROM app_outbox WHERE partition_key = ? AND outbox_id = ?",
                    listOf(pKey, id),
                )
            }
            JSONObject().put("acked", acked)
        }
    }

    fun failOutbox(partitionKey: String, outboxId: Long, errorMessage: String): JSONObject {
        val pKey = requireId(partitionKey, "partitionKey")
        val id = positiveLong(outboxId, "outboxId")
        val message = errorMessage.take(512)
        return db.inImmediateTransaction {
            assertNotStashed(pKey)
            val updated = db.update(
                """UPDATE app_outbox
                   SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
                   WHERE partition_key = ? AND outbox_id = ?""",
                listOf(message, now(), pKey, id),
            )
            JSONObject().put("updated", updated == 1)
        }
    }
}

private class AndroidSqliteBackend(private val database: SQLiteDatabase) : AppSqlBackend {
    override fun exec(sql: String) {
        if (sql.trimStart().startsWith("PRAGMA", ignoreCase = true) && sql.contains('=')) {
            database.rawQuery(sql, null).use { }
        } else {
            database.execSQL(sql)
        }
    }

    override fun query(sql: String, args: List<Any?>): List<SqlRow> {
        val stringArgs = args.map { it?.toString() }.toTypedArray()
        database.rawQuery(sql, stringArgs).use { cursor ->
            val columns = cursor.columnNames
            val rows = ArrayList<SqlRow>(cursor.count)
            while (cursor.moveToNext()) {
                val map = HashMap<String, Any?>(columns.size)
                for (index in columns.indices) {
                    map[columns[index]] = when (cursor.getType(index)) {
                        android.database.Cursor.FIELD_TYPE_NULL -> null
                        android.database.Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(index)
                        android.database.Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(index)
                        android.database.Cursor.FIELD_TYPE_STRING -> cursor.getString(index)
                        android.database.Cursor.FIELD_TYPE_BLOB -> cursor.getBlob(index)
                        else -> null
                    }
                }
                rows.add(SqlRow(map))
            }
            return rows
        }
    }

    override fun update(sql: String, args: List<Any?>): Int = database.compileStatement(sql).use { stmt ->
        args.forEachIndexed { index, value -> DatabaseUtils.bindObjectToProgram(stmt, index + 1, value) }
        stmt.executeUpdateDelete()
    }

    override fun insert(sql: String, args: List<Any?>): Long = database.compileStatement(sql).use { stmt ->
        args.forEachIndexed { index, value -> DatabaseUtils.bindObjectToProgram(stmt, index + 1, value) }
        stmt.executeInsert()
    }

    override fun <T> inImmediateTransaction(block: () -> T): T {
        database.beginTransactionNonExclusive()
        return try {
            val result = block()
            database.setTransactionSuccessful()
            result
        } finally {
            database.endTransaction()
        }
    }
}

internal class AppDataStore(context: Context) : SQLiteOpenHelper(
    context,
    File(context.noBackupFilesDir, "fioly-apps.db").absolutePath,
    null,
    2,
) {
    private val appFilesDir: File = File(context.filesDir, "app-files").apply { mkdirs() }

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.enableWriteAheadLogging()
        db.setForeignKeyConstraintsEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        for (statement in AppDataSchema.statements) db.execSQL(statement)
    }

    override fun onOpen(db: SQLiteDatabase) {
        super.onOpen(db)
        db.rawQuery("PRAGMA journal_mode = WAL", null).use { }
        db.execSQL("PRAGMA synchronous = NORMAL")
        db.execSQL("PRAGMA foreign_keys = ON")
        db.rawQuery("PRAGMA busy_timeout = 5000", null).use { }
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        for (statement in AppDataSchema.statements) db.execSQL(statement)
    }

    val engine: AppDataEngine
        get() = AppDataEngine(AndroidSqliteBackend(writableDatabase), filesDir = appFilesDir)
}
