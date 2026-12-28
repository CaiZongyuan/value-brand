package com.valuebrand.app

import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeParseException

internal data class BusyInterval(val start: Long, val end: Long)

internal class CalendarDay private constructor(date: LocalDate, val zone: ZoneId) {
    private val tomorrow = date.plusDays(1)
    val start = date.atStartOfDay(zone).toInstant().toEpochMilli()
    val end = tomorrow.atStartOfDay(zone).toInstant().toEpochMilli()

    // CalendarContract encodes all-day dates at UTC midnight, independent of the phone's zone.
    private val utcStart = date.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
    private val utcEnd = tomorrow.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()

    fun clip(begin: Long, finish: Long, allDay: Boolean): BusyInterval? {
        if (begin >= finish) return null
        if (allDay) {
            if (finish <= utcStart || begin >= utcEnd) return null
            return BusyInterval(start, end)
        }
        val lower = maxOf(start, begin)
        val upper = minOf(end, finish)
        return if (lower < upper) BusyInterval(lower, upper) else null
    }

    companion object {
        fun parse(text: String, zone: ZoneId = ZoneId.systemDefault()): CalendarDay? {
            if (text.length != 10 || text.startsWith("0000")) return null
            val date = try {
                LocalDate.parse(text)
            } catch (_: DateTimeParseException) {
                return null
            }
            return CalendarDay(date, zone).takeIf { it.start < it.end }
        }
    }
}
