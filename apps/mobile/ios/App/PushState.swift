import Foundation

struct PushRegistration {
    private enum State: Equatable { case idle, requesting, ready(String), failed }
    private var state: State = .idle
    private var generation: UUID?

    static func configured(_ info: [String: Any]) -> Bool {
        guard info["FiolyPushSigning"] as? String == "YES",
              info["FiolyPushEntitlements"] as? String == "App/VivianPush.entitlements",
              let environment = info["FiolyPushEnvironment"] as? String else { return false }
        return environment == "development" || environment == "production"
    }

    mutating func status(for current: UUID, allowed: Bool, register: () -> Void) -> [String: Any] {
        guard allowed else {
            self = PushRegistration()
            return ["enabled": false]
        }
        if generation != current {
            generation = current
            state = .idle
        }
        switch state {
        case .idle:
            state = .requesting
            register()
        case .requesting:
            break
        case let .ready(token):
            return ["enabled": true, "generation": current.uuidString, "token": token]
        case .failed:
            state = .idle
            return ["enabled": false]
        }
        // The client keeps local notifications active until a token has been registered with the server.
        return ["enabled": true]
    }

    mutating func update(_ data: Data?, current: UUID?) -> Bool {
        guard let current, current == generation else { return false }
        let next: State
        if let data, (16...256).contains(data.count) {
            next = .ready(data.map { String(format: "%02x", $0) }.joined())
        } else {
            next = .failed
        }
        guard next != state else { return false }
        state = next
        return true
    }
}

struct NotificationInbox {
    private struct Target: Equatable {
        let generation: UUID
        let roomId: String
        let seq: String?
    }

    private var pending: Target?
    private var lastOpened: Target?

    mutating func receive(_ info: [AnyHashable: Any], remote: Bool, current: UUID?) -> Bool {
        guard let raw = info["generation"] as? String, let generation = UUID(uuidString: raw),
              current == nil || generation == current,
              let roomId = info["roomId"] as? String, !roomId.isEmpty else { return false }
        let seq = info["seq"] as? String
        if remote {
            guard let seq, let number = Int(seq), number > 0, seq == String(number) else { return false }
        }
        let target = Target(generation: generation, roomId: roomId, seq: seq)
        guard pending != target, !remote || lastOpened != target else { return false }
        pending = target
        return true
    }

    mutating func take(current: UUID?) -> String? {
        defer { pending = nil }
        guard let pending, pending.generation == current else { return nil }
        lastOpened = pending
        return pending.roomId
    }
}
