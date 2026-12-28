package com.valuebrand.app

internal class CalendarFailure(message: String) : Exception(message)
internal data class CalendarReceipt(val fingerprint: String, val calendarId: Long, val eventId: Long? = null)

internal fun uncertain(): Nothing = throw CalendarFailure("原操作结果待核对，请检查 Vivian 本机日历，避免重复添加")

internal fun recordEvent(
    request: CalendarReceipt,
    previous: CalendarReceipt?,
    lookup: () -> Long?,
    save: (CalendarReceipt) -> Unit,
    insert: () -> Long
): Long {
    if (previous != null) {
        if (previous.fingerprint != request.fingerprint) throw CalendarFailure("同一操作的日程内容已改变，请重新确认")
        if (previous.calendarId != request.calendarId) uncertain()
    }
    val found = lookup()
    if (found != null) {
        if (previous?.eventId != null && previous.eventId != found) uncertain()
        if (previous?.eventId == null) save(request.copy(eventId = found))
        return found
    }
    // A missing row after this checkpoint could mean the user deleted the original event.
    if (previous != null) uncertain()
    save(request)
    val id = insert()
    if (lookup() != id) uncertain()
    save(request.copy(eventId = id))
    return id
}
