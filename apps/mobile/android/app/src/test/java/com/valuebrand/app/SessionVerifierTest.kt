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
