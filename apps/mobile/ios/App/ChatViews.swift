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

    var ink: Color { phase?.ink ?? .primary }

    var accent: Color {
        if let phase { return Color(rgb: phase.palette.accent) }
        return dark ? Color(rgb: 0xf1a487) : Color(rgb: 0xa14428)
    }

    var paper: Color {
        if let phase { return Color(rgb: phase.palette.paper) }
        return dark ? Color(rgb: 0x2e2d2a) : .white
    }

    var checklistEdge: Color {
        guard let phase else { return accent.opacity(0.18) }
        return Color(rgb: phase.palette.sky).opacity(0.48)
    }

    var secondary: Color {
        if let phase { return Color(rgb: phase.palette.secondary) }
        return dark ? Color(rgb: 0xbeb9b0) : Color(rgb: 0x69665e)
    }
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
        } else if let palette = style.phase?.palette {
            GeometryReader { bounds in
                let radius = max(bounds.size.width, bounds.size.height) * 0.62
                ZStack {
                    Color(rgb: palette.background)
                    wash(palette.meadow, .bottomLeading, radius)
                    wash(palette.sky, .topLeading, radius)
                    wash(palette.haze, .topTrailing, radius * 0.8)
                }
            }.ignoresSafeArea()
        } else {
            (style.dark ? Color(rgb: 0x22211f) : Color(rgb: 0xfaf9f6)).ignoresSafeArea()
        }
    }

    private func wash(_ rgb: Int, _ center: UnitPoint, _ radius: CGFloat) -> RadialGradient {
        let color = Color(rgb: rgb).opacity(style.dark ? 0.22 : 0.58)
        return RadialGradient(colors: [color, .clear], center: center, startRadius: 0, endRadius: radius)
    }
}

struct ChatHeader: View {
    let style: ChatStyle
    let title: String
    let connection: String
    let error: String?
    let automatic: Bool?
    let changeAutomatic: (Bool) -> Void
    let perform: (ChatAction) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button { perform(.back) } label: {
                    Image(systemName: "chevron.backward").frame(width: 44, height: 44)
                }.accessibilityLabel(style.backLabel)
                VStack(spacing: 2) {
                    Text(title).font(.system(.headline, design: style.garden ? .default : .serif))
                        .foregroundStyle(style.ink)
                        .lineLimit(1).accessibilityAddTraits(.isHeader)
                    if !connection.isEmpty {
                        Text(connection).font(.caption).foregroundStyle(style.secondary).lineLimit(2)
                    }
                }.frame(maxWidth: .infinity)
                if let automatic {
                    AutomaticReading(style: style, enabled: automatic, change: changeAutomatic)
                }
                Button { perform(.full) } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right").frame(width: 44, height: 44)
                }.accessibilityLabel(style.t("完整对话", "Full conversation"))
            }
            if let error, !error.isEmpty {
                HStack(spacing: 8) {
                    Text(error).font(.footnote).foregroundStyle(style.ink).lineLimit(3)
                    Button(style.t("重试加载", "Reload")) { perform(.refresh) }
                        .frame(minWidth: 44, minHeight: 44).fixedSize()
                }.padding(.horizontal, 12)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 4).tint(style.accent)
    }
}

struct ChatTabBar: View {
    let style: ChatStyle
    let tabs: [ChatTab]
    let navigate: (ChatTab.ID) -> Void

    private func symbol(_ id: ChatTab.ID) -> String {
        switch id {
        case .chat: return "camera.macro"
        case .messages: return "bubble.left.and.bubble.right"
        case .apps: return "checklist"
        case .services: return "globe"
        case .me: return "person"
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            ForEach(tabs) { tab in
                Button { navigate(tab.id) } label: {
                    VStack(spacing: 4) {
                        Image(systemName: symbol(tab.id)).font(.system(size: 20))
                            .frame(width: 24, height: 24)
                            .overlay(alignment: .topTrailing) {
                                if let badge = tab.badge {
                                    Text(badge).font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                                        .padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16)
                                        .background(Color(rgb: 0xa23240), in: Capsule())
                                        .fixedSize().offset(x: 10, y: -4)
                                }
                            }
                        Text(tab.label).font(.caption.weight(tab.selected ? .semibold : .regular))
                            .lineLimit(1).minimumScaleFactor(0.72)
                    }
                    .padding(.vertical, 6).frame(maxWidth: .infinity, minHeight: 44)
                    .foregroundStyle(tab.selected ? style.accent : style.secondary)
                    .background(style.accent.opacity(tab.selected ? 0.13 : 0), in: Capsule())
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("chat.tab." + tab.id.rawValue)
                .accessibilityLabel(tab.label)
                .accessibilityValue(tab.badge == nil ? "" : String(tab.unread ?? 0) + style.t(" 条未读", " unread"))
                .accessibilityAddTraits(tab.selected ? .isSelected : [])
            }
        }
        .buttonStyle(.plain).padding(4)
        .background(style.paper.opacity(style.garden ? 1 : 0.94), in: Capsule())
        .overlay(Capsule().stroke(.white.opacity(style.dark ? 0.12 : 0.72), lineWidth: 1))
        .shadow(color: .black.opacity(style.dark ? 0.16 : 0.06), radius: 8, y: 3)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(style.t("底部导航", "Bottom navigation"))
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

    var body: some View {
        VStack(alignment: row.mine ? .trailing : .leading, spacing: 0) {
            if !row.mine || style.room == .direct || style.room == .group {
                Text(row.name).font(.subheadline.weight(.semibold)).foregroundStyle(style.accent)
                    .padding(.bottom, 8)
            }
            VStack(alignment: .leading, spacing: 8) {
                if let quote {
                    Button { jump(quote.id) } label: {
                        Label(quote.name + " · " + ChatMarkdown.excerpt(quote.text), systemImage: "arrowshape.turn.up.left")
                            .font(.footnote).lineLimit(2).frame(minHeight: 44)
                    }
                }
                ForEach(row.attachments ?? []) { file in
                    Button { perform(.full) } label: {
                        Label(file.name, systemImage: "paperclip").lineLimit(2).frame(minHeight: 44)
                    }.accessibilityHint(style.t("在完整对话中查看", "View in full conversation"))
                }
                if let steps = row.toolSteps, !steps.isEmpty {
                    Button { perform(.full) } label: {
                        Text(steps.map(toolDescription).joined(separator: "\n"))
                            .font(.footnote).multilineTextAlignment(.leading).frame(minHeight: 44)
                    }.accessibilityHint(style.t("在完整对话中查看", "View in full conversation"))
                }
                switch checklist {
                case .loading:
                    ProgressView(style.t("正在加载清单…", "Loading checklist…"))
                case .available:
                    original
                    Button { _ = checklistAction(.use) } label: {
                        Label(style.t("在本机使用清单", "Use checklist on this device"), systemImage: "checklist")
                            .frame(minHeight: 44)
                    }.accessibilityIdentifier("chat.checklist.use")
                case .ready(let list):
                    ChatChecklist(list: list, style: style, original: original, perform: checklistAction, focus: focusChecklist)
                        .id(row.version)
                case nil:
                    original
                }
            }
            .padding(row.mine ? 12 : 0)
            .background {
                if row.mine {
                    RoundedRectangle(cornerRadius: style.garden ? 20 : 12, style: .continuous).fill(style.paper)
                }
            }
            if let narration {
                ChatNarration(state: narration, style: style, seq: row.seq, perform: narrate)
            }
            HStack(spacing: 0) {
                if let status {
                    Text(status).font(.caption).foregroundStyle(style.secondary).padding(.trailing, 8)
                }
                if row.canStop {
                    icon("stop.fill", style.t("停止生成", "Stop generating")) { perform(.stop) }
                        .disabled(controlling)
                }
                if row.status != .streaming {
                    if !row.text.isEmpty {
                        icon("doc.on.doc", style.t("复制原文", "Copy original")) { UIPasteboard.general.string = row.text }
                    }
                    icon("arrowshape.turn.up.left", style.t("引用回复", "Reply")) { perform(.reply) }
                        .disabled(sending)
                }
                if row.canRegenerate {
                    icon("arrow.clockwise", style.t("重新生成", "Regenerate")) { perform(.regenerate) }
                        .disabled(controlling)
                }
            }
        }
        .buttonStyle(.borderless).tint(style.accent)
        .padding(.leading, row.mine ? 36 : 0)
        .frame(maxWidth: .infinity, alignment: row.mine ? .trailing : .leading)
        .padding(.horizontal, 20).padding(.vertical, 4)
    }

    private var original: some View {
        ForEach(ChatMarkdown.blocks(row.text)) { block in
            if block.code {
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
                .background(style.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
            } else {
                Text(ChatMarkdown.inline(block.text)).font(.body).textSelection(.enabled)
                    .foregroundStyle(style.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var status: String? {
        switch row.status {
        case .sent: return row.mine ? style.t("已送达", "Delivered") : nil
        case .streaming: return style.t("处理中…", "Working…")
        case .stopped: return style.t("已停止", "Stopped")
        case .failed: return style.t("回复未完成", "Reply incomplete")
        }
    }

    private func toolDescription(_ step: ChatRow.ToolStep) -> String {
        let status: String
        switch step.status {
        case .running: status = style.t("进行中", "Running")
        case .done: status = style.t("完成", "Done")
        case .failed: status = style.t("失败", "Failed")
        }
        return step.name + " · " + status
    }

    private func icon(_ symbol: String, _ name: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.body).frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel(name)
    }
}
