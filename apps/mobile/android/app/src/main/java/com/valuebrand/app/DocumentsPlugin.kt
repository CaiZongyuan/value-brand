package com.valuebrand.app

import android.app.Activity
import android.content.Intent
import android.provider.DocumentsContract
import android.util.Base64
import androidx.activity.result.ActivityResult
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.CacheControl
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@CapacitorPlugin(name = "ValueBrandDocuments")
class DocumentsPlugin : Plugin() {
    private sealed class PendingSave {
        data class Memory(val bytes: ByteArray) : PendingSave()
        data class Remote(val url: String, val headers: Map<String, String>) : PendingSave()
    }

    private val session by lazy { SessionStore(context) }
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val http by lazy {
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .cookieJar(CookieJar.NO_COOKIES)
            .cache(null)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()
    }

    @Volatile private var generation: String? = null
    @Volatile private var pending: PendingSave? = null

    override fun handleOnDestroy() {
        ioExecutor.shutdownNow()
        super.handleOnDestroy()
    }

    private fun sanitizeName(raw: String?): String =
        raw.orEmpty()
            .replace("\u0000", "")
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .trim()
            .takeIf { it.isNotEmpty() && it != "." && it != ".." }
            ?: "附件"

    private fun sanitizeMime(raw: String?): String =
        raw?.trim()
            ?.takeIf { it.isNotEmpty() && it.length <= 128 && !it.contains('\r') && !it.contains('\n') && !it.contains('\u0000') }
            ?: "application/octet-stream"

    private fun validDownloadUrl(raw: String?): String? {
        val trimmed = raw?.trim() ?: return null
        val parsed = trimmed.toHttpUrlOrNull() ?: return null
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
        val allowedScheme = parsed.isHttps ||
            (parsed.scheme == "http" && parsed.host in setOf("127.0.0.1", "localhost", "10.0.2.2"))
        return if (allowedScheme) parsed.toString() else null
    }

    private fun extractHeaders(call: PluginCall): Map<String, String>? {
        val rawHeaders = call.getObject("headers") ?: return emptyMap()
        val result = LinkedHashMap<String, String>()
        val keys = rawHeaders.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = rawHeaders.opt(key) as? String ?: continue
            if (key.isBlank() || key.any { it == '\r' || it == '\n' || it == '\u0000' } ||
                value.any { it == '\r' || it == '\n' || it == '\u0000' }
            ) {
                return null
            }
            result[key] = value
        }
        return result
    }

    @PluginMethod
    fun saveAttachmentFromUrl(call: PluginCall) {
        if (pending != null) return call.reject("请先结束上一次保存")
        generation = session.generation ?: return call.reject("请重新登录后下载")
        val url = validDownloadUrl(call.getString("url")) ?: return call.reject("无效的附件下载地址")
        val headers = extractHeaders(call) ?: return call.reject("无效的请求头")
        val name = sanitizeName(call.getString("filename") ?: call.getString("name"))
        val mime = sanitizeMime(call.getString("mime"))
        val picker = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime
            putExtra(Intent.EXTRA_TITLE, name)
        }
        try {
            pending = PendingSave.Remote(url, headers)
            startActivityForResult(call, picker, "documentSelected")
        } catch (_: Exception) {
            pending = null
            call.reject("系统无法打开文件选择器")
        }
    }

    @PluginMethod
    fun saveAttachment(call: PluginCall) {
        if (pending != null) return call.reject("请先结束上一次保存")
        generation = session.generation ?: return call.reject("请重新登录后下载")
        // Capacitor saves the call options in the activity bundle while the picker is open.
        val data = call.data.remove("data") as? String ?: return call.reject("附件内容缺失")
        val name = sanitizeName(call.getString("name"))
        val picker = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/octet-stream"
            putExtra(Intent.EXTRA_TITLE, name)
        }
        try {
            pending = PendingSave.Memory(Base64.decode(data, Base64.DEFAULT))
            startActivityForResult(call, picker, "documentSelected")
        } catch (_: Exception) {
            pending = null
            call.reject("系统无法打开文件选择器")
        }
    }

    @ActivityCallback
    private fun documentSelected(call: PluginCall, result: ActivityResult) {
        ioExecutor.execute {
            val task = pending
            pending = null
            val expectedGeneration = generation
            if (result.resultCode != Activity.RESULT_OK) return@execute call.resolve()
            if (task == null || expectedGeneration == null || expectedGeneration != session.generation) {
                return@execute call.reject("请重新下载附件")
            }
            val target = result.data?.data
            if (target == null || target.scheme != "content") return@execute call.reject("请选择有效的保存位置")
            when (task) {
                is PendingSave.Memory -> {
                    try {
                        val stream = context.contentResolver.openOutputStream(target)
                            ?: return@execute call.reject("无法写入所选位置")
                        stream.use { it.write(task.bytes) }
                        call.resolve()
                    } catch (_: Exception) {
                        call.reject("附件保存失败，请检查存储空间和写入权限")
                    }
                }
                is PendingSave.Remote -> streamRemoteToUri(call, task, expectedGeneration, target)
            }
        }
    }

    private fun streamRemoteToUri(
        call: PluginCall,
        task: PendingSave.Remote,
        expectedGeneration: String,
        target: android.net.Uri,
    ) {
        val requestBuilder = Request.Builder()
            .url(task.url)
            .get()
            .cacheControl(CacheControl.Builder().noCache().noStore().build())
        for ((key, value) in task.headers) {
            requestBuilder.header(key, value)
        }
        try {
            http.newCall(requestBuilder.build()).execute().use { response ->
                if (!response.isSuccessful) {
                    runCatching { DocumentsContract.deleteDocument(context.contentResolver, target) }
                    val message = when (response.code) {
                        401, 403 -> "登录已过期或无权读取，请重新登录后下载"
                        404, 410 -> "附件不存在或已过期"
                        else -> "附件下载失败（HTTP ${response.code}）"
                    }
                    return call.reject(message)
                }
                if (expectedGeneration != session.generation) {
                    runCatching { DocumentsContract.deleteDocument(context.contentResolver, target) }
                    return call.reject("请重新下载附件")
                }
                val body = response.body ?: throw IOException("empty response body")
                val output = context.contentResolver.openOutputStream(target)
                    ?: throw IOException("unable to open output stream")
                // Stream HTTP body directly into SAF output in 64 KiB chunks (constant RAM).
                val buffer = ByteArray(64 * 1024)
                body.byteStream().use { input ->
                    output.use { dst ->
                        while (true) {
                            if (expectedGeneration != session.generation) {
                                throw SecurityException("session changed during download")
                            }
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read > 0) dst.write(buffer, 0, read)
                        }
                        dst.flush()
                    }
                }
                call.resolve()
            }
        } catch (_: SecurityException) {
            runCatching { DocumentsContract.deleteDocument(context.contentResolver, target) }
            call.reject("请重新下载附件")
        } catch (_: Exception) {
            runCatching { DocumentsContract.deleteDocument(context.contentResolver, target) }
            call.reject("附件保存失败，请检查网络、存储空间和写入权限")
        }
    }
}
