import Capacitor
import UIKit
import UserNotifications

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UNUserNotificationCenter.current().delegate = HostPlugin.shared
        DocumentsPlugin.clearTemporaryFiles()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        FiolyPush.shared.updateToken(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        FiolyPush.shared.updateToken(nil)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = RootController()
        self.window = window
        window.makeKeyAndVisible()
        if let response = connectionOptions.notificationResponse {
            HostPlugin.shared.receive(response)
        }
    }
}

private final class AppController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(HostPlugin.shared)
        bridge?.registerPluginInstance(DocumentsPlugin())
        bridge?.registerPluginInstance(CalendarPlugin())
        bridge?.registerPluginInstance(HealthPlugin())
        bridge?.registerPluginInstance(FiolySession())
        bridge?.registerPluginInstance(FiolyPush.shared)
        bridge?.registerPluginInstance(FiolyChat())
        bridge?.registerPluginInstance(FiolyProjectFrame())
    }

    // Only the public directory in this signed build may supply app code.
    override func updateAppLocationIfNeeded() {}
}

final class RootController: UIViewController {
    private let app = AppController()
    private var chat: ChatController?
    private lazy var webKeyboard = app.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
    private lazy var webFullHeight = app.view.bottomAnchor.constraint(equalTo: view.bottomAnchor)
    private var keyboardVisible = false

    override var childForStatusBarStyle: UIViewController? { chat ?? app }

    override func viewDidLoad() {
        super.viewDidLoad()
        addChild(app)
        view.addSubview(app.view)
        app.view.translatesAutoresizingMaskIntoConstraints = false
        // The Web app already uses env(safe-area-inset-*). Only resize for a docked keyboard.
        view.keyboardLayoutGuide.usesBottomSafeArea = false
        NSLayoutConstraint.activate([
            app.view.topAnchor.constraint(equalTo: view.topAnchor),
            app.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            app.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webKeyboard
        ])
        app.didMove(toParent: self)
    }

    func showChat(_ next: ChatController?) {
        if let chat {
            chat.willMove(toParent: nil)
            chat.view.removeFromSuperview()
            chat.removeFromParent()
        }
        chat = next
        app.view.accessibilityElementsHidden = next != nil
        app.view.isUserInteractionEnabled = next == nil
        if let next {
            app.view.endEditing(true)
            webKeyboard.isActive = false
            webFullHeight.isActive = true
            addChild(next)
            next.view.frame = view.bounds
            next.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.addSubview(next.view)
            next.didMove(toParent: self)
        } else {
            webFullHeight.isActive = false
            webKeyboard.isActive = true
        }
        setNeedsStatusBarAppearanceUpdate()
        UIAccessibility.post(notification: .screenChanged, argument: nil)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let visible = app.view.frame.maxY < view.bounds.maxY - view.safeAreaInsets.bottom
        guard visible != keyboardVisible else { return }
        keyboardVisible = visible
        app.bridge?.eval(js: "document.documentElement?.toggleAttribute('data-keyboard', \(visible))")
    }
}
