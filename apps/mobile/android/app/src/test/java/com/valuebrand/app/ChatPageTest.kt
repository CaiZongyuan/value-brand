package com.valuebrand.app

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ChatPageTest {
    private val frames = JSONArray(File(requireNotNull(System.getProperty("fioly.chat.frames"))).readText())
    private val first = ChatFrame.decode(frames.getJSONObject(0))
    private val patch = ChatFrame.decode(frames.getJSONObject(1))
    private val actions = mutableListOf<JSONObject>()
    private val pages = ChatPages { actions.add(it) }
    private val page = pages.present(first)

    @Test fun framesComeDirectlyFromTheBridgeAndRejectUnsupportedInput() {
        assertEquals("main-a", first.pageId)
        assertEquals("周六下午", page.editor.text)
        assertEquals("本机", first.target)
        assertEquals("q", first.rows.last().replyTo)
        assertTrue(first.rows.last().canStop)
        val json = frames.getJSONObject(0)
        assertThrows(Exception::class.java) { ChatFrame.decode(JSONObject().put("frame", json)) }
        assertThrows(IllegalArgumentException::class.java) { ChatFrame.decode(json.put("protocol", 2)) }
        assertThrows(Exception::class.java) { ChatFrame.decode(json.put("protocol", 1).put("dark", "false")) }
    }

    @Test fun missedPatchRequestsSnapshotAndDuplicatesAndLateFramesAreInert() {
        val gap = patch.copy(base = 2, revision = 3)
        assertTrue(page.update(gap))
        assertEquals(first, page.frame)
        assertFalse(page.update(patch))
        val revisionTwo = page.frame
        assertFalse(page.update(patch))
        assertSame(page, pages.present(first))
        assertSame(revisionTwo, page.frame)
        assertEquals(listOf("q", "a"), revisionTwo.rows.map { it.id })
        assertEquals("好，查到了。", revisionTwo.rows.last().text)
        assertEquals(patch.draft.text, page.editor.text)
        val late = patch.rows.single().copy(version = 2, text = "旧回复")
        assertFalse(page.update(gap.copy(rows = listOf(late))))
        assertEquals(patch.rows.single(), page.frame.rows.last())
        assertFalse(page.update(gap.copy(revision = 5, base = null)))
        assertEquals(patch.rows, page.frame.rows)
    }

    @Test fun freshControlsAndVisibleAttachmentAndStepMetadataSurviveTheBridge() {
        val json = frames.getJSONObject(1).put("locale", "en").put("dark", true).put("garden", false)
        json.getJSONObject("draft").put("replyTo", "q")
        val row = json.getJSONArray("rows").getJSONObject(0)
        row.put("attachments", JSONArray().put(JSONObject().put("id", "img").put("name", "展览.jpg")
            .put("mime", "image/jpeg").put("size", 321)))
        row.put("toolSteps", JSONArray().put(JSONObject().put("name", "search").put("status", "done")))
        page.update(ChatFrame.decode(json))
        assertEquals("Send", page.frame.t("发送", "Send"))
        assertTrue(page.frame.dark)
        assertFalse(page.frame.garden)
        assertEquals("q", page.frame.draft.replyTo)
        val last = page.frame.rows.last()
        assertEquals(ChatAttachment("img", "展览.jpg", "image/jpeg", 321), last.attachments.single())
        assertEquals(ChatStep("search", "done"), last.toolSteps.single())
    }

    @Test fun dismissBeforePresentPreventsLateResurrectionAndLeavesCurrentPageInteractive() {
        pages.dismiss("stale")
        assertThrows(IllegalArgumentException::class.java) { pages.present(first.copy(pageId = "stale")) }
        assertThrows(IllegalArgumentException::class.java) { pages.present(patch.copy(pageId = "partial")) }
        assertSame(page, pages.current)
        page.send()
        assertEquals("send", actions.single().getString("kind"))
    }

    @Test fun paginationDeduplicatesRowsOrdersBySequenceAndHonorsRemovals() {
        val older = first.rows.first().copy(id = "older", seq = 0)
        page.update(patch.copy(rows = patch.rows + older + first.rows, removed = setOf("q"), earlier = true))
        assertEquals(listOf(older, patch.rows.single()), page.frame.rows)
        page.earlier()
        page.earlier()
        assertEquals("earlier", actions.single().getString("kind"))
        assertFalse(page.canLoadEarlier)
        page.update(patch.copy(base = 2, revision = 3, ack = 2, earlier = true, rows = emptyList()))
        assertTrue(page.canLoadEarlier)
    }

    @Test fun replacingOrDismissingPagesRejectsOldCallbacksAndRestartsSerials() {
        page.edit(TextFieldValue("旧账号"))
        val next = pages.present(first.copy(pageId = "main-b", rows = emptyList()))
        assertFalse(next.update(patch))
        pages.dismiss(first.pageId)
        page.send()
        page.read(2)
        page.close()
        assertThrows(IllegalArgumentException::class.java) { pages.present(first) }
        assertSame(next, pages.current)
        assertTrue(next.frame.rows.isEmpty())
        next.close(full = true)
        next.close()
        assertSame(next, pages.current)
        pages.dismiss(next.frame.pageId)
        next.edit(TextFieldValue("迟到"))
        assertNull(pages.current)
        assertEquals(listOf("edit", "full"), actions.map { it.getString("kind") })
        assertEquals(listOf(1, 1), actions.map { it.getInt("serial") })
        assertEquals(listOf("main-a", "main-b"), actions.map { it.getString("pageId") })
    }

    @Test fun composingWithAnOlderTranscriptKeepsSelectionAndRequiresExplicitSend() {
        val composing = TextFieldValue("周六下午san", TextRange(7), TextRange(4, 7))
        page.edit(composing)
        page.update(patch.copy(ack = 0))
        page.send()
        assertEquals(composing, page.editor)
        assertTrue(actions.isEmpty())
        val selected = TextFieldValue("周六下午三点", TextRange(5))
        page.edit(selected)
        assertEquals("edit", actions.single().getString("kind"))
        page.edit(selected.copy(selection = TextRange(6)))
        page.send()
        page.send()
        assertEquals(listOf("edit", "send"), actions.map { it.getString("kind") })
        assertEquals(listOf(1, 2), actions.map { it.getInt("serial") })
        assertEquals(selected.text, actions.last().getString("text"))
        assertTrue(page.sending)
    }

    @Test fun patchAndFullResyncCannotClobberUnacknowledgedEdits() {
        page.edit(TextFieldValue(patch.draft.text))
        val local = TextFieldValue("周六下午三点半", TextRange(4))
        page.edit(local)
        page.update(patch)
        assertEquals(local, page.editor)
        pages.present(first.copy(revision = 4, ack = 1))
        assertEquals(local, page.editor)
        page.update(first.copy(revision = 5, ack = 2, draft = first.draft.copy(text = local.text)))
        assertEquals(local, page.editor)
        page.update(first.copy(revision = 6, ack = 2, draft = first.draft.copy(text = "")))
        assertEquals("", page.editor.text)
    }

    @Test fun backCommitsCompositionBeforeClosingAndWaitsForOwner() {
        page.edit(TextFieldValue("中文", TextRange(2), TextRange(0, 2)))
        page.close()
        page.close()
        page.edit(TextFieldValue("late"))
        assertSame(page, pages.current)
        assertEquals(listOf("edit", "back"), actions.map { it.getString("kind") })
        assertEquals("中文", actions.first().getString("text"))
    }

    @Test fun regressingAckKeepsLatestDraftWhileApplyingRemovedRowsAndNewPermissions() {
        page.edit(TextFieldValue(patch.draft.text, TextRange(2)))
        page.read(2)
        page.update(patch.copy(ack = 2))
        val edited = page.editor
        val denied = patch.rows.single().copy(canRegenerate = false)
        page.update(patch.copy(revision = 3, base = 2, ack = 1, rows = listOf(denied), removed = setOf("q"),
            draft = first.draft.copy(pending = true)))
        assertEquals(edited, page.editor)
        assertEquals(2L, page.frame.ack)
        assertEquals(listOf(denied), page.frame.rows)
        assertFalse(page.sending)
        page.reply("q")
        page.control("a", stop = false)
        assertEquals(listOf("edit", "read"), actions.map { it.getString("kind") })
    }

    @Test fun newPageIgnoresOldAckAndCannotControlOwnOrIncompatibleRows() {
        val own = first.rows.first().copy(canRegenerate = true)
        val streaming = first.rows.last().copy(canRegenerate = true)
        val fresh = pages.present(first.copy(pageId = "next", ack = 99, rows = listOf(own, streaming)))
        fresh.control("q", stop = false)
        fresh.control("a", stop = false)
        fresh.reply("a")
        fresh.control("a", stop = true)
        assertEquals("stop", actions.single().getString("kind"))
        assertEquals(1, actions.single().getInt("serial"))
    }

    @Test fun destinationsFollowCurrentFrameAndCommitCompositionBeforeLeaving() {
        assertTrue(first.tabs.isEmpty())
        assertEquals("返回花园", first.backLabel)
        val tabs = JSONArray("""[
            {"id":"chat","label":"助手","selected":false},
            {"id":"messages","label":"消息","selected":true,"unread":111},
            {"id":"me","label":"我的","selected":false}
        ]""")
        val source = frames.getJSONObject(1).put("roomKind", "group").put("tabs", tabs)
        page.update(ChatFrame.decode(source))
        assertEquals("返回消息", page.frame.backLabel)
        assertEquals("Back to messages", page.frame.copy(roomKind = "direct", locale = "en").backLabel)
        assertEquals("返回", page.frame.copy(roomKind = "topic").backLabel)
        assertEquals(ChatTab(MobileTab.Messages, "消息", true, 111), page.frame.tabs[1])
        page.navigate(MobileTab.Services)
        assertTrue(actions.isEmpty())
        page.edit(TextFieldValue("草稿", TextRange(2), TextRange(0, 2)))
        page.navigate(MobileTab.Me)
        page.navigate(MobileTab.Chat)
        assertEquals(listOf("edit", "navigate"), actions.map { it.getString("kind") })
        assertEquals("me", actions.last().getString("tab"))
        assertEquals(2, actions.last().getInt("serial"))
        assertTrue(page.closing)
    }

    @Test fun removedTabsAndRetiredPagesCannotNavigate() {
        val tabs = listOf(ChatTab(MobileTab.Services, "Services", true, 0))
        val room = pages.present(first.copy(pageId = "group", roomKind = "group", tabs = tabs))
        room.update(patch.copy(pageId = "group", roomKind = "group"))
        room.navigate(MobileTab.Services)
        val direct = pages.present(first.copy(pageId = "direct", roomKind = "direct", tabs = tabs))
        pages.dismiss("direct")
        direct.navigate(MobileTab.Services)
        assertTrue(actions.isEmpty())
    }

    @Test fun revokedDestinationWhileNavigatingDoesNotLeaveTheEditorLocked() {
        val service = ChatTab(MobileTab.Services, "Services", false, 0)
        val room = pages.present(first.copy(pageId = "topic", tabs = listOf(service)))
        room.navigate(MobileTab.Services)
        assertTrue(room.closing)
        room.update(patch.copy(pageId = "topic"))
        assertFalse(room.closing)
        room.edit(TextFieldValue("继续编辑"))
        assertEquals(listOf("navigate", "edit"), actions.map { it.getString("kind") })
    }

    @Test fun declinedComposerHandoffUnlocksTheCurrentEditor() {
        page.compose(ComposerTool.Voice)
        assertTrue(page.closing)
        page.update(patch.copy(ack = 1))
        assertFalse(page.closing)
        page.edit(TextFieldValue("继续编辑"))
        assertEquals(listOf("compose", "edit"), actions.map { it.getString("kind") })
    }

    @Test fun composerHandoffFinishesImeTextAndUsesOrderedPageActions() {
        for (tool in listOf(ComposerTool.Add, ComposerTool.Voice, ComposerTool.Destination)) {
            actions.clear()
            val topic = pages.present(first.copy(pageId = tool.id, roomKind = "topic"))
            topic.edit(TextFieldValue("下午三点", TextRange(4), TextRange(2, 4)))
            topic.compose(tool)
            topic.send()
            topic.close()
            assertEquals(listOf("edit", "compose"), actions.map { it.getString("kind") })
            assertEquals("下午三点", actions.first().getString("text"))
            assertEquals(tool.id, actions.last().getString("tool"))
            assertEquals(tool.id, actions.last().getString("pageId"))
            assertEquals(2, actions.last().getInt("serial"))
            assertEquals(4, actions.last().length())
            assertTrue(topic.closing)
        }
    }

    @Test fun directAndGroupChatsOnlyOfferAttachmentHandoff() {
        for (kind in listOf("direct", "group")) {
            actions.clear()
            val chat = pages.present(first.copy(pageId = kind, roomKind = kind, rows = emptyList(),
                draft = first.draft.copy(text = "")))
            assertFalse(chat.frame.personal)
            assertFalse(chat.canCall)
            chat.compose(ComposerTool.Voice)
            chat.compose(ComposerTool.Destination)
            chat.compose(ComposerTool.Call)
            assertTrue(actions.isEmpty())
            chat.compose(ComposerTool.Add)
            assertEquals("add", actions.single().getString("tool"))
        }
    }

    @Test fun callsRequireAnIdlePersonalRoomAndAnEmptyConfirmedDraft() {
        val empty = first.draft.copy(text = "")
        val busy = first.copy(pageId = "streaming", draft = empty)
        val idle = busy.copy(pageId = "idle", rows = emptyList())
        for (frame in listOf(first, busy, idle.copy(pageId = "reply", draft = empty.copy(replyTo = "q")),
            idle.copy(pageId = "retry", draft = empty.copy(retry = true)),
            idle.copy(pageId = "pending", draft = empty.copy(pending = true)))) {
            val chat = pages.present(frame)
            assertFalse(chat.canCall)
            chat.compose(ComposerTool.Call)
        }
        assertTrue(actions.isEmpty())
        val chat = pages.present(idle)
        assertTrue(chat.canCall)
        chat.edit(TextFieldValue("选", TextRange(1), TextRange(0, 1)))
        assertFalse(chat.canCall)
        assertFalse(chat.canSend)
        chat.edit(TextFieldValue("选择"))
        assertTrue(chat.canSend)
        assertFalse(chat.canCall)
        chat.edit(TextFieldValue(""))
        assertTrue(chat.canCall)
        chat.compose(ComposerTool.Call)
        assertEquals("call", actions.last().getString("tool"))
        assertEquals(3, actions.last().getInt("serial"))
    }

    @Test fun retryDoesNotResubmitTextAndEditsStartANewSend() {
        page.update(patch.copy(ack = 0, draft = first.draft.copy(retry = true)))
        page.send()
        page.send()
        assertEquals("retry", actions.single().getString("kind"))
        assertFalse(actions.single().has("text"))
        page.update(patch.copy(base = 2, revision = 3, draft = first.draft.copy(pending = true)))
        page.edit(TextFieldValue("blocked"))
        page.send()
        assertEquals(1, actions.size)
        page.update(patch.copy(base = 3, revision = 4, draft = first.draft.copy(retry = true)))
        page.edit(TextFieldValue("修改后"))
        page.send()
        assertEquals("send", actions.last().getString("kind"))
        assertEquals("修改后", actions.last().getString("text"))
    }

    @Test fun actionsUseCurrentPermissionsIdsAndMonotonicReadPosition() {
        page.control("q", stop = true)
        page.control("a", stop = false)
        page.control("a", stop = true)
        page.control("a", stop = true)
        page.update(patch)
        page.control("a", stop = true)
        page.control("a", stop = false)
        page.reply("q")
        page.reply(null)
        page.read(2)
        page.read(1)
        page.refresh()
        assertEquals(listOf("stop", "regenerate", "reply", "clearReply", "read", "refresh"),
            actions.map { it.getString("kind") })
        assertEquals(listOf("a", "a", "q"), actions.take(3).map { it.getString("id") })
        assertEquals(2, actions[4].getInt("seq"))
        assertEquals((1..6).toList(), actions.map { it.getInt("serial") })
    }
}
