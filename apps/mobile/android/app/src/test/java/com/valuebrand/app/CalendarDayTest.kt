package com.valuebrand.app

import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CalendarDayTest {
    private fun at(instant: String) = Instant.parse(instant).toEpochMilli()

    @Test fun rejectsNormalisedDatesAndSkippedLocalDays() {
        for (date in listOf("2027-02-29", "2027-4-01", "2027-04-01T08:00:00Z", "0000-01-01", "2011-12-30")) {
            assertNull(CalendarDay.parse(date, ZoneId.of("Pacific/Apia")))
        }
    }

    @Test fun midnightBoundsFollowTheLocalClockAcrossBothDstTransitions() {
        val zone = ZoneId.of("America/New_York")
        val spring = CalendarDay.parse("2027-03-14", zone)!!
        assertEquals(at("2027-03-14T05:00:00Z"), spring.start)
        assertEquals(at("2027-03-15T04:00:00Z"), spring.end)
        val fall = CalendarDay.parse("2027-11-07", zone)!!
        assertEquals(at("2027-11-07T04:00:00Z"), fall.start)
        assertEquals(at("2027-11-08T05:00:00Z"), fall.end)
        val first = at("2027-11-07T05:30:00Z")
        val second = at("2027-11-07T06:30:00Z")
        assertEquals(BusyInterval(first, second), fall.clip(first, second, false))
    }

    @Test fun clipsOvernightEventsAndDropsEmptyOrAdjacentIntervals() {
        val day = CalendarDay.parse("2028-02-29", ZoneId.of("Asia/Taipei"))!!
        val noon = at("2028-02-29T04:00:00Z")
        assertEquals(BusyInterval(day.start, noon), day.clip(day.start - 1, noon, false))
        assertEquals(BusyInterval(noon, day.end), day.clip(noon, day.end + 1, false))
        assertNull(day.clip(day.start - 1, day.start, false))
        assertNull(day.clip(day.end, day.end + 1, false))
        assertNull(day.clip(noon, noon, false))
        assertNull(day.clip(day.end, day.start, false))
    }

    @Test fun allDayUtcMarkersCoverOnlyTheNamedLocalDateInEitherHemisphere() {
        val start = at("2027-03-14T00:00:00Z")
        val end = at("2027-03-15T00:00:00Z")
        for (zone in listOf("Pacific/Kiritimati", "America/New_York")) {
            val day = CalendarDay.parse("2027-03-14", ZoneId.of(zone))!!
            assertEquals(BusyInterval(day.start, day.end), day.clip(start, end, true))
            assertEquals(BusyInterval(day.start, day.end), day.clip(start - 86400000, end, true))
            assertNull(day.clip(start - 86400000, start, true))
            assertNull(day.clip(end, end + 86400000, true))
        }
    }
}
