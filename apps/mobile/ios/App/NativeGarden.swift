import Foundation

struct NativeGarden: Decodable, Equatable {
    enum Phase: String, Decodable { case morning, golden, dusk, night }
    enum Mode: String, Decodable, CaseIterable { case auto, morning, golden, dusk, night, cycle }
    enum Sky: String, Decodable { case clear, clouds, cirrus, stars }
    enum Landscape: String, Decodable, CaseIterable { case alpine, forest, lake }
    enum Flower: String, Decodable { case cosmos, flax, chamomile, tulips, pink, hydrangea, none }
    enum Weather: String, Decodable { case fair, mist, rain, snow }
    enum Pet: String, Decodable { case bonbon, dew, iris, coral }

    struct Prompt: Decodable, Equatable {
        let label: String
        let text: String
    }

    let date: String
    let greeting: String
    let phase: Phase
    let mode: Mode
    let sky: Sky
    let views: [Landscape]
    let left: Flower
    let right: Flower
    let weather: Weather
    let pet: Pet?
    let petName: String?
    let hint: String?
    let notice: String?
    let resume: String?
    let moving: Bool
    let reduced: Bool
    let prompts: [Prompt]

    var landscapes: [Landscape] { Landscape.allCases.filter(views.contains) }

    static func assetPath(_ key: String, in manifest: [String: String]) -> String? {
        guard let path = manifest[key],
              path.range(of: #"\Aassets/[A-Za-z0-9_-]+\.webp\z"#, options: .regularExpression) != nil else { return nil }
        return path
    }
}

extension NativeGarden.Phase {
    static func resolve(garden: Bool, light: Self?, dark: Bool) -> Self? {
        guard garden else { return nil }
        return light ?? (dark ? .night : .morning)
    }

    struct Palette {
        let sky, haze, meadow: Int
        let background, paper, secondary, accent: Int
    }

    var palette: Palette {
        switch self {
        case .morning:
            return Palette(sky: 0xa4c9e8, haze: 0xc7b9df, meadow: 0xafc699,
                           background: 0xf7f9f8, paper: 0xfefffa, secondary: 0x435b60, accent: 0x245953)
        case .golden:
            return Palette(sky: 0xedc888, haze: 0xf3d8b6, meadow: 0xb0b66f,
                           background: 0xfcf9f2, paper: 0xfffbed, secondary: 0x594b32, accent: 0x675021)
        case .dusk:
            return Palette(sky: 0xeeb4ac, haze: 0xc3a4d9, meadow: 0xa59abd,
                           background: 0xfbf7fa, paper: 0xfff7fc, secondary: 0x57435c, accent: 0x704260)
        case .night:
            return Palette(sky: 0x8a99dc, haze: 0xa58acf, meadow: 0x7574b7,
                           background: 0x111626, paper: 0x202639, secondary: 0xc4c6db, accent: 0xc7c8ff)
        }
    }
}

enum GardenAction {
    case resume, style, profile, follow, topics, newTopic, pet, wake
    case light(NativeGarden.Mode), prompt(Int)

    var opensPage: Bool {
        switch self {
        case .resume, .style, .profile, .follow, .topics, .newTopic: return true
        case .light, .prompt, .pet, .wake: return false
        }
    }

    func fields(for home: NativeGarden) -> [String: Any]? {
        switch self {
        case .resume: return home.resume == nil ? nil : ["op": "continue"]
        case .style: return ["op": "style"]
        case .profile: return ["op": "profile"]
        case .follow: return ["op": "follow"]
        case .topics: return ["op": "topics"]
        case .newTopic: return ["op": "newTopic"]
        case .pet: return home.pet == nil ? nil : ["op": "pet"]
        case .wake: return home.reduced ? nil : ["op": "wake"]
        case .light(let mode):
            guard mode != .cycle || !home.reduced else { return nil }
            return ["op": "light", "mode": mode.rawValue]
        case .prompt(let index):
            guard home.prompts.indices.contains(index) else { return nil }
            return ["op": "prompt", "index": index]
        }
    }
}

struct GardenClock {
    private var started: TimeInterval?
    private var accumulated: TimeInterval = 0
    private var lastWake: TimeInterval?

    var running: Bool { started != nil }

    func elapsed(at now: TimeInterval) -> TimeInterval {
        accumulated + (started.map { now - $0 } ?? 0)
    }

    mutating func setRunning(_ active: Bool, at now: TimeInterval) {
        guard active != running else { return }
        accumulated = elapsed(at: now)
        started = active ? now : nil
        if !active { lastWake = nil }
    }

    mutating func shouldWake(at now: TimeInterval) -> Bool {
        if let lastWake, now - lastWake < 1 { return false }
        lastWake = now
        return true
    }
}
