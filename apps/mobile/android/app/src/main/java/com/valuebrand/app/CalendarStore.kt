package com.valuebrand.app

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.os.CancellationSignal
import android.provider.CalendarContract
import android.provider.CalendarContract.Attendees
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Instances
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.TimeZone

internal data class Appointment(val id: String, val title: String, val start: Long, val end: Long, val location: String)

internal class CalendarStore(private val context: Context) {
    private val resolver = context.contentResolver
    private val receipts = context.getSharedPreferences("calendar-receipts", Context.MODE_PRIVATE)
    private val account = context.packageName

    fun readBusy(day: CalendarDay, signal: CancellationSignal): List<BusyInterval> {
        // Instances expands recurring events and their exceptions within the requested day.
        val uri = Instances.CONTENT_URI.buildUpon()
        ContentUris.appendId(uri, day.start)
        ContentUris.appendId(uri, day.end)
        val columns = arrayOf(Instances.BEGIN, Instances.END, Instances.ALL_DAY)
        val where = """
            ${Instances.VISIBLE} = 1
            AND (${Instances.STATUS} IS NULL OR ${Instances.STATUS} != ${Events.STATUS_CANCELED})
            AND (${Instances.AVAILABILITY} IS NULL OR ${Instances.AVAILABILITY} != ${Events.AVAILABILITY_FREE})
            AND (${Instances.SELF_ATTENDEE_STATUS} IS NULL OR ${Instances.SELF_ATTENDEE_STATUS} != ${Attendees.ATTENDEE_STATUS_DECLINED})
        """.trimIndent()
        val rows = resolver.query(uri.build(), columns, where, null, null, signal)
            ?: throw CalendarFailure("暂时无法读取日历")
        return rows.use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    signal.throwIfCanceled()
                    val interval = day.clip(cursor.getLong(0), cursor.getLong(1), cursor.getInt(2) != 0)
                    if (interval != null) add(interval)
                }
            }
        }
    }

    private fun digest(text: String): String = MessageDigest.getInstance("SHA-256")
        .digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

    fun write(instance: String, user: String, event: Appointment): Long = synchronized(CalendarStore::class.java) {
        val key = digest(JSONArray(listOf(instance, user, event.id)).toString())
        val marker = context.getString(R.string.app_name) + " · 操作 $key"
        val fingerprint = digest(JSONArray(listOf(event.title, event.start, event.end, event.location)).toString())
        val previous = receipts.getString(key, null)?.let {
            val json = JSONObject(it)
            CalendarReceipt(json.getString("fingerprint"), json.getLong("calendar"), json.optLong("event").takeIf { id -> id > 0 })
        }
        val calendar = calendarId() ?: if (previous == null) createLocalCalendar() else uncertain()
        recordEvent(
            CalendarReceipt(fingerprint, calendar), previous,
            lookup = { findEvent(calendar, marker, "Vivian · 操作 $key", event) },
            save = { receipt ->
                val json = JSONObject().put("fingerprint", fingerprint).put("calendar", calendar).put("event", receipt.eventId)
                if (!receipts.edit().putString(key, json.toString()).commit()) uncertain()
            },
            insert = { insert(calendar, marker, event) }
        )
    }

    private fun calendarId(): Long? {
        val where = "${Calendars.ACCOUNT_NAME} = ? AND ${Calendars.ACCOUNT_TYPE} = ? AND ${Calendars.DELETED} = 0"
        val cursor = resolver.query(Calendars.CONTENT_URI, arrayOf(Calendars._ID), where,
            arrayOf(account, CalendarContract.ACCOUNT_TYPE_LOCAL), null) ?: uncertain()
        return cursor.use {
            if (it.count > 1) uncertain()
            if (it.moveToFirst()) it.getLong(0) else null
        }
    }

    private fun createLocalCalendar(): Long {
        val uri = Calendars.CONTENT_URI.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, account)
            .appendQueryParameter(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL).build()
        val values = ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, account)
            put(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            put(Calendars.NAME, account)
            put(Calendars.CALENDAR_DISPLAY_NAME, context.getString(R.string.local_calendar))
            put(Calendars.OWNER_ACCOUNT, account)
            put(Calendars.CALENDAR_COLOR, 0xffae5235.toInt())
            put(Calendars.CALENDAR_TIME_ZONE, TimeZone.getDefault().id)
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.VISIBLE, 1)
            put(Calendars.SYNC_EVENTS, 1)
        }
        return ContentUris.parseId(resolver.insert(uri, values) ?: throw CalendarFailure("无法创建本机日历"))
    }

    private fun findEvent(calendar: Long, marker: String, legacyMarker: String, event: Appointment): Long? {
        val columns = arrayOf(Events._ID, Events.TITLE, Events.DTSTART, Events.DTEND, Events.EVENT_LOCATION)
        val where = "${Events.CALENDAR_ID} = ? AND ${Events.DESCRIPTION} IN (?, ?) AND ${Events.DELETED} = 0"
        val cursor = resolver.query(Events.CONTENT_URI, columns, where, arrayOf(calendar.toString(), marker, legacyMarker), null) ?: uncertain()
        return cursor.use {
            if (!it.moveToFirst()) return null
            if (it.count != 1 || it.getString(1) != event.title || it.getLong(2) != event.start ||
                it.getLong(3) != event.end || it.getString(4).orEmpty() != event.location) uncertain()
            it.getLong(0)
        }
    }

    private fun insert(calendar: Long, marker: String, event: Appointment): Long {
        val values = ContentValues().apply {
            put(Events.CALENDAR_ID, calendar)
            put(Events.DESCRIPTION, marker)
            put(Events.TITLE, event.title)
            put(Events.DTSTART, event.start)
            put(Events.DTEND, event.end)
            put(Events.EVENT_LOCATION, event.location)
            put(Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
        }
        return ContentUris.parseId(resolver.insert(Events.CONTENT_URI, values) ?: uncertain())
    }
}
