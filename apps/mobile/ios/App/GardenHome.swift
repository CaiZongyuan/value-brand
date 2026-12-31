import SwiftUI

struct GardenHome: View {
    let home: NativeGarden
    let style: ChatStyle
    let title: String
    let connection: String
    let error: String?
    let canPrompt: Bool
    let automatic: Bool?
    let changeAutomatic: (Bool) -> Void
    let motion: GardenMotion
    let perform: (GardenAction) -> Void
    let reload: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        GeometryReader { proxy in
            let compact = proxy.size.height < 340
            ScrollView {
                VStack(spacing: compact ? 4 : 12) {
                    header
                    if let error, !error.isEmpty {
                        HStack {
                            Text(error).font(.footnote).lineLimit(3)
                            Button(style.t("重试加载", "Reload"), action: reload)
                                .frame(minWidth: 44, minHeight: 44).fixedSize()
                        }.padding(.horizontal, 12).background(home.phase.glass, in: RoundedRectangle(cornerRadius: 18))
                    }
                    intro(compact: compact)
                    if proxy.size.height >= 300 { companion(compact: compact).frame(maxHeight: .infinity) }
                    if canPrompt && !home.prompts.isEmpty { prompts }
                }
                .padding(.horizontal, 14).padding(.vertical, 4)
                .frame(maxWidth: 720, minHeight: proxy.size.height)
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
            .background(compact ? home.phase.glass : Color.clear)
        }
        .foregroundStyle(home.phase.ink)
        .buttonStyle(.plain)
    }

    private var header: some View {
        HStack(spacing: 8) {
            icon("line.3.horizontal", style.t("菜单", "Menu"), id: "garden.topics", action: .topics)
            Button { perform(.profile) } label: {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(title).font(.system(.title2, design: .serif, weight: .semibold)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption.weight(.semibold))
                    }
                    if !connection.isEmpty {
                        Text(connection).font(.caption).lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .accessibilityIdentifier("garden.profile")
            .accessibilityLabel(style.t("打开" + title + "的助手主页", "Open " + title + "’s assistant profile"))
            .accessibilityValue(connection)
            icon("bell", style.t("待跟进", "Follow-ups"), id: "garden.follow", action: .follow)
                .accessibilityValue(home.notice ?? "")
                .overlay(alignment: .topTrailing) {
                    if home.notice != nil {
                        Circle().fill(Color(rgb: 0xa23240)).frame(width: 8, height: 8).padding(6)
                            .allowsHitTesting(false).accessibilityHidden(true)
                    }
                }
            icon("square.and.pencil", style.t("新建话题", "New topic"), id: "garden.newTopic", action: .newTopic)
        }
    }

    private func icon(_ symbol: String, _ label: String, id: String, action: GardenAction) -> some View {
        Button { perform(action) } label: {
            Image(systemName: symbol).font(.body.weight(.medium))
                .frame(width: 44, height: 44).background(home.phase.glass, in: Circle())
        }.accessibilityLabel(label).accessibilityIdentifier(id)
    }

    private func intro(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                lightMenu
                Spacer(minLength: 4)
                if let automatic {
                    AutomaticReading(style: style, enabled: automatic, change: changeAutomatic)
                        .background(home.phase.glass, in: Circle())
                }
                icon("slider.horizontal.3", style.t("装扮花园", "Style your garden"), id: "garden.style", action: .style)
            }
            Text(home.greeting)
                .font(.system(compact ? .title2 : .largeTitle, design: .rounded, weight: .semibold))
                .lineLimit(2).minimumScaleFactor(0.8).fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { links }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 0) { links }
            }
            .font(.subheadline.weight(.medium))
        }
        .padding(.horizontal, 10).padding(.top, compact ? 0 : 10)
    }

    @ViewBuilder private var links: some View {
        if let notice = home.notice {
            link(notice, id: "garden.notice", action: .follow)
        }
        if let resume = home.resume {
            link(resume, id: "garden.continue", action: .resume)
        }
    }

    private func link(_ text: String, id: String, action: GardenAction) -> some View {
        Button { perform(action) } label: {
            HStack(spacing: 4) {
                Text(text).multilineTextAlignment(.leading).lineLimit(2)
                Image(systemName: "chevron.forward").font(.caption)
            }.frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityLabel(text).accessibilityIdentifier(id)
    }

    private var lightMenu: some View {
        let label = style.t("花园光线", "Garden light")
        let modes = NativeGarden.Mode.allCases.filter { $0 != .cycle || !(home.reduced || reduceMotion) }
        let mode = modes.contains(home.mode) ? home.mode : .auto
        let selection = Binding(get: { mode }, set: { perform(.light($0)) })
        return Menu {
            Picker(label, selection: selection) {
                ForEach(modes, id: \.self) { mode in
                    Label(lightName(mode), systemImage: symbol(mode)).tag(mode)
                }
            }
        } label: {
            HStack(spacing: 7) {
                Image(systemName: symbol(NativeGarden.Mode(rawValue: home.phase.rawValue) ?? .auto))
                Text(home.date).font(.subheadline.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
                Image(systemName: "chevron.down").font(.caption)
            }.frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(label).accessibilityValue(home.date + " · " + lightName(mode))
        .accessibilityIdentifier("garden.light")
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
        case .auto: return "clock"
        case .morning: return "sunrise"
        case .golden: return "sun.max"
        case .dusk: return "sunset"
        case .night: return "moon.stars"
        case .cycle: return "arrow.triangle.2.circlepath"
        }
    }

    @ViewBuilder private func companion(compact: Bool) -> some View {
        if let pet = home.pet {
            let name = home.petName ?? title
            VStack(spacing: 4) {
                if let hint = home.hint, !hint.isEmpty {
                    Text(hint).font(.subheadline).multilineTextAlignment(.center).lineLimit(3)
                        .padding(.horizontal, 16).padding(.vertical, 9).frame(maxWidth: 260)
                        .background(home.phase.glass, in: RoundedRectangle(cornerRadius: 18))
                }
                Button { perform(.pet) } label: {
                    GardenCompanion(motion: motion, pet: pet, smiling: home.hint?.isEmpty == false, compact: compact)
                }
                .accessibilityLabel(style.t("和" + name + "打招呼", "Say hello to " + name))
                .accessibilityIdentifier("garden.pet")
            }
        } else {
            Image(systemName: "camera.macro").font(.system(size: 58)).accessibilityHidden(true)
        }
    }

    private var prompts: some View {
        let icons = ["mappin.and.ellipse", "safari", "calendar"]
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            ForEach(home.prompts.indices, id: \.self) { index in
                let prompt = home.prompts[index]
                Button { perform(.prompt(index)) } label: {
                    HStack(spacing: 4) {
                        Image(systemName: icons.indices.contains(index) ? icons[index] : "text.bubble")
                        Text(prompt.label).lineLimit(1).minimumScaleFactor(0.72)
                    }
                    .font(.footnote.weight(.medium))
                    .padding(.horizontal, 4).frame(maxWidth: .infinity, minHeight: 44)
                    .background(home.phase.glass, in: Capsule())
                    .overlay(Capsule().stroke(.white.opacity(style.dark ? 0.2 : 0.62)))
                }
                .accessibilityIdentifier("garden.prompt.\(index)")
                .accessibilityLabel(prompt.label).accessibilityHint(prompt.text)
            }
        }
    }
}

private struct GardenCompanion: View {
    @ObservedObject var motion: GardenMotion
    let pet: NativeGarden.Pet
    let smiling: Bool
    let compact: Bool

    var body: some View {
        let side: CGFloat = compact ? 84 : 136
        TimelineView(.animation(minimumInterval: 1.0 / 16, paused: !motion.running)) { _ in
            let rise = 1 - cos(motion.elapsed * 0.98)
            GardenLayer(key: pet.rawValue + (smiling ? "-laugh" : ""), pixels: 400, fallback: "camera.macro")
                .frame(width: side, height: side)
                .shadow(color: .black.opacity(0.12), radius: 7, y: 5)
                .shadow(color: Color(rgb: 0xffebbf).opacity(0.48), radius: 18)
                .rotationEffect(.degrees(-1.5 * rise)).offset(y: -3.5 * rise)
        }.frame(width: side, height: side).contentShape(Rectangle())
    }
}
