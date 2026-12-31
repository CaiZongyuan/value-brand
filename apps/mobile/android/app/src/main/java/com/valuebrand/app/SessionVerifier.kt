package com.valuebrand.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.CacheControl
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun JSONObject.requiredString(name: String): String = (get(name) as String).also {
    require(it.isNotBlank() && !it.contains('\u0000'))
}

internal data class MobileOwner(val server: String, val serverId: String, val userId: String) {
    companion object {
        fun from(request: JSONObject) = MobileOwner(
            request.requiredString("server"), request.requiredString("serverId"), request.requiredString("userId"),
        )
    }
}

internal class StoredLogin private constructor(val owner: MobileOwner, val token: String) {
    companion object {
        private val numericLabel = Regex("[0-9]+|0x[0-9a-f]*")

        fun decode(raw: String, debug: Boolean): StoredLogin {
            val saved = JSONObject(raw)
            val server = saved.requiredString("server")
            val url = requireNotNull(server.toHttpUrlOrNull())
            val origin = HttpUrl.Builder().scheme(url.scheme).host(url.host).port(url.port).build()
            require(server == origin.toString().removeSuffix("/"))
            require(url.isHttps || debug && url.host in setOf("10.0.2.2", "127.0.0.1", "localhost"))
            // Match serverAddress: abbreviated, hexadecimal and octal IPv4 literals are ambiguous.
            if (numericLabel.matches(url.host.trimEnd('.').substringAfterLast('.'))) {
                val octets = url.host.split('.')
                require(octets.size == 4 && octets.all {
                    val value = it.toIntOrNull()
                    value != null && value in 0..255 && value.toString() == it
                })
            }
            val userId = saved.getJSONObject("user").requiredString("id")
            val owner = MobileOwner(server, saved.requiredString("serverId"), userId)
            val token = saved.requiredString("token")
            require(token.all { it.code in 33..126 } && userId.all { it.code in 33..126 })
            return StoredLogin(owner, token)
        }
    }
}

internal fun sessionStatus(status: String): JSONObject = JSONObject().put("status", status)

internal object SessionVerifier {
    private val http by lazy {
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .cookieJar(CookieJar.NO_COOKIES)
            .cache(null)
            .proxy(Proxy.NO_PROXY)
            .callTimeout(5500, TimeUnit.MILLISECONDS)
            .build()
    }

    suspend fun verify(
        caller: MobileOwner,
        login: suspend () -> StoredLogin,
        timeoutMillis: Long = 5500,
        current: () -> Boolean,
    ): JSONObject {
        val result = withTimeoutOrNull(timeoutMillis) {
            val saved = try {
                login()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                return@withTimeoutOrNull sessionStatus("unavailable")
            }
            if (saved.owner != caller || !current()) return@withTimeoutOrNull sessionStatus("changed")
            try {
                val info = get(saved, "/api/server-info")
                if (!current()) return@withTimeoutOrNull sessionStatus("changed")
                val instance = info.requiredString("id")
                val version = info.get("version") as? Number ?: return@withTimeoutOrNull sessionStatus("offline")
                if (instance != saved.owner.serverId || version.toDouble() != 1.0) {
                    return@withTimeoutOrNull sessionStatus("expired")
                }
                val user = get(saved, "/api/me")
                if (user.requiredString("id") != saved.owner.userId) return@withTimeoutOrNull sessionStatus("expired")
                sessionStatus("verified").put("info", info).put("user", user)
            } catch (_: Expired) {
                sessionStatus("expired")
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                sessionStatus("offline")
            }
        } ?: sessionStatus("offline")
        return if (current()) result else sessionStatus("changed")
    }

    private class Expired : IOException()

    private suspend fun get(login: StoredLogin, path: String): JSONObject {
        val request = Request.Builder().url(login.owner.server + path)
            .cacheControl(CacheControl.Builder().noCache().noStore().build())
            .header("Accept", "application/json")
        if (path == "/api/me") {
            request.header("Authorization", "Bearer " + login.token)
            request.header("X-Expected-User", login.owner.userId)
        }
        val call = http.newCall(request.build())
        return suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)

                override fun onResponse(call: Call, response: Response) {
                    val json = try {
                        response.use {
                            when (it.code) {
                                401, 403 -> throw Expired()
                                200 -> {
                                    val source = requireNotNull(it.body).source()
                                    if (source.request(1024L * 1024 + 1)) throw IOException()
                                    JSONObject(source.readUtf8())
                                }
                                else -> throw IOException()
                            }
                        }
                    } catch (error: Exception) {
                        return continuation.resumeWithException(error)
                    }
                    continuation.resume(json)
                }
            })
        }
    }
}
