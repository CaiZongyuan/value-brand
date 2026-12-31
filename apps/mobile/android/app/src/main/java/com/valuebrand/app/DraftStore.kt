package com.valuebrand.app

import android.content.Context
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject
import java.io.File

internal data class DraftKey(val owner: MobileOwner, val roomId: String) {
    val arguments get() = arrayOf(owner.server, owner.serverId, owner.userId, roomId)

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
        val number = request.get("revision") as Number
        revision = number.toLong()
        require(revision in 0 until 9007199254740991L && number.toDouble() == revision.toDouble())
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

internal class DraftStore(context: Context) : SQLiteOpenHelper(
    context, File(context.noBackupFilesDir, "fioly-drafts.db").absolutePath, null, 1,
) {
    override fun onCreate(db: SQLiteDatabase) = db.execSQL(DraftSql.create)
    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = error("Unsupported draft schema")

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
        writableDatabase.compileStatement(change.sql).use { statement ->
            change.arguments.forEachIndexed { index, value -> DatabaseUtils.bindObjectToProgram(statement, index + 1, value) }
            check(statement.executeUpdateDelete() == 1) { "Draft revision changed" }
        }
        return JSONObject().put("revision", change.revision + 1)
    }
}
