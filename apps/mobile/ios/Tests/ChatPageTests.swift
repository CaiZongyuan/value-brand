import Foundation

@main
enum ChatPageTests {
    static func main() throws {
        let fixture = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let samples = try JSONSerialization.jsonObject(with: fixture) as! [[String: Any]]
        func frame(_ index: Int, _ fields: [String: Any] = [:]) -> ChatFrame {
            let value = samples[index].merging(fields) { _, new in new }
            let data = try! JSONSerialization.data(withJSONObject: value)
            return try! JSONDecoder().decode(ChatFrame.self, from: data)
        }

        let snapshot = frame(0)
        let patch = frame(1)
        precondition(snapshot.gardenPhase == .morning && frame(0, ["dark": true]).gardenPhase == .night)
        precondition(frame(0, ["garden": false, "dark": true]).gardenPhase == nil)
        var themed = ChatPage(snapshot)!
        let lights: [NativeGarden.Phase] = [.morning, .golden, .dusk, .night]
        for (index, light) in lights.enumerated() {
            let change = frame(1, ["revision": index + 2, "base": index + 1, "rows": [], "ack": 0,
                                   "light": light.rawValue, "dark": light == .night, "draft": samples[0]["draft"]!])
            precondition(themed.update(change) == .applied && themed.frame.gardenPhase == light)
            precondition(themed.frame.home == nil && themed.ids == ["q", "a"] && themed.text == snapshot.draft.text)
        }
        precondition(lights.map { $0.palette.accent } == [0x245953, 0x675021, 0x704260, 0xc7c8ff])
        precondition(Set(lights.map { $0.palette.paper }).count == lights.count)
        precondition(Set(lights.map { $0.palette.sky }).count == lights.count)
        precondition(snapshot.rows.allSatisfy { $0.checklist == nil })
        try testChecklists(samples, frame: frame)
        try testGarden(frame: frame)
        try testVoice(samples, frame: frame)
        precondition(ChatPage(patch) == nil)
        precondition(ChatPage(frame(0, ["protocol": 2])) == nil)
        var page = ChatPage(snapshot)!
        precondition(page.ids == ["q", "a"] && page.text == "周六下午")
        precondition(page.edit("周六下午san", composing: true) == nil)
        let edit = page.edit("周六下午三点", composing: false)!
        precondition(edit["serial"] as? Int == 1 && edit["kind"] as? String == "edit")
        precondition(edit["text"] as? String == patch.draft.text && edit["pageId"] as? String == "main-a")
        precondition(page.edit("周六下午四点", composing: false)?["serial"] as? Int == 2)
        precondition(page.update(patch) == .applied)
        precondition(page.rows["a"]?.text == "好，查到了。" && page.text == "周六下午四点")
        precondition(page.update(snapshot) == .ignored && page.update(patch) == .ignored)
        precondition(page.update(frame(1, ["base": 3, "revision": 4])) == .resync)
        precondition(page.frame.revision == 2 && page.ids == ["q", "a"])

        var late = (samples[1]["rows"] as! [[String: Any]])[0]
        late["version"] = 2
        late["text"] = "旧正文"
        let staleMessage = frame(1, ["base": 2, "revision": 3, "rows": [late], "removed": ["q"]])
        precondition(page.update(staleMessage) == .applied && page.ids == ["a"])
        precondition(page.rows["a"]?.version == 3 && page.rows["a"]?.text == "好，查到了。")
        precondition(page.action(.reply, id: "q") == nil && page.action(.stop, id: "a") == nil)
        precondition(page.action(.regenerate, id: "a")?["serial"] as? Int == 3)
        precondition(page.action(.regenerate, id: "a") == nil)
        let rows = samples[0]["rows"] as! [[String: Any]]
        let replacement = frame(0, ["revision": 6, "rows": [rows[0]], "ack": 3, "earlier": true])
        precondition(page.update(replacement) == .applied && page.ids == ["q"])
        precondition(page.text == snapshot.draft.text && !page.controlling)
        precondition(page.action(.earlier) != nil && page.action(.earlier) == nil)
        precondition(page.action(.read, seq: 1)?["seq"] as? Int == 1 && page.action(.read, seq: 1) == nil)
        precondition(page.action(.reply, id: "q")?["id"] as? String == "q")
        precondition(page.action(.send)?["text"] as? String == page.text)
        precondition(page.action(.send) == nil && page.edit("晚到的输入", composing: false) == nil)
        precondition(page.action(.back)?["kind"] as? String == "back")
        precondition(page.action(.refresh) == nil)

        let retry = frame(0, ["pageId": "main-b", "locale": "en", "dark": true,
                              "draft": ["text": "hello", "retry": true, "pending": false, "replyTo": "q"]])
        var reopened = ChatPage(retry)!
        precondition(reopened.update(patch) == .ignored && reopened.text == "hello")
        let request = reopened.action(.retry)!
        precondition(request["kind"] as? String == "retry" && request["serial"] as? Int == 1)
        precondition(request["pageId"] as? String == "main-b" && request["text"] == nil)
        precondition(reopened.action(.retry) == nil && reopened.action(.send) == nil)
        let pending = frame(0, ["pageId": "main-b", "revision": 2, "ack": 1,
                                "draft": ["text": "hello", "retry": false, "pending": true]])
        precondition(reopened.update(pending) == .applied && reopened.sending)
        let delivered = frame(0, ["pageId": "main-b", "revision": 3, "ack": 1,
                                  "draft": ["text": "", "retry": false, "pending": false]])
        precondition(reopened.update(delivered) == .applied && !reopened.sending && reopened.text.isEmpty)
        precondition(reopened.edit("hello", composing: false) != nil && !reopened.retrying)
        precondition(reopened.action(.send)?["serial"] as? Int == 3)
        var changed = ChatPage(retry)!
        precondition(changed.action(.clearReply) != nil && !changed.retrying)
        precondition(changed.edit("hello again", composing: false) != nil && !changed.retrying)
        precondition(changed.action(.stop, id: "a")?["id"] as? String == "a")
        precondition(changed.action(.full)?["kind"] as? String == "full" && changed.closing)
        var rich = rows[1]
        rich["attachments"] = [["id": "file", "name": "活动.pdf", "mime": "application/pdf", "size": 512]]
        rich["toolSteps"] = [["name": "查询日程", "status": "done"], ["name": "整理", "status": "running"]]
        var detail = ChatPage(frame(0, ["rows": [rows[0], rich]]))!
        precondition(detail.rows["a"]?.attachments?.first?.name == "活动.pdf")
        precondition(detail.rows["a"]?.toolSteps?.map(\.status) == [.done, .running])
        let full = detail.action(.full)!
        precondition(full["kind"] as? String == "full" && full.count == 3)
        let tabs: [[String: Any]] = [
            ["id": "chat", "label": "助手", "selected": false],
            ["id": "messages", "label": "消息", "selected": true, "unread": 124],
            ["id": "apps", "label": "应用", "selected": false],
            ["id": "me", "label": "我的", "selected": false]
        ]
        var member = rows[0]
        member["name"] = "群成员"
        member["mine"] = false
        let group = frame(0, ["roomKind": "group", "tabs": tabs, "rows": [member]])
        precondition(group.roomKind == .group && group.tabs?.map(\.id) == [.chat, .messages, .apps, .me])
        precondition(group.tabs?[1].selected == true && group.tabs?[1].badge == "99+")
        precondition(group.tabs?.first?.badge == nil && group.tabs?.first?.label == "助手")
        var conversation = ChatPage(group)!
        precondition(conversation.rows["q"]?.name == "群成员")
        precondition(conversation.action(.stop, id: "q") == nil && conversation.action(.regenerate, id: "q") == nil)
        precondition(conversation.action(.navigate, tab: .services) == nil)
        precondition(conversation.edit("新草稿", composing: false)?["serial"] as? Int == 1)
        let navigate = conversation.action(.navigate, tab: .apps)!
        precondition(navigate["kind"] as? String == "navigate" && navigate["tab"] as? String == "apps")
        precondition(navigate["serial"] as? Int == 2 && conversation.action(.back) == nil)
        for kind in ["main", "topic", "direct", "group"] {
            var room = ChatPage(frame(0, ["roomKind": kind]))!
            precondition(room.frame.roomKind?.rawValue == kind && room.action(.navigate, tab: .me) == nil)
            precondition(room.action(.back)?["kind"] as? String == "back")
        }
        precondition(ChatPage(frame(0, ["tabs": tabs + [tabs[0]]])) == nil)

        let emptyDraft: [String: Any] = ["text": "", "pending": false, "retry": false]
        for kind in ["main", "topic", "direct", "group"] {
            let room = frame(0, ["roomKind": kind, "rows": [rows[0]], "draft": emptyDraft])
            for tool in ComposeTool.allCases {
                var editor = ChatPage(room)!
                let action = editor.action(.compose, tool: tool)
                if tool == .add || kind == "main" || kind == "topic" {
                    precondition(action?["kind"] as? String == "compose" && action?["tool"] as? String == tool.rawValue)
                    precondition(action?["pageId"] as? String == room.pageId && action?["serial"] as? Int == 1)
                    precondition(action?.count == 4 && editor.closing == (tool != .call) && editor.action(.send) == nil)
                } else {
                    precondition(action == nil && !editor.closing)
                }
            }
        }
        var editing = ChatPage(frame(0, ["roomKind": "main", "rows": [rows[0]], "draft": emptyDraft]))!
        precondition(editing.edit("wan", composing: true) == nil)
        precondition(editing.edit("晚安", composing: false)?["serial"] as? Int == 1)
        precondition(!editing.canCompose(.call) && editing.canSubmit)
        precondition(editing.action(.compose, tool: .call) == nil)
        precondition(editing.action(.compose, tool: .voice)?["serial"] as? Int == 2)
        precondition(editing.update(frame(1, ["ack": 2])) == .applied)
        precondition(!editing.closing && editing.canSubmit)
        let streaming = ChatPage(frame(0, ["roomKind": "main", "draft": emptyDraft]))!
        precondition(!streaming.canCompose(.call))
        var replyDraft = emptyDraft
        replyDraft["replyTo"] = "q"
        let quoting = ChatPage(frame(0, ["roomKind": "topic", "rows": [rows[0]], "draft": replyDraft]))!
        precondition(!quoting.canCompose(.call) && quoting.canCompose(.add))
        var busyDraft = emptyDraft
        busyDraft["pending"] = true
        let busy = ChatPage(frame(0, ["roomKind": "main", "rows": [rows[0]], "draft": busyDraft]))!
        precondition(!ComposeTool.allCases.contains(where: busy.canCompose))

        let source = "**标题**\r\n\r\n```swift\r\nlet x = `a`\r\n```\r\n\r\n正文"
        let blocks = ChatMarkdown.blocks(source)
        precondition(blocks.map(\.code) == [false, true, false])
        precondition(blocks.map(\.text) == ["**标题**", "let x = `a`", "正文"])
        precondition(ChatMarkdown.blocks("~~~\n  **literal**").first?.text == "  **literal**")
        precondition(ChatMarkdown.blocks("````\n```\n````").first?.text == "```")
        #if canImport(Darwin)
        if #available(macOS 12, *) {
            let styled = ChatMarkdown.inline("**bold** *italic* `code` [label](https://example.test)")
            precondition(String(styled.characters) == "bold italic code label")
            precondition(styled.runs.allSatisfy { $0.link == nil })
            precondition(styled.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
            precondition(styled.runs.contains { $0.inlinePresentationIntent?.contains(.emphasized) == true })
            precondition(styled.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        }
        #endif
        print("ChatPage fixtures passed")
    }

    private static func testVoice(_ samples: [[String: Any]], frame: (Int, [String: Any]) -> ChatFrame) throws {
        let fixtures = URL(fileURLWithPath: CommandLine.arguments[1]).deletingLastPathComponent()
        let data = try Data(contentsOf: fixtures.appendingPathComponent("native-voice.json"))
        let voices = try JSONSerialization.jsonObject(with: data) as! [[String: Any]]
        let garden = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtures.appendingPathComponent("native-garden.json")))
        var answer = (samples[1]["rows"] as! [[String: Any]])[0]
        answer["narration"] = "idle"
        let empty: [String: Any] = ["text": "", "pending": false, "retry": false]
        let base: [String: Any] = ["roomKind": "main", "rows": [answer], "automatic": false, "draft": empty]
        func snapshot(_ fields: [String: Any] = [:]) -> ChatFrame {
            frame(0, base.merging(fields) { _, new in new })
        }
        let caret = NSRange(location: 0, length: 0)
        for kind in ["group", "direct", NSNull()] as [Any] {
            var room = ChatPage(snapshot(["roomKind": kind, "voice": voices[1]]))!
            precondition(room.voice.current == nil && room.automatic == nil && room.narration(for: "a") == nil)
            precondition(room.voiceAction(.start(caret)) == nil && room.voiceAction(.automatic(true)) == nil)
            precondition(room.voiceAction(.narrate("a", .start)) == nil && room.voiceAction(.call("call-1", .end)) == nil)
        }
        precondition(DictationEnd.choice(translation: CGSize(width: 55, height: -47), canSend: true) == .send)
        precondition(DictationEnd.choice(translation: CGSize(width: 56, height: 0), canSend: true) == .edit)
        precondition(DictationEnd.choice(translation: CGSize(width: 56, height: -48), canSend: true) == .cancel)
        precondition(DictationEnd.choice(translation: .zero, canSend: false) == .edit)
        var page = ChatPage(snapshot(["home": garden]))!
        let first = page.voiceAction(.start(caret))!
        let firstID = first["id"] as! String
        precondition(first["kind"] as? String == "dictate" && first["op"] as? String == "start" && first.count == 7)
        precondition(first["serial"] as? Int == 1 && first["pageId"] as? String == "main-a" && UUID(uuidString: firstID) != nil)
        precondition(page.voiceAction(.start(caret)) == nil && page.action(.garden, garden: .resume) == nil)
        precondition(page.voiceAction(.dictate("wrong", .send)) == nil && page.edit("误输入", composing: false) == nil)
        let release = page.voiceAction(.dictate(firstID, .send))!
        precondition(release["op"] as? String == "send" && release["id"] as? String == firstID && release["serial"] as? Int == 2)
        precondition(release.count == 5 && page.voiceAction(.dictate(firstID, .send)) == nil)
        var listening = voices[0]
        listening["id"] = firstID
        precondition(page.update(snapshot(["home": garden, "revision": 2, "voice": listening, "ack": 1])) == .applied)
        precondition(page.voice.current?.preview == "周末去看展" && page.voice.capture?.released == true)
        precondition(page.voice.current?.level == 0.26 && page.text.isEmpty)
        precondition(page.update(snapshot(["revision": 3, "ack": 2])) == .applied && !page.voice.busy)
        let secondID = page.voiceAction(.start(caret))!["id"] as! String
        precondition(firstID != secondID && page.voiceAction(.dictate(firstID, .edit)) == nil)
        let cancelled = page.interruptVoice()!
        precondition(cancelled["id"] as? String == secondID && cancelled["op"] as? String == "cancel" && page.interruptVoice() == nil)
        listening["id"] = secondID
        precondition(page.update(snapshot(["revision": 4, "ack": 3, "voice": listening])) == .applied && page.voice.current == nil)
        precondition(page.update(snapshot(["revision": 5, "ack": 4])) == .applied && page.canDictate)
        precondition(page.update(snapshot(["revision": 6, "pageId": "stale", "voice": voices[1]])) == .ignored)
        precondition(page.voice.current == nil && page.voiceAction(.dictate(secondID, .send)) == nil)
        let thirdID = page.voiceAction(.start(caret))!["id"] as! String
        var current = listening
        current["id"] = thirdID
        precondition(page.update(snapshot(["revision": 6, "ack": 5, "voice": current])) == .applied)
        var wrongDraft = empty
        wrongDraft["text"] = "上一次识别"
        precondition(page.update(snapshot(["revision": 7, "ack": 5, "voice": listening, "draft": wrongDraft])) == .applied)
        precondition(page.voice.current?.id == thirdID && page.voice.capture?.id == thirdID && page.text.isEmpty)
        precondition(page.voiceAction(.dictate(thirdID, .edit))?["op"] as? String == "edit")
        precondition(page.update(snapshot(["revision": 8, "ack": 6])) == .applied && !page.voice.busy)

        var draft = empty
        draft["text"] = "前🌸后"
        var editing = ChatPage(snapshot(["roomKind": "topic", "draft": draft]))!
        precondition(editing.voiceAction(.start(NSRange(location: 1, length: 1))) == nil)
        precondition(editing.voiceAction(.start(NSRange(location: NSNotFound, length: 2))) == nil)
        let selected = editing.voiceAction(.start(NSRange(location: 1, length: 2)))!
        precondition(selected["start"] as? Int == 1 && selected["end"] as? Int == 3 && selected["serial"] as? Int == 1)
        let edit = editing.voiceAction(.dictate(selected["id"] as! String, .send))!
        precondition(edit["op"] as? String == "edit" && editing.text == "前🌸后")
        var quote = empty
        quote["replyTo"] = "a"
        var quoting = ChatPage(snapshot(["draft": quote]))!
        let id = quoting.voiceAction(.start(caret))!["id"] as! String
        precondition(quoting.voiceAction(.dictate(id, .send))?["op"] as? String == "edit")
        for flag in ["pending", "retry"] {
            var blocked = empty
            blocked[flag] = true
            var pending = ChatPage(snapshot(["draft": blocked]))!
            precondition(pending.voiceAction(.start(caret)) == nil && pending.action(.compose, tool: .call) == nil)
        }

        var call = ChatPage(snapshot(["home": garden]))!
        let request = call.action(.compose, tool: .call)!
        precondition(request["tool"] as? String == "call" && !call.closing && call.voice.busy)
        precondition(call.action(.compose, tool: .call) == nil && call.voiceAction(.start(caret)) == nil)
        precondition(call.update(snapshot(["revision": 2, "home": garden, "voice": voices[1], "ack": 1])) == .applied)
        precondition(call.voice.current?.mode == .live && call.voice.current?.pet == .dew && call.frame.home != nil)
        precondition(call.voice.current?.speaking == true && call.voice.current?.reply == "周六上午有一场花展。")
        precondition(call.voiceAction(.call("stale", .end)) == nil && call.voiceAction(.call("call-1", .unmute)) == nil)
        let mute = call.voiceAction(.call("call-1", .mute))!
        precondition(mute["op"] as? String == "mute" && mute["id"] as? String == "call-1" && mute["kind"] as? String == "call")
        var muted = voices[1]
        muted["phase"] = "muted"
        precondition(call.update(snapshot(["revision": 3, "home": garden, "voice": muted, "ack": 2])) == .applied)
        precondition(call.voiceAction(.call("call-1", .mute)) == nil)
        precondition(call.voiceAction(.call("call-1", .unmute))?["op"] as? String == "unmute")
        precondition(call.voiceAction(.call("call-1", .stop))?["op"] as? String == "stop")
        precondition(call.interruptVoice()?["op"] as? String == "end" && call.interruptVoice() == nil)
        precondition(call.update(snapshot(["revision": 4, "home": garden, "voice": voices[1], "ack": 4])) == .applied)
        precondition(call.voice.current == nil && call.voiceAction(.call("call-1", .mute)) == nil)
        precondition(call.update(snapshot(["revision": 5, "home": garden, "ack": 5])) == .applied && call.canPrompt)
        precondition(call.action(.compose, tool: .call) != nil && call.interruptVoice() == nil && call.voice.interruptedCall)
        precondition(call.update(snapshot(["revision": 6, "ack": 6])) == .applied && !call.voice.busy)
        var denied = ChatPage(snapshot())!
        precondition(denied.action(.compose, tool: .call) != nil)
        precondition(denied.update(snapshot(["revision": 2, "ack": 1])) == .applied && denied.canDictate)
        precondition(denied.voiceAction(.start(caret)) != nil)
        precondition(denied.update(snapshot(["revision": 3, "ack": 2])) == .applied && !denied.voice.busy)
        precondition(denied.edit("改为打字", composing: false) != nil && denied.canSubmit)

        var reading = ChatPage(snapshot())!
        precondition(reading.voiceAction(.automatic(false)) == nil)
        let automatic = reading.voiceAction(.automatic(true))!
        precondition(automatic["kind"] as? String == "automatic" && automatic["enabled"] as? Bool == true && automatic.count == 4)
        precondition(reading.voiceAction(.narrate("other", .start)) == nil && reading.voiceAction(.narrate("a", .stop)) == nil)
        let start = reading.voiceAction(.narrate("a", .start))!
        precondition(start["op"] as? String == "start" && start["id"] as? String == "a" && start["kind"] as? String == "narrate")
        answer["narration"] = "playing"
        precondition(reading.update(snapshot(["rows": [answer], "revision": 2, "base": 1, "ack": 2])) == .applied)
        precondition(reading.voiceAction(.narrate("a", .pause))?["op"] as? String == "pause")
        answer["narration"] = "paused"
        precondition(reading.update(snapshot(["rows": [answer], "revision": 3, "base": 2, "ack": 3])) == .applied)
        precondition(reading.voiceAction(.narrate("a", .resume))?["op"] as? String == "resume")
        precondition(reading.voiceAction(.narrate("a", .stop))?["op"] as? String == "stop")
        var legacy = ChatPage(frame(1, ["base": NSNull(), "ack": 0, "roomKind": "main"]))!
        precondition(legacy.automatic == nil && legacy.voiceAction(.automatic(true)) == nil)
        precondition(legacy.narration(for: "a") == nil && legacy.voiceAction(.narrate("a", .start)) == nil)
    }

    private static func testGarden(frame: (Int, [String: Any]) -> ChatFrame) throws {
        let fixtures = URL(fileURLWithPath: CommandLine.arguments[1]).deletingLastPathComponent()
        let data = try Data(contentsOf: fixtures.appendingPathComponent("native-garden.json"))
        let home = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        let draft: [String: Any] = ["text": "", "pending": false, "retry": false]
        let start: [String: Any] = ["roomKind": "main", "home": home, "draft": draft, "earlier": true]
        let first = frame(0, start)
        for room in ["group", "topic", "direct", NSNull()] as [Any] {
            precondition(ChatPage(frame(0, ["roomKind": room, "home": home])) == nil)
        }
        var page = ChatPage(first)!
        let garden = first.home!
        precondition(frame(0, ["home": home, "roomKind": "main", "light": "dusk"]).gardenPhase == garden.phase)
        precondition(garden.phase == .morning && garden.mode == .auto && garden.weather == .mist)
        precondition(garden.sky == .cirrus && garden.landscapes == [.alpine, .lake])
        precondition(garden.left == .cosmos && garden.right == .hydrangea && garden.pet == .bonbon)
        precondition(garden.petName == "绒糖" && garden.greeting == "早上好，安然" && garden.prompts.count == 3)
        precondition(page.ids.isEmpty && page.rows.isEmpty && !page.canLoadEarlier)
        precondition(page.action(.read, seq: 2) == nil && page.action(.earlier) == nil)
        precondition(page.action(.reply, id: "q") == nil && page.action(.stop, id: "a") == nil)
        precondition(page.action(.garden, garden: .prompt(-1)) == nil)
        precondition(page.action(.garden, garden: .prompt(garden.prompts.count)) == nil)
        let prompt = page.action(.garden, garden: .prompt(1))!
        precondition(prompt["kind"] as? String == "garden" && prompt["op"] as? String == "prompt")
        precondition(prompt["serial"] as? Int == 1 && prompt["pageId"] as? String == first.pageId)
        precondition(prompt["index"] as? Int == 1 && prompt.count == 5 && page.text.isEmpty)
        precondition(!page.canPrompt && page.action(.garden, garden: .prompt(0)) == nil)
        var filled = draft
        filled["text"] = garden.prompts[1].text
        let ack = frame(1, ["roomKind": "main", "home": home, "draft": filled, "rows": []])
        precondition(page.update(ack) == .applied && page.text == garden.prompts[1].text && !page.canPrompt)
        var typing = ChatPage(first)!
        precondition(typing.action(.garden, garden: .prompt(1)) != nil)
        precondition(typing.edit("jing", composing: true) == nil)
        precondition(typing.edit("京都", composing: false)?["serial"] as? Int == 2)
        precondition(typing.update(ack) == .applied && typing.text == "京都")
        precondition(page.edit("京都漫游，带上家人", composing: false)?["serial"] as? Int == 2)
        precondition(page.action(.garden, garden: .prompt(2)) == nil)
        let resume = page.action(.garden, garden: .resume)!
        precondition(resume["op"] as? String == "continue" && resume["serial"] as? Int == 3 && page.closing)
        precondition(page.action(.garden, garden: .wake) == nil)
        precondition(page.update(frame(0, ["revision": 3, "base": 2, "roomKind": "main", "ack": 1])) == .applied)
        precondition(page.text == "京都漫游，带上家人" && page.ids == ["q", "a"] && page.closing)
        precondition(page.update(frame(0, ["revision": 4, "roomKind": "main", "ack": 3, "draft": filled])) == .applied)
        precondition(!page.closing && page.action(.garden, garden: .pet) == nil)
        precondition(page.action(.read, seq: 2)?["serial"] as? Int == 4)
        precondition(page.update(first) == .ignored && page.frame.home == nil)
        let back = frame(1, ["revision": 5, "base": 4, "ack": 4, "roomKind": "main", "home": home, "rows": []])
        precondition(page.update(back) == .applied && page.ids.isEmpty && page.action(.read, seq: 3) == nil)
        let newPage = frame(0, ["pageId": "new-main", "roomKind": "main"])
        var replacement = ChatPage(newPage)!
        precondition(replacement.update(back) == .ignored && replacement.frame.home == nil)
        precondition(page.update(newPage) == .ignored && page.frame.home == garden)

        let operations: [(GardenAction, String)] = [(.style, "style"), (.profile, "profile"), (.follow, "follow"),
                                                  (.topics, "topics"), (.newTopic, "newTopic"), (.pet, "pet"), (.wake, "wake")]
        for (action, op) in operations {
            var current = ChatPage(first)!
            let result = current.action(.garden, garden: action)!
            precondition(result["op"] as? String == op && result.count == 4 && current.closing == action.opensPage)
        }
        for mode in NativeGarden.Mode.allCases {
            let light = page.action(.garden, garden: .light(mode))!
            precondition(light["op"] as? String == "light" && light["mode"] as? String == mode.rawValue && light.count == 5)
        }
        var still = home
        still["moving"] = false
        still["pet"] = nil
        still["resume"] = nil
        var idle = ChatPage(frame(0, ["roomKind": "main", "home": still]))!
        precondition(idle.action(.garden, garden: .wake)?["op"] as? String == "wake")
        precondition(idle.action(.garden, garden: .pet) == nil && idle.action(.garden, garden: .resume) == nil)
        let originalDraft = idle.text
        precondition(idle.action(.send)?["text"] as? String == originalDraft && idle.sending)
        let sent = frame(0, ["roomKind": "main", "revision": 2, "base": 1, "ack": 2, "draft": draft])
        precondition(idle.update(sent) == .applied && !idle.sending && idle.text.isEmpty && idle.ids == ["q", "a"])
        still["reduced"] = true
        var reduced = ChatPage(frame(0, ["roomKind": "main", "home": still]))!
        precondition(reduced.action(.garden, garden: .light(.cycle)) == nil && reduced.action(.garden, garden: .wake) == nil)
        precondition(reduced.action(.garden, garden: .light(.night))?["mode"] as? String == "night")

        var clock = GardenClock()
        clock.setRunning(true, at: 10)
        precondition(clock.shouldWake(at: 29.9) && !clock.shouldWake(at: 29.95))
        clock.setRunning(false, at: 30)
        precondition(clock.elapsed(at: 90) == 20 && clock.shouldWake(at: 30.1))
        clock.setRunning(true, at: 90)
        precondition(clock.elapsed(at: 91) == 21)
        let valid = "assets/flax--_abcdef123.webp"
        precondition(NativeGarden.assetPath("flax", in: ["flax": valid]) == valid)
        precondition(NativeGarden.assetPath(valid, in: ["flax": valid]) == nil)
        for path in ["https://host/flower.webp", "/assets/f.webp", "assets/../f.webp", "assets/%2f.webp",
                     "assets/f.webp\n", "assets/f.webp?x", "assets/dir\\f.webp", "assets/f.png", "assets/f.webp.js"] {
            precondition(NativeGarden.assetPath("flax", in: ["flax": path]) == nil)
        }
    }

    private static func testChecklists(_ samples: [[String: Any]], frame: (Int, [String: Any]) -> ChatFrame) throws {
        let source = (samples[2]["rows"] as! [[String: Any]])[1]
        let ready = source["checklist"] as! [String: Any]
        func row(_ fields: [String: Any]) -> [String: Any] {
            var copy = source
            copy["checklist"] = ready.merging(fields) { _, value in value }
            return copy
        }
        func list(_ page: ChatPage, _ id: String = "pack") -> NativeChecklist.List {
            guard case .ready(let value) = page.checklist(for: id) else { fatalError("Expected checklist") }
            return value
        }

        let snapshot = frame(2, [:])
        let patch = frame(3, [:])
        var page = ChatPage(snapshot)!
        let original = page.rows["pack"]!.message
        precondition(list(page).title == "京都行李" && list(page).draft == "充电器")
        precondition(list(page).items.map(\.id) == ["pass", "rain"] && list(page).revision == 1)
        precondition(page.action(.checklist, id: "ask", operation: .use) == nil)
        precondition(page.action(.checklist, id: "pack", operation: .use) == nil)
        precondition(page.action(.checklist, id: "pack", operation: .check(itemId: "pass", checked: false)) == nil)
        precondition(page.action(.checklist, id: "pack", operation: .remove(itemId: "other")) == nil)
        let check = page.action(.checklist, id: "pack", operation: .check(itemId: "pass", checked: true))!
        precondition(check["kind"] as? String == "checklist" && check["op"] as? String == "check")
        precondition(check["id"] as? String == "pack" && check["pageId"] as? String == "kyoto")
        precondition(check["serial"] as? Int == 1 && check["revision"] as? Int == 1)
        precondition(check["itemId"] as? String == "pass" && check["checked"] as? Bool == true && check.count == 8)
        precondition(page.update(patch) == .applied && page.rows["pack"]?.message == original)
        precondition(list(page).revision == 2 && list(page).items.map(\.checked) == [true, false])
        precondition(page.update(snapshot) == .ignored && list(page).items[0].checked)
        let remove = page.action(.checklist, id: "pack", operation: .remove(itemId: "rain"))!
        precondition(remove["revision"] as? Int == 2 && remove["serial"] as? Int == 2)
        precondition(remove["op"] as? String == "remove" && remove["itemId"] as? String == "rain" && remove.count == 7)

        var alternate = source
        alternate["checklist"] = ["state": "loading"]
        var loading = ChatPage(frame(2, ["rows": [alternate]]))!
        precondition(loading.checklist(for: "pack") == .loading)
        precondition(loading.action(.checklist, id: "pack", operation: .use) == nil)
        alternate["checklist"] = ["state": "available"]
        precondition(loading.update(frame(3, ["rows": [alternate], "ack": 0])) == .applied)
        precondition(loading.action(.checklist, id: "pack", operation: .save) == nil)
        let use = loading.action(.checklist, id: "pack", operation: .use)!
        precondition(use["op"] as? String == "use" && use["id"] as? String == "pack" && use["revision"] == nil)
        precondition(use["serial"] as? Int == 1 && use.count == 5)
        precondition(loading.action(.checklist, id: "pack", operation: .use) == nil)
        precondition(loading.update(frame(3, ["revision": 3, "base": 2])) == .applied && list(loading).revision == 2)

        for room in ["group", "direct", NSNull()] as [Any] {
            var denied = ChatPage(frame(2, ["roomKind": room]))!
            precondition(denied.checklist(for: "pack") == nil)
            precondition(denied.action(.checklist, id: "pack", operation: .save) == nil)
        }
        for fields in [["mine": true], ["status": "streaming"], ["status": "stopped"], ["status": "failed"]] as [[String: Any]] {
            let denied = source.merging(fields) { _, new in new }
            var other = ChatPage(frame(2, ["rows": [denied]]))!
            precondition(other.checklist(for: "pack") == nil)
            precondition(other.action(.checklist, id: "pack", operation: .draft("秘密")) == nil)
        }

        var editing = ChatPage(frame(2, ["roomKind": "topic", "locale": "en", "dark": true]))!
        precondition(NativeChecklist.committedDraft("yao", caret: 3, composing: true) == nil)
        let draft = editing.action(.checklist, id: "pack", operation: .draft("药"))!
        precondition(draft["text"] as? String == "药" && draft["op"] as? String == "draft" && draft["serial"] as? Int == 1)
        precondition(editing.edit("聊天草稿", composing: false)?["serial"] as? Int == 2)
        precondition(editing.action(.checklist, id: "pack", operation: .draft("药袋"))?["serial"] as? Int == 3)
        let echo = row(["revision": 7, "draft": "药", "pending": true])
        precondition(editing.update(frame(3, ["rows": [echo]])) == .applied)
        precondition(editing.text == "聊天草稿" && list(editing).draft == "药袋" && list(editing).pending)
        precondition(editing.action(.checklist, id: "pack", operation: .draft("药袋")) == nil)
        precondition(editing.action(.checklist, id: "pack", operation: .add("药")) == nil)
        let add = editing.action(.checklist, id: "pack", operation: .add("药袋"))!
        precondition(add["op"] as? String == "add" && add["text"] as? String == "药袋" && add["serial"] as? Int == 4)
        precondition(add["revision"] as? Int == 7 && list(editing).draft.isEmpty && editing.text == "聊天草稿")
        precondition(editing.action(.checklist, id: "pack", operation: .add("药袋")) == nil)
        precondition(editing.action(.checklist, id: "pack", operation: .draft("眼镜"))?["serial"] as? Int == 5)
        precondition(editing.update(frame(3, ["base": 2, "revision": 3, "ack": 4, "rows": [row(["draft": ""])]])) == .applied)
        precondition(list(editing).draft == "眼镜" && editing.acknowledgedChecklists(through: 5) == ["pack"])
        precondition(editing.update(frame(3, ["base": 3, "revision": 4, "ack": 5, "rows": []])) == .applied)
        precondition(list(editing).draft.isEmpty)
        let save = editing.action(.checklist, id: "pack", operation: .save)!
        precondition(save["op"] as? String == "save" && save["serial"] as? Int == 6 && save.count == 6)
        precondition(editing.action(.checklist, id: "pack", operation: .save) == nil)
        let saved = row(["saved": true, "draft": "眼镜", "revision": 8])
        precondition(editing.update(frame(3, ["base": 4, "revision": 5, "ack": 6, "rows": [saved]])) == .applied)
        precondition(list(editing).saved && list(editing).draft == "眼镜")
        precondition(editing.action(.checklist, id: "pack", operation: .save) == nil)
        precondition(editing.action(.checklist, id: "pack", operation: .retry) == nil)
        precondition(editing.action(.back)?["serial"] as? Int == 7)
        precondition(editing.action(.checklist, id: "pack", operation: .draft("晚到")) == nil)

        for failure in ["save", "conflict"] {
            let failed = row(["error": failure, "revision": 10])
            var recovery = ChatPage(frame(2, ["rows": [failed]]))!
            precondition(recovery.action(.checklist, id: "pack", operation: .save) == nil)
            let retry = recovery.action(.checklist, id: "pack", operation: .retry)
            if failure == "save" {
                precondition(retry?["op"] as? String == "retry" && retry?["revision"] as? Int == 10)
                precondition(recovery.update(frame(3, ["rows": [failed]])) == .applied)
            } else {
                precondition(retry == nil)
            }
            let reload = recovery.action(.checklist, id: "pack", operation: .reload)!
            precondition(reload["op"] as? String == "reload" && reload["revision"] as? Int == 10)
        }

        var limits = ChatPage(snapshot)!
        let emoji = String(repeating: "🧳", count: 120)
        precondition(NativeChecklist.committedDraft(emoji + "🧳尾", caret: 242, composing: false) == String(emoji.dropLast()) + "尾")
        precondition(NativeChecklist.committedDraft(emoji + "a", caret: 241, composing: false) == emoji)
        precondition(limits.action(.checklist, id: "pack", operation: .draft(emoji + "a")) == nil)
        precondition(limits.action(.checklist, id: "pack", operation: .draft(emoji)) != nil)
        precondition(limits.action(.checklist, id: "pack", operation: .draft("  \n")) != nil)
        precondition(limits.action(.checklist, id: "pack", operation: .add("  \n")) == nil)
        let items: [[String: Any]] = (0..<100).map { ["id": String($0), "text": "行李", "checked": false] }
        var full = ChatPage(frame(2, ["rows": [row(["items": items])]]))!
        precondition(list(full).full && full.action(.checklist, id: "pack", operation: .add("充电器")) == nil)
        precondition(full.action(.checklist, id: "pack", operation: .draft("新项目")) == nil)
        precondition(full.action(.checklist, id: "pack", operation: .remove(itemId: "99")) != nil)
        for invalid in [["items": items + [items[0]]], ["items": [items[0], items[0]]], ["draft": emoji + "!" ]] as [[String: Any]] {
            let data = try JSONSerialization.data(withJSONObject: row(invalid))
            precondition((try? JSONDecoder().decode(ChatRow.self, from: data)) == nil)
        }

        var second = source
        second["id"] = "other"
        var multiple = ChatPage(frame(2, ["rows": [source, second]]))!
        precondition(multiple.action(.checklist, id: "pack", operation: .draft("私人草稿")) != nil)
        precondition(multiple.action(.checklist, id: "other", operation: .draft("另一份")) != nil)
        precondition(multiple.update(frame(3, ["pageId": "late"])) == .ignored)
        precondition(list(multiple).draft == "私人草稿" && list(multiple, "other").draft == "另一份")
        precondition(multiple.update(frame(3, ["removed": ["other"], "ack": 0])) == .applied)
        precondition(multiple.action(.checklist, id: "other", operation: .draft("晚到")) == nil)
        var replacement = source
        replacement["version"] = 5
        precondition(multiple.update(frame(2, ["revision": 3, "rows": [replacement, second]])) == .applied)
        precondition(list(multiple).draft == "充电器" && list(multiple, "other").draft == "充电器")
    }
}
