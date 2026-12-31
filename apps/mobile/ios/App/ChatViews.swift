import SwiftUI
import UIKit

struct ChatStyle: Equatable {
    let language: ChatFrame.Language
    let dark: Bool
    let garden: Bool

    init(_ frame: ChatFrame) {
        language = frame.locale
        dark = frame.dark
        garden = frame.garden
    }

    func t(_ zh: String, _ en: String) -> String { language == .chinese ? zh : en }

    var accent: Color {
        if garden { return dark ? Color(rgb: 0xc7c8ff) : Color(rgb: 0x245953) }
        return dark ? Color(rgb: 0xf1a487) : Color(rgb: 0xa14428)
    }

    var paper: Color {
        if garden { return dark ? Color(rgb: 0x202639) : .white }
        return dark ? Color(rgb: 0x2e2d2a) : .white
    }

    var secondary: Color {
        if garden { return dark ? Color(rgb: 0xc4c6db) : Color(rgb: 0x435b60) }
        return dark ? Color(rgb: 0xbeb9b0) : Color(rgb: 0x69665e)
    }
}

private extension Color {
    init(rgb: Int) {
        self.init(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
                  blue: Double(rgb & 255) / 255)
    }
}

struct ChatBackdrop: View {
    let style: ChatStyle

    var body: some View {
        if style.garden {
            GeometryReader { bounds in
                let radius = max(bounds.size.width, bounds.size.height) * 0.62
                ZStack {
                    style.dark ? Color(rgb: 0x111626) : Color(rgb: 0xf7f9f8)
                    wash(0xa4c9e8, 0x8a99dc, .topLeading, radius)
                    wash(0xc7b9df, 0xa58acf, .topTrailing, radius * 0.8)
                    wash(0xafc699, 0x7574b7, .bottomLeading, radius)
                }
            }.ignoresSafeArea()
        } else {
            (style.dark ? Color(rgb: 0x22211f) : Color(rgb: 0xfaf9f6)).ignoresSafeArea()
        }
    }

    private func wash(_ day: Int, _ night: Int, _ center: UnitPoint, _ radius: CGFloat) -> RadialGradient {
        let color = Color(rgb: style.dark ? night : day).opacity(style.dark ? 0.22 : 0.48)
        return RadialGradient(colors: [color, .clear], center: center, startRadius: 0, endRadius: radius)
    }
}

struct ChatHeader: View {
    let style: ChatStyle
    let title: String
    let connection: String
    let error: String?
    let perform: (ChatAction) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button { perform(.back) } label: {
                    Image(systemName: "chevron.backward").frame(width: 44, height: 44)
                }.accessibilityLabel(style.garden ? style.t("返回花园", "Back to garden") : style.t("返回", "Back"))
                VStack(spacing: 2) {
                    Text(title).font(.system(.headline, design: style.garden ? .default : .serif))
                        .lineLimit(1).accessibilityAddTraits(.isHeader)
                    if !connection.isEmpty {
                        Text(connection).font(.caption).foregroundStyle(style.secondary).lineLimit(2)
                    }
                }.frame(maxWidth: .infinity)
                Button { perform(.full) } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right").frame(width: 44, height: 44)
                }.accessibilityLabel(style.t("完整对话", "Full conversation"))
            }
            if let error, !error.isEmpty {
                HStack(spacing: 8) {
                    Text(error).font(.footnote).lineLimit(3)
                    Button(style.t("重试加载", "Reload")) { perform(.refresh) }
                        .frame(minWidth: 44, minHeight: 44).fixedSize()
                }.padding(.horizontal, 12)
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 4).tint(style.accent)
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

    var body: some View {
        VStack(alignment: row.mine ? .trailing : .leading, spacing: 0) {
            if !row.mine {
                Text(row.name).font(.subheadline.weight(.semibold)).foregroundStyle(style.accent)
                    .padding(.bottom, 8)
            }
            VStack(alignment: .leading, spacing: 8) {
                if let quote {
                    Button { jump(quote.id) } label: {
                        Label(quote.name + " · " + String(quote.text.prefix(120)), systemImage: "arrowshape.turn.up.left")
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
                if !row.text.isEmpty {
                    Text(verbatim: row.text).font(.body).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(row.mine ? 12 : 0)
            .background {
                if row.mine {
                    RoundedRectangle(cornerRadius: style.garden ? 20 : 12, style: .continuous).fill(style.paper)
                }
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
                        icon("doc.on.doc", style.t("复制", "Copy")) { UIPasteboard.general.string = row.text }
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
