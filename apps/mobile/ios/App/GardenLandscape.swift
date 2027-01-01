import Combine
import ImageIO
import SwiftUI
import UIKit

private actor GardenImages {
    static let shared = GardenImages()
    private let cache = NSCache<NSString, CGImage>()
    private let directory = Bundle.main.resourceURL?.appendingPathComponent("public", isDirectory: true)
    private lazy var manifest: [String: String] = {
        guard let url = directory?.appendingPathComponent("fioly-garden.json"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }()

    private init() { cache.totalCostLimit = 24 * 1024 * 1024 }

    func image(_ key: String, pixels: Int) -> CGImage? {
        let id = "\(key):\(pixels)" as NSString
        if let image = cache.object(forKey: id) { return image }
        guard !Task.isCancelled, let path = NativeGarden.assetPath(key, in: manifest),
              let url = directory?.appendingPathComponent(path),
              let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        cache.setObject(image, forKey: id, cost: image.bytesPerRow * image.height)
        return image
    }
}

struct GardenLayer: View {
    let key: String
    let pixels: Int
    var fallback: String?
    @State private var image: CGImage?

    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: 1).resizable()
            } else if let fallback {
                Image(systemName: fallback).resizable().scaledToFit().padding(24)
            } else {
                Color.clear
            }
        }
        .accessibilityHidden(true)
        .task(id: key) {
            let next = await GardenImages.shared.image(key, pixels: pixels)
            if !Task.isCancelled { image = next }
        }
    }
}

final class GardenMotion: ObservableObject {
    let objectWillChange = ObservableObjectPublisher()
    private var clock = GardenClock()
    private var origin = CGSize.zero
    private var target = CGSize.zero
    private var touched: TimeInterval = 0
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    var elapsed: TimeInterval { clock.elapsed(at: now) }
    var running: Bool { clock.running }

    func setRunning(_ active: Bool) {
        guard active != running else { return }
        objectWillChange.send()
        clock.setRunning(active, at: now)
    }

    func drift(at time: TimeInterval) -> CGSize {
        let progress = 1 - exp(-max(0, time - touched) * 4)
        return CGSize(width: origin.width + (target.width - origin.width) * progress,
                      height: origin.height + (target.height - origin.height) * progress)
    }

    func interact(at point: CGPoint?, in size: CGSize) -> Bool {
        if let point, size.width > 0, size.height > 0 {
            origin = drift(at: elapsed)
            touched = elapsed
            target = CGSize(width: (point.x / size.width - 0.5) * 24, height: (point.y / size.height - 0.5) * 12)
        }
        return clock.shouldWake(at: now)
    }
}

/// Gentle per-light flower grading without full-layer tint washes: golden sepia <= 18%, dusk hue <= 14°,
/// night desaturated & dimmed with a moonlit rim glow.
private struct FlowerGrade: ViewModifier {
    let phase: NativeGarden.Phase

    @ViewBuilder func body(content: Content) -> some View {
        switch phase {
        case .morning:
            content
        case .golden:
            content
                .saturation(1.08)
                .colorMultiply(Color(rgb: 0xfff3de))
        case .dusk:
            content
                .hueRotation(.degrees(-12))
                .saturation(0.95)
                .colorMultiply(Color(rgb: 0xfdf0f5))
        case .night:
            content
                .saturation(0.55)
                .brightness(-0.18)
                .hueRotation(.degrees(12))
                .shadow(color: Color(rgb: 0xbec6ff).opacity(0.34), radius: 8)
        }
    }
}

struct GardenLandscape: View {
    let home: NativeGarden
    @ObservedObject var motion: GardenMotion
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var ambient: Ambient { Ambient(home.phase) }
    private var night: Bool { home.phase == .night }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let portrait = size.width < size.height
            ZStack {
                light(in: size)
                    .animation(Air.motion(reduceMotion || home.reduced, duration: 1.2), value: home.phase)
                ForEach(home.landscapes, id: \.self) { view in
                    distance(view, in: size)
                }
                TimelineView(.animation(minimumInterval: home.weather == .rain ? 1.0 / 24 : 1.0 / 12,
                                        paused: !motion.running)) { _ in
                    let time = motion.elapsed
                    ZStack {
                        sky(in: size, time: time)
                        flowers(home.left, right: false, portrait: portrait, in: size, time: time)
                        flowers(home.right, right: true, portrait: portrait, in: size, time: time)
                        nearFlower(portrait: portrait, in: size, time: time)
                        atmosphere(time: time)
                    }
                }
                mistVeil(in: size)
                PaperGrain()
            }
            .frame(width: size.width, height: size.height)
            .clipped()
        }
        .ignoresSafeArea().allowsHitTesting(false).accessibilityHidden(true)
    }

    private func light(in size: CGSize) -> some View {
        let width = max(size.width, size.height * 1.12)
        let meadowOpacity: Double = night ? 0.08 : (home.phase == .morning ? 0.34 : 0.2)
        return ZStack {
            AmbientSky(ambient: ambient)
            GardenLayer(key: home.phase.rawValue, pixels: 600)
                .scaledToFill()
                .frame(width: size.width, height: size.height * 0.74)
                .clipped()
                .opacity(0.1)
                .frame(width: size.width, height: size.height, alignment: .top)
            GardenLayer(key: "meadow", pixels: 1280)
                .scaledToFill()
                .frame(width: width, height: size.height)
                .offset(x: (size.width - width) * 0.18)
                .opacity(meadowOpacity)
            RadialGradient(colors: [ambient.glow, .clear],
                           center: UnitPoint(x: 0.82, y: 0.13),
                           startRadius: 0,
                           endRadius: max(size.width, size.height) * 0.62)
        }
        .frame(width: size.width, height: size.height)
    }

    @ViewBuilder private func sky(in size: CGSize, time: TimeInterval) -> some View {
        switch home.sky {
        case .clouds, .cirrus:
            let width = max(size.width * 1.12, size.height * 0.86)
            let opacity: Double = night ? 0.26 : (home.phase == .morning ? 0.56 : 0.42)
            GardenLayer(key: home.sky.rawValue, pixels: 1080)
                .frame(width: width, height: width * 0.33)
                .blur(radius: 2)
                .opacity(opacity)
                .position(x: size.width * 1.04 - width * 0.5 + sin(time / 9) * width * 0.025, y: width * 0.165)
        case .stars:
            stars
                .mask(LinearGradient(colors: [.white, .white, .clear, .clear], startPoint: .top, endPoint: .bottom))
        case .clear: EmptyView()
        }
    }

    private func distance(_ view: NativeGarden.Landscape, in size: CGSize) -> some View {
        let layered = home.landscapes.count > 1
        let shore = layered && view == .lake
        let height = size.height * (layered && view != .lake ? 0.4 : 0.5)
        let y: CGFloat = view == .alpine ? 0.49 : (view == .forest || shore ? 0.59 : 0.54)
        let opacity: Double = {
            switch home.phase {
            case .night: return 0.24
            case .dusk: return 0.4
            case .golden: return 0.46
            case .morning: return 0.52
            }
        }()
        return GardenLayer(key: view.rawValue, pixels: 1254)
            .scaledToFill().frame(width: size.width, height: height).clipped()
            .blur(radius: 1.6)
            .mask(LinearGradient(stops: [
                .init(color: .clear, location: shore ? 0.4 : 0),
                .init(color: .white, location: shore ? 0.63 : 0.25),
                .init(color: .white, location: 0.72), .init(color: .clear, location: 1)
            ], startPoint: .top, endPoint: .bottom))
            .saturation(night ? 0.5 : 0.8)
            .brightness(night ? -0.18 : 0)
            .hueRotation(.degrees(night ? 20 : 0))
            .opacity(opacity)
            .position(x: size.width / 2, y: size.height * y)
    }

    @ViewBuilder private func flowers(_ flower: NativeGarden.Flower, right: Bool, portrait: Bool, in size: CGSize, time: TimeInterval) -> some View {
        if flower != .none {
            let tall = flower == .cosmos || flower == .flax
            let width = portrait ? min(size.width * (right ? 0.56 : 0.54), size.height * 0.36)
                : min(size.width * 0.37, size.height * 0.53)
            let height = width * (tall ? 1.5 : 1)
            let edge = right ? size.width * (tall ? 0.96 : 0.9) : size.width * 0.14
            let bottom = size.height * (right ? 0.77 : 0.82)
            let shift = motion.drift(at: time)
            let direction: CGFloat = right ? -0.7 : 1
            GardenLayer(key: flower.rawValue, pixels: tall ? 960 : 640)
                .frame(width: width, height: height)
                .scaleEffect(x: right == (flower == .flax) ? 1 : -1, y: 1)
                .mask(LinearGradient(colors: [.white, .white, .white, .clear], startPoint: .top, endPoint: .bottom))
                .blur(radius: 1.2)
                .modifier(FlowerGrade(phase: home.phase))
                .opacity(night ? 0.84 : 0.92)
                .rotationEffect(.degrees(sin(time * (right ? -0.49 : 0.65)) * 1.9), anchor: .bottom)
                .position(x: edge + direction * shift.width, y: bottom - height / 2 + direction * shift.height)
        }
    }

    /// A large, heavily blurred near bokeh branch gives the garden natural depth of field.
    @ViewBuilder private func nearFlower(portrait: Bool, in size: CGSize, time: TimeInterval) -> some View {
        let flower = home.left != .none ? home.left : home.right
        if portrait && flower != .none {
            let tall = flower == .cosmos || flower == .flax
            let width = size.width * 0.84
            let height = width * (tall ? 1.5 : 1)
            let shift = motion.drift(at: time)
            GardenLayer(key: flower.rawValue, pixels: 640)
                .frame(width: width, height: height)
                .blur(radius: 10)
                .modifier(FlowerGrade(phase: home.phase))
                .opacity(night ? 0.24 : 0.38)
                .rotationEffect(.degrees(-1.2 * sin(time * 0.45)), anchor: .bottom)
                .position(x: size.width * 0.94 + shift.width * 1.35,
                          y: size.height * 0.84 + shift.height * 1.15)
        }
    }

    /// Mist rises from the tinted paper over the lower half so prompts, composer and tabs stay readable in every light.
    private func mistVeil(in size: CGSize) -> some View {
        let short = size.height < 520
        let stops: [Gradient.Stop] = short ? [
            .init(color: .clear, location: 0.08),
            .init(color: ambient.paper.opacity(0.72), location: 0.29),
            .init(color: ambient.paper.opacity(0.84), location: 0.61),
            .init(color: ambient.paper, location: 1)
        ] : [
            .init(color: .clear, location: 0.48),
            .init(color: ambient.paper.opacity(0.7), location: 0.64),
            .init(color: ambient.paper.opacity(0.96), location: 0.8),
            .init(color: ambient.paper, location: 1)
        ]
        return LinearGradient(stops: stops, startPoint: .top, endPoint: .bottom)
    }

    @ViewBuilder private func atmosphere(time: TimeInterval) -> some View {
        switch home.weather {
        case .mist:
            let haze = night ? Color(rgb: 0xa7b5db) : Color(rgb: 0xe4f2ff)
            EllipticalGradient(colors: [haze.opacity(night ? 0.28 : 0.52), .clear],
                               center: UnitPoint(x: 0.4 + sin(time / 5) * 0.14, y: 0.58), endRadiusFraction: 0.63)
                .scaleEffect(x: 1.6, y: 0.42)
        case .rain, .snow:
            Color(rgb: 0x537c9e).opacity(home.weather == .rain ? 0.12 : 0.05)
            particles(time: time)
        case .fair: EmptyView()
        }
    }

    private var stars: some View {
        Canvas { context, size in
            for i in 1...84 {
                let x = size.width * CGFloat((i * 317) % 997) / 997
                let y = size.height * CGFloat((i * i * 37) % 601) / 1000
                let radius = 0.5 + CGFloat(i % 5) * 0.18
                let color = GraphicsContext.Shading.color(Color(rgb: 0xfff6e0).opacity(0.35 + Double(i % 4) * 0.15))
                context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: radius * 2, height: radius * 2)), with: color)
            }
        }
    }

    private func particles(time: TimeInterval) -> some View {
        let rain = home.weather == .rain
        return Canvas { context, size in
            let width = size.width + 24
            let height = size.height + 24
            for i in 0..<100 {
                let depth = CGFloat(i % 7) / 7
                let speed: CGFloat = rain ? 240 + depth * 210 : 24 + depth * 24
                let top = CGFloat(i * 61 % 101) / 101 * height
                let y = (top + time * speed).truncatingRemainder(dividingBy: height) - 12
                let drift = rain ? -y * 0.16 : sin(time + CGFloat(i)) * 9
                let x = (CGFloat(i * 37 % 103) / 103 * width + drift + height).truncatingRemainder(dividingBy: width) - 12
                let color = GraphicsContext.Shading.color(
                    (rain ? Color(rgb: 0xeaf5ff) : Color.white).opacity(0.42 + depth * 0.44))
                if rain {
                    let length = 8 + depth * 10
                    var line = Path()
                    line.move(to: CGPoint(x: x, y: y))
                    line.addLine(to: CGPoint(x: x - length * 0.16, y: y + length))
                    context.stroke(line, with: color, lineWidth: 0.8)
                } else {
                    let diameter = 1 + depth * 3.8
                    context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: diameter, height: diameter)), with: color)
                }
            }
        }
    }
}
