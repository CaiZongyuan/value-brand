import Capacitor
import SwiftUI
import UIKit
import WebKit

@objc(FiolyNavigation)
final class FiolyNavigation: CAPPlugin, CAPBridgedPlugin {
    let identifier = "FiolyNavigation"
    let jsName = "FiolyNavigation"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dismiss", returnType: CAPPluginReturnPromise)
    ]

    @MainActor private var state = NavigationState()
    @MainActor private weak var bar: UIHostingController<ChatTabBar>?
    @MainActor private weak var host: WKWebView?
    @MainActor private var loading: NSKeyValueObservation?
    @MainActor private var metrics: NavigationLayout?

    @objc func show(_ call: CAPPluginCall) {
        guard let owner = SessionStore.current?.generation,
              let frame = try? call.decode(MobileNavigation.self), frame.supported else {
            return call.reject("Invalid navigation frame or inactive session")
        }
        DispatchQueue.main.async {
            self.display(frame, owner: owner, call: call)
        }
    }

    @objc func dismiss(_ call: CAPPluginCall) {
        guard let pageId = call.getString("pageId"), !pageId.isEmpty else { return call.reject("Missing pageId") }
        DispatchQueue.main.async {
            if self.state.dismiss(pageId) { self.unmount() }
            call.resolve()
        }
    }

    @MainActor private func display(_ frame: MobileNavigation, owner: UUID, call: CAPPluginCall) {
        closeForSessionChange()
        guard let root = bridge?.viewController?.parent as? RootController, bridge?.plugin(withName: jsName) === self,
              let webView, bridge?.webView === webView, root.ownsNavigationHost(webView),
              webView.url?.scheme == "app", webView.url?.host == "localhost", !webView.isLoading,
              webView.window != nil else {
            invalidate()
            return call.reject("Navigation host unavailable")
        }

        if state.frame != nil && (host !== webView || bar?.parent !== root) { invalidate() }
        let previous = state.frame
        guard state.show(frame, owner: owner, current: SessionStore.current?.generation) else {
            return call.reject("Inactive navigation page")
        }
        if previous?.pageId != frame.pageId { unmount() }
        let content = ChatTabBar(style: ChatStyle(frame), tabs: frame.tabs) { [weak self] tab in
            self?.select(tab, from: frame)
        }
        let controller: UIHostingController<ChatTabBar>
        if let bar {
            controller = bar
            if previous != frame { controller.rootView = content }
        } else {
            controller = UIHostingController(rootView: content)
            controller.safeAreaRegions = []
            root.addChild(controller)
            controller.view.isHidden = true
            controller.view.backgroundColor = .clear
            root.view.insertSubview(controller.view, aboveSubview: webView)
            controller.didMove(toParent: root)
            bar = controller
            host = webView
            loading = webView.observe(\.isLoading, options: [.new]) { [weak self, weak controller] _, change in
                guard change.newValue == true else { return }
                DispatchQueue.main.async {
                    if let controller, self?.bar === controller { self?.invalidate() }
                }
            }
        }
        controller.overrideUserInterfaceStyle = content.style.dark ? .dark : .light
        let safeArea = root.view.safeAreaLayoutGuide.layoutFrame
        let width = max(0, safeArea.width - 2 * NavigationLayout.margin)
        let size = controller.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
        guard let layout = NavigationLayout(measured: size.height), layout.frame(in: safeArea) != nil,
              state.belongs(to: SessionStore.current?.generation) else {
            invalidate()
            return call.reject("Navigation layout unavailable")
        }
        metrics = layout
        layoutBar()
        guard bar === controller else { return call.reject("Navigation host changed") }
        call.resolve(["height": Double(layout.height)])
    }

    @MainActor private func select(_ tab: ChatTab.ID, from frame: MobileNavigation) {
        guard bar?.view.isHidden == false else { return }
        layoutBar()
        guard let bar, !bar.view.isHidden, bar.view.isUserInteractionEnabled,
              let event = state.navigate(from: frame, to: tab, owner: SessionStore.current?.generation,
                                         now: ProcessInfo.processInfo.systemUptime) else { return }
        notifyListeners("navigate", data: event)
    }

    @MainActor func layoutBar() {
        guard let metrics else { return }
        guard let bar, let root = bar.parent as? RootController, let host, host === webView,
              bridge?.viewController?.parent === root, bridge?.webView === host, bridge?.plugin(withName: jsName) === self,
              !host.isLoading, host.url?.scheme == "app", host.url?.host == "localhost",
              root.ownsNavigationHost(host), state.belongs(to: SessionStore.current?.generation) else {
            return invalidate()
        }
        guard let rect = metrics.frame(in: root.view.safeAreaLayoutGuide.layoutFrame) else { return suspend() }
        if bar.view.frame != rect { bar.view.frame = rect }
        let covered = host.subviews.contains { child in
            child is WKWebView && !child.isHidden && child.convert(child.bounds, to: root.view).intersects(rect)
        }
        let hidden = covered || !root.canDisplayNavigation
        if bar.view.isHidden != hidden { bar.view.isHidden = hidden }
        bar.view.isUserInteractionEnabled = !root.chatCoversNavigation
        bar.view.accessibilityElementsHidden = root.chatCoversNavigation
    }

    @MainActor func suspend() { bar?.view.isHidden = true }

    @MainActor func closeForSessionChange() {
        if !state.belongs(to: SessionStore.current?.generation) { invalidate() }
    }

    @MainActor func invalidate() {
        if let id = state.frame?.pageId { _ = state.dismiss(id) }
        unmount()
    }

    @MainActor private func unmount() {
        metrics = nil
        loading = nil
        host = nil
        guard let bar else { return }
        self.bar = nil
        bar.willMove(toParent: nil)
        bar.view.removeFromSuperview()
        bar.removeFromParent()
    }
}
