package com.valuebrand.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt

private const val rate = 24000
private const val framesPerBlock = rate / 20
private const val warmupBytes = 2 * rate * 240 / 1000

internal interface SpeechOutput : AutoCloseable {
    val position: Long
    fun play()
    fun pause()
    fun write(bytes: ByteArray, offset: Int): Int
}

internal class AndroidSpeechOutput(context: Context, cancel: () -> Unit) : SpeechOutput {
    private val manager = context.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(attributes).setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener { change -> if (change < 0) cancel() }.build()
    private val track = AudioTrack.Builder().setAudioAttributes(attributes)
        .setAudioFormat(AudioFormat.Builder().setSampleRate(rate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(maxOf(warmupBytes,
            AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)))
        .build()

    override val position get() = track.playbackHeadPosition.toLong() and 0xffffffffL
    override fun play() {
        check(manager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        track.play()
    }
    override fun pause() {
        track.pause()
        manager.abandonAudioFocusRequest(focus)
    }
    override fun write(bytes: ByteArray, offset: Int): Int =
        track.write(bytes, offset, bytes.size - offset, AudioTrack.WRITE_NON_BLOCKING)

    override fun close() {
        try {
            if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.pause()
            track.flush()
        } finally {
            track.release()
            manager.abandonAudioFocusRequest(focus)
        }
    }
}

// The synthesizer can work one sentence ahead. Only the visible text owner may start its output.
internal class SpeechPlayback(
    val cancelled: AtomicBoolean,
    private val valid: () -> Boolean,
    private val event: (String, Double?) -> Unit,
) {
    private val blocks = ArrayBlockingQueue<ByteArray>(32)
    private var received = 0
    private var ready = false
    @Volatile var started = false
    @Volatile var paused = false

    fun append(pcm: ByteArray) {
        require(pcm.size % 2 == 0)
        var offset = 0
        while (offset < pcm.size) {
            val end = minOf(offset + framesPerBlock * 2, pcm.size)
            val block = pcm.copyOfRange(offset, end)
            enqueue(block)
            offset = end
            received += block.size
            // Very small JNI chunks may fill the queue before the usual prebuffer is reached.
            if (!ready && (received >= warmupBytes || blocks.remainingCapacity() == 0)) {
                ready = true
                event("ready", null)
            }
        }
    }

    fun finishInput() {
        check(received > 0)
        if (!ready) event("ready", null)
        enqueue(ByteArray(0))
    }

    private fun ensureActive() = check(!cancelled.get() && valid())

    private fun enqueue(block: ByteArray) {
        do { ensureActive() } while (!blocks.offer(block, 25, TimeUnit.MILLISECONDS))
    }

    fun play(output: () -> SpeechOutput) {
        while (!started || paused) {
            ensureActive()
            Thread.sleep(12)
        }
        ensureActive()
        output().use { drain(it) }
    }

    private data class Meter(val until: Long, val level: Double)

    private fun drain(track: SpeechOutput) {
        var written = 0L
        var block: ByteArray? = null
        var offset = 0
        var finished = false
        var running = false
        var audible = false
        var lastPosition = 0L
        var stalled = 0
        val meter = ArrayDeque<Meter>()
        while (true) {
            ensureActive()
            if (paused) {
                if (running) track.pause()
                running = false
                audible = false
                Thread.sleep(12)
                continue
            }
            if (!running) {
                track.play()
                running = true
            }
            val position = track.position
            if (position != lastPosition) {
                stalled = 0
                lastPosition = position
                if (!audible) {
                    audible = true
                    event("playing", null)
                }
                while (meter.isNotEmpty() && meter.first().until <= position) event("level", meter.removeFirst().level)
            } else if (position >= written && audible) {
                event("waiting", null)
                audible = false
            }
            if (finished && position >= written) break
            if (block == null && !finished) {
                block = blocks.poll(10, TimeUnit.MILLISECONDS)
                if (block == null) continue
                if (block.isEmpty()) {
                    finished = true
                    block = null
                    continue
                }
                offset = 0
            }
            if (block != null) {
                val count = track.write(block, offset)
                check(count >= 0 && count % 2 == 0)
                offset += count
                written += count / 2
                if (offset == block.size) {
                    meter.addLast(Meter(written, rms(block)))
                    block = null
                }
                if (count > 0) continue
            }
            // Some devices wait for a full hardware buffer even on very short final sentences.
            if (finished && position == 0L && written > 0 && stalled == 12) {
                track.write(ByteArray(warmupBytes), 0)
            }
            check(++stalled < 500)
            Thread.sleep(10)
        }
    }

    private fun rms(bytes: ByteArray): Double {
        var power = 0.0
        for (i in bytes.indices step 2) {
            val sample = ((bytes[i + 1].toInt() shl 8) or (bytes[i].toInt() and 255)) / 32768.0
            power += sample * sample
        }
        return sqrt(power / (bytes.size / 2))
    }
}
