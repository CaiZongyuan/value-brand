import Foundation

enum NativeChecklist: Decodable, Equatable {
    static let itemLimit = 100
    static let textLimit = 240

    static func committedDraft(_ text: String, caret: Int, composing: Bool) -> String? {
        guard !composing else { return nil }
        guard text.utf16.count > textLimit else { return text }
        // Retain the text after a mid-field paste and never split a composed character.
        let offset = min(text.utf16.count, max(0, caret))
        let range = NSRange(location: offset, length: text.utf16.count - offset)
        let end = Range(range, in: text)?.lowerBound ?? text.endIndex
        let suffix = range.length <= textLimit ? text[end...] : text[text.endIndex...]
        var remaining = textLimit - suffix.utf16.count
        let prefix = text.prefix { character in
            remaining -= character.utf16.count
            return remaining >= 0
        }
        return String(prefix) + suffix
    }

    struct Item: Decodable, Equatable, Identifiable {
        let id: String
        let text: String
        let checked: Bool
    }

    struct List: Decodable, Equatable {
        enum Failure: String, Decodable { case save, conflict }

        let revision: Int
        let title: String
        let items: [Item]
        var draft: String
        let saved: Bool
        let pending: Bool
        let error: Failure?

        var full: Bool { items.count >= NativeChecklist.itemLimit }
        var canSave: Bool { !saved && !pending && error == nil }
    }

    case loading, available, ready(List)

    private enum Keys: CodingKey { case state }
    private enum State: String, Decodable { case loading, available, ready }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        switch try fields.decode(State.self, forKey: .state) {
        case .loading: self = .loading
        case .available: self = .available
        case .ready:
            let list = try List(from: decoder)
            guard list.revision > 0, list.items.count <= Self.itemLimit,
                  list.draft.utf16.count <= Self.textLimit,
                  list.items.allSatisfy({ !$0.id.isEmpty && $0.text.utf16.count <= Self.textLimit }),
                  Set(list.items.map(\.id)).count == list.items.count else {
                throw DecodingError.dataCorruptedError(forKey: .state, in: fields, debugDescription: "Invalid checklist")
            }
            self = .ready(list)
        }
    }
}

enum NativeChecklistAction {
    case use, check(itemId: String, checked: Bool), remove(itemId: String)
    case draft(String), add(String), save, retry, reload

    func fields(for checklist: NativeChecklist) -> [String: Any]? {
        if case .use = self { return checklist == .available ? ["op": "use"] : nil }
        guard case .ready(let list) = checklist else { return nil }
        var fields: [String: Any] = ["revision": list.revision]
        switch self {
        case .check(let id, let checked):
            guard list.error == nil, list.items.contains(where: { $0.id == id && $0.checked != checked }) else { return nil }
            fields["op"] = "check"
            fields["itemId"] = id
            fields["checked"] = checked
        case .remove(let id):
            guard list.error == nil, list.items.contains(where: { $0.id == id }) else { return nil }
            fields["op"] = "remove"
            fields["itemId"] = id
        case .draft(let text):
            guard list.error == nil, !list.full, text != list.draft, text.utf16.count <= NativeChecklist.textLimit else { return nil }
            fields["op"] = "draft"
            fields["text"] = text
        case .add(let text):
            guard list.error == nil, !list.full, text == list.draft,
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            fields["op"] = "add"
            fields["text"] = text
        case .save where list.canSave: fields["op"] = "save"
        case .retry where list.error == .save: fields["op"] = "retry"
        case .reload where list.error != nil: fields["op"] = "reload"
        default: return nil
        }
        return fields
    }
}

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
    let narration: Narration?
    var checklist: NativeChecklist?

    var message: ChatRow {
        var copy = self
        copy.checklist = nil
        return copy
    }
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
    let light: NativeGarden.Phase?
    let home: NativeGarden?
    let voice: NativeVoice?
    let automatic: Bool?
    let connection: String
    let target: String
    let earlier: Bool
    var draft: Draft
    let ack: Int
    let error: String?

    var personal: Bool { roomKind == .main || roomKind == .topic }

    var gardenPhase: NativeGarden.Phase? {
        home?.phase ?? NativeGarden.Phase.resolve(garden: garden, light: light, dark: dark)
    }

    var supported: Bool {
        let tabs = tabs ?? []
        return self.protocol == 1 && !pageId.isEmpty && revision >= 0 && ack >= 0 &&
            (home == nil || roomKind == .main) &&
            Set(tabs.map(\.id)).count == tabs.count && tabs.allSatisfy { !$0.label.isEmpty }
    }
}

enum ChatAction: String {
    case edit, send, retry, reply, clearReply, stop, regenerate, read, earlier, refresh, back, full
    case navigate, compose, checklist, garden
}

enum ComposeTool: String, CaseIterable { case add, voice, call, destination }

struct ChatPage {
    enum Update { case ignored, resync, applied }

    private(set) var frame: ChatFrame
    private(set) var rows: [String: ChatRow] = [:]
    private(set) var ids: [String] = []
    private(set) var text: String
    private(set) var closing = false
    private(set) var voice = ChatVoice()
    private var serial = 0
    private var editSerial = 0
    private var sendSerial = 0
    private var controlSerial = 0
    private var historySerial = 0
    private var promptSerial = 0
    private var readThrough = 0
    private var checklistDrafts: [String: (version: Int, serial: Int, text: String)] = [:]
    private var checklistRequests: [String: Int] = [:]

    var sending: Bool { frame.draft.pending || sendSerial > frame.ack }
    var retrying: Bool { frame.draft.retry && editSerial <= frame.ack }
    var canSubmit: Bool {
        !closing && !sending && !voice.busy && (retrying || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    var canLoadEarlier: Bool { frame.home == nil && frame.earlier && historySerial <= frame.ack }
    var canPrompt: Bool {
        frame.home != nil && !closing && !sending && !voice.busy && !retrying && text.isEmpty && promptSerial <= frame.ack
    }
    var controlling: Bool { controlSerial > frame.ack }
    var automatic: Bool? { frame.personal ? frame.automatic : nil }
    var canDictate: Bool { canCompose(.voice) && !retrying && promptSerial <= frame.ack }
    var canSendDictation: Bool {
        text.isEmpty && frame.draft.replyTo == nil && !sending && !retrying && editSerial <= frame.ack
    }

    func narration(for id: String) -> Narration? {
        guard frame.personal, let row = rows[id], !row.mine, row.status == .sent, !row.text.isEmpty else { return nil }
        return row.narration
    }

    func checklist(for id: String) -> NativeChecklist? {
        guard frame.personal, let row = rows[id], !row.mine, row.status == .sent else { return nil }
        guard case .ready(var list) = row.checklist, let edit = checklistDrafts[id] else { return row.checklist }
        list.draft = edit.text
        return .ready(list)
    }

    func acknowledgedChecklists(through ack: Int) -> [String] {
        checklistDrafts.compactMap { id, edit in edit.serial <= ack ? id : nil }
    }

    func canCompose(_ tool: ComposeTool) -> Bool {
        guard !closing, !sending, !voice.busy else { return false }
        switch tool {
        case .add: return true
        case .voice, .destination: return frame.personal
        case .call:
            return frame.personal && canSendDictation && promptSerial <= frame.ack && !controlling &&
                !rows.values.contains { $0.status == .streaming || $0.canStop }
        }
    }

    init?(_ snapshot: ChatFrame) {
        guard snapshot.supported, snapshot.base == nil, snapshot.ack == 0 else { return nil }
        frame = snapshot
        text = snapshot.draft.text
        voice.update(snapshot, initial: true)
        merge(snapshot)
    }

    mutating func update(_ next: ChatFrame) -> Update {
        guard next.pageId == frame.pageId, next.revision > frame.revision else { return .ignored }
        guard next.supported, next.ack >= frame.ack,
              next.base == nil || next.base == frame.revision else { return .resync }
        merge(next)
        var accepted = next
        // A delayed capture may share a page with a newer one. Still consume the frame revision and message patch.
        let acceptDraft = voice.update(next)
        if !acceptDraft { accepted.draft = frame.draft }
        frame = accepted
        checklistDrafts = checklistDrafts.filter { id, edit in
            guard edit.serial > next.ack, rows[id]?.version == edit.version,
                  case .ready = checklist(for: id) else { return false }
            return true
        }
        checklistRequests = checklistRequests.filter { $0.value > next.ack && checklist(for: $0.key) != nil }
        // A successful handoff dismisses the page. An acknowledged refusal leaves the editor here.
        if closing && next.ack == serial { closing = false }
        if acceptDraft && next.ack >= editSerial { text = frame.draft.text }
        return .applied
    }

    private mutating func merge(_ next: ChatFrame) {
        if next.home != nil {
            rows.removeAll()
            ids.removeAll()
            return
        }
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
        guard !composing, !closing, !sending, !voice.busy, value != text else { return nil }
        text = value
        editSerial = serial + 1
        return action(.edit)
    }

    mutating func action(_ kind: ChatAction, id: String? = nil, seq: Int? = nil,
                         tab: ChatTab.ID? = nil, tool: ComposeTool? = nil,
                         operation: NativeChecklistAction? = nil, garden: GardenAction? = nil) -> [String: Any]? {
        guard !closing, !voice.busy else { return nil }
        let number = serial + 1
        var payload: [String: Any] = ["pageId": frame.pageId, "serial": number, "kind": kind.rawValue]
        switch kind {
        case .garden:
            guard let home = frame.home, let garden, let fields = garden.fields(for: home) else { return nil }
            if case .prompt = garden {
                guard canPrompt else { return nil }
                promptSerial = number
            }
            closing = garden.opensPage
            payload.merge(fields) { _, value in value }
        case .checklist:
            guard let id, let operation, let list = checklist(for: id), let row = rows[id],
                  let fields = operation.fields(for: list) else { return nil }
            switch operation {
            case .draft(let text): checklistDrafts[id] = (row.version, number, text)
            case .add: checklistDrafts[id] = (row.version, number, "")
            case .use, .save, .retry, .reload:
                guard checklistRequests[id] == nil else { return nil }
                checklistRequests[id] = number
            case .check, .remove: break
            }
            payload["id"] = id
            payload.merge(fields) { _, value in value }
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
            guard frame.home == nil, let seq, seq > readThrough else { return nil }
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
            if tool == .call { voice.requestingCall(serial: number) }
            else { closing = true }
        case .refresh:
            break
        }
        serial = number
        return payload
    }

    mutating func voiceAction(_ action: NativeVoiceAction) -> [String: Any]? {
        guard !closing, frame.personal else { return nil }
        let number = serial + 1
        var fields: [String: Any]?
        switch action {
        case .start(let selection):
            guard canDictate else { return nil }
            fields = voice.start(selection: selection, text: text, canSend: canSendDictation, serial: number)
        case .dictate(let id, let choice):
            fields = voice.finish(id: id, choice: choice, canSend: canSendDictation, serial: number)
        case .call(let id, let operation):
            fields = voice.call(id: id, operation: operation, serial: number)
        case .automatic(let enabled):
            guard !voice.busy, let automatic, enabled != automatic else { return nil }
            fields = ["kind": "automatic", "enabled": enabled]
        case .narrate(let id, let operation):
            guard !voice.busy, narration(for: id)?.allows(operation) == true else { return nil }
            fields = ["kind": "narrate", "id": id, "op": operation.rawValue]
        }
        guard var payload = fields else { return nil }
        serial = number
        payload["pageId"] = frame.pageId
        payload["serial"] = serial
        return payload
    }

    mutating func interruptVoice() -> [String: Any]? {
        guard let action = voice.interruption() else { return nil }
        return voiceAction(action)
    }
}
