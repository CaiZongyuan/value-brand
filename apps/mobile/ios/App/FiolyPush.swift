import Capacitor
import UIKit
import UserNotifications

@objc(FiolyPush)
final class FiolyPush: CAPPlugin, CAPBridgedPlugin {
    static let shared = FiolyPush()
    let identifier = "FiolyPush"
    let jsName = "FiolyPush"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise)
    ]
    @MainActor private var registration = PushRegistration()

    @objc func status(_ call: CAPPluginCall) {
        guard let caller = try? call.decode(SessionOwner.self),
              let generation = SessionStore.current?.generation,
              let login = try? SessionStore.credentials(for: generation), login.owner == caller else {
            return call.reject("Inactive notification session", "SESSION_CHANGED")
        }
        guard PushRegistration.configured(Bundle.main.infoDictionary ?? [:]) else {
            return call.resolve(["enabled": false])
        }
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let allowed = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
            DispatchQueue.main.async {
                guard SessionStore.current?.generation == generation else {
                    return call.reject("Inactive notification session", "SESSION_CHANGED")
                }
                let response = self.registration.status(for: generation, allowed: allowed) {
                    UIApplication.shared.registerForRemoteNotifications()
                }
                call.resolve(response)
            }
        }
    }

    @MainActor func updateToken(_ token: Data?) {
        if registration.update(token, current: SessionStore.current?.generation) {
            notifyListeners("changed", data: [:])
        }
    }

    @MainActor func reset() { registration = PushRegistration() }
}
