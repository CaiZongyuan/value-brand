import Capacitor
import UIKit
import WebKit

@objc(FiolyProjectFrame)
final class FiolyProjectFrame: CAPPlugin, CAPBridgedPlugin {
    let identifier = "FiolyProjectFrame"
    let jsName = "FiolyProjectFrame"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "layout", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    @MainActor fileprivate var active: ProjectPreview?
    @MainActor private var usedIDs = Set<String>()

    @objc func open(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty, let rect = Self.rect(call) else {
            return call.reject("Invalid project frame")
        }
        let generation = SessionStore.current?.generation
        DispatchQueue.main.async {
            guard let host = self.webView, host.url?.scheme == "app", host.url?.host == "localhost",
                  generation == SessionStore.current?.generation, self.usedIDs.insert(id).inserted else {
                return call.reject("Inactive project frame")
            }
            self.active?.stop("Project frame replaced")
            let preview = ProjectPreview(id: id, generation: generation, plugin: self)
            self.active = preview
            preview.start(in: host, rect: rect, call: call)
        }
    }

    @objc func layout(_ call: CAPPluginCall) {
        guard let rect = Self.rect(call) else { return call.reject("Invalid project layout") }
        withPreview(call) { preview in
            preview.layout(rect)
            call.resolve()
        }
    }

    @objc func send(_ call: CAPPluginCall) {
        guard let json = call.getString("json"), json.utf8.count <= ProjectPreview.messageLimit else {
            return call.reject("Invalid project message")
        }
        withPreview(call) { $0.send(json, call: call) }
    }

    @objc func close(_ call: CAPPluginCall) {
        withPreview(call) { preview in
            preview.stop("Project frame closed")
            call.resolve()
        }
    }

    private func withPreview(_ call: CAPPluginCall, perform: @escaping @MainActor (ProjectPreview) -> Void) {
        DispatchQueue.main.async {
            guard let preview = self.active, call.getString("id") == preview.id, preview.isCurrent else {
                return call.reject("Inactive project frame")
            }
            perform(preview)
        }
    }

    private static func rect(_ call: CAPPluginCall) -> CGRect? {
        guard let x = call.getDouble("x"), let y = call.getDouble("y"),
              let width = call.getDouble("width"), let height = call.getDouble("height"),
              x.isFinite, y.isFinite, width.isFinite, height.isFinite, width >= 0, height >= 0 else { return nil }
        return CGRect(x: x, y: y, width: width, height: height)
    }
}

@MainActor
private final class ProjectPreview: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKURLSchemeHandler {
    nonisolated static let messageLimit = 5 * 1024 * 1024
    private static let entry = URL(string: "fioly-sandbox://local/fioly-sandbox.html")!
    private static let port = "fiolyPort"
    private static let offlineRules = """
        [
          {"trigger":{"url-filter":".*"},"action":{"type":"block"}},
          {"trigger":{"url-filter":"^fioly-sandbox://local/fioly-sandbox[.]html$"},"action":{"type":"ignore-previous-rules"}},
          {"trigger":{"url-filter":"^about:srcdoc$"},"action":{"type":"ignore-previous-rules"}},
          {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
          {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}}
        ]
        """
    private static let headers = [
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-DNS-Prefetch-Control": "off",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), accelerometer=(), gyroscope=(), display-capture=(), payment=()",
        "Content-Security-Policy": [
            "sandbox allow-scripts", "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
            "img-src data: blob:", "font-src data:", "connect-src 'none'", "frame-src 'none'", "worker-src 'none'",
            "object-src 'none'", "base-uri 'none'", "form-action 'none'"
        ].joined(separator: "; ")
    ]

    // WebRTC can bypass connect-src. WebKit only delegates file pickers to the app from iOS 18.4.
    private static let restrictions = """
        (() => {
          function disable(target, names) {
            for (const name of names) {
              Reflect.defineProperty(target, name, { value: undefined, writable: false, configurable: false })
            }
          }
          disable(window, ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport', 'Notification',
            'PaymentRequest', 'ApplePaySession', 'SpeechRecognition', 'webkitSpeechRecognition'])
          disable(Navigator.prototype, ['geolocation', 'mediaDevices', 'clipboard', 'share', 'credentials',
            'getUserMedia', 'webkitGetUserMedia'])
          const input = HTMLInputElement.prototype
          const type = Object.getOwnPropertyDescriptor(input, 'type').get
          const isFile = element => element instanceof HTMLInputElement && type.call(element) === 'file'
          const show = input.showPicker
          if (show) {
            Object.defineProperty(input, 'showPicker', { value() {
              if (!isFile(this)) return show.call(this)
            } })
          }
          window.addEventListener('click', event => {
            if (isFile(event.composedPath()[0])) event.preventDefault()
          }, true)
        })()
        """

    let id: String
    private let generation: UUID?
    private weak var plugin: FiolyProjectFrame?
    // The host owns the view. WebKit retains this delegate through its two registered handlers.
    private weak var view: WKWebView?
    private var hostNavigation: NSKeyValueObservation?
    private var opening: CAPPluginCall?
    private var sending = Set<CAPPluginCall>()
    private var allowedEntry = false
    private var servedEntry = false

    init(id: String, generation: UUID?, plugin: FiolyProjectFrame) {
        self.id = id
        self.generation = generation
        self.plugin = plugin
    }

    var isCurrent: Bool {
        guard plugin?.active === self else { return false }
        guard generation == SessionStore.current?.generation, let host = plugin?.webView,
              let view, view.superview === host else {
            stop("Project host changed")
            return false
        }
        return true
    }

    func start(in host: WKWebView, rect: CGRect, call: CAPPluginCall) {
        opening = call
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController = WKUserContentController()
        config.userContentController.add(self, name: Self.port)
        config.userContentController.addUserScript(WKUserScript(source: Self.restrictions, injectionTime: .atDocumentStart,
                                                               forMainFrameOnly: false))
        config.setURLSchemeHandler(self, forURLScheme: "fioly-sandbox")
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsAirPlayForMediaPlayback = false
        config.allowsPictureInPictureMediaPlayback = false
        config.allowsInlineMediaPlayback = true
        let child = WKWebView(frame: host.bounds, configuration: config)
        child.navigationDelegate = self
        child.uiDelegate = self
        child.allowsLinkPreview = false
        child.scrollView.contentInsetAdjustmentBehavior = .never
        view = child
        host.addSubview(child)
        layout(rect)

        hostNavigation = host.observe(\.isLoading, options: [.new]) { [weak self] _, change in
            guard change.newValue == true else { return }
            DispatchQueue.main.async { self?.stop("Project host navigated") }
        }
        NotificationCenter.default.addObserver(self, selector: #selector(disconnected(_:)),
                                               name: UIScene.didDisconnectNotification, object: host.window?.windowScene)
        watch(call)
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "FiolyProjectFrame.offline",
                                                               encodedContentRuleList: Self.offlineRules) { [weak self] rules, _ in
            guard let self, self.isCurrent, let view = self.view else { return }
            guard let rules else { return self.stop("Project network policy unavailable") }
            view.configuration.userContentController.add(rules)
            if view.load(URLRequest(url: Self.entry)) == nil { self.stop("Project page unavailable") }
        }
    }

    func layout(_ rect: CGRect) {
        guard let view, let host = plugin?.webView else { return }
        let scale = host.scrollView.zoomScale
        view.isHidden = rect.isEmpty
        // Keep a real viewport attached for offline DOM checks even when the preview is hidden.
        view.frame = rect.isEmpty ? host.bounds : rect.applying(CGAffineTransform(scaleX: scale, y: scale))
        host.superview?.setNeedsLayout()
    }

    func send(_ json: String, call: CAPPluginCall) {
        guard opening == nil, let view else { return call.reject("Project frame is loading") }
        sending.insert(call)
        watch(call)
        view.callAsyncJavaScript("window.fiolyReceive(jsonString); return true", arguments: ["jsonString": json],
                                 in: nil, in: .page) { [weak self, weak call] result in
            guard let self, let call, self.isCurrent, self.sending.remove(call) != nil else { return }
            switch result {
            case .success: call.resolve()
            case .failure:
                call.reject("Project message failed")
                self.stop("Project script failed")
            }
        }
    }

    private func watch(_ call: CAPPluginCall) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self, weak call] in
            guard let self, let call, self.opening === call || self.sending.contains(call) else { return }
            self.stop("Project frame timed out")
        }
    }

    @objc private func disconnected(_ notification: Notification) { stop("Project scene disconnected") }

    func stop(_ reason: String) {
        guard plugin?.active === self else { return }
        plugin?.active = nil
        hostNavigation = nil
        NotificationCenter.default.removeObserver(self)
        view?.configuration.userContentController.removeScriptMessageHandler(forName: Self.port)
        view?.navigationDelegate = nil
        view?.uiDelegate = nil
        view?.stopLoading()
        view?.removeFromSuperview()
        plugin?.webView?.superview?.setNeedsLayout()
        view = nil
        opening?.reject(reason)
        opening = nil
        for call in sending { call.reject(reason) }
        sending.removeAll()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard isCurrent, message.webView === view, message.frameInfo.isMainFrame, message.name == Self.port,
              servedEntry, let json = message.body as? String, json.utf8.count <= Self.messageLimit else { return }
        plugin?.notifyListeners("message", data: ["id": id, "json": json])
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        if isCurrent, webView === view, servedEntry, action.targetFrame?.isMainFrame == false,
           action.sourceFrame.isMainFrame, action.request.url?.absoluteString == "about:srcdoc",
           action.navigationType == .other, !action.shouldPerformDownload {
            return decisionHandler(.allow)
        }
        guard isCurrent, webView === view, !allowedEntry, action.targetFrame?.isMainFrame == true,
              action.request.url == Self.entry, action.navigationType == .other, !action.shouldPerformDownload else {
            return decisionHandler(.cancel)
        }
        allowedEntry = true
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard plugin?.active === self, webView === view, allowedEntry, !servedEntry, task.request.url == Self.entry,
              task.request.httpMethod == "GET",
              let file = Bundle.main.url(forResource: "fioly-sandbox", withExtension: "html", subdirectory: "public"),
              let html = try? Data(contentsOf: file),
              let response = HTTPURLResponse(url: Self.entry, statusCode: 200, httpVersion: nil, headerFields: Self.headers) else {
            return task.didFailWithError(URLError(.resourceUnavailable))
        }
        servedEntry = true
        task.didReceive(response)
        task.didReceive(html)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard isCurrent, webView === view, servedEntry, webView.url == Self.entry else { return }
        webView.evaluateJavaScript("typeof window.fiolyReceive === 'function'") { [weak self] ready, _ in
            guard let self, self.isCurrent, let opening = self.opening else { return }
            guard ready as? Bool == true else { return self.stop("Project receiver unavailable") }
            self.opening = nil
            opening.resolve()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        stop("Project page failed")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        stop("Project page unavailable")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { stop("Project process terminated") }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
                 completionHandler: @escaping @MainActor @Sendable (UIContextMenuConfiguration?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
        completionHandler(false)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (String?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    #if compiler(>=6.1)
    @available(iOS 18.4, *)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) { completionHandler(nil) }
    #endif
}
