package com.valuebrand.app

import android.content.Context
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject
import java.io.File

internal data class DraftKey(val owner: MobileOwner, val roomId: String) {
    val arguments get() = owner.arguments + roomId

    companion object {
        fun from(request: JSONObject, login: StoredLogin): DraftKey {
            require(MobileOwner.from(request) == login.owner)
            return DraftKey(login.owner, request.requiredString("roomId"))
        }
    }
}

internal class DraftChange(key: DraftKey, request: JSONObject, generation: String) {
    val revision: Long
    val sql: String
    val arguments: List<Any?>

    init {
        require(request.requiredString("generation") == generation)
        revision = request.number("revision")
        require(revision < 9007199254740991L)
        val raw = request.get("value")
        val value = if (raw === JSONObject.NULL) null else raw as String
        sql = if (revision == 0L) DraftSql.insert else DraftSql.update
        arguments = buildList {
            add(value)
            addAll(key.arguments)
            if (revision != 0L) add(revision)
        }
    }
}

internal object DraftSql {
    const val create = """CREATE TABLE drafts (
        server TEXT NOT NULL, server_id TEXT NOT NULL, user_id TEXT NOT NULL, room_id TEXT NOT NULL,
        revision INTEGER NOT NULL, value TEXT, PRIMARY KEY (server, server_id, user_id, room_id)
    )"""
    private const val scope = "server = ? AND server_id = ? AND user_id = ? AND room_id = ?"
    const val read = "SELECT revision, value FROM drafts WHERE $scope"
    const val insert = "INSERT OR IGNORE INTO drafts (value, server, server_id, user_id, room_id, revision) VALUES (?, ?, ?, ?, ?, 1)"
    const val update = "UPDATE drafts SET value = ?, revision = revision + 1 WHERE $scope AND revision = ?"
}

internal object SyncSql {
    const val create = """CREATE TABLE sync_cursors (
        server TEXT NOT NULL, server_id TEXT NOT NULL, user_id TEXT NOT NULL,
        cursor INTEGER NOT NULL, PRIMARY KEY (server, server_id, user_id)
    )"""
    const val read = "SELECT cursor FROM sync_cursors WHERE server = ?1 AND server_id = ?2 AND user_id = ?3"
    // A single conditional write also covers the first commit on pre-UPSERT Android versions.
    const val commit = """INSERT OR REPLACE INTO sync_cursors (server, server_id, user_id, cursor)
        SELECT ?1, ?2, ?3, ?4 WHERE COALESCE(($read), 0) = ?5"""

    fun arguments(request: JSONObject, login: StoredLogin, generation: String): List<Any> {
        require(request.requiredString("generation") == generation && MobileOwner.from(request) == login.owner)
        return login.owner.arguments.toList() + request.number("cursor") + request.number("expected")
    }
}

internal class DraftStore(context: Context) : SQLiteOpenHelper(
    context, File(context.noBackupFilesDir, "fioly-drafts.db").absolutePath, null, 2,
) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(DraftSql.create)
        db.execSQL(SyncSql.create)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        check(oldVersion == 1 && newVersion == 2)
        db.execSQL(SyncSql.create)
    }

    fun cursor(owner: MobileOwner): Long = readableDatabase.rawQuery(SyncSql.read, owner.arguments).use { rows ->
        if (rows.moveToFirst()) rows.getLong(0) else 0L
    }

    fun commitSync(request: JSONObject, login: StoredLogin, generation: String): Boolean =
        write(SyncSql.commit, SyncSql.arguments(request, login, generation))

    fun open(key: DraftKey, generation: String): JSONObject {
        val result = JSONObject().put("generation", generation)
        readableDatabase.rawQuery(DraftSql.read, key.arguments).use { cursor ->
            if (!cursor.moveToFirst()) return result.put("revision", 0)
            result.put("revision", cursor.getLong(0))
            if (!cursor.isNull(1)) result.put("value", cursor.getString(1))
        }
        return result
    }

    fun save(change: DraftChange): JSONObject {
        check(write(change.sql, change.arguments)) { "Draft revision changed" }
        return JSONObject().put("revision", change.revision + 1)
    }

    private fun write(sql: String, arguments: List<Any?>): Boolean = writableDatabase.compileStatement(sql).use { statement ->
        arguments.forEachIndexed { index, value -> DatabaseUtils.bindObjectToProgram(statement, index + 1, value) }
        statement.executeUpdateDelete() == 1
    }
}
