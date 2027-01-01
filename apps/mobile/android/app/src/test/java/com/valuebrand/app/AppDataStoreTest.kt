package com.valuebrand.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.sql.Connection
import java.sql.DriverManager
import java.sql.Types

class AppDataStoreTest {
    @get:Rule val directory = TemporaryFolder()

    private class JdbcSqliteBackend(private val connection: Connection) : AppSqlBackend {
        private var inTx = false

        override fun exec(sql: String) {
            connection.createStatement().use { it.execute(sql) }
        }

        override fun query(sql: String, args: List<Any?>): List<SqlRow> {
            return connection.prepareStatement(sql).use { stmt ->
                args.forEachIndexed { index, value ->
                    if (value == null) stmt.setNull(index + 1, Types.NULL) else stmt.setObject(index + 1, value)
                }
                stmt.executeQuery().use { rs ->
                    val meta = rs.metaData
                    val count = meta.columnCount
                    val rows = mutableListOf<SqlRow>()
                    while (rs.next()) {
                        val map = HashMap<String, Any?>(count)
                        for (i in 1..count) {
                            map[meta.getColumnLabel(i)] = rs.getObject(i)
                        }
                        rows.add(SqlRow(map))
                    }
                    rows
                }
            }
        }

        override fun update(sql: String, args: List<Any?>): Int {
            return connection.prepareStatement(sql).use { stmt ->
                args.forEachIndexed { index, value ->
                    if (value == null) stmt.setNull(index + 1, Types.NULL) else stmt.setObject(index + 1, value)
                }
                stmt.executeUpdate()
            }
        }

        override fun insert(sql: String, args: List<Any?>): Long {
            connection.prepareStatement(sql).use { stmt ->
                args.forEachIndexed { index, value ->
                    if (value == null) stmt.setNull(index + 1, Types.NULL) else stmt.setObject(index + 1, value)
                }
                stmt.executeUpdate()
            }
            return connection.createStatement().use { stmt ->
                stmt.executeQuery("SELECT last_insert_rowid()").use { rs ->
                    if (rs.next()) rs.getLong(1) else -1L
                }
            }
        }

        override fun <T> inImmediateTransaction(block: () -> T): T {
            if (inTx) return block()
            exec("BEGIN IMMEDIATE")
            inTx = true
            return try {
                val result = block()
                exec("COMMIT")
                result
            } catch (error: Throwable) {
                runCatching { exec("ROLLBACK") }
                throw error
            } finally {
                inTx = false
            }
        }
    }

    private fun openEngine(path: String): Pair<Connection, AppDataEngine> {
        val conn = DriverManager.getConnection("jdbc:sqlite:$path")
        val engine = AppDataEngine(JdbcSqliteBackend(conn))
        engine.initialize()
        return conn to engine
    }

    @Test fun configuresWalNormalForeignKeysAndPersistsImmutableReleases() {
        val file = directory.newFile("fioly-apps.db").absolutePath
        openEngine(file).let { (conn, engine) ->
            conn.use {
                val backend = JdbcSqliteBackend(conn)
                assertEquals("wal", backend.query("PRAGMA journal_mode").first().string("journal_mode").lowercase())
                assertEquals(1L, backend.query("PRAGMA synchronous").first().long("synchronous"))
                assertEquals(1L, backend.query("PRAGMA foreign_keys").first().long("foreign_keys"))
                assertEquals(5000L, backend.query("PRAGMA busy_timeout").first().long("timeout"))

                val html = "<!doctype html><h1>Offline Notes</h1>"
                val rel = engine.putRelease(
                    JSONObject()
                        .put("releaseId", "rel-notes-1")
                        .put("appId", "notes")
                        .put("version", 1)
                        .put("html", html),
                )
                assertTrue(rel.getBoolean("created"))
                assertEquals(sha256Hex(html), rel.getString("sha256"))

                // Re-putting same content is idempotent.
                val same = engine.putRelease(
                    JSONObject()
                        .put("releaseId", "rel-notes-1")
                        .put("appId", "notes")
                        .put("version", 1)
                        .put("html", html),
                )
                assertFalse(same.getBoolean("created"))

                // Overwriting immutable release with different HTML fails with IMMUTABLE_RELEASE_CONFLICT.
                val conflict = assertThrows(AppStoreException::class.java) {
                    engine.putRelease(
                        JSONObject()
                            .put("releaseId", "rel-notes-1")
                            .put("appId", "notes")
                            .put("version", 1)
                            .put("html", "<!doctype html><h1>Tampered</h1>"),
                    )
                }
                assertEquals("IMMUTABLE_RELEASE_CONFLICT", conflict.code)

                engine.putInstallation(
                    JSONObject()
                        .put("partitionKey", APP_PERSONAL_PARTITION)
                        .put("installationId", "inst-1")
                        .put("appId", "notes")
                        .put("title", "Notes")
                        .put("releaseId", "rel-notes-1"),
                )
                engine.putRecord(
                    JSONObject()
                        .put("partitionKey", APP_PERSONAL_PARTITION)
                        .put("installationId", "inst-1")
                        .put("collection", "docs")
                        .put("recordKey", "welcome")
                        .put("valueJson", JSONObject().put("text", "Hello"))
                        .put("expectedRevision", 0),
                )
            }
        }

        // Reopen DB and confirm persistence across process restart.
        openEngine(file).let { (conn, engine) ->
            conn.use {
                val rel = engine.getRelease("rel-notes-1")
                assertNotNull(rel)
                assertEquals("<!doctype html><h1>Offline Notes</h1>", rel!!.getString("html"))
                val rec = engine.getRecord(APP_PERSONAL_PARTITION, "inst-1", "docs", "welcome")
                assertNotNull(rec)
                assertEquals(1L, rec!!.getLong("revision"))
                assertEquals("{\"text\":\"Hello\"}", rec.getString("valueJson"))
            }
        }
    }

    @Test fun enforcesCasConflictsTombstonesAndAtomicBatchRollback() {
        val file = directory.newFile("cas.db").absolutePath
        openEngine(file).let { (conn, engine) ->
            conn.use {
                engine.putInstallation(
                    JSONObject()
                        .put("partitionKey", APP_PERSONAL_PARTITION)
                        .put("installationId", "inst-1")
                        .put("appId", "tasks")
                        .put("title", "Tasks"),
                )

                val v1 = engine.putRecord(
                    JSONObject()
                        .put("partitionKey", APP_PERSONAL_PARTITION)
                        .put("installationId", "inst-1")
                        .put("collection", "todo")
                        .put("recordKey", "a")
                        .put("valueJson", JSONObject().put("done", false))
                        .put("expectedRevision", 0),
                )
                assertEquals(1L, v1.getLong("revision"))

                val dupErr = assertThrows(AppStoreException::class.java) {
                    engine.putRecord(
                        JSONObject()
                            .put("partitionKey", APP_PERSONAL_PARTITION)
                            .put("installationId", "inst-1")
                            .put("collection", "todo")
                            .put("recordKey", "a")
                            .put("valueJson", JSONObject().put("done", true))
                            .put("expectedRevision", 0),
                    )
                }
                assertEquals("CONFLICT", dupErr.code)

                val v2 = engine.putRecord(
                    JSONObject()
                        .put("partitionKey", APP_PERSONAL_PARTITION)
                        .put("installationId", "inst-1")
                        .put("collection", "todo")
                        .put("recordKey", "a")
                        .put("valueJson", JSONObject().put("done", true))
                        .put("expectedRevision", 1),
                )
                assertEquals(2L, v2.getLong("revision"))

                val v3 = engine.deleteRecord(
                    JSONObject()
                        .put("partitionKey", APP_PERSONAL_PARTITION)
                        .put("installationId", "inst-1")
                        .put("collection", "todo")
                        .put("recordKey", "a")
                        .put("expectedRevision", 2),
                )
                assertEquals(3L, v3.getLong("revision"))
                assertTrue(v3.getBoolean("deleted"))
                assertNull(engine.getRecord(APP_PERSONAL_PARTITION, "inst-1", "todo", "a"))
                assertEquals(3L, engine.getRecord(APP_PERSONAL_PARTITION, "inst-1", "todo", "a", includeDeleted = true)!!.getLong("revision"))

                // Atomic batch fails on second op and rolls back the first op.
                val batchErr = assertThrows(AppStoreException::class.java) {
                    engine.batchWrite(
                        JSONObject()
                            .put("partitionKey", APP_PERSONAL_PARTITION)
                            .put("installationId", "inst-1")
                            .put(
                                "ops",
                                JSONArray()
                                    .put(
                                        JSONObject()
                                            .put("op", "put")
                                            .put("collection", "todo")
                                            .put("recordKey", "b")
                                            .put("valueJson", JSONObject().put("ok", true))
                                            .put("expectedRevision", 0),
                                    )
                                    .put(
                                        JSONObject()
                                            .put("op", "put")
                                            .put("collection", "todo")
                                            .put("recordKey", "a")
                                            .put("valueJson", JSONObject().put("stale", true))
                                            .put("expectedRevision", 1),
                                    ),
                            ),
                    )
                }
                assertEquals("CONFLICT", batchErr.code)
                assertNull(engine.getRecord(APP_PERSONAL_PARTITION, "inst-1", "todo", "b"))
            }
        }
    }

    @Test fun isolatesPartitionsSupportsOutboxAndEnforcesC12StashVsWipe() {
        val file = directory.newFile("c12.db").absolutePath
        val alice = accountPartitionKey("https://fioly.test", "srv-1", "alice")
        val bob = accountPartitionKey("https://fioly.test", "srv-1", "bob")
        openEngine(file).let { (conn, engine) ->
            conn.use {
                engine.putRelease(JSONObject().put("releaseId", "rel-shared").put("appId", "a").put("version", 1).put("html", "<p>shared</p>"))
                engine.putRelease(JSONObject().put("releaseId", "rel-alice").put("appId", "b").put("version", 1).put("html", "<p>alice</p>"))

                for ((part, relId) in listOf(APP_PERSONAL_PARTITION to "rel-shared", alice to "rel-alice", bob to "rel-shared")) {
                    engine.putInstallation(
                        JSONObject()
                            .put("partitionKey", part)
                            .put("installationId", "same-app")
                            .put("appId", "tracker")
                            .put("title", "Tracker")
                            .put("releaseId", relId),
                    )
                    engine.putRecord(
                        JSONObject()
                            .put("partitionKey", part)
                            .put("installationId", "same-app")
                            .put("collection", "state")
                            .put("recordKey", "profile")
                            .put("valueJson", JSONObject().put("owner", part))
                            .put("enqueueOutbox", true)
                            .put("clientOpId", "op-$part"),
                    )
                }

                // Outbox deduplication on (partition_key, client_op_id).
                val firstOutbox = engine.peekOutbox(alice)
                assertEquals(1, firstOutbox.length())
                val dup = engine.enqueueOutbox(
                    JSONObject()
                        .put("partitionKey", alice)
                        .put("installationId", "same-app")
                        .put("clientOpId", "op-$alice")
                        .put("collection", "state")
                        .put("recordKey", "profile")
                        .put("op", "put")
                        .put("baseRevision", 0)
                        .put("payloadJson", JSONObject().put("owner", alice)),
                )
                assertEquals(firstOutbox.getJSONObject(0).getLong("outboxId"), dup.getLong("outboxId"))

                // C12: 401 revoked -> stash locks Alice while preserving all local rows.
                val stashed = engine.stashRevoked(alice, "401_revoked")
                assertEquals("stashed", stashed.getJSONObject("partition").getString("state"))
                assertEquals(1L, stashed.getJSONObject("preserved").getLong("records"))
                assertEquals(1L, stashed.getJSONObject("preserved").getLong("outbox"))

                val readBlocked = assertThrows(AppStoreException::class.java) {
                    engine.getRecord(alice, "same-app", "state", "profile")
                }
                assertEquals("PARTITION_STASHED", readBlocked.code)

                // Personal & Bob partitions stay accessible.
                assertNotNull(engine.getRecord(APP_PERSONAL_PARTITION, "same-app", "state", "profile"))
                assertNotNull(engine.getRecord(bob, "same-app", "state", "profile"))

                // Re-authenticating restores Alice's data & outbox intact.
                val restored = engine.restorePartition(alice)
                assertEquals("active", restored.getString("state"))
                assertEquals(
                    JSONObject().put("owner", alice).toString(),
                    engine.getRecord(alice, "same-app", "state", "profile")!!.getString("valueJson"),
                )
                assertEquals(1, engine.peekOutbox(alice).length())

                // C12: 401 deleted -> wipe purges Alice + orphaned release without affecting Bob or Personal.
                val wiped = engine.wipeDeleted(alice)
                assertTrue(wiped.getBoolean("wiped"))
                assertEquals(1, wiped.getInt("deletedInstallations"))
                assertEquals(1, wiped.getInt("deletedRecords"))
                assertEquals(1, wiped.getInt("deletedOutbox"))
                assertEquals(1, wiped.getInt("prunedReleases"))
                assertNull(engine.getPartition(alice))
                assertNull(engine.getRelease("rel-alice"))
                assertNotNull(engine.getRelease("rel-shared"))
                assertNotNull(engine.getRecord(APP_PERSONAL_PARTITION, "same-app", "state", "profile"))
                assertNotNull(engine.getRecord(bob, "same-app", "state", "profile"))
            }
        }
    }
}
