import SwiftUI

struct AutomaticReading: View {
    let style: ChatStyle
    let enabled: Bool
    let change: (Bool) -> Void

    var body: some View {
        Button { change(!enabled) } label: {
            Image(systemName: enabled ? "speaker.wave.2" : "speaker.slash")
                .frame(width: 44, height: 44).contentShape(Circle())
        }
        .accessibilityIdentifier("chat.automatic")
        .accessibilityLabel(style.t("自动朗读回复", "Read replies aloud automatically"))
        .accessibilityValue(enabled ? style.t("已开启", "On") : style.t("已关闭", "Off"))
        .accessibilityAddTraits(enabled ? .isSelected : [])
    }
}

struct ChatNarration: View {
    let state: Narration
    let style: ChatStyle
    let seq: Int
    let perform: (NarrationControl) -> Void

    var body: some View {
        HStack(spacing: 8) {
            switch state {
            case .idle: button(.start, "speaker.wave.2", style.t("朗读回复", "Read aloud"))
            case .playing: button(.pause, "pause", style.t("暂停朗读", "Pause reading"))
            case .paused: button(.resume, "play", style.t("继续朗读", "Resume reading"))
            }
            if state != .idle { button(.stop, "stop", style.t("停止朗读", "Stop reading")) }
        }.font(.footnote)
    }

    private func button(_ operation: NarrationControl, _ symbol: String, _ label: String) -> some View {
        Button { perform(operation) } label: {
            Label(label, systemImage: symbol).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityIdentifier("chat.narrate." + operation.rawValue)
        .accessibilityLabel(label + " · " + String(seq))
    }
}

struct ChatVoiceScreen: View {
    let id: String
    let voice: NativeVoice?
    let title: String
    let style: ChatStyle
    let phase: NativeGarden.Phase?
    let started: Date
    let choice: DictationEnd
    let canSend: Bool
    let released: Bool
    let perform: (NativeVoiceAction) -> Void

    @State private var captions = true
    @State private var greeting = 0
    @State private var smiling = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var still: Bool { reduceMotion || voice?.reduced != false }
    private var ink: Color { phase?.ink ?? .primary }
    private var level: Double { min(1, max(0, voice?.level ?? 0)) }

    var body: some View {
        if let voice, voice.mode == .live {
            live(voice)
        } else {
            feedback
        }
    }

    private var elapsed: some View {
        Text(timerInterval: started...Date.distantFuture, countsDown: false, showsHours: false)
            .font(.subheadline.monospacedDigit()).fixedSize().accessibilityIdentifier("voice.elapsed")
    }

    private var meter: some View {
        HStack(spacing: 4) {
            ForEach(0..<19, id: \.self) { i in
                let amplitude = 0.45 + 0.55 * abs(sin(Double(i) * 1.7))
                Capsule().fill(ink.opacity(0.72))
                    .frame(width: 3, height: still ? 6 : 4 + 32 * sqrt(level) * amplitude)
            }
        }
        .frame(height: 40)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(style.t("麦克风音量", "Microphone level"))
        .accessibilityValue(level.formatted(.percent.precision(.fractionLength(0))))
    }

    private var instructions: String {
        switch choice {
        case .cancel: return style.t("松开取消", "Release to cancel")
        case .edit: return style.t("松开转文字", "Release to edit")
        case .send: return style.t("松开发送", "Release to send")
        }
    }

    private var feedback: some View {
        GeometryReader { proxy in
            ScrollView {
                dictationCard.frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(Color.black.opacity(0.18).ignoresSafeArea())
    }

    private var dictationCard: some View {
        VStack(spacing: 10) {
            HStack {
                Text(voice?.status ?? style.t("正在准备麦克风…", "Preparing microphone…"))
                    .font(.headline).lineLimit(2)
                Spacer(minLength: 8)
                elapsed
            }
            meter
            if let preview = voice?.preview, !preview.isEmpty {
                Text(preview).font(.body).lineLimit(4).truncationMode(.head)
                    .accessibilityIdentifier("voice.preview")
            }
            if !released {
                Text(instructions).font(.headline).foregroundStyle(choice == .cancel ? Color.red : ink)
                Text(canSend ? style.t("上滑取消 · 右滑转文字", "Slide up to cancel · Right to edit") :
                        style.t("上滑取消", "Slide up to cancel"))
                    .font(.footnote).multilineTextAlignment(.center)
            }
            HStack(spacing: 24) {
                Button(style.t("取消", "Cancel")) { perform(.dictate(id, .cancel)) }
                    .frame(minWidth: 44, minHeight: 44).accessibilityIdentifier("voice.cancel")
                if !released {
                    Button(style.t("转文字", "Edit text")) { perform(.dictate(id, .edit)) }
                        .frame(minWidth: 44, minHeight: 44).accessibilityIdentifier("voice.edit")
                }
            }
        }
        .padding(20).frame(maxWidth: 420).foregroundStyle(ink).tint(style.accent)
        .background(style.paper.opacity(0.97), in: RoundedRectangle(cornerRadius: 28, style: .continuous))
        .shadow(color: .black.opacity(0.14), radius: 20, y: 8).padding(16)
    }

    private func live(_ call: NativeVoice) -> some View {
        VStack(spacing: 8) {
            HStack(spacing: 12) {
                Text(title + style.t(" · 实时对话", " · Voice conversation"))
                    .font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                elapsed
                Button { captions.toggle() } label: {
                    Image(systemName: captions ? "captions.bubble.fill" : "captions.bubble")
                        .frame(width: 44, height: 44).contentShape(Circle())
                }
                .accessibilityIdentifier("voice.captions")
                .accessibilityLabel(style.t("通话字幕", "Call captions"))
                .accessibilityAddTraits(captions ? .isSelected : [])
            }
            GeometryReader { proxy in
                let compact = proxy.size.height < 340
                let layout = compact ? AnyLayout(HStackLayout(spacing: 16)) : AnyLayout(VStackLayout(spacing: 12))
                layout {
                    VStack(spacing: compact ? 4 : 14) {
                        companion(call, side: min(proxy.size.width * 0.5, proxy.size.height * (compact ? 0.43 : 0.36), 224))
                        Text(call.status).font(.headline).lineLimit(2).multilineTextAlignment(.center)
                            .accessibilityIdentifier("voice.status")
                        meter
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    if captions { transcript(call).frame(maxHeight: compact ? .infinity : proxy.size.height * 0.31) }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            HStack(spacing: 26) {
                let muted = call.phase == .muted
                control(muted ? .unmute : .mute, muted ? "mic.slash.fill" : "mic.fill",
                        muted ? style.t("取消静音", "Unmute") : style.t("麦克风静音", "Mute microphone"))
                if call.playing || call.speaking {
                    control(.stop, "stop.fill", style.t("停止播报", "Stop speaking"))
                }
                control(.end, "phone.down.fill", style.t("结束对话", "End conversation"))
            }.padding(.vertical, 12)
        }
        .padding(.horizontal, 20).foregroundStyle(ink).buttonStyle(.plain)
        .background {
            let light = phase ?? (style.dark ? .night : .morning)
            ZStack {
                style.paper
                if style.garden { GardenLayer(key: light.rawValue, pixels: 600).opacity(0.54) }
                LinearGradient(colors: [style.paper.opacity(0.55), .clear, style.paper.opacity(0.86)],
                               startPoint: .top, endPoint: .bottom)
            }.ignoresSafeArea()
        }
    }

    private func companion(_ call: NativeVoice, side: CGFloat) -> some View {
        let speaking = call.speaking && call.preview.isEmpty
        return ZStack {
            if speaking {
                Circle().fill(style.accent.opacity(0.24)).blur(radius: 16)
                    .scaleEffect(still ? 1.14 : 1.12 + 0.36 * sqrt(level))
                    .accessibilityHidden(true)
            }
            if let pet = call.pet {
                Button { greeting += 1 } label: {
                    GardenLayer(key: pet.rawValue + (smiling || speaking ? "-laugh" : ""), pixels: 400, fallback: "camera.macro")
                        .shadow(color: .black.opacity(0.12), radius: 10, y: 6)
                        .contentShape(Circle())
                }
                .accessibilityIdentifier("voice.pet").accessibilityLabel(style.t("和伙伴打招呼", "Say hello to your companion"))
                .task(id: greeting) {
                    guard greeting > 0 else { return }
                    smiling = true
                    try? await Task.sleep(for: .seconds(1))
                    if !Task.isCancelled { smiling = false }
                }
            } else {
                Image(systemName: "camera.macro").resizable().scaledToFit().padding(22).accessibilityHidden(true)
            }
        }
        .frame(width: max(44, side), height: max(44, side))
    }

    private func transcript(_ call: NativeVoice) -> some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: 12) {
                    if let sent = call.sent, !sent.isEmpty { Text(sent).foregroundStyle(style.secondary) }
                    if let reply = call.reply, !reply.isEmpty { Text(ChatMarkdown.inline(reply)) }
                    if !call.preview.isEmpty { Text(call.preview).fontWeight(.medium) }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .frame(maxWidth: .infinity).multilineTextAlignment(.center)
            }
            .onChange(of: [call.sent, call.reply, call.preview], initial: true) { _, _ in reader.scrollTo("bottom") }
        }
    }

    private func control(_ operation: CallControl, _ symbol: String, _ label: String) -> some View {
        let hangUp = operation == .end
        return Button { perform(.call(id, operation)) } label: {
            Image(systemName: symbol).font(.title2).foregroundStyle(hangUp ? .white : ink)
                .frame(width: 64, height: 64)
                .background(hangUp ? Color(rgb: 0xb4293b) : style.paper.opacity(0.94), in: Circle())
                .shadow(color: .black.opacity(0.1), radius: 9, y: 4)
        }
        .accessibilityIdentifier("voice." + operation.rawValue).accessibilityLabel(label)
    }
}
