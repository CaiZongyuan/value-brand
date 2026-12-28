package com.valuebrand.app

import android.app.Activity
import android.content.Intent
import android.util.Base64
import androidx.activity.result.ActivityResult
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "ValueBrandDocuments")
class DocumentsPlugin : Plugin() {
    private val session by lazy { SessionStore(context) }
    private var generation: String? = null
    private var pending: ByteArray? = null

    @PluginMethod
    fun saveAttachment(call: PluginCall) {
        if (pending != null) return call.reject("请先结束上一次保存")
        generation = session.generation ?: return call.reject("请重新登录后下载")
        // Capacitor saves the call options in the activity bundle while the picker is open.
        val data = call.data.remove("data") as? String ?: return call.reject("附件内容缺失")
        val name = call.getString("name").orEmpty().substringAfterLast('/').substringAfterLast('\\').ifBlank { "附件" }
        val picker = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/octet-stream"
            putExtra(Intent.EXTRA_TITLE, name)
        }
        try {
            pending = Base64.decode(data, Base64.DEFAULT)
            startActivityForResult(call, picker, "documentSelected")
        } catch (_: Exception) {
            pending = null
            call.reject("系统无法打开文件选择器")
        }
    }

    @ActivityCallback
    private fun documentSelected(call: PluginCall, result: ActivityResult) {
        bridge.execute {
            val bytes = pending
            pending = null
            if (result.resultCode != Activity.RESULT_OK) return@execute call.resolve()
            if (bytes == null || generation != session.generation) return@execute call.reject("请重新下载附件")
            val target = result.data?.data
            if (target == null || target.scheme != "content") return@execute call.reject("请选择有效的保存位置")
            try {
                val stream = context.contentResolver.openOutputStream(target) ?: return@execute call.reject("无法写入所选位置")
                stream.use { it.write(bytes) }
                call.resolve()
            } catch (_: Exception) {
                call.reject("附件保存失败，请检查存储空间和写入权限")
            }
        }
    }
}
