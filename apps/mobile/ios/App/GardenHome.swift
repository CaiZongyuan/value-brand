import SwiftUI

struct GardenHome: View {
    let home: NativeGarden
    let style: ChatStyle
    let title: String
    let connection: String
    let error: String?
    let canPrompt: Bool
    let motion: GardenMotion
    let perform: (GardenAction) -> Void
    let openFull: () -> Void
    let reload: () -> Void

    @State private var lightSheet = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var ambient: Ambient { style.ambient }
    private var phaseMode: NativeGarden.Mode { NativeGarden.Mode(rawValue: home.phase.rawValue) ?? .morning }
    private var availableModes: [NativeGarden.Mode] {
        NativeGarden.Mode.allCases.filter { $0 != .cycle || !(home.reduced || reduceMotion) }
    }

    var body: some View {
        GeometryReader { proxy in
            let compact = proxy.size.height < 340
            ScrollView {
                VStack(spacing: compact ? 4 : 12) {
                    header
                    if let error, !error.isEmpty {
                        HStack(spacing: 8) {
                            Text(error).airSecondary().foregroundStyle(ambient.ink).lineLimit(3)
                            Spacer(minLength: 0)
                            Button(style.t("重试加载", "Reload"), action: reload)
                                .airSecondary(.medium).foregroundStyle(ambient.accent)
                                .frame(minWidth: 44, minHeight: 44).fixedSize()
                        }
                        .padding(.horizontal, 14)
                        .petal(RoundedRectangle(cornerRadius: 18, style: .continuous), strong: true)
                        .padding(.horizontal, 14)
                    }
                    intro(compact: compact)
                    if proxy.size.height >= 300 { companion(compact: compact).frame(maxHeight: .infinity) }
                    if canPrompt && !home.prompts.isEmpty { prompts }
                }
                .padding(.vertical, 4)
                .frame(maxWidth: 720, minHeight: proxy.size.height)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .foregroundStyle(ambient.ink)
        .buttonStyle(AirPress())
        .environment(\.ambient, ambient)
        .sheet(isPresented: $lightSheet) {
            GardenLightSheet(
                home: home,
                style: style,
                ambient: ambient,
                modes: availableModes,
                lightName: lightName,
                selectLight: { perform(.light($0)) },
                openStyle: {
                    lightSheet = false
                    perform(.style)
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(34)
            .presentationBackground {
                Rectangle()
                    .fill(.ultraThinMaterial)
                    .overlay(ambient.dark ? Color(rgb: 0x2e3560).opacity(0.86) : Color.white.opacity(0.86))
            }
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            AirIconButton(symbol: "line.3.horizontal", label: style.t("菜单", "Menu")) { perform(.topics) }
                .accessibilityIdentifier("garden.topics")
            Button { perform(.profile) } label: {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(title).airHeadline().foregroundStyle(ambient.ink).lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(ambient.ink2)
                    }
                    if !connection.isEmpty {
                        Text(connection).airCaption().foregroundStyle(ambient.ink2).lineLimit(1)
                    }
                }
                .padding(.horizontal, 4)
                .frame(minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .accessibilityIdentifier("garden.profile")
            .accessibilityLabel(style.t("打开" + title + "的助手主页", "Open " + title + "’s assistant profile"))
            .accessibilityValue(connection)
            Spacer(minLength: 8)
            AirIconButton(symbol: "bell", label: style.t("待跟进", "Follow-ups")) { perform(.follow) }
                .accessibilityIdentifier("garden.follow")
                .accessibilityValue(home.notice ?? "")
                .overlay(alignment: .topTrailing) {
                    if home.notice?.isEmpty == false {
                        PollenDot(size: 7)
                            .padding(.top, 9).padding(.trailing, 10)
                            .allowsHitTesting(false)
                    }
                }
            AirIconButton(symbol: "square.and.pencil", label: style.t("新建话题", "New topic")) { perform(.newTopic) }
                .accessibilityIdentifier("garden.newTopic")
        }
        .padding(.horizontal, 12)
    }

    private func intro(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: compact ? 4 : 8) {
            lightTrigger
            Text(home.greeting)
                .airDisplay()
                .foregroundStyle(ambient.ink)
                .lineLimit(2).minimumScaleFactor(0.8).fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            statusChip
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 26).padding(.top, compact ? 0 : 12)
    }

    private var lightTrigger: some View {
        let label = style.t("花园光线", "Garden light")
        let activeMode = availableModes.contains(home.mode) ? home.mode : .auto
        return Button { lightSheet = true } label: {
            HStack(spacing: 6) {
                Image(systemName: symbol(phaseMode))
                    .font(.system(size: 13, weight: .medium))
                Text(lightName(phaseMode) + " · " + home.date)
                    .airLabel()
                    .lineLimit(1).minimumScaleFactor(0.8)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .medium))
                    .opacity(0.7)
            }
            .foregroundStyle(ambient.ink2)
            .frame(minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(label)
        .accessibilityValue(home.date + " · " + lightName(activeMode))
        .accessibilityIdentifier("garden.light")
    }

    /// One petal status chip: pending follow-up with pollen dot, resume cue, or continue main chat.
    private var statusChip: some View {
        let notice = home.notice?.isEmpty == false ? home.notice : nil
        let resume = home.resume?.isEmpty == false ? home.resume : nil
        let text = notice ?? resume ?? style.t("继续主对话", "Continue chat")
        return Button {
            if notice != nil {
                perform(.follow)
            } else if resume != nil {
                perform(.resume)
            } else {
                openFull()
            }
        } label: {
            HStack(spacing: 7) {
                if notice != nil { PollenDot(size: 7) }
                Text(text)
                    .modifier(AirFont(13.5, .medium, relativeTo: .subheadline, lineHeight: 19))
                    .foregroundStyle(ambient.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                Image(systemName: "chevron.forward")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ambient.ink3)
            }
            .padding(.leading, notice != nil ? 12 : 14).padding(.trailing, 12).padding(.vertical, 7)
            .frame(minHeight: 34)
            .petal(Capsule())
            .frame(minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(text)
        .accessibilityIdentifier(notice != nil ? "garden.notice" : "garden.continue")
    }

    private func lightName(_ mode: NativeGarden.Mode) -> String {
        switch mode {
        case .auto: return style.t("跟随时间", "Time of day")
        case .morning: return style.t("清晨", "Morning")
        case .golden: return style.t("金色时刻", "Golden hour")
        case .dusk: return style.t("暮色", "Dusk")
        case .night: return style.t("夜晚", "Night")
        case .cycle: return style.t("循环播放", "Cycle through scenes")
        }
    }

    private func symbol(_ mode: NativeGarden.Mode) -> String {
        switch mode {
        case .auto: return "sun.max"
        case .morning: return "sun.max"
        case .golden: return "sun.max"
        case .dusk: return "sunset"
        case .night: return "moon"
        case .cycle: return "arrow.triangle.2.circlepath"
        }
    }

    @ViewBuilder private func companion(compact: Bool) -> some View {
        let side: CGFloat = compact ? 88 : 132
        if let pet = home.pet {
            let name = home.petName ?? title
            VStack(spacing: 6) {
                if let hint = home.hint, !hint.isEmpty {
                    Text(hint).airSecondary().foregroundStyle(ambient.ink)
                        .multilineTextAlignment(.center).lineLimit(3)
                        .padding(.horizontal, 14).padding(.vertical, 8).frame(maxWidth: 250)
                        .petal(UnevenRoundedRectangle(topLeadingRadius: 18, bottomLeadingRadius: 4,
                                                      bottomTrailingRadius: 18, topTrailingRadius: 18,
                                                      style: .continuous), strong: true)
                }
                Button { perform(.pet) } label: {
                    GardenCompanion(motion: motion, pet: pet, ambient: ambient,
                                    smiling: home.hint?.isEmpty == false, side: side)
                }
                .accessibilityLabel(style.t("和" + name + "打招呼", "Say hello to " + name))
                .accessibilityIdentifier("garden.pet")
            }
        } else {
            ZStack {
                GardenHalo(ambient: ambient, side: side)
                FiolyPetalsIcon(size: side * 0.44, lineWidth: 1.8)
                    .foregroundStyle(ambient.accent)
            }
            .frame(width: side, height: side)
            .accessibilityHidden(true)
        }
    }

    private var prompts: some View {
        let icons = ["mappin.and.ellipse", "safari", "calendar"]
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(home.prompts.indices, id: \.self) { index in
                    let prompt = home.prompts[index]
                    Button { perform(.prompt(index)) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: icons.indices.contains(index) ? icons[index] : "text.bubble")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(ambient.ink3)
                            Text(prompt.label)
                                .airSecondary(.medium)
                                .foregroundStyle(ambient.ink2)
                                .lineLimit(1)
                        }
                        .padding(.leading, 12).padding(.trailing, 14)
                        .frame(minHeight: 38)
                        .petal(Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Capsule())
                    }
                    .accessibilityIdentifier("garden.prompt.\(index)")
                    .accessibilityLabel(prompt.label)
                    .accessibilityHint(prompt.text)
                }
            }
            .padding(.horizontal, 14)
        }
    }
}

private struct GardenHalo: View {
    let ambient: Ambient
    let side: CGFloat

    var body: some View {
        let diameter = side * 2.15
        let stops: [Gradient.Stop] = ambient.dark ? [
            .init(color: Color(rgb: 0xbec6ff).opacity(0.3), location: 0),
            .init(color: Color(rgb: 0x96a0f0).opacity(0.1), location: 0.4),
            .init(color: .clear, location: 0.66)
        ] : [
            .init(color: ambient.glow.opacity(0.8), location: 0),
            .init(color: .clear, location: 0.66)
        ]
        Circle()
            .fill(RadialGradient(stops: stops, center: .center, startRadius: 0, endRadius: diameter / 2))
            .frame(width: diameter, height: diameter)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private struct GardenCompanion: View {
    @ObservedObject var motion: GardenMotion
    let pet: NativeGarden.Pet
    let ambient: Ambient
    let smiling: Bool
    let side: CGFloat

    var body: some View {
        ZStack {
            GardenHalo(ambient: ambient, side: side)
            TimelineView(.animation(minimumInterval: 1.0 / 24, paused: !motion.running)) { _ in
                let time = motion.elapsed
                // Standby breathing every 4 s (scale 1 -> 1.03) with a gentle hover sway.
                let breath = 1 + 0.015 * (1 - cos(time * .pi / 2))
                let rise = 1 - cos(time * 0.98)
                GardenLayer(key: pet.rawValue + (smiling ? "-laugh" : ""), pixels: 400, fallback: "camera.macro")
                    .frame(width: side, height: side)
                    .shadow(color: ambient.shadow.opacity(ambient.dark ? 0.34 : 0.16), radius: 12, y: 12)
                    .shadow(color: ambient.dark ? Color(rgb: 0xbec6ff).opacity(0.35) : ambient.glow.opacity(0.35), radius: 18)
                    .scaleEffect(motion.running ? breath : 1)
                    .rotationEffect(.degrees(motion.running ? -1.4 * rise : 0))
                    .offset(y: motion.running ? -3 * rise : 0)
            }
        }
        .frame(width: side, height: side)
        .contentShape(Circle())
    }
}

private struct GardenLightSheet: View {
    let home: NativeGarden
    let style: ChatStyle
    let ambient: Ambient
    let modes: [NativeGarden.Mode]
    let lightName: (NativeGarden.Mode) -> String
    let selectLight: (NativeGarden.Mode) -> Void
    let openStyle: () -> Void

    private static let phases: [NativeGarden.Phase] = [.morning, .golden, .dusk, .night]

    private var phaseMode: NativeGarden.Mode { NativeGarden.Mode(rawValue: home.phase.rawValue) ?? .morning }
    private var options: [NativeGarden.Mode] { [NativeGarden.Mode.auto, .cycle].filter(modes.contains) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .firstTextBaseline) {
                    Text(style.t("花园光线", "Garden light"))
                        .modifier(AirFont(19, .medium, relativeTo: .title3, lineHeight: 26))
                        .foregroundStyle(ambient.ink)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 8)
                    Text(style.t("现在 · ", "Now · ") + lightName(phaseMode))
                        .airCaption()
                        .foregroundStyle(ambient.ink3)
                }
                HStack(spacing: 10) {
                    ForEach(Self.phases, id: \.self) { phase in
                        if let mode = NativeGarden.Mode(rawValue: phase.rawValue), modes.contains(mode) {
                            phaseTile(phase: phase, mode: mode)
                        }
                    }
                }
                if !options.isEmpty {
                    VStack(spacing: 4) {
                        ForEach(options, id: \.self) { mode in
                            modeRow(mode)
                        }
                    }
                    .padding(4)
                    .background(ambient.cloud, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                }
                Button(action: openStyle) {
                    HStack(spacing: 12) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(ambient.ink2)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(style.t("装扮花园", "Style your garden"))
                                .modifier(AirFont(15, .medium, relativeTo: .callout, lineHeight: 20))
                                .foregroundStyle(ambient.ink)
                            Text(style.t("天气、天空、远景和花枝", "Weather, sky, views and flowers"))
                                .airCaption()
                                .foregroundStyle(ambient.ink3)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.forward")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(ambient.ink3)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .frame(minHeight: 56)
                    .petal(RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                }
                .accessibilityIdentifier("garden.style")
            }
            .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 22)
        }
        .scrollBounceBehavior(.basedOnSize)
        .buttonStyle(AirPress())
        .environment(\.ambient, ambient)
    }

    private func phaseTile(phase: NativeGarden.Phase, mode: NativeGarden.Mode) -> some View {
        let tile = Ambient(phase)
        let current = home.phase == phase
        let chosen = home.mode == mode
        let shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        return Button { selectLight(mode) } label: {
            VStack(spacing: 8) {
                ZStack {
                    shape
                        .fill(LinearGradient(colors: [tile.a1, tile.a3], startPoint: .top, endPoint: .bottom))
                    if phase == .night {
                        Canvas { context, size in
                            let dots: [(CGFloat, CGFloat, CGFloat, Double)] = [
                                (0.24, 0.2, 2, 1), (0.68, 0.34, 1.6, 1), (0.46, 0.54, 2, 0.6)
                            ]
                            for (x, y, d, alpha) in dots {
                                context.fill(
                                    Path(ellipseIn: CGRect(x: size.width * x, y: size.height * y, width: d, height: d)),
                                    with: .color(.white.opacity(alpha))
                                )
                            }
                        }
                        .clipShape(shape)
                    }
                }
                .frame(height: 92)
                .airShadow(1)
                .overlay {
                    if current {
                        ZStack {
                            RoundedRectangle(cornerRadius: 24, style: .continuous)
                                .stroke(ambient.dark ? ambient.paper : Color.white, lineWidth: 2)
                                .padding(-2)
                            RoundedRectangle(cornerRadius: 25.5, style: .continuous)
                                .stroke(Air.sky300, lineWidth: 1.5)
                                .padding(-3.5)
                        }
                    }
                }
                .padding(4)
                Text(lightName(mode) + (current ? style.t(" · 现在", " · Now") : ""))
                    .modifier(AirFont(13, .medium, relativeTo: .caption, lineHeight: 17))
                    .foregroundStyle(current ? ambient.accent : ambient.ink2)
                    .lineLimit(1).minimumScaleFactor(0.75)
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(lightName(mode))
        .accessibilityValue(current ? style.t("现在", "Now") : "")
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    private func modeRow(_ mode: NativeGarden.Mode) -> some View {
        let chosen = home.mode == mode
        let icon = mode == .cycle ? "arrow.triangle.2.circlepath" : "sun.max"
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        return Button { selectLight(mode) } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(chosen ? ambient.accent : ambient.ink2)
                    .frame(width: 24)
                Text(lightName(mode))
                    .modifier(AirFont(15, chosen ? .medium : .regular, relativeTo: .callout, lineHeight: 20))
                    .foregroundStyle(ambient.ink)
                Spacer(minLength: 8)
                if chosen {
                    Image(systemName: "checkmark")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(ambient.accent)
                } else if mode == .cycle {
                    Text(style.t("依次换景", "One after another"))
                        .airCaption()
                        .foregroundStyle(ambient.ink3)
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 52)
            .background {
                if chosen {
                    shape
                        .fill(ambient.dark ? ambient.petalStrong : Color.white)
                        .airShadow(1)
                }
            }
            .contentShape(shape)
        }
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}
