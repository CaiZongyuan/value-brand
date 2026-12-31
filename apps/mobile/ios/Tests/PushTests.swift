import Foundation

@main
enum PushTests {
    static func main() {
        var settings = ["FiolyPushEntitlements": "App/VivianPush.entitlements", "FiolyPushEnvironment": "development",
                        "FiolyPushSigning": "YES"]
        precondition(PushRegistration.configured(settings))
        settings["FiolyPushEnvironment"] = "production"
        precondition(PushRegistration.configured(settings))
        settings["FiolyPushSigning"] = "NO"
        precondition(!PushRegistration.configured(settings))
        settings["FiolyPushSigning"] = "YES"
        settings["FiolyPushEntitlements"] = "App/Vivian.entitlements"
        precondition(!PushRegistration.configured(settings))
        precondition(!PushRegistration.configured([:]))
        let generation = UUID()
        let next = UUID()
        let token = Data([0, 1, 0x0f, 0xf1] + Array(repeating: 0xff, count: 28))
        var attempts = 0
        var registration = PushRegistration()
        func status(_ allowed: Bool, _ owner: UUID) -> [String: Any] {
            registration.status(for: owner, allowed: allowed) { attempts += 1 }
        }
        precondition(status(false, generation)["enabled"] as? Bool == false && attempts == 0)
        precondition(status(true, generation)["token"] == nil && status(true, generation)["token"] == nil)
        precondition(attempts == 1 && !registration.update(token, current: next))
        precondition(registration.update(token, current: generation))
        let response = status(true, generation)
        precondition(response["token"] as? String == "00010ff1" + String(repeating: "ff", count: 28))
        precondition(response["generation"] as? String == generation.uuidString && attempts == 1)
        precondition(!registration.update(token, current: generation))
        precondition(registration.update(Data(repeating: 1, count: 32), current: generation))
        precondition(status(true, generation)["token"] as? String == String(repeating: "01", count: 32))
        precondition(status(true, next)["token"] == nil && attempts == 2)
        precondition(registration.update(nil, current: next))
        precondition(status(true, next)["enabled"] as? Bool == false)
        precondition(status(true, next)["token"] == nil && attempts == 3)
        precondition(status(false, next)["enabled"] as? Bool == false && !registration.update(token, current: next))

        var inbox = NotificationInbox()
        let remote = ["generation": generation.uuidString.lowercased(), "roomId": "room", "seq": "4"]
        precondition(inbox.receive(remote, remote: true, current: nil))
        precondition(inbox.take(current: generation) == "room" && inbox.take(current: generation) == nil)
        precondition(!inbox.receive(remote, remote: true, current: generation))
        var newer = remote
        newer["seq"] = "5"
        precondition(inbox.receive(newer, remote: true, current: generation))
        precondition(inbox.take(current: next) == nil && inbox.take(current: generation) == nil)
        precondition(!inbox.receive(remote, remote: true, current: next))
        let local = ["generation": next.uuidString, "roomId": "direct"]
        precondition(!inbox.receive(local, remote: true, current: next))
        precondition(inbox.receive(local, remote: false, current: next))
        precondition(inbox.take(current: next) == "direct")
        print("Push registration and notification routing tests passed")
    }
}
