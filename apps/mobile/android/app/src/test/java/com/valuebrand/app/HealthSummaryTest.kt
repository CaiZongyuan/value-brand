package com.valuebrand.app

import androidx.health.connect.client.time.TimeRangeFilter
import java.time.Instant
import java.time.ZonedDateTime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class HealthSummaryTest {
    private val now = ZonedDateTime.parse("2026-03-08T09:15:00-04:00[America/New_York]")

    @Test fun readsOnlyAllowedFieldsFromLocalMidnightEvenAcrossDst() = runBlocking {
        val requested = mutableListOf<HealthField>()
        val result = readHealthToday(setOf("android.permission.health.READ_DISTANCE"), now) { field, range ->
            requested.add(field)
            assertEquals(TimeRangeFilter.between(Instant.parse("2026-03-08T05:00:00Z"), now.toInstant()), range)
            128.5
        }
        assertEquals(listOf(HealthField.DISTANCE), requested)
        assertEquals(mapOf(HealthField.DISTANCE to 128.5), result)
    }

    @Test fun rejectsUnrelatedPermissionsWithoutQuerying() {
        assertThrows(SecurityException::class.java) {
            runBlocking {
                readHealthToday(setOf("android.permission.health.READ_HEART_RATE"), now) { _, _ ->
                    error("Must not read without access")
                }
            }
        }
    }

    @Test fun keepsActualZeroAndOmitsUnavailableAndEmptyMetrics() = runBlocking {
        val result = readHealthToday(healthPermissions, now) { field, _ ->
            when (field) {
                HealthField.STEPS -> 0L
                HealthField.DISTANCE -> throw UnsupportedOperationException()
                HealthField.SLEEP -> null
            }
        }
        assertEquals(mapOf(HealthField.STEPS to 0L), result)
        assertEquals(emptyMap<HealthField, Number>(), readHealthToday(healthPermissions, now) { _, _ -> null })
    }

    @Test fun distinguishesFailureFromAnEmptyDay() {
        assertThrows(IllegalStateException::class.java) {
            runBlocking { readHealthToday(healthPermissions, now) { _, _ -> error("Data provider unavailable") } }
        }
    }

    @Test fun cancellationStopsFurtherReads() {
        var calls = 0
        assertThrows(CancellationException::class.java) {
            runBlocking {
                readHealthToday(healthPermissions, now) { _, _ ->
                    calls++
                    throw CancellationException()
                }
            }
        }
        assertEquals(1, calls)
    }
}
