package com.valuebrand.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class CalendarReceiptTest {
    private val request = CalendarReceipt("original", 10)
    private var saved: CalendarReceipt? = null
    private var row: Long? = null
    private var writes = 0

    private fun write(crash: Boolean = false) = recordEvent(request, saved, { row }, { saved = it }) {
        assertEquals(request, saved)
        writes++
        row = 42L
        if (crash) error("lost callback")
        42L
    }

    @Test fun recoversAfterInsertAndReplaysTheSameReceipt() {
        assertThrows(IllegalStateException::class.java) { write(crash = true) }
        assertEquals(42L, write())
        assertEquals(42L, write())
        assertEquals(request.copy(eventId = 42L), saved)
        assertEquals(1, writes)
    }

    @Test fun missingOrReplacedEventsRequireReconciliation() {
        saved = request
        assertThrows(CalendarFailure::class.java) { write() }
        saved = request.copy(eventId = 42L)
        assertThrows(CalendarFailure::class.java) { write() }
        row = 99L
        assertThrows(CalendarFailure::class.java) { write() }
        assertEquals(0, writes)
    }

    @Test fun refusesToReuseAnOperationAfterPayloadOrCalendarChanges() {
        saved = request.copy(fingerprint = "changed")
        assertThrows(CalendarFailure::class.java) { write() }
        saved = request.copy(calendarId = 20)
        assertThrows(CalendarFailure::class.java) { write() }
        assertEquals(0, writes)
    }
}
