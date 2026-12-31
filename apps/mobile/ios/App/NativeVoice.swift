import Foundation

struct NativeVoice: Decodable, Equatable {
    enum Mode: String, Decodable { case dictate, live }
    enum Phase: String, Decodable { case preparing, listening, finishing, ended, muted }

    let id: String
    let mode: Mode
    let phase: Phase
    let status: String
    let preview: String
    let sent: String?
    let reply: String?
    let playing: Bool
    let speaking: Bool
    let pet: NativeGarden.Pet?
    let reduced: Bool
    let level: Double
}

enum DictationEnd: String {
    case send, edit, cancel

    static func choice(translation: CGSize, canSend: Bool) -> Self {
        if translation.height <= -48 { return .cancel }
        return canSend && translation.width < 56 ? .send : .edit
    }
}

enum CallControl: String { case mute, unmute, stop, end }
enum NarrationControl: String { case start, pause, resume, stop }

enum Narration: String, Decodable {
    case idle, playing, paused

    func allows(_ operation: NarrationControl) -> Bool {
        switch operation {
        case .start: return self == .idle
        case .pause: return self == .playing
        case .resume: return self == .paused
        case .stop: return self != .idle
        }
    }
}

enum NativeVoiceAction {
    case start(NSRange)
    case dictate(String, DictationEnd)
    case call(String, CallControl)
    case narrate(String, NarrationControl)
    case automatic(Bool)
}

struct ChatVoice {
    struct Capture {
        let id: String
        let canSend: Bool
        var serial: Int
        var released = false
    }

    private(set) var current: NativeVoice?
    private(set) var capture: Capture?
    private var retired = Set<String>()
    private var callSerial: Int?
    private var endSerial: Int?
    private(set) var interruptedCall = false

    var busy: Bool { current != nil || capture != nil || callSerial != nil || endSerial != nil }

    mutating func requestingCall(serial: Int) {
        callSerial = serial
        interruptedCall = false
    }

    @discardableResult
    mutating func update(_ frame: ChatFrame, initial: Bool = false) -> Bool {
        let voice = frame.personal ? frame.voice : nil
        if let serial = endSerial, frame.ack >= serial || !frame.personal { endSerial = nil }
        if let voice {
            guard !voice.id.isEmpty, !retired.contains(voice.id) else { return false }
            if let current, current.id != voice.id || current.mode != voice.mode { return false }
            switch voice.mode {
            case .dictate:
                if initial { capture = Capture(id: voice.id, canSend: false, serial: 0) }
                guard capture?.id == voice.id else { return false }
            case .live:
                guard capture == nil else { return false }
                callSerial = nil
            }
            current = voice
            return true
        }
        if let serial = callSerial, frame.ack >= serial || !frame.personal { callSerial = nil }
        if let capture, frame.personal && frame.ack < capture.serial { return true }
        if let id = capture?.id ?? current?.id { retired.insert(id) }
        capture = nil
        current = nil
        return true
    }

    mutating func start(selection: NSRange, text: String, canSend: Bool, serial: Int) -> [String: Any]? {
        let length = text.utf16.count
        guard !busy, selection.location >= 0, selection.location <= length, selection.length >= 0,
              selection.length <= length - selection.location, Range(selection, in: text) != nil else { return nil }
        let id = UUID().uuidString
        capture = Capture(id: id, canSend: canSend, serial: serial)
        return ["kind": "dictate", "op": "start", "id": id, "start": selection.location, "end": NSMaxRange(selection)]
    }

    mutating func finish(id: String, choice: DictationEnd, canSend: Bool, serial: Int) -> [String: Any]? {
        guard let capture, capture.id == id, !capture.released || choice == .cancel else { return nil }
        let op = choice == .send && !(capture.canSend && canSend) ? DictationEnd.edit : choice
        if op == .cancel {
            retire(id, serial: serial)
        } else {
            self.capture?.released = true
            self.capture?.serial = serial
        }
        return ["kind": "dictate", "op": op.rawValue, "id": id]
    }

    mutating func call(id: String, operation: CallControl, serial: Int) -> [String: Any]? {
        guard let current, current.mode == .live, current.id == id else { return nil }
        switch operation {
        case .end: retire(id, serial: serial)
        case .stop: guard current.playing || current.speaking else { return nil }
        case .mute: guard current.phase != .muted && current.phase != .ended else { return nil }
        case .unmute: guard current.phase == .muted else { return nil }
        }
        return ["kind": "call", "op": operation.rawValue, "id": id]
    }

    mutating func interruption() -> NativeVoiceAction? {
        if let capture { return .dictate(capture.id, .cancel) }
        if let current, current.mode == .live { return .call(current.id, .end) }
        if callSerial != nil { interruptedCall = true }
        return nil
    }

    private mutating func retire(_ id: String, serial: Int) {
        retired.insert(id)
        capture = nil
        current = nil
        endSerial = serial
    }
}
