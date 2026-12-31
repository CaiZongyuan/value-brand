package com.valuebrand.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.sql.Connection
import java.sql.DriverManager
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

class DraftStoreTest {
    @get:Rule val directory = TemporaryFolder()
    private val key = DraftKey(MobileOwner("https://app.test", "one", "alice"), "main")
    private val json = """{ "text": "今天🌿", "clientMessageId": "opaque", "future": [1] }"""

    private fun open(file: String): Connection = DriverManager.getConnection("jdbc:sqlite:" + file)

    private fun Connection.read(target: DraftKey): Pair<Long, String?> = prepareStatement(DraftSql.read).use { statement ->
        target.arguments.forEachIndexed { i, value -> statement.setString(i + 1, value) }
        statement.executeQuery().use { result ->
            if (result.next()) result.getLong(1) to result.getString(2) else 0L to null
        }
    }

    private fun Connection.save(target: DraftKey, revision: Long, value: String?): Int {
        val request = JSONObject().put("generation", "active").put("revision", revision).put("value", value ?: JSONObject.NULL)
        val change = DraftChange(target, request, "active")
        return prepareStatement(change.sql).use { statement ->
            change.arguments.forEachIndexed { index, part -> statement.setObject(index + 1, part) }
            statement.executeUpdate()
        }
    }

    private fun Connection.cursor(owner: MobileOwner): Long = prepareStatement(SyncSql.read).use { statement ->
        owner.arguments.forEachIndexed { index, value -> statement.setString(index + 1, value) }
        statement.executeQuery().use { if (it.next()) it.getLong(1) else 0L }
    }

    private fun checkpoint(owner: MobileOwner, expected: Any, cursor: Any) = JSONObject()
        .put("server", owner.server).put("serverId", owner.serverId).put("userId", owner.userId)
        .put("generation", "active").put("expected", expected).put("cursor", cursor)

    private fun login(owner: MobileOwner) = StoredLogin.decode(JSONObject().put("server", owner.server)
        .put("serverId", owner.serverId).put("user", JSONObject().put("id", owner.userId))
        .put("token", "test-only").toString(), debug = false)

    private fun Connection.commitCursor(owner: MobileOwner, expected: Long, cursor: Long): Boolean {
        val arguments = SyncSql.arguments(checkpoint(owner, expected, cursor), login(owner), "active")
        return prepareStatement(SyncSql.commit).use { statement ->
            arguments.forEachIndexed { index, value -> statement.setObject(index + 1, value) }
            statement.executeUpdate() == 1
        }
    }

    @Test fun migratingVersionOnePreservesDraftsAndTombstonesAcrossCursorChanges() {
        val path = directory.newFile().absolutePath
        val deleted = key.copy(roomId = "deleted")
        open(path).use { db ->
            db.createStatement().use { it.execute(DraftSql.create) }
            db.save(key, 0, json)
            db.save(deleted, 0, null)
        }
        open(path).use { db ->
            db.createStatement().use { it.execute(SyncSql.create) }
            assertEquals(0L, db.cursor(key.owner))
            assertEquals(false, db.commitCursor(key.owner, 7, 20))
            assertEquals(true, db.commitCursor(key.owner, 0, 20))
            assertEquals(false, db.commitCursor(key.owner, 0, 10))
        }
        open(path).use { db ->
            assertEquals(20L, db.cursor(key.owner))
            assertEquals(true, db.commitCursor(key.owner, 20, 0))
            assertEquals(0L, db.cursor(key.owner))
            assertEquals(true, db.commitCursor(key.owner, 0, 9007199254740991L))
            assertEquals(9007199254740991L, db.cursor(key.owner))
            assertEquals(1L to json, db.read(key))
            assertEquals(1L to null, db.read(deleted))
            assertEquals(1, db.save(key, 1, null))
        }
    }

    @Test fun syncCannotCrossOwnersOrLoginGenerations() {
        val owner = key.owner
        val active = login(owner)
        val others = listOf(owner.copy(server = "https://other.test"), owner.copy(serverId = "two"), owner.copy(userId = "bob"))
        open(":memory:").use { db ->
            db.createStatement().use { it.execute(SyncSql.create) }
            db.commitCursor(owner, 0, 42)
            for (other in others) {
                assertEquals(0L, db.cursor(other))
                assertThrows(IllegalArgumentException::class.java) {
                    SyncSql.arguments(checkpoint(other, 0, 42), active, "active")
                }
                assertEquals(true, db.commitCursor(other, 0, 1))
            }
            assertThrows(IllegalArgumentException::class.java) {
                SyncSql.arguments(checkpoint(owner, 42, 0), active, "new-login")
            }
            for (invalid in listOf(-1, 0.5, "1", 9007199254740992L)) {
                assertThrows(Exception::class.java) { SyncSql.arguments(checkpoint(owner, 42, invalid), active, "active") }
                assertThrows(Exception::class.java) { SyncSql.arguments(checkpoint(owner, invalid, 0), active, "active") }
            }
            assertEquals(42L, db.cursor(owner))
        }
    }

    @Test fun cursorCompareAndSetAllowsOnlyOneConcurrentAcknowledgement() {
        val path = directory.newFile().absolutePath
        open(path).use { db ->
            db.createStatement().use { it.execute(SyncSql.create) }
            db.commitCursor(key.owner, 0, 42)
            val pool = Executors.newFixedThreadPool(2)
            val start = CountDownLatch(1)
            try {
                val writes = listOf(43L, 44L).map { next ->
                    pool.submit<Boolean> {
                        open(path).use { other ->
                            start.await()
                            other.commitCursor(key.owner, 42, next)
                        }
                    }
                }
                start.countDown()
                assertEquals(1, writes.count { it.get() })
                assertEquals(false, db.commitCursor(key.owner, 42, 0))
            } finally {
                pool.shutdownNow()
            }
        }
    }

    @Test fun opaqueDraftSurvivesReopenAndTombstonesRejectStaleWrites() {
        val path = directory.newFile().absolutePath
        open(path).use { db ->
            db.createStatement().use { it.execute(DraftSql.create) }
            assertEquals(0L to null, db.read(key))
            assertEquals(1, db.save(key, 0, json))
            assertEquals(0, db.save(key, 0, "{}"))
        }
        open(path).use { db ->
            assertEquals(1L to json, db.read(key))
            assertEquals(1, db.save(key, 1, null))
            assertEquals(0, db.save(key, 1, json))
            assertEquals(0, db.save(key, 0, json))
            assertEquals(2L to null, db.read(key))
            assertEquals(1, db.save(key, 2, json))
            assertEquals(3L to json, db.read(key))
        }
    }

    @Test fun everyOwnerAndRoomComponentPartitionsRows() {
        val others = listOf(
            key.copy(owner = key.owner.copy(server = "https://other.test")),
            key.copy(owner = key.owner.copy(serverId = "two")),
            key.copy(owner = key.owner.copy(userId = "bob")),
            key.copy(roomId = "topic:'1"),
        )
        open(":memory:").use { db ->
            db.createStatement().use { it.execute(DraftSql.create) }
            db.save(key, 0, json)
            for (other in others) {
                assertEquals(0L to null, db.read(other))
                assertEquals(0, db.save(other, 1, null))
                assertEquals(1, db.save(other, 0, "{}"))
            }
            assertEquals(1L to json, db.read(key))
        }
    }

    @Test fun oneWriterWinsTheSameRevisionAcrossConnections() {
        val path = directory.newFile().absolutePath
        open(path).use { db ->
            db.createStatement().use { it.execute(DraftSql.create) }
            db.save(key, 0, json)
            val pool = Executors.newFixedThreadPool(2)
            val start = CountDownLatch(1)
            try {
                val writes = listOf("{}", json).map { value ->
                    pool.submit<Int> {
                        open(path).use { other ->
                            start.await()
                            other.save(key, 1, value)
                        }
                    }
                }
                start.countDown()
                assertEquals(listOf(0, 1), writes.map { it.get() }.sorted())
                assertEquals(2L, db.read(key).first)
            } finally {
                pool.shutdownNow()
            }
        }
    }

    @Test fun malformedWritesAndOtherOwnersFailBeforeStorage() {
        val request = JSONObject().put("server", key.owner.server).put("serverId", "one")
            .put("userId", "alice").put("roomId", "main")
        val login = StoredLogin.decode(JSONObject().put("server", key.owner.server).put("serverId", "one")
            .put("user", JSONObject().put("id", "alice")).put("token", "test-only").toString(), debug = false)
        assertEquals(key, DraftKey.from(request, login))
        for (field in listOf("server", "serverId", "userId")) {
            assertThrows(IllegalArgumentException::class.java) { DraftKey.from(JSONObject(request.toString()).put(field, "wrong"), login) }
        }
        request.put("generation", "active").put("revision", 0)
        assertThrows(Exception::class.java) { DraftChange(key, request, "active") }
        assertThrows(Exception::class.java) { DraftChange(key, request.put("value", JSONObject()), "active") }
        request.put("value", JSONObject.NULL)
        assertThrows(IllegalArgumentException::class.java) { DraftChange(key, request, "new-login") }
        for (revision in listOf(-1, 1.5, "1", 9007199254740991L)) {
            assertThrows(Exception::class.java) { DraftChange(key, request.put("revision", revision), "active") }
        }
    }
}
