package com.valuebrand.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SpeechEngineTest {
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
