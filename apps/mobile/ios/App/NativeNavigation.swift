import Foundation

struct MobileNavigation: Decodable, Equatable {
    let pageId: String
    let revision: Int
    let tabs: [ChatTab]
    let locale: ChatFrame.Language
    let garden: Bool
    let light: NativeGarden.Phase?
    let dark: Bool

    var gardenPhase: NativeGarden.Phase? {
        NativeGarden.Phase.resolve(garden: garden, light: light, dark: dark)
    }

    var supported: Bool {
        !pageId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && revision > 0 &&
            revision <= 9_007_199_254_740_991 && tabs.filter(\.selected).count == 1 &&
            Set(tabs.map(\.id)).count == tabs.count && tabs.allSatisfy {
                !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && ($0.unread ?? 0) >= 0
            }
    }
}

struct NavigationLayout {
    static let margin: CGFloat = 12
    static let spacing: CGFloat = 8
    let height: CGFloat

    init?(measured: CGFloat) {
        let total = ceil(measured) + 2 * Self.spacing
        guard measured.isFinite, measured >= 44, total <= 180 else { return nil }
        height = total
    }

    func frame(in safeArea: CGRect) -> CGRect? {
        let width = safeArea.width - 2 * Self.margin
        guard safeArea.height >= height, width > 0 else { return nil }
        return CGRect(x: safeArea.minX + Self.margin, y: safeArea.maxY - height + Self.spacing,
                      width: width, height: height - 2 * Self.spacing)
    }
}

struct NavigationState {
    private(set) var frame: MobileNavigation?
    private var generation: UUID?
    private var retired = Set<String>()
    private var lastTap: (tab: ChatTab.ID, time: TimeInterval)?

    func belongs(to owner: UUID?) -> Bool {
        owner != nil && generation == owner
    }

    mutating func show(_ next: MobileNavigation, owner: UUID, current: UUID?) -> Bool {
        guard owner == current, next.supported, !retired.contains(next.pageId) else { return false }
        if let frame, frame.pageId == next.pageId {
            guard belongs(to: owner) else { return false }
            if next.revision <= frame.revision { return next == frame }
        } else if let frame {
            retired.insert(frame.pageId)
        }
        frame = next
        generation = owner
        lastTap = nil
        return true
    }

    // A dismiss can reach the main queue before its first show has attached a view.
    mutating func dismiss(_ pageId: String) -> Bool {
        retired.insert(pageId)
        guard frame?.pageId == pageId else { return false }
        frame = nil
        generation = nil
        lastTap = nil
        return true
    }

    mutating func navigate(from source: MobileNavigation, to tab: ChatTab.ID, owner: UUID?, now: TimeInterval) -> [String: Any]? {
        guard belongs(to: owner), let frame, source.pageId == frame.pageId, source.revision == frame.revision,
              let destination = frame.tabs.first(where: { $0.id == tab }) else { return nil }
        // Reselecting Apps or Me can return to its root without generating a new frame.
        if let lastTap, lastTap.tab == tab, !destination.selected || now - lastTap.time < 0.45 { return nil }
        lastTap = (tab, now)
        return ["pageId": frame.pageId, "revision": frame.revision, "tab": tab.rawValue]
    }
}
