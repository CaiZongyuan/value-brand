import Capacitor
import UIKit
import UserNotifications
import WebKit

@objc(HostPlugin)
final class HostPlugin: CAPPlugin, CAPBridgedPlugin, UNUserNotificationCenterDelegate {
    static let shared = HostPlugin()
    let identifier = "HostPlugin"
    let jsName = "ValueBrand"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "readSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateAppearance", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotifications", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showNotification", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takeNotification", returnType: CAPPluginReturnPromise)
    ]
    @MainActor private var inbox = NotificationInbox()

    override func shouldOverrideLoad(_ action: WKNavigationAction) -> NSNumber? {
        guard let url = action.request.url, url.user == nil, url.password == nil,
              action.targetFrame?.isMainFrame != false else { return true }
        // Capacitor hands external HTTPS links to the system browser.
        if url.scheme == "https", action.navigationType == .linkActivated { return nil }
        let entry = url.scheme == "app" && url.host == "localhost" && url.port == nil &&
            ["", "/", "/index.html"].contains(url.path) && url.query == nil
        return NSNumber(value: !entry)
    }

    @objc func readSession(_ call: CAPPluginCall) {
        do {
            if let value = try SessionStore.read() {
                call.resolve(["value": value])
            } else {
                call.resolve([:])
            }
        } catch {
            call.reject("无法解锁本机会话，请重新登录")
        }
    }

    @objc func saveSession(_ call: CAPPluginCall) {
        let value = call.getString("value")
        let result = Result { try SessionStore.save(value) }
        if case .failure = result, value != nil { return call.reject("无法保存安全会话，请重试") }
        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
        DispatchQueue.main.async {
            self.inbox = NotificationInbox()
            FiolyPush.shared.reset()
            (self.bridge?.plugin(withName: "FiolyChat") as? FiolyChat)?.closeForSessionChange()
            (self.bridge?.plugin(withName: "FiolyNavigation") as? FiolyNavigation)?.closeForSessionChange()
            (self.bridge?.plugin(withName: "ValueBrandDocuments") as? DocumentsPlugin)?.cancelExport()
            if case .failure = result { return call.reject("无法保存安全会话，请重试") }
            call.resolve()
        }
    }

    @objc func updateAppearance(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.bridge?.statusBarStyle = call.getBool("dark") == true ? .lightContent : .darkContent
            if let hex = call.getString("background"), let color = UIColor.capacitor.color(fromHex: hex) {
                self.webView?.backgroundColor = color
                self.webView?.scrollView.backgroundColor = color
                self.bridge?.viewController?.parent?.view.backgroundColor = color
            }
            call.resolve()
        }
    }

    @objc func requestNotifications(_ call: CAPPluginCall) {
        guard SessionStore.current != nil else { return call.resolve() }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in
            call.resolve()
        }
    }

    @objc func showNotification(_ call: CAPPluginCall) {
        guard let generation = SessionStore.current?.generation,
              let room = call.getString("roomId"), !room.isEmpty else { return call.resolve(["shown": false]) }
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            guard [.authorized, .provisional].contains(settings.authorizationStatus),
                  SessionStore.current?.generation == generation else { return call.resolve(["shown": false]) }
            let content = UNMutableNotificationContent()
            content.title = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Fioly"
            content.body = call.getString("locale") == "en" ? "You have a new message." : "你有新的消息，点击查看"
            content.sound = .default
            content.userInfo = ["generation": generation.uuidString, "roomId": room]
            let id = generation.uuidString + ":" + room
            center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { error in
                if SessionStore.current?.generation != generation {
                    center.removeDeliveredNotifications(withIdentifiers: [id])
                    return call.resolve(["shown": false])
                }
                call.resolve(["shown": error == nil])
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        DispatchQueue.main.async {
            self.receive(response)
            completionHandler()
        }
    }

    @MainActor func receive(_ response: UNNotificationResponse) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        let request = response.notification.request
        if inbox.receive(request.content.userInfo, remote: request.trigger is UNPushNotificationTrigger,
                         current: SessionStore.current?.generation) {
            notifyListeners("notification", data: [:])
        }
    }

    @objc func takeNotification(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let room = self.inbox.take(current: SessionStore.current?.generation) else { return call.resolve([:]) }
            call.resolve(["roomId": room])
        }
    }
}
