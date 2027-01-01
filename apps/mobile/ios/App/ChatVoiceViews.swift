import SwiftUI

struct AutomaticReading: View {
    let style: ChatStyle
    let enabled: Bool
    let change: (Bool) -> Void

    var body: some View {
        Button { change(!enabled) } label: {
            AirIconFace(symbol: enabled ? "speaker.wave.2" : "speaker.slash", selected: enabled)
        }
        .buttonStyle(AirPress())
        .accessibilityIdentifier("chat.automatic")
        .accessibilityLabel(style.t("自动朗读回复", "Read replies aloud automatically"))
        .accessibilityValue(enabled ? style.t("已开启", "On") : style.t("已关闭", "Off"))
        .accessibilityAddTraits(enabled ? .isSelected : [])
        .environment(\.ambient, style.ambient)
    }
}

struct ChatNarration: View {
    let state: Narration
    let style: ChatStyle
    let seq: Int
    let perform: (NarrationControl) -> Void

    var body: some View {
        HStack(spacing: 0) {
            switch state {
            case .idle: button(.start, "speaker.wave.2", style.t("朗读回复", "Read aloud"))
            case .playing: button(.pause, "pause", style.t("暂停朗读", "Pause reading"))
            case .paused: button(.resume, "play", style.t("继续朗读", "Resume reading"))
            }
            if state != .idle { button(.stop, "stop", style.t("停止朗读", "Stop reading")) }
        }
    }

    private func button(_ operation: NarrationControl, _ symbol: String, _ label: String) -> some View {
        Button { perform(operation) } label: {
            Label(label, systemImage: symbol).labelStyle(.iconOnly)
                .font(.system(size: 16))
                .foregroundStyle(state == .idle ? style.tertiary : style.accent)
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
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
    let started: Date
    let choice: DictationEnd
    let canSend: Bool
    let released: Bool
    let perform: (NativeVoiceAction) -> Void

    @State private var captions = true
    @State private var greeting = 0
    @State private var smiling = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum Stage { case listening, thinking, answering }

    private var still: Bool { reduceMotion || voice?.reduced != false }
    private var ink: Color { style.ink }
    private var ambient: Ambient { style.ambient }
    private var level: Double { min(1, max(0, voice?.level ?? 0)) }

    var body: some View {
        Group {
            if let voice, voice.mode == .live {
                live(voice)
            } else {
                feedback
            }
        }
        .environment(\.ambient, ambient)
    }

    private var elapsed: some View {
        Text(timerInterval: started...Date.distantFuture, countsDown: false, showsHours: false)
            .airSecondary(.medium).monospacedDigit().fixedSize().accessibilityIdentifier("voice.elapsed")
    }

    private var meter: some View {
        HStack(spacing: 4) {
            ForEach(0..<19, id: \.self) { i in
                let amplitude = 0.45 + 0.55 * abs(sin(Double(i) * 1.7))
                Capsule().fill(ambient.accentBright.opacity(0.8))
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
        .background(ambient.shadow.opacity(0.16).ignoresSafeArea())
    }

    private var dictationCard: some View {
        VStack(spacing: 10) {
            HStack {
                Text(voice?.status ?? style.t("正在准备麦克风…", "Preparing microphone…"))
                    .airHeadline().lineLimit(2)
                Spacer(minLength: 8)
                elapsed.foregroundStyle(style.secondary)
            }
            meter
            if let preview = voice?.preview, !preview.isEmpty {
                Text(preview).airBody().lineLimit(4).truncationMode(.head)
                    .accessibilityIdentifier("voice.preview")
            }
            if !released {
                Text(instructions).airHeadline().foregroundStyle(choice == .cancel ? Air.rose : ink)
                Text(canSend ? style.t("上滑取消 · 右滑转文字", "Slide up to cancel · Right to edit") :
                        style.t("上滑取消", "Slide up to cancel"))
                    .airCaption().foregroundStyle(style.secondary).multilineTextAlignment(.center)
            }
            HStack(spacing: 24) {
                Button(style.t("取消", "Cancel")) { perform(.dictate(id, .cancel)) }
                    .airSecondary(.medium).foregroundStyle(style.secondary)
                    .frame(minWidth: 44, minHeight: 44).accessibilityIdentifier("voice.cancel")
                if !released {
                    Button(style.t("转文字", "Edit text")) { perform(.dictate(id, .edit)) }
                        .airSecondary(.medium)
                        .frame(minWidth: 44, minHeight: 44).accessibilityIdentifier("voice.edit")
                }
            }
        }
        .padding(20).frame(maxWidth: 420).foregroundStyle(ink).tint(style.accent)
        .petal(RoundedRectangle(cornerRadius: 28, style: .continuous), strong: true, level: 2)
        .padding(16)
    }

    private func live(_ call: NativeVoice) -> some View {
        VStack(spacing: 8) {
            HStack(spacing: 6) {
                Text(title + style.t(" · 实时对话", " · Voice conversation"))
                    .airSecondary(.medium).lineLimit(1).accessibilityAddTraits(.isHeader)
                Text(verbatim: "·").airSecondary().accessibilityHidden(true)
                elapsed
            }
            .foregroundStyle(style.secondary)
            .frame(maxWidth: .infinity, minHeight: 44)
            GeometryReader { proxy in
                let compact = proxy.size.height < 340
                let side = min(proxy.size.width * 0.36, proxy.size.height * (compact ? 0.3 : 0.24), 140)
                let layout = compact ? AnyLayout(HStackLayout(spacing: 16)) : AnyLayout(VStackLayout(spacing: 14))
                layout {
                    VStack(spacing: compact ? 6 : 12) {
                        companion(call, side: side)
                        states(call)
                        Text(call.status).airCaption().foregroundStyle(style.secondary)
                            .lineLimit(2).multilineTextAlignment(.center)
                            .accessibilityIdentifier("voice.status")
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    if captions && hasTranscript(call) {
                        transcript(call).frame(maxHeight: compact ? .infinity : proxy.size.height * 0.28)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            HStack(spacing: 22) {
                Button { captions.toggle() } label: {
                    Image(systemName: captions ? "captions.bubble.fill" : "captions.bubble")
                        .font(.system(size: 22, weight: .medium))
                        .foregroundStyle(captions ? ambient.accent : ink)
                        .frame(width: 60, height: 60)
                        .petal(Circle(), strong: true, fill: captions ? ambient.accentWash : nil)
                        .contentShape(Circle())
                }
                .accessibilityIdentifier("voice.captions")
                .accessibilityLabel(style.t("通话字幕", "Call captions"))
                .accessibilityAddTraits(captions ? .isSelected : [])
                let muted = call.phase == .muted
                control(muted ? .unmute : .mute, muted ? "mic.slash.fill" : "mic.fill",
                        muted ? style.t("取消静音", "Unmute") : style.t("麦克风静音", "Mute microphone"),
                        highlighted: muted)
                if call.playing || call.speaking {
                    control(.stop, "stop.fill", style.t("停止播报", "Stop speaking"))
                }
                control(.end, "phone.down.fill", style.t("结束对话", "End conversation"))
            }.padding(.vertical, 12)
        }
        .padding(.horizontal, 18).foregroundStyle(ink).buttonStyle(AirPress())
        .background { backdrop.ignoresSafeArea() }
    }

    private var backdrop: some View {
        GeometryReader { proxy in
            ZStack {
                LinearGradient(stops: [
                    .init(color: ambient.a1, location: 0),
                    .init(color: ambient.a2, location: 0.36),
                    .init(color: ambient.a3, location: 0.64),
                    .init(color: ambient.paper, location: 0.92)
                ], startPoint: .top, endPoint: .bottom)
                if let phase = style.phase {
                    GardenLayer(key: phase.rawValue, pixels: 600)
                        .scaledToFill()
                        .frame(width: proxy.size.width, height: proxy.size.height)
                        .clipped()
                        .blur(radius: 8)
                        .opacity(0.32)
                }
                RadialGradient(colors: [ambient.glow, ambient.glow.opacity(0)],
                               center: UnitPoint(x: 0.72, y: 0.14), startRadius: 0, endRadius: max(proxy.size.width, proxy.size.height) * 0.55)
                PaperGrain()
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
            .clipped()
        }
        .accessibilityHidden(true)
    }

    private func stage(_ call: NativeVoice) -> Stage {
        if call.speaking || call.playing { return .answering }
        if call.phase == .preparing || call.phase == .finishing { return .thinking }
        return .listening
    }

    private func stageName(_ stage: Stage) -> String {
        switch stage {
        case .listening: return style.t("在听", "Listening")
        case .thinking: return style.t("思考", "Thinking")
        case .answering: return style.t("回答", "Answering")
        }
    }

    private func states(_ call: NativeVoice) -> some View {
        let current = stage(call)
        return HStack(spacing: 6) {
            chip(.listening, dot: Air.leaf, current: current)
            chip(.thinking, dot: ambient.accentBright, current: current)
            chip(.answering, dot: Air.pollen, current: current)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(stageName(current))
    }

    private func chip(_ stage: Stage, dot: Color, current: Stage) -> some View {
        let on = stage == current
        return HStack(spacing: 6) {
            if on {
                Circle().fill(dot)
                    .frame(width: 6, height: 6)
                    .shadow(color: dot.opacity(0.75), radius: 4)
            }
            Text(stageName(stage)).airCaption()
        }
        .foregroundStyle(on ? ink : style.secondary)
        .padding(.horizontal, 12).frame(height: 28)
        .petal(when: on, Capsule(), strong: true)
    }

    private func companion(_ call: NativeVoice, side: CGFloat) -> some View {
        let speaking = call.speaking && call.preview.isEmpty
        let side = max(44, side)
        return ZStack {
            rings(side: side)
            Circle()
                .fill(RadialGradient(colors: [ambient.glow.opacity(speaking ? 0.9 : 0.65), .clear],
                                     center: .center, startRadius: 0, endRadius: side))
                .frame(width: side * 2, height: side * 2)
                .scaleEffect(still || !speaking ? 1 : 1 + 0.14 * CGFloat(sqrt(level)))
                .accessibilityHidden(true)
            if let pet = call.pet {
                Button { greeting += 1 } label: {
                    GardenLayer(key: pet.rawValue + (smiling || speaking ? "-laugh" : ""), pixels: 400, fallback: "camera.macro")
                        .shadow(color: ambient.shadow.opacity(style.dark ? 0.34 : 0.16), radius: 12, y: 10)
                        .frame(width: side, height: side)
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
                FiolyPetalsIcon(size: side * 0.46, lineWidth: 1.8)
                    .foregroundStyle(ambient.accent)
                    .frame(width: side, height: side)
                    .accessibilityHidden(true)
            }
        }
        .frame(width: side * 2.25, height: side * 2.25)
    }

    /// Three concentric ripples carry the microphone level.
    private func rings(side: CGFloat) -> some View {
        let scales: [CGFloat] = [1.45, 1.82, 2.2]
        let strokes: [Double] = [0.85, 0.6, 0.35]
        return ZStack {
            ForEach(0..<3, id: \.self) { index in
                let grow: CGFloat = still ? 1 : 1 + 0.05 * CGFloat(sqrt(level)) * CGFloat(index + 1)
                Circle()
                    .fill(index == 0 ? Color.white.opacity(style.dark ? 0.06 : 0.16) : Color.clear)
                    .overlay(Circle().stroke(Color.white.opacity(strokes[index]), lineWidth: 1))
                    .frame(width: side * scales[index], height: side * scales[index])
                    .scaleEffect(grow)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(style.t("麦克风音量", "Microphone level"))
        .accessibilityValue(level.formatted(.percent.precision(.fractionLength(0))))
    }

    private func hasTranscript(_ call: NativeVoice) -> Bool {
        call.sent?.isEmpty == false || call.reply?.isEmpty == false || !call.preview.isEmpty
    }

    private func transcript(_ call: NativeVoice) -> some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    if let sent = call.sent, !sent.isEmpty {
                        Text(style.t("你", "You")).airCaption().foregroundStyle(style.tertiary)
                        Text(sent).airBody().foregroundStyle(style.secondary)
                    }
                    if let reply = call.reply, !reply.isEmpty {
                        Text(title).airCaption().foregroundStyle(style.tertiary).padding(.top, 4)
                        Text(ChatMarkdown.inline(reply)).airBody()
                    }
                    if !call.preview.isEmpty {
                        if call.sent?.isEmpty != false {
                            Text(style.t("你", "You")).airCaption().foregroundStyle(style.tertiary)
                        }
                        Text(call.preview).airBody().foregroundStyle(style.tertiary)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 18).padding(.vertical, 16)
            }
            .onChange(of: [call.sent, call.reply, call.preview], initial: true) { _, _ in reader.scrollTo("bottom") }
        }
        .petal(RoundedRectangle(cornerRadius: 26, style: .continuous), strong: true)
    }

    private func control(_ operation: CallControl, _ symbol: String, _ label: String, highlighted: Bool = false) -> some View {
        let hangUp = operation == .end
        return Button { perform(.call(id, operation)) } label: {
            Image(systemName: symbol).font(.system(size: 22, weight: .medium))
                .foregroundStyle(hangUp ? Color.white : (highlighted ? Air.rose : ink))
                .frame(width: 60, height: 60)
                .background { if hangUp { DewSurface(tone: .rose) } }
                .petal(when: !hangUp, Circle(), strong: true)
                .contentShape(Circle())
        }
        .accessibilityIdentifier("voice." + operation.rawValue).accessibilityLabel(label)
    }
}
