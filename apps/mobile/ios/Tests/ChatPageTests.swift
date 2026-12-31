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
                    precondition(action?.count == 4 && editor.closing && editor.action(.send) == nil)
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
}
