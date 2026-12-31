import Foundation

struct ChatRow: Decodable, Equatable, Identifiable {
    enum Status: String, Decodable { case sent, streaming, stopped, failed }

    struct Attachment: Decodable, Equatable, Identifiable {
        let id: String
        let name: String
        let mime: String
        let size: Int
    }

    struct ToolStep: Decodable, Equatable {
        enum Status: String, Decodable { case running, done, failed }
        let name: String
        let status: Status
    }

    let id: String
    let seq: Int
    let version: Int
    let mine: Bool
    let name: String
    let text: String
    let status: Status
    let replyTo: String?
    let attachments: [Attachment]?
    let toolSteps: [ToolStep]?
    let canStop: Bool
    let canRegenerate: Bool
}

struct ChatTab: Decodable, Identifiable, Equatable {
    enum ID: String, Decodable { case chat, messages, apps, services, me }
    let id: ID
    let label: String
    let selected: Bool
    let unread: Int?

    var badge: String? {
        guard let unread, unread > 0 else { return nil }
        return unread > 99 ? "99+" : String(unread)
    }
}

struct ChatFrame: Decodable {
    enum Language: String, Decodable { case chinese = "zh-CN", english = "en" }
    enum RoomKind: String, Decodable { case main, topic, direct, group }

    struct Draft: Decodable {
        let text: String
        let pending: Bool
        let retry: Bool
        let replyTo: String?
    }

    let `protocol`: Int
    let pageId: String
    let revision: Int
    let base: Int?
    let rows: [ChatRow]
    let removed: [String]
    let title: String
    let roomKind: RoomKind?
    let tabs: [ChatTab]?
    let locale: Language
    let dark: Bool
    let garden: Bool
    let connection: String
    let target: String
    let earlier: Bool
    let draft: Draft
    let ack: Int
    let error: String?

    var personal: Bool { roomKind == .main || roomKind == .topic }

    var supported: Bool {
        let tabs = tabs ?? []
        return self.protocol == 1 && !pageId.isEmpty && revision >= 0 && ack >= 0 &&
            Set(tabs.map(\.id)).count == tabs.count && tabs.allSatisfy { !$0.label.isEmpty }
    }
}

enum ChatAction: String {
    case edit, send, retry, reply, clearReply, stop, regenerate, read, earlier, refresh, back, full
    case navigate, compose
}

enum ComposeTool: String, CaseIterable { case add, voice, call, destination }

struct ChatPage {
    enum Update { case ignored, resync, applied }

    private(set) var frame: ChatFrame
    private(set) var rows: [String: ChatRow] = [:]
    private(set) var ids: [String] = []
    private(set) var text: String
    private(set) var closing = false
    private var serial = 0
    private var editSerial = 0
    private var sendSerial = 0
    private var controlSerial = 0
    private var historySerial = 0
    private var readThrough = 0

    var sending: Bool { frame.draft.pending || sendSerial > frame.ack }
    var retrying: Bool { frame.draft.retry && editSerial <= frame.ack }
    var canSubmit: Bool {
        !closing && !sending && (retrying || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    var canLoadEarlier: Bool { frame.earlier && historySerial <= frame.ack }
    var controlling: Bool { controlSerial > frame.ack }

    func canCompose(_ tool: ComposeTool) -> Bool {
        guard !closing, !sending else { return false }
        switch tool {
        case .add: return true
        case .voice, .destination: return frame.personal
        case .call:
            return frame.personal && text.isEmpty && frame.draft.replyTo == nil && !retrying && !controlling &&
                !rows.values.contains { $0.status == .streaming || $0.canStop }
        }
    }

    init?(_ snapshot: ChatFrame) {
        guard snapshot.supported, snapshot.base == nil, snapshot.ack == 0 else { return nil }
        frame = snapshot
        text = snapshot.draft.text
        merge(snapshot)
    }

    mutating func update(_ next: ChatFrame) -> Update {
        guard next.pageId == frame.pageId, next.revision > frame.revision else { return .ignored }
        guard next.supported, next.ack >= frame.ack,
              next.base == nil || next.base == frame.revision else { return .resync }
        merge(next)
        frame = next
        // A successful handoff dismisses the page. An acknowledged refusal leaves the editor here.
        if closing && next.ack == serial { closing = false }
        if next.ack >= editSerial { text = next.draft.text }
        return .applied
    }

    private mutating func merge(_ next: ChatFrame) {
        if next.base == nil { rows.removeAll(keepingCapacity: true) }
        if next.base != nil && next.rows.isEmpty && next.removed.isEmpty { return }
        var reorder = next.base == nil || !next.removed.isEmpty
        for row in next.rows {
            if let old = rows[row.id], old.version > row.version { continue }
            if rows[row.id]?.seq != row.seq { reorder = true }
            rows[row.id] = row
        }
        for id in next.removed { rows.removeValue(forKey: id) }
        if reorder {
            ids = rows.values.sorted { ($0.seq, $0.id) < ($1.seq, $1.id) }.map(\.id)
        }
    }

    mutating func edit(_ value: String, composing: Bool) -> [String: Any]? {
        guard !composing, !closing, !sending, value != text else { return nil }
        text = value
        editSerial = serial + 1
        return action(.edit)
    }

    mutating func action(_ kind: ChatAction, id: String? = nil, seq: Int? = nil,
                         tab: ChatTab.ID? = nil, tool: ComposeTool? = nil) -> [String: Any]? {
        guard !closing else { return nil }
        let number = serial + 1
        var payload: [String: Any] = ["pageId": frame.pageId, "serial": number, "kind": kind.rawValue]
        switch kind {
        case .edit:
            payload["text"] = text
        case .send, .retry:
            guard canSubmit, retrying == (kind == .retry) else { return nil }
            sendSerial = number
            if kind == .send { payload["text"] = text }
        case .stop, .regenerate, .reply:
            guard let id, let row = rows[id] else { return nil }
            if kind == .reply {
                guard !sending, row.status != .streaming else { return nil }
                editSerial = number
            } else {
                guard !controlling, kind == .stop ? row.canStop : row.canRegenerate else { return nil }
                controlSerial = number
            }
            payload["id"] = id
        case .read:
            guard let seq, seq > readThrough else { return nil }
            readThrough = seq
            payload["seq"] = seq
        case .earlier:
            guard canLoadEarlier else { return nil }
            historySerial = number
        case .clearReply:
            guard !sending, frame.draft.replyTo != nil else { return nil }
            editSerial = number
        case .back, .full:
            closing = true
        case .navigate:
            guard let tab, frame.tabs?.contains(where: { $0.id == tab }) == true else { return nil }
            payload["tab"] = tab.rawValue
            closing = true
        case .compose:
            guard let tool, canCompose(tool) else { return nil }
            payload["tool"] = tool.rawValue
            closing = true
        case .refresh:
            break
        }
        serial = number
        return payload
    }
}
