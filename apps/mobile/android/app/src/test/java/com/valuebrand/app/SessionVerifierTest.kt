package com.valuebrand.app

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class SessionVerifierTest {
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    private val owner = MobileOwner("http://127.0.0.1:" + server.address.port, "instance", "alice")
    private val requests = CopyOnWriteArrayList<HttpExchange>()
    private val current = AtomicBoolean(true)
    private val info = """{"id":"instance","version":1,"capabilities":{"localOnly":true},"future":[1,2]}"""
    private val user = """{"id":"alice","name":"小林","email":"alice@example.test","role":"user","future":42}"""
    @Volatile private var answer: (String) -> Pair<Int, String> = { path ->
        200 to if (path == "/api/server-info") info else user
    }

    @Before fun start() {
        server.createContext("/") { exchange ->
            exchange.use {
                requests.add(exchange)
                val (status, text) = answer(exchange.requestURI.path)
                if (status == 0) return@use
                val body = text.toByteArray()
                exchange.responseHeaders.add("Set-Cookie", "unexpected=1; Path=/")
                if (status in 300..399) exchange.responseHeaders.add("Location", "/redirected")
                exchange.sendResponseHeaders(status, body.size.toLong())
                exchange.responseBody.write(body)
            }
        }
        server.start()
    }

    @After fun close() = server.stop(0)

    private fun login(address: String = owner.server, debug: Boolean = true): StoredLogin {
        val saved = JSONObject().put("server", address).put("serverId", owner.serverId)
            .put("user", JSONObject(user)).put("token", "test-only")
        return StoredLogin.decode(saved.toString(), debug)
    }

    private fun verify(caller: MobileOwner = owner, timeout: Long = 5500) = runBlocking {
        SessionVerifier.verify(caller, { login() }, timeout) { current.get() }
    }

    private fun request(after: Any = 0): JSONObject = JSONObject().put("server", owner.server)
        .put("serverId", owner.serverId).put("userId", owner.userId).put("generation", "login-1").put("after", after)

    private fun sync(input: JSONObject) = runBlocking {
        SessionVerifier.syncPage(input, { login() }) { if (current.get()) "login-1" else "login-2" }
    }

    @Test fun interruptedKeepAliveRetriesOnlyTheReadAtTheSameCursor() {
        val page = """{"changes":[],"cursor":7,"more":false}"""
        answer = { if (requests.size == 2) 0 to "" else 200 to page }
        assertEquals(200, sync(request(7)).getInt("status"))
        assertEquals(200, sync(request(7)).getInt("status"))
        assertEquals(3, requests.size)
        assertTrue(requests.all { it.requestMethod == "GET" && it.requestURI.toString() == "/api/sync?after=7&compact=1" })
    }

    @Test fun syncOnlyUsesTheStoredOriginAndProjectsVisibleChangeFields() {
        answer = { 200 to """{"changes":[{"seq":9,"kind":"removed","key":"old","extra":"hidden"},
            {"seq":14,"kind":"conversation","key":"new"}],"cursor":14,"more":true,"token":"hidden"}""" }
        val response = sync(request(7).put("url", "https://other.test").put("path", "/api/me").put("token", "other"))
        val sent = requests.single()
        assertEquals("GET", sent.requestMethod)
        assertEquals("/api/sync?after=7&compact=1", sent.requestURI.toString())
        assertEquals("Bearer test-only", sent.requestHeaders.getFirst("Authorization"))
        assertEquals("alice", sent.requestHeaders.getFirst("X-Expected-User"))
        assertNull(sent.requestHeaders.getFirst("Cookie"))
        assertTrue(sent.requestHeaders.getFirst("Cache-Control").contains("no-store"))
        assertEquals(200, response.getInt("status"))
        val page = response.getJSONObject("page")
        assertEquals(14L, page.getLong("cursor"))
        assertTrue(page.getBoolean("more"))
        assertEquals(2, page.getJSONArray("changes").length())
        assertEquals("removed", page.getJSONArray("changes").getJSONObject(0).getString("kind"))
        assertEquals("new", page.getJSONArray("changes").getJSONObject(1).getString("key"))
        assertFalse(response.toString().contains("hidden"))
        assertFalse(response.toString().contains("test-only"))
    }

    @Test fun syncRejectsInvalidInputsBeforeAnyNetworkTraffic() {
        for (field in listOf("server", "serverId", "userId", "generation")) {
            assertEquals(503, sync(request().put(field, "wrong")).getInt("status"))
        }
        for (after in listOf(-1, 1.25, "0&other=1", 9007199254740992L)) {
            assertEquals(503, sync(request(after)).getInt("status"))
        }
        assertTrue(requests.isEmpty())
    }

    @Test fun syncPreservesRelevantHttpStatusesAndDiscardsLateLoginResponses() {
        for (code in listOf(401, 403, 409, 302, 400, 500, 503)) {
            answer = { code to """{"token":"hidden"}""" }
            val response = sync(request())
            assertEquals(if (code in listOf(401, 403, 409)) code else 503, response.getInt("status"))
            assertEquals(1, response.length())
        }
        assertTrue(requests.all { it.requestURI.path == "/api/sync" })
        for (code in listOf(200, 401)) {
            current.set(true)
            answer = {
                current.set(false)
                code to """{"changes":[],"cursor":0,"more":false}"""
            }
            val response = sync(request())
            assertEquals(503, response.getInt("status"))
            assertFalse(response.has("page"))
        }
    }

    @Test fun malformedOrNonAdvancingSyncCannotAcknowledgeMissingData() {
        for (body in listOf(
            "{}", """{"changes":[],"cursor":4,"more":true}""", """{"changes":[],"cursor":3,"more":false}""",
            """{"changes":[{"seq":4,"kind":"read","key":"x"}],"cursor":7,"more":true}""",
            """{"changes":[{"seq":9,"kind":"read","key":"x"}],"cursor":7,"more":false}""",
            """{"changes":[],"cursor":9007199254740992,"more":false}""",
        )) {
            answer = { 200 to body }
            assertEquals(503, sync(request(4)).getInt("status"))
        }
        answer = { 200 to """{"changes":[],"cursor":9007199254740991,"more":false}""" }
        assertEquals(200, sync(request(9007199254740991L)).getInt("status"))
        assertEquals("after=9007199254740991&compact=1", requests.last().requestURI.query)
    }

    @Test fun credentialsOnlyReachVerifiedInstanceWithNoCookieOrCache() {
        val result = verify()
        assertEquals("verified", result.getString("status"))
        assertEquals(JSONObject(info).toString(), result.getJSONObject("info").toString())
        assertEquals(JSONObject(user).toString(), result.getJSONObject("user").toString())
        assertFalse(result.toString().contains("test-only"))
        assertEquals(listOf("/api/server-info", "/api/me"), requests.map { it.requestURI.path })
        val first = requests[0].requestHeaders
        val second = requests[1].requestHeaders
        assertNull(first.getFirst("Authorization"))
        assertNull(first.getFirst("X-Expected-User"))
        assertEquals("Bearer test-only", second.getFirst("Authorization"))
        assertEquals("alice", second.getFirst("X-Expected-User"))
        for (request in requests) {
            assertEquals("GET", request.requestMethod)
            assertNull(request.requestHeaders.getFirst("Cookie"))
            assertTrue(request.requestHeaders.getFirst("Cache-Control").contains("no-store"))
        }
    }

    @Test fun refusesOtherCallersAndCannotStartFromMissingCredentials() {
        for (caller in listOf(owner.copy(server = "https://other.test"), owner.copy(serverId = "other"), owner.copy(userId = "bob"))) {
            assertEquals("changed", verify(caller).getString("status"))
        }
        val unavailable = runBlocking { SessionVerifier.verify(owner, { error("locked") }) { true } }
        assertEquals("unavailable", unavailable.getString("status"))
        assertTrue(requests.isEmpty())
    }

    @Test fun rechecksGenerationBeforeDisclosingTokenAndBeforeReturningExpiry() {
        answer = {
            current.set(false)
            200 to info
        }
        assertEquals("changed", verify().getString("status"))
        assertEquals(1, requests.size)
        current.set(true)
        answer = { path ->
            if (path == "/api/server-info") 200 to info else {
                current.set(false)
                401 to "{}"
            }
        }
        assertEquals("changed", verify().getString("status"))
        assertEquals(3, requests.size)
    }

    @Test fun versionOrInstanceMismatchExpiresBeforeSendingBearer() {
        for (body in listOf(info.replace("instance", "other"), """{"id":"instance","version":2}""")) {
            answer = { 200 to body }
            assertEquals("expired", verify().getString("status"))
        }
        assertEquals(listOf("/api/server-info", "/api/server-info"), requests.map { it.requestURI.path })
    }

    @Test fun onlyExplicitAuthenticationFailuresAndAccountMismatchExpireLogin() {
        for ((code, body) in listOf(401 to "{}", 403 to "{}", 200 to user.replace("alice", "bob"))) {
            answer = { if (it == "/api/me") code to body else 200 to info }
            assertEquals("expired", verify().getString("status"))
        }
        for ((code, body) in listOf(503 to "{}", 200 to "{}", 200 to "bad response", 302 to "{}")) {
            answer = { if (it == "/api/me") code to body else 200 to info }
            assertEquals("offline", verify().getString("status"))
        }
        assertFalse(requests.any { it.requestURI.path == "/redirected" })
    }

    @Test fun timeoutCancelsBothRequestsUnderOneBudget() {
        val release = CountDownLatch(1)
        answer = {
            release.await(2, TimeUnit.SECONDS)
            200 to info
        }
        try {
            val start = System.nanoTime()
            assertEquals("offline", verify(timeout = 160).getString("status"))
            assertTrue(System.nanoTime() - start < TimeUnit.SECONDS.toNanos(1))
            assertTrue(requests.none { it.requestURI.path == "/api/me" })
        } finally {
            release.countDown()
        }
    }

    @Test fun onlyCanonicalStoredOriginsCanReceiveCredentials() {
        for (address in listOf("http://10.0.2.2:19473", "http://localhost", "http://127.0.0.1:4310")) {
            assertEquals(address, login(address).owner.server)
            assertThrows(IllegalArgumentException::class.java) { login(address, debug = false) }
        }
        for (address in listOf("https://example.test", "https://203.0.113.8:8443", "https://[2001:db8::1]")) {
            assertEquals(address, login(address, debug = false).owner.server)
        }
        for (address in listOf("http://example.test", "http://localhost.other.test", "https://a.test@b.test",
                "https://a.test/?query", "https://a.test#fragment", "https://a.test/..", "https://a.test/path",
                "https://127.1", "https://0127.0.0.1", "https://0x7f000001", "https://256.1.2.3")) {
            assertThrows(address, IllegalArgumentException::class.java) { login(address) }
        }
    }
}
