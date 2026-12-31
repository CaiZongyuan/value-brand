import Capacitor
import UIKit
import WebKit

@objc(FiolyChat)
final class FiolyChat: CAPPlugin, CAPBridgedPlugin {
    let identifier = "FiolyChat"
    let jsName = "FiolyChat"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "capabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "present", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dismiss", returnType: CAPPluginReturnPromise)
    ]

    @MainActor private weak var active: ChatController?
    @MainActor private var generation: UUID?
    @MainActor private var retired = Set<String>()
    @MainActor private var navigation: NSKeyValueObservation?
    @MainActor private var pendingDismissals: [CAPPluginCall] = []

    @objc func capabilities(_ call: CAPPluginCall) {
        call.resolve(["checklist": 1, "garden": 1, "voice": 1])
    }

    @objc func present(_ call: CAPPluginCall) {
        guard let owner = SessionStore.current?.generation else { return call.reject("Inactive chat session") }
        guard let frame = try? call.decode(ChatFrame.self), let page = ChatPage(frame) else {
            return call.reject("Unsupported chat snapshot")
        }
        DispatchQueue.main.async {
            self.closeForSessionChange()
            guard let root = self.bridge?.viewController?.parent as? RootController,
                  owner == SessionStore.current?.generation, !self.retired.contains(frame.pageId) else {
                return call.reject("Inactive chat page")
            }
            if self.active?.pageId == frame.pageId { return call.resolve() }
            self.close()
            let controller = ChatController(page: page)
            self.active = controller
            self.generation = owner
            controller.emit = { [weak self, weak controller] data in
                guard let self, let controller, self.active === controller else { return }
                guard owner == SessionStore.current?.generation else { return self.close() }
                self.notifyListeners("action", data: data)
            }
            self.navigation = self.webView?.observe(\.isLoading, options: [.new]) { [weak self, weak controller] _, change in
                guard change.newValue == true else { return }
                DispatchQueue.main.async {
                    if let controller, self?.active === controller { self?.close() }
                }
            }
            root.showChat(controller)
            call.resolve()
        }
    }

    @objc func update(_ call: CAPPluginCall) {
        guard let frame = try? call.decode(ChatFrame.self), frame.supported else {
            return call.reject("Unsupported chat frame")
        }
        DispatchQueue.main.async {
            self.closeForSessionChange()
            let resync = self.pendingDismissals.isEmpty && self.active?.update(frame) == .resync
            call.resolve(["resync": resync])
        }
    }

    @objc func dismiss(_ call: CAPPluginCall) {
        guard let id = call.getString("pageId"), !id.isEmpty else { return call.reject("Missing pageId") }
        let owner = SessionStore.current?.generation
        let afterPaint = call.getBool("afterPaint") == true
        DispatchQueue.main.async {
            self.closeForSessionChange()
            guard let owner, owner == SessionStore.current?.generation else { return call.resolve() }
            self.retired.insert(id)
            guard let controller = self.active, controller.pageId == id, self.generation == owner else {
                return call.resolve()
            }
            self.pendingDismissals.append(call)
            guard afterPaint else { return self.close() }
            guard self.pendingDismissals.count == 1 else { return }
            self.closeAfterPaint(controller, owner: owner)
        }
    }

    @MainActor private func closeAfterPaint(_ controller: ChatController, owner: UUID) {
        guard let webView, !webView.isLoading, webView.window != nil, webView === bridge?.webView,
              webView.url?.scheme == "app", webView.url?.host == "localhost",
              let root = controller.parent as? RootController, root.ownsNavigationHost(webView) else { return close() }
        controller.beginHandoff()
        let id = controller.pageId
        let finish = { @MainActor [weak self, weak controller] in
            guard let self, let controller, self.active === controller, controller.pageId == id,
                  self.generation == owner else { return }
            guard SessionStore.current?.generation == owner else { return self.closeForSessionChange() }
            self.close()
        }
        // Wait for WebKit's presentation update without copying the full page.
        let configuration = WKSnapshotConfiguration()
        configuration.afterScreenUpdates = true
        configuration.rect = CGRect(origin: webView.bounds.origin, size: CGSize(width: 1, height: 1))
        webView.takeSnapshot(with: configuration) { image, _ in
            if image != nil { finish() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { finish() }
    }

    @MainActor func closeForSessionChange() {
        if generation != SessionStore.current?.generation { close() }
    }

    @MainActor private func close() {
        guard let controller = active else { return }
        if generation == SessionStore.current?.generation { controller.interruptVoice() }
        active = nil
        generation = nil
        navigation = nil
        retired.insert(controller.pageId)
        controller.emit = nil
        (controller.parent as? RootController)?.showChat(nil)
        for call in pendingDismissals { call.resolve() }
        pendingDismissals.removeAll()
    }
}
