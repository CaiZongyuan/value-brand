import SwiftUI
import UIKit

// Fioly Air · 花瓣与天光. Token names follow docs/design-language.md so every platform shares one vocabulary.
enum Air {
    static let paper = Color(rgb: 0xfafbfd)
    static let cloud = Color(rgb: 0xf2f4f8)
    static let ink = Color(rgb: 0x1b2130)
    static let ink2 = Color(rgb: 0x586074)
    static let ink3 = Color(rgb: 0x9198a9)
    static let hair = Color(rgb: 0x1b2130).opacity(0.08)
    static let sky600 = Color(rgb: 0x3f7be0)
    static let sky500 = Color(rgb: 0x5b95f2)
    static let sky300 = Color(rgb: 0xa9c8fa)
    static let sky100 = Color(rgb: 0xe6f0fe)
    static let pollen = Color(rgb: 0xf2b53a)
    static let pollenInk = Color(rgb: 0x4a3200)
    static let rose = Color(rgb: 0xe66a78)
    static let leaf = Color(rgb: 0x4fae86)
    static let danger = Color(rgb: 0xb93e4e)
    static let dangerWash = Color(rgb: 0xfce9ec)
    static let primaryTop = Color(rgb: 0xeaf2ff)
    static let primaryBottom = Color(rgb: 0xd9e7fd)
    static let primaryInk = Color(rgb: 0x2a5fc2)
    static let moon = Color(rgb: 0xf2f3fa)

    /// `cubic-bezier(.22,1,.36,1)`; reduced motion swaps every transition for a 120 ms fade.
    static func motion(_ reduced: Bool, duration: Double = 0.24) -> Animation {
        reduced ? .easeInOut(duration: 0.12) : .timingCurve(0.22, 1, 0.36, 1, duration: duration)
    }

    static func uiFont(_ size: CGFloat, _ weight: UIFont.Weight = .regular, relativeTo style: UIFont.TextStyle) -> UIFont {
        UIFontMetrics(forTextStyle: style).scaledFont(for: .systemFont(ofSize: size, weight: weight))
    }
}

/// The light of the current phase. Only the sky, glow, shadow hue and a ≤4% paper tint change between
/// morning, golden hour and dusk; night additionally switches to moon ink and 10–16% white petals.
/// `classic` keeps the warm-white or dark-grey preset on the same structure.
struct Ambient: Equatable {
    let phase: NativeGarden.Phase?
    let dark: Bool

    init(_ phase: NativeGarden.Phase) {
        self.phase = phase
        dark = phase == .night
    }

    private init(phase: NativeGarden.Phase?, dark: Bool) {
        self.phase = phase
        self.dark = dark
    }

    static func classic(dark: Bool) -> Ambient { Ambient(phase: nil, dark: dark) }

    private var sky: (Int, Int, Int) {
        switch phase {
        case .some(.morning): return (0xa7c8ee, 0xcadff3, 0xe9f0f5)
        case .some(.golden): return (0xedc38f, 0xf6dbb7, 0xf8eee2)
        case .some(.dusk): return (0xd2a4c0, 0xe6c8da, 0xf0e6f0)
        case .some(.night): return (0x121834, 0x1d2550, 0x2c3464)
        case .none: return dark ? (0x1c1b19, 0x201f1d, 0x22211f) : (0xf1ece2, 0xf6f3ed, 0xfaf9f6)
        }
    }

    var a1: Color { Color(rgb: sky.0) }
    var a2: Color { Color(rgb: sky.1) }
    var a3: Color { Color(rgb: sky.2) }

    /// `paper-t`
    var paper: Color {
        switch phase {
        case .some(.morning): return Color(rgb: 0xf9fbfd)
        case .some(.golden): return Color(rgb: 0xfcfaf6)
        case .some(.dusk): return Color(rgb: 0xfbf9fc)
        case .some(.night): return Color(rgb: 0x242a4b)
        case .none: return dark ? Color(rgb: 0x22211f) : Color(rgb: 0xfaf9f6)
        }
    }

    var glow: Color {
        switch phase {
        case .some(.morning): return Color(rgb: 0xfffbe8).opacity(0.95)
        case .some(.golden): return Color(rgb: 0xffeec4).opacity(0.95)
        case .some(.dusk): return Color(rgb: 0xffe0d4).opacity(0.9)
        case .some(.night): return Color(rgb: 0xb0baff).opacity(0.34)
        case .none: return Color.white.opacity(dark ? 0.06 : 0.6)
        }
    }

    /// `sc`, the hue every shadow takes from the light.
    var shadow: Color {
        switch phase {
        case .some(.morning): return Color(rgb: 0x344a80)
        case .some(.golden): return Color(rgb: 0x7a5828)
        case .some(.dusk): return Color(rgb: 0x684670)
        case .some(.night): return Color(rgb: 0x040614)
        case .none: return dark ? .black : Color(rgb: 0x5a4634)
        }
    }

    var ink: Color { dark ? Air.moon : Air.ink }
    var ink2: Color { dark ? Air.moon.opacity(0.74) : Air.ink2 }
    var ink3: Color { dark ? Air.moon.opacity(0.5) : Air.ink3 }
    var hair: Color { dark ? Color.white.opacity(0.1) : Air.hair }
    var cloud: Color { dark ? Color.white.opacity(0.08) : Air.cloud }
    var petal: Color { Color.white.opacity(dark ? 0.1 : 0.62) }
    var petalStrong: Color { Color.white.opacity(dark ? 0.16 : 0.8) }
    var bubble: Color { Color.white.opacity(dark ? 0.14 : 0.72) }
    var rim: Color { Color.white.opacity(dark ? 0.24 : 0.92) }
    var edge: Color { dark ? Color.black.opacity(0.25) : Air.ink.opacity(0.06) }
    /// Opaque petal for Reduce Transparency.
    var solid: Color { dark ? Color(rgb: phase == nil ? 0x34332f : 0x343a5e) : .white }

    /// `sky-600`: selected text and icons, links.
    var accent: Color {
        switch phase {
        case .none: return dark ? Color(rgb: 0xf1a487) : Color(rgb: 0xa14428)
        case .some(.night): return Color(rgb: 0xb4c6ff)
        case .some: return Air.sky600
        }
    }

    /// `sky-500`: dew core, switches and counts.
    var accentBright: Color {
        switch phase {
        case .none: return accent
        case .some(.night): return Color(rgb: 0x8faaf8)
        case .some: return Air.sky500
        }
    }

    /// `sky-300`: progress and the thinking arc.
    var accentSoft: Color {
        switch phase {
        case .none: return accent.opacity(0.45)
        case .some(.night): return Color(rgb: 0x8faaf8).opacity(0.7)
        case .some: return Air.sky300
        }
    }

    /// `sky-100`: selected background.
    var accentWash: Color {
        switch phase {
        case .none: return accent.opacity(0.13)
        case .some(.night): return Color(rgb: 0x8faaf8).opacity(0.2)
        case .some: return Air.sky100
        }
    }

    var dew: [Gradient.Stop] {
        switch phase {
        case .none where dark:
            return [.init(color: Color(rgb: 0xf1a487), location: 0), .init(color: Color(rgb: 0xd98a6e), location: 0.55),
                    .init(color: Color(rgb: 0xb86a52), location: 1)]
        case .none:
            return [.init(color: Color(rgb: 0xa14428), location: 0), .init(color: Color(rgb: 0xc9775c), location: 0.48),
                    .init(color: Color(rgb: 0xebc9bc), location: 0.86), .init(color: Color(rgb: 0xfbf1ec), location: 1)]
        case .some(.night):
            return [.init(color: Color(rgb: 0x9db4fa), location: 0), .init(color: Color(rgb: 0x7e97e6), location: 0.55),
                    .init(color: Color(rgb: 0x5e73c4), location: 1)]
        case .some:
            return [.init(color: Air.sky500, location: 0), .init(color: Color(rgb: 0x8db7f7), location: 0.48),
                    .init(color: Color(rgb: 0xd6e6fd), location: 0.86), .init(color: Color(rgb: 0xf4f8ff), location: 1)]
        }
    }

    var dewShadow: Color {
        switch phase {
        case .none: return accent
        case .some(.night): return Color(rgb: 0x96aaff)
        case .some: return Air.sky600
        }
    }
}

private struct AmbientKey: EnvironmentKey {
    static let defaultValue = Ambient(.morning)
}

extension EnvironmentValues {
    var ambient: Ambient {
        get { self[AmbientKey.self] }
        set { self[AmbientKey.self] = newValue }
    }
}

// MARK: - Typography

struct AirFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    private let weight: Font.Weight
    private let tracking: CGFloat
    private let leading: CGFloat

    init(_ size: CGFloat, _ weight: Font.Weight, relativeTo style: Font.TextStyle, lineHeight: CGFloat, tracking: CGFloat = 0) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: style)
        self.weight = weight
        self.tracking = tracking
        leading = lineHeight / size
    }

    func body(content: Content) -> some View {
        content
            .font(.system(size: size, weight: weight))
            .tracking(size * tracking)
            .lineSpacing(max(0, size * (leading - 1.2)))
    }
}

extension View {
    /// Display 30/38 · 500 · −1%
    func airDisplay() -> some View { modifier(AirFont(30, .medium, relativeTo: .title, lineHeight: 38, tracking: -0.01)) }
    /// Title 26/34 · 500
    func airTitle() -> some View { modifier(AirFont(26, .medium, relativeTo: .title2, lineHeight: 34, tracking: -0.01)) }
    /// Headline 17/24 · 500
    func airHeadline() -> some View { modifier(AirFont(17, .medium, relativeTo: .headline, lineHeight: 24)) }
    /// Body 16/26 · 400
    func airBody() -> some View { modifier(AirFont(16, .regular, relativeTo: .body, lineHeight: 26)) }
    /// Callout 15/22 · 400
    func airCallout() -> some View { modifier(AirFont(15, .regular, relativeTo: .callout, lineHeight: 22)) }
    /// Secondary 14/20 · 400
    func airSecondary(_ weight: Font.Weight = .regular) -> some View {
        modifier(AirFont(14, weight, relativeTo: .subheadline, lineHeight: 20))
    }
    /// Label 12.5/16 · 500 · +8%
    func airLabel() -> some View { modifier(AirFont(12.5, .medium, relativeTo: .caption, lineHeight: 16, tracking: 0.08)) }
    /// Caption 12/16 · 500
    func airCaption() -> some View { modifier(AirFont(12, .medium, relativeTo: .caption, lineHeight: 16, tracking: 0.02)) }
}

// MARK: - Materials

struct AirShadow: ViewModifier {
    let level: Int
    @Environment(\.ambient) private var ambient

    func body(content: Content) -> some View {
        let raised = level > 1
        return content
            .shadow(color: ambient.shadow.opacity(0.05), radius: raised ? 3 : 1, y: raised ? 2 : 1)
            .shadow(color: ambient.shadow.opacity(raised ? 0.2 : 0.13), radius: raised ? 16 : 8, y: raised ? 14 : 6)
    }
}

/// 花瓣 Petal: white 62% (strong 80%) over a blurred backdrop, a lit top rim, a hairline and an ambient shadow.
struct Petal<S: Shape>: ViewModifier {
    let shape: S
    var strong = false
    var fill: Color?
    var level = 1
    @Environment(\.ambient) private var ambient
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func body(content: Content) -> some View {
        content.background {
            ZStack {
                if opaque {
                    shape.fill(fill ?? ambient.solid)
                } else {
                    shape.fill(.ultraThinMaterial)
                    shape.fill(fill ?? (strong ? ambient.petalStrong : ambient.petal))
                }
                shape.stroke(LinearGradient(colors: [ambient.rim, ambient.rim.opacity(0.18)],
                                            startPoint: .top, endPoint: .bottom), lineWidth: 0.75)
            }
            .overlay(shape.stroke(ambient.edge, lineWidth: 0.5))
            .modifier(AirShadow(level: level))
            .allowsHitTesting(false)
        }
    }
}

extension View {
    func petal(strong: Bool = false) -> some View { modifier(Petal(shape: Capsule(), strong: strong)) }

    func petal<S: Shape>(_ shape: S, strong: Bool = false, fill: Color? = nil, level: Int = 1) -> some View {
        modifier(Petal(shape: shape, strong: strong, fill: fill, level: level))
    }

    /// Applies the petal only while `active`, e.g. the selected state chip or the running tool card.
    @ViewBuilder func petal<S: Shape>(when active: Bool, _ shape: S, strong: Bool = false) -> some View {
        if active {
            self.petal(shape, strong: strong)
        } else {
            self
        }
    }

    func airShadow(_ level: Int = 1) -> some View { modifier(AirShadow(level: level)) }
}

/// Press feedback: scale 0.97 on a spring (damping 0.8), a 120 ms fade under Reduce Motion.
struct AirPress: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Pressed(configuration: configuration) }

    struct Pressed: View {
        let configuration: ButtonStyleConfiguration
        @Environment(\.isEnabled) private var enabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        var body: some View {
            configuration.label
                .opacity(enabled ? (configuration.isPressed && reduceMotion ? 0.7 : 1) : 0.45)
                .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
                .animation(reduceMotion ? .easeInOut(duration: 0.12) : .spring(response: 0.3, dampingFraction: 0.8),
                           value: configuration.isPressed)
        }
    }
}

/// The four-petal Fioly mark outline (24×24 grid: three clustered petals + one floating top-right petal).
struct FiolyPetalsMark: Shape {
    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let ox = rect.midX - side / 2
        let oy = rect.midY - side / 2
        let s = side / 24
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * s, y: oy + y * s) }
        var path = Path()
        // Top-left petal
        path.move(to: p(10.5, 13.5))
        path.addCurve(to: p(7.6, 8.9), control1: p(8.2, 12.8), control2: p(7.0, 10.9))
        path.addCurve(to: p(11.5, 7.3), control1: p(8.1, 7.2), control2: p(10.0, 6.4))
        path.addCurve(to: p(10.5, 13.5), control1: p(12.7, 8.0), control2: p(13.0, 9.9))
        path.closeSubpath()
        // Bottom-left petal
        path.move(to: p(10.5, 13.5))
        path.addCurve(to: p(5.7, 16.1), control1: p(9.5, 15.7), control2: p(7.5, 16.9))
        path.addCurve(to: p(5.4, 12.3), control1: p(4.2, 15.4), control2: p(4.0, 13.4))
        path.addCurve(to: p(10.5, 13.5), control1: p(6.4, 11.5), control2: p(8.3, 11.6))
        path.closeSubpath()
        // Bottom-right petal
        path.move(to: p(10.5, 13.5))
        path.addCurve(to: p(15.6, 15.0), control1: p(12.8, 12.6), control2: p(14.9, 13.2))
        path.addCurve(to: p(13.3, 18.3), control1: p(16.2, 16.6), control2: p(15.1, 18.3))
        path.addCurve(to: p(10.5, 13.5), control1: p(11.9, 18.3), control2: p(10.6, 17.0))
        path.closeSubpath()
        // Floating top-right petal
        path.move(to: p(14.5, 9.5))
        path.addCurve(to: p(19.5, 4.2), control1: p(14.8, 6.7), control2: p(16.7, 4.7))
        path.addCurve(to: p(14.5, 9.5), control1: p(19.3, 7.1), control2: p(17.4, 9.1))
        path.closeSubpath()
        return path
    }
}

struct FiolyPetalsIcon: View {
    var size: CGFloat = 21
    var lineWidth: CGFloat = 1.6

    var body: some View {
        FiolyPetalsMark()
            .stroke(style: StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round))
            .frame(width: size, height: size)
    }
}

/// A 40 pt petal circle centred in a 44 pt touch target.
struct AirIconFace: View {
    let symbol: String
    var selected = false
    var strong = false
    var tint: Color?
    var side: CGFloat = 40
    @Environment(\.ambient) private var ambient

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: side * 0.43, weight: .medium))
            .foregroundStyle(tint ?? (selected ? ambient.accent : ambient.ink))
            .frame(width: side, height: side)
            .petal(Circle(), strong: strong, fill: selected ? ambient.accentWash : nil)
            .frame(width: max(44, side), height: max(44, side))
            .contentShape(Circle())
    }
}

struct AirIconButton: View {
    let symbol: String
    let label: String
    var selected = false
    var strong = false
    var side: CGFloat = 40
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            AirIconFace(symbol: symbol, selected: selected, strong: strong, side: side)
        }
        .buttonStyle(AirPress())
        .accessibilityLabel(label)
    }
}

/// 花蕊 Pollen: a signal that needs attention. Never decorative and never blinking.
struct PollenDot: View {
    var size: CGFloat = 8
    @Environment(\.ambient) private var ambient

    var body: some View {
        Circle().fill(Air.pollen)
            .frame(width: size, height: size)
            .overlay(Circle().stroke(ambient.paper, lineWidth: 2).padding(-1))
            .shadow(color: Air.pollen.opacity(0.8), radius: 5)
            .accessibilityHidden(true)
    }
}

enum DewTone { case sky, rose }

/// 露珠 Dew: radial sky-500 core to a near-white rim, a white inner ring, a top-left highlight and a blue shadow.
struct DewSurface: View {
    var tone: DewTone = .sky
    @Environment(\.ambient) private var ambient

    private var stops: [Gradient.Stop] {
        switch tone {
        case .sky: return ambient.dew
        case .rose:
            return [.init(color: Color(rgb: 0xec7c89), location: 0), .init(color: Color(rgb: 0xf2a3ad), location: 0.6),
                    .init(color: Color(rgb: 0xfbdde1), location: 1)]
        }
    }

    var body: some View {
        GeometryReader { proxy in
            let side = min(proxy.size.width, proxy.size.height)
            ZStack {
                Circle().fill(RadialGradient(stops: stops, center: UnitPoint(x: 0.5, y: 0.52), startRadius: 0, endRadius: side / 2))
                Ellipse().fill(Color.white.opacity(0.7))
                    .frame(width: side * 0.3, height: side * 0.18)
                    .rotationEffect(.degrees(-20))
                    .blur(radius: 1.5)
                    .position(x: side * 0.37, y: side * 0.21)
                Circle().strokeBorder(Color.white.opacity(ambient.dark && tone == .sky ? 0.45 : 0.95), lineWidth: 1.5)
            }
            .frame(width: side, height: side)
            .shadow(color: (tone == .rose ? Air.rose : ambient.dewShadow).opacity(0.5), radius: 8, y: 6)
            .position(x: proxy.size.width / 2, y: proxy.size.height / 2)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct DewButton: View {
    let symbol: String
    let label: String
    var size: CGFloat = 44
    var tone: DewTone = .sky
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size * 0.36, weight: .semibold))
                .foregroundStyle(.white)
                .shadow(color: Color(rgb: 0x1e4696).opacity(0.35), radius: 1, y: 1)
                .frame(width: size, height: size)
                .background(DewSurface(tone: tone))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Circle())
        }
        .buttonStyle(AirPress())
        .accessibilityLabel(label)
    }
}

// MARK: - Light

/// 天光 Sky: `a1 → a2 → a3 → paper-t`, the only layer allowed to carry large areas of colour.
struct AmbientSky: View {
    let ambient: Ambient

    var body: some View {
        LinearGradient(stops: [
            .init(color: ambient.a1, location: 0), .init(color: ambient.a2, location: 0.3),
            .init(color: ambient.a3, location: 0.52), .init(color: ambient.paper, location: 0.74)
        ], startPoint: .top, endPoint: .bottom)
    }
}

/// The page band: 300 pt of the current sky fading into the paper.
struct AmbientBand: View {
    let ambient: Ambient
    var height: CGFloat = 300

    var body: some View {
        ZStack(alignment: .top) {
            ambient.paper
            LinearGradient(stops: [
                .init(color: ambient.a1, location: 0), .init(color: ambient.a2.opacity(0.7), location: 0.38),
                .init(color: ambient.a2.opacity(0), location: 1)
            ], startPoint: .top, endPoint: .bottom)
            .frame(height: height)
            RadialGradient(colors: [ambient.glow.opacity(0.7), ambient.glow.opacity(0)],
                           center: UnitPoint(x: 0.85, y: 0), startRadius: 0, endRadius: height * 0.8)
                .frame(height: height)
            PaperGrain()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .accessibilityHidden(true)
    }
}

/// 7% fine grain in overlay blend, the fibre of the Fioly petal.
struct PaperGrain: View {
    static let noise: UIImage = {
        let side = 128
        var seed: UInt32 = 0x9e37_79b9
        var pixels = [UInt8](repeating: 0, count: side * side)
        for index in pixels.indices {
            seed = seed &* 1_664_525 &+ 1_013_904_223
            pixels[index] = UInt8(truncatingIfNeeded: seed >> 24)
        }
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: side,
                                  space: CGColorSpaceCreateDeviceGray(),
                                  bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
                                  provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        else { return UIImage() }
        return UIImage(cgImage: image, scale: 2, orientation: .up)
    }()

    var body: some View {
        Image(uiImage: Self.noise)
            .resizable(resizingMode: .tile)
            .blendMode(.overlay)
            .opacity(0.07)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

// MARK: - UIKit petal

/// UIKit counterpart of `.petal()` and the recessed `cloud` voice well for the composer.
final class PetalSurface: UIView {
    private let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterial))
    private let wash = UIView()
    private let wellShade = CAGradientLayer()
    private let rim = CAShapeLayer()
    private let rimFade = CAGradientLayer()
    private let edge = CAShapeLayer()
    private let focusRing = CAShapeLayer()
    var radius: CGFloat? {
        didSet { setNeedsLayout() }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        blur.clipsToBounds = true
        blur.layer.cornerCurve = .continuous
        addSubview(blur)
        blur.contentView.addSubview(wash)
        wellShade.startPoint = CGPoint(x: 0.5, y: 0)
        wellShade.endPoint = CGPoint(x: 0.5, y: 0.35)
        wellShade.isHidden = true
        wash.layer.addSublayer(wellShade)
        rim.fillColor = UIColor.clear.cgColor
        rim.lineWidth = 1
        rimFade.colors = [UIColor.white.cgColor, UIColor.white.withAlphaComponent(0.15).cgColor]
        rimFade.startPoint = CGPoint(x: 0.5, y: 0)
        rimFade.endPoint = CGPoint(x: 0.5, y: 1)
        rimFade.mask = rim
        layer.addSublayer(rimFade)
        edge.fillColor = UIColor.clear.cgColor
        edge.lineWidth = 0.5
        layer.addSublayer(edge)
        focusRing.fillColor = UIColor.clear.cgColor
        focusRing.lineWidth = 1.5
        focusRing.isHidden = true
        layer.addSublayer(focusRing)
        layer.shadowOffset = CGSize(width: 0, height: 6)
        layer.shadowRadius = 10
    }

    required init?(coder: NSCoder) { fatalError("Programmatic view") }

    func apply(_ ambient: Ambient, strong: Bool, fill: Color? = nil, level: Int = 1) {
        let opaque = UIAccessibility.isReduceTransparencyEnabled
        let material: UIVisualEffect = UIBlurEffect(style: ambient.dark ? .systemUltraThinMaterialDark : .systemUltraThinMaterialLight)
        blur.effect = opaque ? nil : material
        wash.backgroundColor = UIColor(fill ?? (opaque ? ambient.solid : (strong ? ambient.petalStrong : ambient.petal)))
        wellShade.isHidden = true
        rimFade.isHidden = false
        rim.strokeColor = UIColor.white.cgColor
        rimFade.opacity = ambient.dark ? 0.24 : 0.92
        edge.strokeColor = UIColor(ambient.edge).cgColor
        layer.shadowColor = UIColor(ambient.shadow).cgColor
        let raised = level > 1
        layer.shadowOffset = CGSize(width: 0, height: raised ? 12 : 6)
        layer.shadowRadius = raised ? 16 : 9
        layer.shadowOpacity = raised ? (ambient.dark ? 0.36 : 0.18) : (ambient.dark ? 0.28 : 0.13)
    }

    /// Recessed `cloud` well used while hold-to-talk is active.
    func applyWell(_ ambient: Ambient) {
        blur.effect = nil
        wash.backgroundColor = UIColor(ambient.cloud)
        wellShade.colors = [UIColor(ambient.shadow.opacity(ambient.dark ? 0.3 : 0.08)).cgColor, UIColor.clear.cgColor]
        wellShade.isHidden = false
        rimFade.isHidden = true
        edge.strokeColor = UIColor(ambient.hair).cgColor
        layer.shadowOpacity = 0
    }

    func setFocused(_ focused: Bool, ambient: Ambient) {
        focusRing.isHidden = !focused
        focusRing.strokeColor = UIColor(ambient.accentSoft.opacity(0.85)).cgColor
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let corner = min(radius ?? bounds.height / 2, bounds.height / 2, bounds.width / 2)
        blur.frame = bounds
        wash.frame = blur.contentView.bounds
        wellShade.frame = wash.bounds
        blur.layer.cornerRadius = corner
        let path = UIBezierPath(roundedRect: bounds, cornerRadius: corner)
        rimFade.frame = bounds
        rim.frame = bounds
        rim.path = UIBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), cornerRadius: max(0, corner - 0.5)).cgPath
        edge.frame = bounds
        edge.path = path.cgPath
        focusRing.frame = bounds
        focusRing.path = UIBezierPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), cornerRadius: max(0, corner - 0.75)).cgPath
        layer.shadowPath = path.cgPath
    }
}

/// UIKit counterpart of `DewSurface` for the composer's send key.
final class DewLayerView: UIView {
    private let core = CAGradientLayer()
    private let shine = CAGradientLayer()
    private let ring = CAShapeLayer()
    private let disabledFill = CAShapeLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        disabledFill.lineWidth = 0.5
        disabledFill.isHidden = true
        layer.addSublayer(disabledFill)
        core.type = .radial
        core.startPoint = CGPoint(x: 0.5, y: 0.52)
        core.endPoint = CGPoint(x: 1, y: 1.02)
        layer.addSublayer(core)
        shine.type = .radial
        shine.colors = [UIColor.white.withAlphaComponent(0.75).cgColor, UIColor.white.withAlphaComponent(0).cgColor]
        shine.startPoint = CGPoint(x: 0.5, y: 0.5)
        shine.endPoint = CGPoint(x: 1, y: 1)
        layer.addSublayer(shine)
        ring.fillColor = UIColor.clear.cgColor
        ring.lineWidth = 1.5
        layer.addSublayer(ring)
        layer.shadowOffset = CGSize(width: 0, height: 6)
        layer.shadowRadius = 8
        layer.shadowOpacity = 0.5
    }

    required init?(coder: NSCoder) { fatalError("Programmatic view") }

    func apply(_ ambient: Ambient, enabled: Bool = true) {
        core.isHidden = !enabled
        shine.isHidden = !enabled
        ring.isHidden = !enabled
        disabledFill.isHidden = enabled
        if enabled {
            core.colors = ambient.dew.map { UIColor($0.color).cgColor }
            core.locations = ambient.dew.map { NSNumber(value: Double($0.location)) }
            ring.strokeColor = UIColor.white.withAlphaComponent(ambient.dark ? 0.45 : 0.95).cgColor
            layer.shadowColor = UIColor(ambient.dewShadow).cgColor
            layer.shadowOpacity = 0.5
        } else {
            disabledFill.fillColor = UIColor(ambient.cloud).cgColor
            disabledFill.strokeColor = UIColor(ambient.hair).cgColor
            layer.shadowOpacity = 0
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let side = min(bounds.width, bounds.height)
        let square = CGRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2, width: side, height: side)
        disabledFill.frame = bounds
        disabledFill.path = UIBezierPath(ovalIn: square).cgPath
        core.frame = square
        core.cornerRadius = side / 2
        core.masksToBounds = true
        shine.setAffineTransform(.identity)
        shine.frame = CGRect(x: square.minX + side * 0.2, y: square.minY + side * 0.1, width: side * 0.34, height: side * 0.2)
        shine.cornerRadius = side * 0.1
        shine.setAffineTransform(CGAffineTransform(rotationAngle: -.pi / 9))
        ring.frame = bounds
        ring.path = UIBezierPath(ovalIn: square.insetBy(dx: 0.75, dy: 0.75)).cgPath
        layer.shadowPath = UIBezierPath(ovalIn: square).cgPath
    }
}
