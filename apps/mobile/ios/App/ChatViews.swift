import SwiftUI
import UIKit

struct ChatStyle: Equatable {
    let language: ChatFrame.Language
    let room: ChatFrame.RoomKind
    let dark: Bool
    let phase: NativeGarden.Phase?
    var garden: Bool { phase != nil }

    init(_ frame: ChatFrame) {
        language = frame.locale
        room = frame.roomKind ?? .main
        phase = frame.gardenPhase
        dark = phase.map { $0 == .night } ?? frame.dark
    }

    init(_ navigation: MobileNavigation) {
        language = navigation.locale
        room = .main
        phase = navigation.gardenPhase
        dark = phase.map { $0 == .night } ?? navigation.dark
    }

    func t(_ zh: String, _ en: String) -> String { language == .chinese ? zh : en }

    var backLabel: String {
        switch room {
        case .direct, .group: return t("返回消息", "Back to messages")
        case .main where garden: return t("返回花园", "Back to garden")
        default: return t("返回", "Back")
        }
    }

    /// Fioly Air light for the garden preset; the classic preset keeps its warm-white or dark-grey paper.
    var ambient: Ambient {
        if let phase { return Ambient(phase) }
        return Ambient.classic(dark: dark)
    }

    var ink: Color { garden ? ambient.ink : .primary }

    var accent: Color {
        if garden { return ambient.accent }
        return dark ? Color(rgb: 0xf1a487) : Color(rgb: 0xa14428)
    }

    var paper: Color {
        if garden { return ambient.paper }
        return dark ? Color(rgb: 0x2e2d2a) : .white
    }

    var checklistEdge: Color {
        guard garden else { return accent.opacity(0.18) }
        return ambient.hair
    }

    var secondary: Color {
        if garden { return ambient.ink2 }
        return dark ? Color(rgb: 0xbeb9b0) : Color(rgb: 0x69665e)
    }

    var tertiary: Color { garden ? ambient.ink3 : secondary.opacity(0.8) }
}

extension Color {
    init(rgb: Int) {
        self.init(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
                  blue: Double(rgb & 255) / 255)
    }
}

struct ChatBackdrop: View {
    let style: ChatStyle
    let home: NativeGarden?
    let motion: GardenMotion

    var body: some View {
        if let home {
            GardenLandscape(home: home, motion: motion)
        } else if style.garden {
            AmbientBand(ambient: style.ambient).ignoresSafeArea()
        } else {
            (style.dark ? Color(rgb: 0x22211f) : Color(rgb: 0xfaf9f6)).ignoresSafeArea()
        }
    }
}

/// A slowly turning arc: the assistant avatar's working ring and the tool progress spinner.
struct AirSpinner: View {
    let color: Color
    var track: Color = .clear
    var lineWidth: CGFloat = 1.5
    var length: CGFloat = 0.75
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion)) { context in
            let turn: Double = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
            ZStack {
                Circle().stroke(track, lineWidth: lineWidth)
                Circle().trim(from: 0, to: length)
                    .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                    .rotationEffect(.degrees(turn * 360 - 90))
            }
        }
        .accessibilityHidden(true)
    }
}

/// A 3 pt sky gradient progress track. Tool steps carry no percentage, so the fill travels.
struct AirProgressTrack: View {
    @Environment(\.ambient) private var ambient
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion)) { context in
            let progress: CGFloat = reduceMotion ? 0 :
                CGFloat(context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.8) / 1.8)
            GeometryReader { proxy in
                let width = proxy.size.width
                Capsule().fill(ambient.hair)
                Capsule()
                    .fill(LinearGradient(colors: [ambient.accentSoft, ambient.accentBright, Color(rgb: 0xc9dbfb)],
                                         startPoint: .leading, endPoint: .trailing))
                    .frame(width: width * 0.4)
                    .offset(x: reduceMotion ? 0 : width * 1.4 * progress - width * 0.4)
            }
        }
        .frame(height: 3)
        .clipShape(Capsule())
        .accessibilityHidden(true)
    }
}

struct ChatHeader: View {
    let style: ChatStyle
    let title: String
    let connection: String
    let error: String?
    let automatic: Bool?
    let changeAutomatic: (Bool) -> Void
    var working = false
    let perform: (ChatAction) -> Void

    var body: some View {
        VStack(spacing: 4) {
            HStack(spacing: 6) {
                AirIconButton(symbol: "chevron.backward", label: style.backLabel) { perform(.back) }
                if style.room == .main || style.room == .topic { avatar }
                VStack(alignment: .leading, spacing: 1) {
                    heading
                        .foregroundStyle(style.ink)
                        .lineLimit(1).accessibilityAddTraits(.isHeader)
                    if !connection.isEmpty {
                        HStack(spacing: 5) {
                            if working {
                                Circle().fill(style.ambient.accentBright)
                                    .frame(width: 6, height: 6)
                                    .shadow(color: style.ambient.accentBright.opacity(0.75), radius: 4)
                                    .accessibilityHidden(true)
                            }
                            Text(connection).airCaption().foregroundStyle(style.secondary).lineLimit(2)
                        }
                    }
                }
                .padding(.leading, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
                if let automatic {
                    AutomaticReading(style: style, enabled: automatic, change: changeAutomatic)
                }
                AirIconButton(symbol: "ellipsis", label: style.t("完整对话", "Full conversation")) { perform(.full) }
            }
            if let error, !error.isEmpty {
                HStack(spacing: 8) {
                    Text(error).airSecondary().foregroundStyle(style.ink).lineLimit(3)
                    Spacer(minLength: 0)
                    Button(style.t("重试加载", "Reload")) { perform(.refresh) }
                        .airSecondary(.medium)
                        .frame(minWidth: 44, minHeight: 44).fixedSize()
                }
                .padding(.horizontal, 14)
                .petal(RoundedRectangle(cornerRadius: 16, style: .continuous), strong: true)
                .padding(.horizontal, 6)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 4).tint(style.accent)
        .environment(\.ambient, style.ambient)
    }

    @ViewBuilder private var heading: some View {
        if style.garden {
            Text(title).airHeadline()
        } else {
            Text(title).font(.system(.headline, design: .serif))
        }
    }

    private var avatar: some View {
        FiolyPetalsIcon(size: 19, lineWidth: 1.6)
            .foregroundStyle(style.garden ? Air.sky600 : style.accent)
            .frame(width: 34, height: 34)
            .background(style.dark ? Color.white.opacity(0.92) : Color.white, in: Circle())
            .overlay(Circle().stroke(style.ambient.hair, lineWidth: 0.5))
            .airShadow()
            .overlay {
                if working {
                    AirSpinner(color: style.ambient.accentSoft).padding(-3.5)
                }
            }
            .padding(.horizontal, 2)
            .accessibilityHidden(true)
    }
}

struct ChatTabBar: View {
    let style: ChatStyle
    let tabs: [ChatTab]
    let navigate: (ChatTab.ID) -> Void

    @ViewBuilder private func tabIcon(_ id: ChatTab.ID) -> some View {
        switch id {
        case .chat:
            FiolyPetalsIcon(size: 21, lineWidth: 1.6)
        case .messages:
            Image(systemName: "bubble.left").font(.system(size: 19))
        case .apps:
            Image(systemName: "square.grid.2x2").font(.system(size: 19))
        case .services:
            Image(systemName: "globe").font(.system(size: 19))
        case .me:
            Image(systemName: "person").font(.system(size: 19))
        }
    }

    var body: some View {
        let ambient = style.ambient
        HStack(spacing: 2) {
            ForEach(tabs) { tab in
                Button { navigate(tab.id) } label: {
                    VStack(spacing: 3) {
                        tabIcon(tab.id)
                            .frame(width: 24, height: 24)
                            .overlay(alignment: .topTrailing) {
                                if let badge = tab.badge {
                                    Text(badge).font(.system(size: 10, weight: .semibold)).foregroundStyle(Air.pollenInk)
                                        .padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16)
                                        .background(Air.pollen, in: Capsule())
                                        .overlay(Capsule().stroke(ambient.paper, lineWidth: 2).padding(-1))
                                        .fixedSize().offset(x: 12, y: -5)
                                }
                            }
                        Text(tab.label)
                            .modifier(AirFont(11, .medium, relativeTo: .caption2, lineHeight: 14))
                            .lineLimit(1).minimumScaleFactor(0.72)
                    }
                    .padding(.vertical, 4).frame(maxWidth: .infinity, minHeight: 52)
                    .foregroundStyle(tab.selected ? ambient.accent : ambient.ink3)
                    .background {
                        if tab.selected { Capsule().fill(ambient.accentWash.opacity(0.8)) }
                    }
                    .contentShape(Capsule())
                }
                .accessibilityIdentifier("chat.tab." + tab.id.rawValue)
                .accessibilityLabel(tab.label)
                .accessibilityValue(tab.badge == nil ? "" : String(tab.unread ?? 0) + style.t(" 条未读", " unread"))
                .accessibilityAddTraits(tab.selected ? .isSelected : [])
            }
        }
        .buttonStyle(AirPress()).padding(5)
        .petal(Capsule(), strong: true)
        .padding(.horizontal, 2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(style.t("底部导航", "Bottom navigation"))
        .environment(\.ambient, ambient)
    }
}

struct ChatBubble: View {
    let row: ChatRow
    let quote: ChatRow?
    let style: ChatStyle
    let sending: Bool
    let controlling: Bool
    let jump: (String) -> Void
    let perform: (ChatAction) -> Void
    let narration: Narration?
    let narrate: (NarrationControl) -> Void
    let checklist: NativeChecklist?
    let checklistAction: (NativeChecklistAction) -> Bool
    let focusChecklist: (ChecklistEditor) -> Void
    /// Only the newest assistant reply keeps its actions visible; older rows offer them on long press and as VoiceOver actions.
    var latest = true
    /// Delivery is confirmed once, under the newest own message.
    var lastOwn = true

    private var ambient: Ambient { style.ambient }
    private var inlineActions: Bool { !row.mine && (latest || row.status == .stopped || row.status == .failed) }
    private var ownShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(topLeadingRadius: 22, bottomLeadingRadius: 22, bottomTrailingRadius: 8,
                               topTrailingRadius: 22, style: .continuous)
    }

    var body: some View {
        VStack(alignment: row.mine ? .trailing : .leading, spacing: 0) {
            if style.room == .direct || style.room == .group {
                Text(row.name).airCaption().foregroundStyle(row.mine ? style.tertiary : style.accent)
                    .padding(.bottom, 6)
            }
            collapsed(surface(content))
            footer
        }
        .buttonStyle(.borderless).tint(style.accent)
        .padding(.leading, row.mine ? 56 : 0)
        .frame(maxWidth: .infinity, alignment: row.mine ? .trailing : .leading)
        .padding(.horizontal, 18).padding(.vertical, 5)
        .environment(\.ambient, ambient)
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let quote {
                Button { jump(quote.id) } label: {
                    Label(quote.name + " · " + ChatMarkdown.excerpt(quote.text), systemImage: "arrowshape.turn.up.left")
                        .airSecondary().foregroundStyle(style.secondary).lineLimit(2)
                        .padding(.horizontal, 10).frame(minHeight: 44, alignment: .leading)
                        .background(ambient.cloud, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
            ForEach(row.attachments ?? []) { file in
                Button { perform(.full) } label: {
                    Label(file.name, systemImage: "paperclip")
                        .airSecondary().foregroundStyle(style.ink).lineLimit(2)
                        .padding(.horizontal, 12).frame(minHeight: 44, alignment: .leading)
                        .background(ambient.cloud, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }.accessibilityHint(style.t("在完整对话中查看", "View in full conversation"))
            }
            if let steps = row.toolSteps, !steps.isEmpty {
                tools(steps)
            }
            switch checklist {
            case .loading:
                ProgressView(style.t("正在加载清单…", "Loading checklist…"))
            case .available:
                original
                Button { _ = checklistAction(.use) } label: {
                    Label(style.t("在本机使用清单", "Use checklist on this device"), systemImage: "checklist")
                        .airSecondary(.medium).frame(minHeight: 44)
                }.accessibilityIdentifier("chat.checklist.use")
            case .ready(let list):
                ChatChecklist(list: list, style: style, original: original, perform: checklistAction, focus: focusChecklist)
                    .id(row.version)
            case nil:
                original
            }
        }
    }

    @ViewBuilder private func surface<V: View>(_ view: V) -> some View {
        if row.mine {
            view.padding(.horizontal, 16).padding(.vertical, 11)
                .petal(ownShape, fill: ambient.bubble)
        } else {
            view
        }
    }

    @ViewBuilder private func collapsed<V: View>(_ view: V) -> some View {
        if inlineActions {
            view
        } else {
            view.contextMenu { actions }
        }
    }

    @ViewBuilder private func described<V: View>(_ view: V) -> some View {
        if inlineActions {
            view
        } else {
            view.accessibilityActions { actions }
        }
    }

    /// Row actions offered on long press and to VoiceOver when they are not shown inline.
    @ViewBuilder private var actions: some View {
        if row.canStop {
            Button(style.t("停止生成", "Stop generating")) { perform(.stop) }.disabled(controlling)
        }
        if row.status != .streaming {
            if !row.text.isEmpty {
                Button(style.t("复制原文", "Copy original")) { UIPasteboard.general.string = row.text }
            }
            Button(style.t("引用回复", "Reply")) { perform(.reply) }.disabled(sending)
        }
        if narration?.allows(.start) == true {
            Button(style.t("朗读回复", "Read aloud")) { narrate(.start) }
        }
        if row.canRegenerate {
            Button(style.t("重新生成", "Regenerate")) { perform(.regenerate) }.disabled(controlling)
        }
    }

    @ViewBuilder private var footer: some View {
        let status = self.status
        let expanded = inlineActions && row.status != .streaming
        let playing = narration.map { $0 != .idle } ?? false
        if status != nil || row.canStop || expanded || playing {
            HStack(spacing: 0) {
                if let status {
                    Text(status).airCaption().foregroundStyle(row.status == .failed ? Air.rose : style.tertiary)
                        .padding(.leading, row.mine ? 0 : 10).padding(.trailing, 8)
                }
                if row.canStop {
                    icon("stop.fill", style.t("停止生成", "Stop generating")) { perform(.stop) }
                        .disabled(controlling)
                }
                if expanded {
                    if !row.text.isEmpty {
                        icon("doc.on.doc", style.t("复制原文", "Copy original")) { UIPasteboard.general.string = row.text }
                    }
                    if let narration {
                        ChatNarration(state: narration, style: style, seq: row.seq, perform: narrate)
                    }
                    icon("arrowshape.turn.up.left", style.t("引用回复", "Reply")) { perform(.reply) }
                        .disabled(sending)
                    if row.canRegenerate {
                        icon("arrow.clockwise", style.t("重新生成", "Regenerate")) { perform(.regenerate) }
                            .disabled(controlling)
                    }
                } else if let narration, playing {
                    ChatNarration(state: narration, style: style, seq: row.seq, perform: narrate)
                }
            }
            .padding(.leading, row.mine || status != nil ? 0 : -12)
        }
    }

    private func tools(_ steps: [ChatRow.ToolStep]) -> some View {
        let running = steps.last { $0.status == .running }
        let finished = steps.filter { $0.status != .running }
        return Button { perform(.full) } label: {
            VStack(alignment: .leading, spacing: 8) {
                if let running {
                    HStack(spacing: 12) {
                        AirSpinner(color: ambient.accentBright, track: ambient.accentWash, lineWidth: 2)
                            .frame(width: 30, height: 30)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(running.name).airSecondary(.medium).foregroundStyle(style.ink).lineLimit(2)
                            Text(toolStatus(running.status)).airCaption().foregroundStyle(style.secondary)
                            AirProgressTrack().padding(.top, 6)
                        }
                    }
                }
                ForEach(finished.indices, id: \.self) { index in
                    let step = finished[index]
                    Label(step.name + " · " + toolStatus(step.status),
                          systemImage: step.status == .done ? "checkmark" : "exclamationmark.triangle")
                        .airCaption()
                        .foregroundStyle(step.status == .failed ? Air.rose : style.tertiary)
                }
            }
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .modifier(ToolCard(active: running != nil))
        }
        .accessibilityHint(style.t("在完整对话中查看", "View in full conversation"))
    }

    private var original: some View {
        ForEach(ChatMarkdown.blocks(row.text)) { block in
            if block.code {
                described(
                    VStack(alignment: .trailing, spacing: 0) {
                        icon("doc.on.doc", style.t("复制代码", "Copy code")) {
                            UIPasteboard.general.string = block.text
                        }
                        Text(verbatim: block.text).font(.system(.callout, design: .monospaced))
                            .foregroundStyle(style.ink)
                            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding([.horizontal, .bottom], 12)
                    }
                    .background(style.garden ? ambient.cloud : style.accent.opacity(0.08),
                                in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                )
            } else {
                described(
                    Text(ChatMarkdown.inline(block.text)).airBody().textSelection(.enabled)
                        .foregroundStyle(style.ink)
                        .fixedSize(horizontal: false, vertical: true)
                )
            }
        }
    }

    private var status: String? {
        switch row.status {
        case .sent: return row.mine && lastOwn ? style.t("已送达", "Delivered") : nil
        case .streaming: return style.t("处理中…", "Working…")
        case .stopped: return style.t("已停止", "Stopped")
        case .failed: return style.t("回复未完成", "Reply incomplete")
        }
    }

    private func toolStatus(_ status: ChatRow.ToolStep.Status) -> String {
        switch status {
        case .running: return style.t("进行中", "Running")
        case .done: return style.t("完成", "Done")
        case .failed: return style.t("失败", "Failed")
        }
    }

    private func icon(_ symbol: String, _ name: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 16)).foregroundStyle(style.tertiary)
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel(name)
    }
}

/// The running tool step sits on a petal card with a soft coloured glow beneath it.
private struct ToolCard: ViewModifier {
    let active: Bool
    @Environment(\.ambient) private var ambient

    @ViewBuilder func body(content: Content) -> some View {
        if active {
            content
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(alignment: .bottom) {
                    LinearGradient(colors: [ambient.accentSoft.opacity(0.28), Color(rgb: 0xbe96e6).opacity(0.22)],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(height: 26).padding(.horizontal, 30)
                        .blur(radius: 10).offset(y: 14)
                        .accessibilityHidden(true)
                }
                .petal(RoundedRectangle(cornerRadius: 22, style: .continuous), strong: true)
        } else {
            content
        }
    }
}
