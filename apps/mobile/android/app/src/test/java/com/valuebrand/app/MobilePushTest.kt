package com.valuebrand.app

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class MobilePushTest {
    private val login = StoredLogin.decode("""{
        "server":"https://app.test","serverId":"instance","token":"session-only","user":{"id":"alice"}
    }""", debug = false)
    private val token = "synthetic-device-token-for-tests-only"
    private val data = mapOf("generation" to "current", "roomId" to "room-a", "seq" to "7")

    @Test fun statusReturnsTheDeviceTokenOnlyForTheActiveOwner() = runBlocking {
        val status = pushStatus(login.owner, login, "current", { "current" }, { true }) { token }
        assertTrue(status.getBoolean("enabled"))
        assertEquals(token, status.getString("token"))
        assertEquals("current", status.getString("generation"))
        assertEquals(3, status.length())
    }

    @Test fun noProviderOrPermissionKeepsLocalFallbackAndDoesNotExposeCredentials() = runBlocking {
        val denied = pushStatus(login.owner, login, "current", { "current" }, { false }) { error("Unexpected token fetch") }
        val absent = pushStatus(login.owner, login, "current", { "current" }, { true }) { null }
        val malformed = pushStatus(login.owner, login, "current", { "current" }, { true }) { "bad" }
        var allowed = true
        val revoked = pushStatus(login.owner, login, "current", { "current" }, { allowed }) {
            allowed = false
            token
        }
        for (result in listOf(denied, absent, malformed, revoked)) {
            assertFalse(result.getBoolean("enabled"))
            assertEquals(1, result.length())
        }
    }

    @Test fun otherOwnersAndLateTokenCallbacksFailClosed() {
        val owner = login.owner
        var requests = 0
        for (other in listOf(owner.copy(server = "https://other.test"), owner.copy(serverId = "other"), owner.copy(userId = "bob"))) {
            assertThrows(IllegalStateException::class.java) {
                runBlocking {
                    pushStatus(other, login, "current", { "current" }, { true }) {
                        requests++
                        token
                    }
                }
            }
        }
        assertEquals(0, requests)
        var generation: String? = "current"
        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                pushStatus(owner, login, "current", { generation }, { true }) {
                    generation = null
                    token
                }
            }
        }
    }

    @Test fun wakeupsUseOnlyRoutingFieldsAndRejectOldGenerationsAndSequences() {
        val item = requireNotNull(PushWakeup.parse(data + ("body" to "private")))
        assertEquals(PushWakeup("current", "room-a", 7), item)
        assertTrue(item.isNew("current", 6))
        assertFalse(item.isNew("current", 7))
        assertFalse(item.isNew("current", 8))
        assertFalse(item.isNew("previous", 0))
        assertFalse(item.isNew(null, 0))
        for (field in data.keys) assertNull(PushWakeup.parse(data - field))
        for (bad in listOf("", "1.5", "0", "-1", "+1", "01", "9007199254740992")) {
            assertNull(PushWakeup.parse(data + ("seq" to bad)))
        }
    }
}
