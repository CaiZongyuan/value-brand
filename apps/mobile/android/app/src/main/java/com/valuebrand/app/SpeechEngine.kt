package com.valuebrand.app

import android.content.Context
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean

internal data class DeviceVoice(val file: File, val transcript: String, val language: String)

internal class SpeechEngine(private val context: Context) : AutoCloseable {
    private var model = 0L
    private val directory = File(context.noBackupFilesDir, "neutts-mini1-v1")

    private external fun open(directory: ByteArray): Long
    private external fun close(handle: Long)
    private external fun render(handle: Long, file: ByteArray, transcript: ByteArray, referenceLanguage: ByteArray,
                                text: ByteArray, language: ByteArray, cancelled: AtomicBoolean): ShortArray?
    private external fun encode(handle: Long, encoder: ByteArray, samples: FloatArray, transcript: ByteArray,
                                language: ByteArray, output: ByteArray): Boolean

    private fun unpack(asset: String, dest: File) {
        val children = context.assets.list(asset).orEmpty()
        if (children.isEmpty()) {
            context.assets.open(asset).use { input -> dest.outputStream().use { input.copyTo(it) } }
        } else {
            check(dest.mkdirs() || dest.isDirectory)
            for (child in children) unpack("$asset/$child", File(dest, child))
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
    }

    fun preset(speaker: String): DeviceVoice {
        require(speaker == "katy" || speaker == "rick")
        load()
        return DeviceVoice(File(directory, "$speaker.mtv"), File(directory, "transcript.txt").readText().trim(), "zh")
    }

    fun create(voice: DeviceVoice, wav: ByteArray) {
        val samples = voiceSamples(wav)
        load()
        val encoder = File(directory, "neutts-voice-encoder-q8_0.gguf")
        check(encode(model, encoder.path.toByteArray(), samples, voice.transcript.toByteArray(),
            voice.language.toByteArray(), voice.file.path.toByteArray()))
    }

    fun synthesize(voice: DeviceVoice, text: String, language: String, cancelled: AtomicBoolean): ByteArray {
        load()
        val file = voice.file.path.toByteArray()
        val transcript = voice.transcript.toByteArray()
        val source = voice.language.toByteArray()
        val target = language.toByteArray()
        val audio = mutableListOf<ShortArray>()
        fun speak(part: String) {
            check(!cancelled.get())
            val samples = render(model, file, transcript, source, part.toByteArray(), target, cancelled)
            check(!cancelled.get())
            if (samples != null) {
                audio.add(samples)
                return
            }
            // NeuTTS caps one utterance at 30 seconds. Retry shorter clauses before delivering any audio.
            check(part.length >= 16)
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
        return voiceWav(audio)
    }

    override fun close() {
        if (model != 0L) close(model)
        model = 0L
    }
}

private const val RATE = 24000

internal fun voiceWav(chunks: List<ShortArray>): ByteArray {
    val size = chunks.sumOf { it.size } * 2
    val bytes = ByteBuffer.allocate(44 + size).order(ByteOrder.LITTLE_ENDIAN)
    bytes.put("RIFF".toByteArray()).putInt(36 + size).put("WAVEfmt ".toByteArray()).putInt(16)
    bytes.putShort(1).putShort(1).putInt(RATE).putInt(RATE * 2).putShort(2).putShort(16)
    bytes.put("data".toByteArray()).putInt(size)
    val samples = bytes.asShortBuffer()
    for (chunk in chunks) samples.put(chunk)
    return bytes.array()
}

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
