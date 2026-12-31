import Capacitor
import CryptoKit
import EventKit
import UIKit

@objc(CalendarPlugin)
final class CalendarPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "CalendarPlugin"
    let jsName = "ValueBrandCalendar"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "writeCalendar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readBusy", returnType: CAPPluginReturnPromise)
    ]
    @MainActor private var reading: Task<Void, Never>?

    override func load() {
        NotificationCenter.default.addObserver(self, selector: #selector(cancelRead(_:)),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @MainActor @objc private func cancelRead(_ notification: Notification) {
        reading?.cancel()
    }

    @objc func readBusy(_ call: CAPPluginCall) {
        guard let owner = SessionStore.current?.generation else { return call.reject("请先登录", "SESSION_CHANGED") }
        guard let date = call.getString("date"), let day = CalendarDay(date) else {
            return call.reject("请检查本地日期", "INVALID_DATE")
        }
        Task { @MainActor in
            guard self.reading == nil, UIApplication.shared.applicationState == .active,
                  SessionStore.current?.generation == owner else {
                return call.reject("请在前台重新确认读取日历", "READ_INTERRUPTED")
            }
            self.reading = Task { await self.read(day, for: owner, call: call) }
        }
    }

    @MainActor private func read(_ day: CalendarDay, for owner: UUID, call: CAPPluginCall) async {
        defer { reading = nil }
        let store = EKEventStore()
        @MainActor func checkRead() throws {
            try Task.checkCancellation()
            guard UIApplication.shared.applicationState == .active, SessionStore.current?.generation == owner,
                  day.zone == TimeZone.current else { throw CancellationError() }
        }
        do {
            try checkRead()
            let access = EKEventStore.authorizationStatus(for: .event)
            if access == .denied || access == .restricted { throw CalendarFailure.access }
            if access != .fullAccess {
                guard try await store.requestFullAccessToEvents() else { throw CalendarFailure.access }
                try Task.checkCancellation()
                // Dismissing the system prompt can briefly leave the scene inactive.
                if UIApplication.shared.applicationState == .inactive {
                    for await _ in NotificationCenter.default.notifications(named: UIApplication.didBecomeActiveNotification) {
                        break
                    }
                }
                try checkRead()
            }
            guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw CalendarFailure.access }
            let busy = try await day.busy(in: store)
            try checkRead()
            guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw CalendarFailure.access }
            call.resolve(["busy": busy])
        } catch is CancellationError {
            call.reject("读取已中断，请重新确认", "READ_INTERRUPTED")
        } catch CalendarFailure.access {
            call.reject("请在系统设置中允许读取日历", "PERMISSION_DENIED")
        } catch {
            call.reject("暂时无法读取日历", "UNAVAILABLE")
        }
    }

    @objc func writeCalendar(_ call: CAPPluginCall) {
        guard let identity = SessionStore.current else { return call.reject("请登录后重新确认日程") }
        guard let event = Appointment(call) else { return call.reject("请检查日程编号、标题与起止时间") }
        guard event.deadline > Date() else { return call.reject("日程确认已过期，请重新确认") }
        let store = EKEventStore()
        store.requestFullAccessToEvents { granted, _ in
            guard granted else { return call.reject("请在系统设置中允许读取和写入日历后重试") }
            do {
                let receipt = try SessionStore.whileCurrent(identity.generation) {
                    try event.write(in: store, for: identity)
                }
                guard let receipt else { return call.reject("登录状态已改变，请重新确认日程") }
                call.resolve(["receipt": receipt])
            } catch let error as CalendarFailure {
                call.reject(error.rawValue)
            } catch {
                call.reject("暂时无法核实日历，请核对日程后重试")
            }
        }
    }
}

private struct CalendarDay {
    let zone: TimeZone
    let range: DateInterval

    init?(_ text: String) {
        guard text.utf8.count == 10 else { return nil }
        let parts = text.split(separator: "-")
        guard parts.count == 3, let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2]),
              year > 0, String(format: "%04d-%02d-%02d", year, month, day) == text else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone.current
        let components = DateComponents(year: year, month: month, day: day)
        guard let date = calendar.date(from: components),
              calendar.component(.year, from: date) == year, calendar.component(.month, from: date) == month,
              calendar.component(.day, from: date) == day,
              let range = calendar.dateInterval(of: .day, for: date) else { return nil }
        self.zone = calendar.timeZone
        self.range = range
    }

    // EventKit's synchronous query runs outside the main actor. Only clipped instants leave EventKit.
    func busy(in store: EKEventStore) async throws -> [[String: Double]] {
        try Task.checkCancellation()
        let predicate = store.predicateForEvents(withStart: range.start, end: range.end, calendars: nil)
        var times: [[String: Double]] = []
        for event in store.events(matching: predicate) {
            try Task.checkCancellation()
            guard event.status != .canceled, event.availability != .free,
                  let start = event.startDate, let end = event.endDate else { continue }
            let lower = (max(range.start, start).timeIntervalSince1970 * 1000).rounded()
            let upper = (min(range.end, end).timeIntervalSince1970 * 1000).rounded()
            if lower < upper { times.append(["start": lower, "end": upper]) }
        }
        return times
    }
}

private enum CalendarFailure: String, Error {
    case expired = "日程确认已过期，请重新确认"
    case access = "系统拒绝访问日历，请检查读写权限并核对日程"
    case noLocalCalendar = "无法创建本机日历"
    case conflict = "同一操作的日程内容已改变，请重新确认"
    case uncertain = "原操作结果待核对，请检查本机日历，避免重复添加"
}

private struct Receipt: Codable {
    let fingerprint: String
    let calendar: String
    var event: String?

    func save(to file: URL) throws {
        try JSONEncoder().encode(self).write(to: file, options: [.atomic, .completeFileProtection])
    }
}

private struct Appointment {
    let id: String
    let title: String
    let location: String
    let start: Date
    let end: Date
    let deadline: Date

    init?(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let title = call.getString("title"), !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let start = call.getDouble("start"), let end = call.getDouble("end"), start < end,
              let expires = call.getDouble("expires") else { return nil }
        self.id = id
        self.title = title
        self.location = call.getString("location") ?? ""
        self.start = Date(timeIntervalSince1970: start / 1000)
        self.end = Date(timeIntervalSince1970: end / 1000)
        deadline = min(Date(timeIntervalSince1970: expires / 1000), Date().addingTimeInterval(60))
    }

    private func checkAccess() throws {
        guard deadline > Date() else { throw CalendarFailure.expired }
        guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw CalendarFailure.access }
    }

    private func localCalendar(in store: EKEventStore, previous: Receipt?) throws -> EKCalendar {
        let calendars = store.calendars(for: .event).filter {
            $0.source?.sourceType == .local && ($0.title == "Fioly" || $0.title == "Vivian")
        }
        if let calendar = calendars.first {
            guard calendars.count == 1, calendar.allowsContentModifications,
                  previous == nil || previous?.calendar == calendar.calendarIdentifier else {
                throw CalendarFailure.uncertain
            }
            return calendar
        }
        guard previous == nil else { throw CalendarFailure.uncertain }
        guard let source = store.sources.first(where: { $0.sourceType == .local }) else {
            throw CalendarFailure.noLocalCalendar
        }
        let calendar = EKCalendar(for: .event, eventStore: store)
        calendar.title = "Fioly"
        calendar.source = source
        try checkAccess()
        try store.saveCalendar(calendar, commit: true)
        return calendar
    }

    private func digest(_ fields: [String]) throws -> String {
        let data = try JSONEncoder().encode(fields)
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    func write(in store: EKEventStore, for identity: SessionStore.Identity) throws -> String {
        try checkAccess()
        let key = try digest([identity.serverID, identity.userID, id])
        let fingerprint = try digest([title, location, String(start.timeIntervalSince1970), String(end.timeIntervalSince1970)])
        let directory = URL.applicationSupportDirectory.appendingPathComponent("CalendarReceipts")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent(key)
        let previous = FileManager.default.fileExists(atPath: file.path)
            ? try JSONDecoder().decode(Receipt.self, from: Data(contentsOf: file)) : nil
        if let previous, previous.fingerprint != fingerprint { throw CalendarFailure.conflict }
        let calendar = try localCalendar(in: store, previous: previous)
        let marker = "Fioly · " + key
        let legacyMarker = "Vivian · " + key
        let predicate = store.predicateForEvents(withStart: start.addingTimeInterval(-1),
                                                end: start.addingTimeInterval(1), calendars: [calendar])
        func lookup() throws -> String? {
            let matches = store.events(matching: predicate).filter { $0.notes == marker || $0.notes == legacyMarker }
            guard let event = matches.first else { return nil }
            guard matches.count == 1, event.title == title, event.startDate == start, event.endDate == end,
                  (event.location ?? "") == location, let reference = event.eventIdentifier else {
                throw CalendarFailure.uncertain
            }
            return reference
        }

        var receipt = Receipt(fingerprint: fingerprint, calendar: calendar.calendarIdentifier)
        if let found = try lookup() {
            if let previousID = previous?.event, previousID != found { throw CalendarFailure.uncertain }
            receipt.event = found
        } else {
            // After a crash, a missing event may also mean it was moved or deleted. Never insert it again.
            guard previous == nil else { throw CalendarFailure.uncertain }
            let event = EKEvent(eventStore: store)
            event.calendar = calendar
            event.title = title
            event.location = location
            event.startDate = start
            event.endDate = end
            event.notes = marker
            try receipt.save(to: file)
            try checkAccess()
            try store.save(event, span: .thisEvent, commit: true)
            guard let reference = event.eventIdentifier, try lookup() == reference else { throw CalendarFailure.uncertain }
            receipt.event = reference
        }
        try receipt.save(to: file)
        return calendar.title + " · #" + String(key.prefix(12))
    }
}
