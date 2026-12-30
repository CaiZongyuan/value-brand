package com.valuebrand.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean

class SpeechEngineTest {
    @Test fun streamsBeforeCompletionAndDiscardsChunksAfterCancellation() {
        val cancelled = AtomicBoolean()
        val output = mutableListOf<ByteArray>()
        val sink = SpeechSink(cancelled) { output.add(it) }
        assertEquals(true, sink.emit(byteArrayOf(1, 2)))
        assertEquals(1, output.size)
        cancelled.set(true)
        assertEquals(false, sink.emit(byteArrayOf(3, 4)))
        assertEquals(1, output.size)
        assertEquals(2, sink.delivered)
    }

    @Test fun playsSequentialChunksAndReusesTheirPcmAsAReference() {
        val first = ShortArray(12000) { 16384 }
        val second = ShortArray(12000) { -8192 }
        val wav = voiceWav(listOf(first, second))
        assertEquals(48044, wav.size)
        val samples = voiceSamples(wav)
        assertEquals(24000, samples.size)
        assertEquals(0.5f, samples[11999], 0f)
        assertEquals(-0.25f, samples[12000], 0f)
    }

    @Test fun rejectsSilentShortOversizedAndMalformedRecordings() {
        val valid = voiceWav(listOf(ShortArray(24000) { 4096 }))
        for (bytes in listOf(voiceWav(listOf(ShortArray(24000))), valid.copyOf(48042),
            ByteArray(960046), valid.clone().apply { this[22] = 2 }, valid.clone().apply { this[40] = 0 })) {
            assertThrows(IllegalArgumentException::class.java) { voiceSamples(bytes) }
        }
    }
}

private const val RATE = 24000

private fun voiceWav(chunks: List<ShortArray>): ByteArray {
    val size = chunks.sumOf { it.size } * 2
    val bytes = ByteBuffer.allocate(44 + size).order(ByteOrder.LITTLE_ENDIAN)
    bytes.put("RIFF".toByteArray()).putInt(36 + size).put("WAVEfmt ".toByteArray()).putInt(16)
    bytes.putShort(1).putShort(1).putInt(RATE).putInt(RATE * 2).putShort(2).putShort(16)
    bytes.put("data".toByteArray()).putInt(size)
    val samples = bytes.asShortBuffer()
    for (chunk in chunks) samples.put(chunk)
    return bytes.array()
}
