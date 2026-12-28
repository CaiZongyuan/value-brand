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
    }

    // Only the public directory in this signed build may supply app code.
    override func updateAppLocationIfNeeded() {}
}

private final class RootController: UIViewController {
    private let app = AppController()
    private var keyboardVisible = false

    override var childForStatusBarStyle: UIViewController? { app }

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
            app.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
        app.didMove(toParent: self)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let visible = app.view.frame.maxY < view.bounds.maxY - view.safeAreaInsets.bottom
        guard visible != keyboardVisible else { return }
        keyboardVisible = visible
        app.bridge?.eval(js: "document.documentElement?.toggleAttribute('data-keyboard', \(visible))")
    }
}
