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
        print("ChatPage fixtures passed")
    }
}
