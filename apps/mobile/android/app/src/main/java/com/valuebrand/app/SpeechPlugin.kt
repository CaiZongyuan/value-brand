package com.valuebrand.app

import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

@CapacitorPlugin(name = "VivianSpeech")
class SpeechPlugin : Plugin() {
    private val engine by lazy { SpeechEngine(context.applicationContext) }
    private val session by lazy { SessionStore(context) }
    private val worker = Executors.newSingleThreadExecutor()
    private val audio = Executors.newSingleThreadExecutor()
    private val jobs = ConcurrentHashMap<String, AtomicBoolean>()
    private val clips = ConcurrentHashMap<String, SpeechPlayback>()

    private fun PluginCall.field(key: String, limit: Int): String {
        val value = getString(key).orEmpty().trim()
        require(value.length in 1..limit && !value.contains(0.toChar()))
        return value
    }

    private fun PluginCall.language() = field("language", 2).also { require(it == "zh" || it == "en") }

    private fun PluginCall.voiceDirectory(): File {
        val key = MessageDigest.getInstance("SHA-256").digest(field("scope", 4096).toByteArray())
        return File(context.noBackupFilesDir, "voices/" + Base64.encodeToString(key, Base64.URL_SAFE or Base64.NO_WRAP))
    }

    private fun run(call: PluginCall, operation: (File, AtomicBoolean) -> JSObject) {
        val generation = session.generation
        val job = call.getString("job") ?: UUID.randomUUID().toString()
        val cancelled = AtomicBoolean()
        if (worker.isShutdown || jobs.putIfAbsent(job, cancelled) != null) return call.reject("请重试")
        worker.execute {
            try {
                check(!cancelled.get() && session.generation == generation)
                val dir = call.voiceDirectory()
                val result = try {
                    operation(dir, cancelled)
                } finally {
                    call.setKeepAlive(false)
                }
                check(!cancelled.get() && session.generation == generation)
                call.resolve(result)
            } catch (_: Exception) {
                call.reject("本机音色处理失败，请检查样本和存储空间后重试。")
            } catch (_: LinkageError) {
                call.reject("本机语音引擎加载失败。")
            } finally {
                jobs.remove(job)
            }
        }
    }

    @PluginMethod
    fun list(call: PluginCall) = run(call) { dir, _ ->
        val voices = JSArray()
        for (folder in dir.listFiles().orEmpty().sortedBy { it.lastModified() }) {
            if (folder.name.startsWith('.') || !File(folder, "voice.mtv").isFile) continue
            val metadata = JSONObject(File(folder, "info.json").readText())
            voices.put(JSObject().put("id", folder.name).put("name", metadata.getString("name")))
        }
        JSObject().put("voices", voices)
    }

    @PluginMethod
    fun add(call: PluginCall) = run(call) { dir, cancelled ->
        val id = UUID.fromString(call.field("id", 36)).toString()
        val name = call.field("name", 40)
        val transcript = call.field("transcript", 1000)
        val language = call.language()
        val bytes = Base64.decode(call.field("wav", 1_300_000), Base64.DEFAULT)
        val output = File(dir, id)
        val staging = File(dir, ".$id")
        val metadata = JSONObject().put("name", name).put("transcript", transcript).put("language", language)
        if (output.isDirectory) {
            check(File(output, "info.json").readText() == metadata.toString())
        } else {
            staging.deleteRecursively()
            check(staging.mkdirs())
            try {
                engine.create(DeviceVoice(File(staging, "voice.mtv"), transcript, language), bytes)
                File(staging, "info.json").writeText(metadata.toString())
                check(!cancelled.get() && staging.renameTo(output))
            } finally {
                staging.deleteRecursively()
            }
        }
        JSObject().put("id", id).put("name", name)
    }

    @PluginMethod
    fun remove(call: PluginCall) = run(call) { dir, _ ->
        val folder = File(dir, UUID.fromString(call.field("id", 36)).toString())
        engine.releaseVoice()
        check(!folder.exists() || folder.deleteRecursively())
        JSObject()
    }

    private fun voice(dir: File, speaker: String): DeviceVoice {
        if (speaker == "katy" || speaker == "rick") return engine.preset(speaker)
        val folder = File(dir, UUID.fromString(speaker).toString())
        if (!folder.exists()) return engine.preset("katy")
        val metadata = JSONObject(File(folder, "info.json").readText())
        return DeviceVoice(File(folder, "voice.mtv"), metadata.getString("transcript"), metadata.getString("language"))
    }

    @PluginMethod
    fun prepare(call: PluginCall) = run(call) { dir, _ ->
        engine.prepare(voice(dir, call.field("speaker", 36)), call.language())
        JSObject()
    }

    @PluginMethod(returnType = PluginMethod.RETURN_CALLBACK)
    fun stream(call: PluginCall) = run(call) { dir, cancelled ->
        val text = call.field("text", 320)
        val generation = session.generation
        val voice = voice(dir, call.field("speaker", 36))
        call.setKeepAlive(true)
        engine.synthesize(voice, text, call.language(), cancelled) { pcm ->
            if (session.generation != generation) cancelled.set(true)
            else call.resolve(JSObject().put("pcm", Base64.encodeToString(pcm, Base64.NO_WRAP)))
        }
        JSObject().put("done", true)
    }

    @PluginMethod
    fun playback(call: PluginCall) {
        val clip = clips[call.getString("job").orEmpty()] ?: return call.resolve()
        clip.paused = call.getBoolean("paused", false) == true
        clip.started = true
        call.resolve()
    }

    @PluginMethod(returnType = PluginMethod.RETURN_CALLBACK)
    fun speak(call: PluginCall) {
        val job = call.getString("job") ?: return call.reject("Missing playback job")
        val generation = session.generation
        val cancelled = AtomicBoolean()
        if (worker.isShutdown || audio.isShutdown || clips.size >= 4 || jobs.putIfAbsent(job, cancelled) != null) {
            return call.reject("Speech queue unavailable")
        }
        val current = { session.generation == generation && !cancelled.get() }
        val clip = SpeechPlayback(cancelled, current) { type, level ->
            if (current()) call.resolve(JSObject().put("type", type).put("rms", level))
        }
        clips[job] = clip
        call.setKeepAlive(true)
        worker.execute {
            try {
                check(current())
                val speaker = voice(call.voiceDirectory(), call.field("speaker", 36))
                engine.synthesize(speaker, call.field("text", 320), call.language(), cancelled, clip::append)
                clip.finishInput()
            } catch (_: Exception) {
                cancelled.set(true)
            } catch (_: LinkageError) {
                cancelled.set(true)
            }
        }
        audio.execute {
            val completed = try {
                clip.play { AndroidSpeechOutput(context.applicationContext) { cancelled.set(true) } }
                current()
            } catch (_: Exception) {
                false
            } finally {
                cancelled.set(true)
                clips.remove(job, clip)
                jobs.remove(job, cancelled)
                call.setKeepAlive(false)
            }
            if (completed) call.resolve(JSObject().put("type", "ended"))
            else call.reject("Device speech interrupted")
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        jobs[call.getString("job").orEmpty()]?.set(true)
        call.resolve()
    }

    override fun handleOnStop() {
        jobs.values.forEach { it.set(true) }
        worker.execute { engine.close() }
    }

    override fun handleOnDestroy() {
        jobs.values.forEach { it.set(true) }
        audio.shutdown()
        worker.execute { engine.close() }
        worker.shutdown()
    }
}
