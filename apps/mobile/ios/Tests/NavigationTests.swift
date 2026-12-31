import Foundation

@main
enum NavigationTests {
    static func main() throws {
        let assistant: [String: Any] = ["id": "chat", "label": "助手", "selected": false]
        let messages: [String: Any] = ["id": "messages", "label": "消息", "selected": true, "unread": 124]
        let services: [String: Any] = ["id": "services", "label": "服务", "selected": false]
        let base: [String: Any] = [
            "pageId": "directory", "revision": 1, "locale": "zh-CN", "garden": true, "dark": false,
            "tabs": [assistant, messages, services]
        ]
        func frame(_ changes: [String: Any] = [:]) throws -> MobileNavigation {
            let data = try JSONSerialization.data(withJSONObject: base.merging(changes) { _, next in next })
            return try JSONDecoder().decode(MobileNavigation.self, from: data)
        }

        var state = NavigationState()
        let owner = UUID()
        let other = UUID()
        let first = try frame()
        precondition(first.supported && first.tabs[1].badge == "99+" && first.tabs[0].badge == nil)
        precondition(first.gardenPhase == .morning)
        let legacyDark = try frame(["dark": true])
        precondition(legacyDark.gardenPhase == .night)
        var themed = NavigationState()
        for (index, phase) in [NativeGarden.Phase.morning, .golden, .dusk, .night].enumerated() {
            let change = try frame(["revision": index + 1, "light": phase.rawValue, "dark": phase == .night])
            precondition(themed.show(change, owner: owner, current: owner))
            precondition(themed.frame?.gardenPhase == phase)
            precondition(themed.frame?.tabs == first.tabs)
        }
        precondition((try? frame(["light": "invalid"])) == nil)
        precondition(!state.show(first, owner: owner, current: nil))
        precondition(!state.show(first, owner: owner, current: other))
        precondition(state.show(first, owner: owner, current: owner))
        precondition(state.belongs(to: owner) && !state.belongs(to: nil) && !state.belongs(to: other))
        precondition(state.navigate(from: first, to: .services, owner: other, now: 0) == nil)
        precondition(state.navigate(from: first, to: .me, owner: owner, now: 0) == nil)
        let tap = state.navigate(from: first, to: .services, owner: owner, now: 1)!
        precondition(tap["pageId"] as? String == first.pageId && tap["revision"] as? Int == 1)
        precondition(tap["tab"] as? String == "services" && tap.count == 3)
        precondition(state.show(first, owner: owner, current: owner))
        precondition(state.navigate(from: first, to: .services, owner: owner, now: 1.1) == nil)
        precondition(state.navigate(from: first, to: .services, owner: owner, now: 1.8) == nil)

        let conflicting = try frame(["dark": true])
        precondition(!state.show(conflicting, owner: owner, current: owner))
        let refreshed = try frame([
            "revision": 2, "dark": true, "garden": false, "locale": "en",
            "tabs": [["id": "chat", "label": "Assistant", "selected": false],
                     ["id": "messages", "label": "Messages", "selected": true, "unread": 3]]
        ])
        precondition(state.show(refreshed, owner: owner, current: owner))
        precondition(refreshed.gardenPhase == nil)
        precondition(!state.show(first, owner: owner, current: owner) && state.frame == refreshed)
        precondition(state.frame?.locale == .english && state.frame?.tabs[1].badge == "3")
        precondition(state.navigate(from: first, to: .chat, owner: owner, now: 2) == nil)
        precondition(state.navigate(from: refreshed, to: .services, owner: owner, now: 2) == nil)
        precondition(state.navigate(from: refreshed, to: .messages, owner: owner, now: 2) != nil)
        precondition(state.navigate(from: refreshed, to: .messages, owner: owner, now: 2.1) == nil)
        precondition(state.navigate(from: refreshed, to: .messages, owner: owner, now: 3) != nil)

        let hidden = try frame(["pageId": "keyboard"])
        precondition(!state.dismiss(hidden.pageId))
        precondition(!state.show(hidden, owner: owner, current: owner) && state.frame == refreshed)
        let replacement = try frame(["pageId": "replacement"])
        precondition(state.show(replacement, owner: owner, current: owner))
        precondition(!state.dismiss(first.pageId) && state.frame == replacement)
        let late = try frame(["revision": 3])
        precondition(!state.show(late, owner: owner, current: owner))
        precondition(state.navigate(from: first, to: .services, owner: owner, now: 4) == nil)
        precondition(!state.show(replacement, owner: other, current: other))
        precondition(state.dismiss(replacement.pageId) && !state.dismiss(replacement.pageId))
        precondition(!state.show(replacement, owner: other, current: other))
        precondition(state.navigate(from: replacement, to: .chat, owner: owner, now: 5) == nil)
        let newLogin = try frame(["pageId": "new-login", "revision": 7])
        precondition(state.show(newLogin, owner: other, current: other))
        precondition(!state.show(first, owner: owner, current: other) && state.frame == newLogin)

        var invalid = messages
        invalid["label"] = "  "
        var negative = messages
        negative["unread"] = -1
        var extra = services
        extra["selected"] = true
        for changes in [["pageId": ""], ["revision": 0], ["tabs": []], ["tabs": [assistant]],
                        ["tabs": [assistant, assistant, messages]], ["tabs": [invalid]], ["tabs": [negative]],
                        ["tabs": [messages, extra]]] as [[String: Any]] {
            let malformed = try frame(changes)
            precondition(!malformed.supported && !state.show(malformed, owner: other, current: other))
        }
        invalid["id"] = "external"
        precondition((try? frame(["tabs": [invalid]])) == nil)

        let layout = NavigationLayout(measured: 62.25)!
        precondition(layout.height == 79)
        let portrait = CGRect(x: 0, y: 59, width: 393, height: 852 - 59 - 34)
        let rect = layout.frame(in: portrait)!
        precondition(rect.height == 63 && rect.minX == 12 && rect.width == 369)
        precondition(rect.maxY == 852 - 34 - 8 && rect.minY == portrait.maxY - layout.height + 8)
        let landscape = CGRect(x: 59, y: 0, width: 734, height: 372)
        precondition(layout.frame(in: landscape)?.minX == 71 && layout.frame(in: landscape)?.maxY == 364)
        precondition(layout.frame(in: .zero) == nil && NavigationLayout(measured: .nan) == nil)
        precondition(NavigationLayout(measured: 43) == nil && NavigationLayout(measured: 165) == nil)
        print("Navigation ownership, selection and safe-area layout passed")
    }
}
