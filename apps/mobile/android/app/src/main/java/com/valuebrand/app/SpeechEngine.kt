package com.valuebrand.app

import android.content.Context
import androidx.annotation.Keep
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean

internal data class DeviceVoice(val file: File, val transcript: String, val language: String)

internal class SpeechSink(private val cancelled: AtomicBoolean, private val receive: (ByteArray) -> Unit) {
    var delivered = 0
        private set

    @Keep
    fun emit(pcm: ByteArray): Boolean {
        if (cancelled.get()) return false
        delivered += pcm.size
        receive(pcm)
        return !cancelled.get()
    }
}

internal class SpeechEngine(private val context: Context) : AutoCloseable {
    private var model = 0L
    private var speaker = 0L
    private var prompt: Pair<DeviceVoice, String>? = null
    private val directory = File(context.noBackupFilesDir, "neutts-plain750-v1")
    private val encoder = File(directory, "neutts-voice-encoder-q8_0.gguf")

    private external fun open(directory: ByteArray): Long
    private external fun close(handle: Long)
    private external fun openVoice(handle: Long, file: ByteArray, transcript: ByteArray, referenceLanguage: ByteArray,
                                   language: ByteArray): Long
    private external fun closeVoice(voice: Long)
    private external fun render(handle: Long, voice: Long, text: ByteArray, language: ByteArray, sink: SpeechSink): Boolean
    private external fun encode(handle: Long, encoder: ByteArray, samples: FloatArray, transcript: ByteArray,
                                language: ByteArray, output: ByteArray): Boolean

    private fun unpack(asset: String, dest: File) {
        val children = context.assets.list(asset).orEmpty()
        if (children.isEmpty()) {
            context.assets.open(asset).use { input -> dest.outputStream().use { input.copyTo(it) } }
        } else {
            check(dest.mkdirs() || dest.isDirectory)
            for (child in children) {
                if (child != encoder.name) unpack("$asset/$child", File(dest, child))
            }
        }
    }

    private fun load() {
        if (model != 0L) return
        System.loadLibrary("vivian_speech")
        if (!directory.isDirectory) {
            val staging = File(directory.parentFile, directory.name + ".tmp")
            staging.deleteRecursively()
            try {
                unpack("speech", staging)
                check(staging.renameTo(directory))
            } finally {
                staging.deleteRecursively()
            }
        }
        model = open(directory.path.toByteArray())
        check(model != 0L)
        // Only retire the unpacked stock files after the upgraded model opens successfully.
        File(context.noBackupFilesDir, "neutts-mini1-v1").deleteRecursively()
    }

    fun preset(speaker: String): DeviceVoice {
        require(speaker == "katy" || speaker == "rick")
        load()
        return DeviceVoice(File(directory, "$speaker.mtv"), File(directory, "transcript.txt").readText().trim(), "zh")
    }

    fun create(voice: DeviceVoice, wav: ByteArray) {
        val samples = voiceSamples(wav)
        load()
        if (!encoder.isFile) {
            val staging = File.createTempFile("encoder", ".tmp", directory)
            try {
                unpack("speech/${encoder.name}", staging)
                check(staging.renameTo(encoder))
            } finally {
                staging.delete()
            }
        }
        check(encode(model, encoder.path.toByteArray(), samples, voice.transcript.toByteArray(),
            voice.language.toByteArray(), voice.file.path.toByteArray()))
    }

    fun releaseVoice() {
        if (speaker != 0L) closeVoice(speaker)
        speaker = 0L
        prompt = null
    }

    fun prepare(voice: DeviceVoice, language: String) {
        val key = voice to language
        if (prompt == key) return
        load()
        releaseVoice()
        speaker = openVoice(model, voice.file.path.toByteArray(), voice.transcript.toByteArray(),
            voice.language.toByteArray(), language.toByteArray())
        check(speaker != 0L)
        prompt = key
    }

    fun synthesize(voice: DeviceVoice, text: String, language: String, cancelled: AtomicBoolean, receive: (ByteArray) -> Unit) {
        prepare(voice, language)
        val target = language.toByteArray()
        val sink = SpeechSink(cancelled, receive)
        fun speak(part: String) {
            check(!cancelled.get())
            val start = sink.delivered
            val complete = render(model, speaker, part.toByteArray(), target, sink)
            check(!cancelled.get())
            if (complete && sink.delivered > start) return
            // Only retry rejected input. Replaying a partially delivered sentence would repeat words.
            check(sink.delivered == start && part.length >= 16)
            val middle = part.length / 2
            val boundary = part.lastIndexOfAny(charArrayOf(' ', '，', '、', ','), middle)
            val split = when {
                boundary >= middle / 2 -> boundary + 1
                part[middle].isLowSurrogate() -> middle + 1
                else -> middle
            }
            speak(part.take(split).trim())
            speak(part.drop(split).trim())
        }
        speak(text)
    }

    override fun close() {
        releaseVoice()
        if (model != 0L) close(model)
        model = 0L
    }
}

private const val RATE = 24000

internal fun voiceSamples(bytes: ByteArray): FloatArray {
    require(bytes.size in 44 + RATE * 2..44 + RATE * 2 * 20 && bytes.size % 2 == 0)
    val wav = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    require(String(bytes, 0, 4) == "RIFF" && wav.getInt(4) == bytes.size - 8 && String(bytes, 8, 8) == "WAVEfmt ")
    require(wav.getInt(16) == 16 && wav.getShort(20).toInt() == 1 && wav.getShort(22).toInt() == 1)
    require(wav.getInt(24) == RATE && wav.getInt(28) == RATE * 2 && wav.getShort(32).toInt() == 2)
    require(wav.getShort(34).toInt() == 16 && String(bytes, 36, 4) == "data" && wav.getInt(40) == bytes.size - 44)
    wav.position(44)
    val samples = FloatArray(wav.remaining() / 2) { wav.short / 32768f }
    require(samples.any { kotlin.math.abs(it) > 0.003f })
    return samples
}
