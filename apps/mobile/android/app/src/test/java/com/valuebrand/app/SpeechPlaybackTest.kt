package com.valuebrand.app

import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechPlaybackTest {
    private class FakeTrack : SpeechOutput {
        val samples = java.io.ByteArrayOutputStream()
        var closed = false
        var starts = 0
        var pauses = 0
        override val position get() = samples.size().toLong() / 2
        override fun play() { starts++ }
        override fun pause() { pauses++ }
        override fun write(bytes: ByteArray, offset: Int): Int {
            val count = minOf(840, bytes.size - offset)
            samples.write(bytes, offset, count)
            return count
        }
        override fun close() { closed = true }
    }

    @Test fun startsWithAReserveAndDrainsPartialWritesBeforeCompletion() {
        val output = FakeTrack()
        val events = mutableListOf<String>()
        val levels = mutableListOf<Double>()
        val clip = SpeechPlayback(AtomicBoolean(), { true }) { name, level ->
            events.add(name)
            if (level != null) levels.add(level)
        }
        val bytes = ByteArray(14400) { if (it % 2 == 0) 0 else 64 }
        clip.append(bytes.copyOf(8000))
        assertTrue(events.isEmpty())
        clip.append(bytes.copyOfRange(8000, bytes.size))
        assertEquals(listOf("ready"), events)
        assertFalse(clip.started)
        clip.finishInput()
        clip.started = true
        clip.play { output }
        assertArrayEquals(bytes, output.samples.toByteArray())
        assertEquals(1, output.starts)
        assertEquals(1, events.count { it == "playing" })
        assertTrue(levels.isNotEmpty() && levels.all { it == 0.5 })
        assertTrue(output.closed)
    }

    @Test fun aShortSentenceWaitsForCommitAndAnOldAccountCannotStartIt() {
        val events = mutableListOf<String>()
        var current = true
        val clip = SpeechPlayback(AtomicBoolean(), { current }) { name, _ -> events.add(name) }
        clip.append(ByteArray(600))
        assertTrue(events.isEmpty())
        clip.finishInput()
        assertEquals(listOf("ready"), events)
        current = false
        clip.started = true
        assertThrows(IllegalStateException::class.java) { clip.play { throw AssertionError("opened audio") } }
    }

    @Test fun tinyChunksSignalReadinessBeforeTheProducerCanBlock() {
        val events = mutableListOf<String>()
        val clip = SpeechPlayback(AtomicBoolean(), { true }) { name, _ -> events.add(name) }
        repeat(32) { clip.append(ByteArray(16)) }
        assertEquals(listOf("ready"), events)
    }

    @Test fun interruptionDuringPlaybackClosesAudioAndUnblocksTheSynthesizer() {
        val cancelled = AtomicBoolean()
        val output = FakeTrack()
        val clip = SpeechPlayback(cancelled, { true }) { name, _ -> if (name == "playing") cancelled.set(true) }
        clip.append(ByteArray(14400))
        clip.finishInput()
        clip.started = true
        assertThrows(IllegalStateException::class.java) { clip.play { output } }
        assertTrue(output.closed)
        assertTrue(output.samples.size() < 14400)
        assertThrows(IllegalStateException::class.java) { clip.append(ByteArray(1200)) }
    }
}
