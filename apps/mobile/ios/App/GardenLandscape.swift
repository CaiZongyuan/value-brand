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
            target = CGSize(width: (point.x / size.width - 0.5) * 28, height: (point.y / size.height - 0.5) * 14)
        }
        return clock.shouldWake(at: now)
    }
}

extension NativeGarden.Phase {
    var ink: Color {
        switch self {
        case .morning: return Color(rgb: 0x122927)
        case .golden: return Color(rgb: 0x302815)
        case .dusk: return Color(rgb: 0x2a1c31)
        case .night: return Color(rgb: 0xfffaf4)
        }
    }

    var glass: Color {
        switch self {
        case .morning: return Color(rgb: 0xfefffa).opacity(0.72)
        case .golden: return Color(rgb: 0xfffde3).opacity(0.74)
        case .dusk: return Color(rgb: 0xfff3fe).opacity(0.74)
        case .night: return Color(rgb: 0x242336).opacity(0.86)
        }
    }

    fileprivate var sky: [Color] {
        switch self {
        case .morning: return [0x86b7e1, 0xd1e7f6, 0xc0cfcb, 0x8fa987].map(Color.init(rgb:))
        case .golden: return [0xedd2a6, 0xffefb7, 0xc1b688, 0x727e3d].map(Color.init(rgb:))
        case .dusk: return [0xcc9eaf, 0xffbfab, 0xb088a0, 0x746579].map(Color.init(rgb:))
        case .night: return [0x151a2d, 0x303755, 0x17182c, 0x060d17].map(Color.init(rgb:))
        }
    }
}

struct GardenLandscape: View {
    let home: NativeGarden
    @ObservedObject var motion: GardenMotion

    private var night: Bool { home.phase == .night }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            ZStack {
                light(in: size)
                ForEach(home.landscapes, id: \.self) { view in
                    distance(view, in: size)
                }
                TimelineView(.animation(minimumInterval: home.weather == .rain ? 1.0 / 24 : 1.0 / 12,
                                        paused: !motion.running)) { _ in
                    let time = motion.elapsed
                    ZStack {
                        sky(in: size, time: time)
                        flowers(home.left, right: false, in: size, time: time)
                        flowers(home.right, right: true, in: size, time: time)
                        atmosphere(time: time)
                    }
                }
            }
            .frame(width: size.width, height: size.height)
            .clipped()
        }
        .ignoresSafeArea().allowsHitTesting(false).accessibilityHidden(true)
    }

    private func light(in size: CGSize) -> some View {
        let width = max(size.width, size.height * 1.12)
        return ZStack {
            LinearGradient(colors: home.phase.sky, startPoint: .top, endPoint: .bottom)
            GardenLayer(key: home.phase.rawValue, pixels: 600)
                .opacity(night ? 0.3 : 0.18)
            GardenLayer(key: "meadow", pixels: 1280)
                .frame(width: width, height: size.height)
                .offset(x: (size.width - width) * 0.18)
                .hueRotation(.degrees(night ? 195 : home.phase == .dusk ? -76 : 0))
                .opacity(night ? 0.18 : home.phase == .morning ? 0.78 : 0.4)
            RadialGradient(colors: [night ? Color(rgb: 0x6e689a).opacity(0.2) : Color.white.opacity(0.48), .clear],
                           center: UnitPoint(x: 0.22, y: 0.28), startRadius: 0, endRadius: size.height * 0.44)
        }.frame(width: size.width, height: size.height)
    }

    @ViewBuilder private func sky(in size: CGSize, time: TimeInterval) -> some View {
        switch home.sky {
        case .clouds, .cirrus:
            let width = max(size.width * 1.1, size.height * 0.82)
            GardenLayer(key: home.sky.rawValue, pixels: 1080)
                .frame(width: width, height: width * 0.33)
                .opacity(night ? 0.32 : 0.64)
                .position(x: size.width * 1.04 - width * 0.5 + sin(time / 10) * width * 0.02, y: width * 0.165)
        case .stars:
            particles(stars: true, time: 0)
                .mask(LinearGradient(colors: [.white, .white, .clear, .clear], startPoint: .top, endPoint: .bottom))
        case .clear: EmptyView()
        }
    }

    private func distance(_ view: NativeGarden.Landscape, in size: CGSize) -> some View {
        let layered = home.landscapes.count > 1
        let shore = layered && view == .lake
        let height = size.height * (layered && view != .lake ? 0.4 : 0.5)
        let y: CGFloat = view == .alpine ? 0.49 : (view == .forest || shore ? 0.59 : 0.54)
        return GardenLayer(key: view.rawValue, pixels: 1254)
            .scaledToFill().frame(width: size.width, height: height).clipped()
            .mask(LinearGradient(stops: [
                .init(color: .clear, location: shore ? 0.4 : 0),
                .init(color: .white, location: shore ? 0.63 : 0.23),
                .init(color: .white, location: 0.74), .init(color: .clear, location: 1)
            ], startPoint: .top, endPoint: .bottom))
            .saturation(night ? 0.6 : 0.92).opacity(night ? 0.36 : 0.68)
            .position(x: size.width / 2, y: size.height * y)
    }

    @ViewBuilder private func flowers(_ flower: NativeGarden.Flower, right: Bool, in size: CGSize, time: TimeInterval) -> some View {
        if flower != .none {
            let tall = flower == .cosmos || flower == .flax
            let width = min(size.width * (right ? 0.56 : 0.52), size.height * 0.36)
            let height = width * (tall ? 1.5 : 1)
            let edge = right ? size.width * (tall ? 0.97 : 0.9) : size.width * 0.14
            let bottom = size.height * (right ? 0.77 : 0.82)
            let shift = motion.drift(at: time)
            let direction: CGFloat = right ? -0.7 : 1
            GardenLayer(key: flower.rawValue, pixels: tall ? 960 : 640)
                .frame(width: width, height: height)
                .scaleEffect(x: right == (flower == .flax) ? 1 : -1, y: 1)
                .mask(LinearGradient(colors: [.white, .white, .white, .clear], startPoint: .top, endPoint: .bottom))
                .brightness(night ? -0.14 : 0).saturation(night ? 0.72 : 1)
                .rotationEffect(.degrees(sin(time * (right ? -0.49 : 0.65)) * 1.8), anchor: .bottom)
                .position(x: edge + direction * shift.width, y: bottom - height / 2 + direction * shift.height)
        }
    }

    @ViewBuilder private func atmosphere(time: TimeInterval) -> some View {
        switch home.weather {
        case .mist:
            let haze = night ? Color(rgb: 0xb4c6e8) : Color.white
            EllipticalGradient(colors: [haze.opacity(night ? 0.32 : 0.64), .clear],
                               center: UnitPoint(x: 0.38 + sin(time / 5) * 0.14, y: 0.57), endRadiusFraction: 0.63)
                .scaleEffect(x: 1.6, y: 0.42)
        case .rain, .snow:
            Color(rgb: 0x527599).opacity(home.weather == .rain ? 0.2 : 0.09)
            particles(stars: false, time: time)
        case .fair: EmptyView()
        }
    }

    private func particles(stars: Bool, time: TimeInterval) -> some View {
        let rain = !stars && home.weather == .rain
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
                let color = GraphicsContext.Shading.color(.white.opacity(0.42 + depth * 0.46))
                if rain {
                    let length = 8 + depth * 10
                    var line = Path()
                    line.move(to: CGPoint(x: x, y: y))
                    line.addLine(to: CGPoint(x: x - length * 0.16, y: y + length))
                    context.stroke(line, with: color, lineWidth: 0.8)
                } else {
                    let diameter = 1 + depth * (stars ? 1.8 : 4)
                    context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: diameter, height: diameter)), with: color)
                }
            }
        }
    }
}
