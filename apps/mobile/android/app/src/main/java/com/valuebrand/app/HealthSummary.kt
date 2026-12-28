package com.valuebrand.app

import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.aggregate.AggregateMetric
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.time.TimeRangeFilter
import java.time.ZonedDateTime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal enum class HealthField(val key: String, val permission: String) {
    STEPS("steps", HealthPermission.getReadPermission(StepsRecord::class)),
    DISTANCE("distanceMeters", HealthPermission.getReadPermission(DistanceRecord::class)),
    SLEEP("sleepMinutes", HealthPermission.getReadPermission(SleepSessionRecord::class));

    suspend fun read(client: HealthConnectClient, range: TimeRangeFilter): Number? {
        suspend fun <T : Any> total(metric: AggregateMetric<T>): T? =
            client.aggregate(AggregateRequest(setOf(metric), range))[metric]

        return when (this) {
            STEPS -> total(StepsRecord.COUNT_TOTAL)
            DISTANCE -> total(DistanceRecord.DISTANCE_TOTAL)?.inMeters
            SLEEP -> total(SleepSessionRecord.SLEEP_DURATION_TOTAL)?.toMinutes()
        }
    }
}

internal val healthPermissions = HealthField.entries.map { it.permission }.toSet()

internal suspend fun readHealthToday(
    granted: Set<String>,
    now: ZonedDateTime,
    read: suspend (HealthField, TimeRangeFilter) -> Number?
): Map<HealthField, Number> {
    val fields = HealthField.entries.filter { it.permission in granted }
    if (fields.isEmpty()) throw SecurityException()
    val midnight = now.toLocalDate().atStartOfDay(now.zone).toInstant()
    if (midnight == now.toInstant()) return emptyMap()
    val range = TimeRangeFilter.between(midnight, now.toInstant())
    val result = mutableMapOf<HealthField, Number>()
    var failure: Exception? = null
    // A provider can support only some of the granted aggregations.
    for (field in fields) {
        currentCoroutineContext().ensureActive()
        try {
            read(field, range)?.let { result[field] = it }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            failure = error
        }
    }
    if (result.isEmpty() && failure != null) throw failure
    return result
}
