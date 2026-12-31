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

class ChatChecklistTest {
    private val frames = JSONArray(File(requireNotNull(System.getProperty("fioly.chat.frames"))).readText())
    private val kyoto = ChatFrame.decode(frames.getJSONObject(2))
    private val patch = ChatFrame.decode(frames.getJSONObject(3))
    private val reply = kyoto.rows.last()
    private val initial = reply.checklist as ChatChecklist.Ready
    private val actions = mutableListOf<JSONObject>()
    private val pages = ChatPages { actions.add(it) }
    private val page = pages.present(kyoto)
    private val input get() = requireNotNull(page.checklist("pack"))

    private fun project(list: ChatChecklist?, ack: Long = actions.size.toLong()) {
        val revision = page.frame.revision
        assertFalse(page.update(patch.copy(base = revision, revision = revision + 1, ack = ack,
            rows = listOf(reply.copy(checklist = list)))))
    }

    @Test fun kyotoReplaysSameMessageVersionAndPreservesOriginalReplyAndPageSerials() {
        assertEquals("京都行李", initial.title)
        assertEquals(TextFieldValue("充电器", TextRange(3)), input.value)
        assertEquals(listOf("护照", "雨伞"), initial.items.map { it.text })
        input.check("missing", true)
        input.check("pass", false)
        input.check("pass", true)
        input.check("pass", true)
        val event = actions.single()
        assertEquals("checklist", event.getString("kind"))
        assertEquals("check", event.getString("op"))
        assertEquals("kyoto", event.getString("pageId"))
        assertEquals("pack", event.getString("id"))
        assertEquals("pass", event.getString("itemId"))
        assertTrue(event.getBoolean("checked"))
        assertEquals(1, event.getInt("revision"))
        assertFalse(page.update(patch))
        val updated = page.frame.rows.last()
        assertEquals(4L, updated.version)
        assertTrue((updated.checklist as ChatChecklist.Ready).items.first().checked)
        assertEquals(reply.text, updated.text)
        assertEquals("ask", updated.replyTo)
        assertEquals("Fio · ## 京都行李 - [ ] 护照 - [ ] 雨伞", updated.excerpt())
        page.reply(updated.id)
        input.remove("rain")
        input.remove("rain")
        assertEquals(listOf(1, 2, 3), actions.map { it.getInt("serial") })
        assertEquals("reply", actions[1].getString("kind"))
        assertEquals("pack", actions[1].getString("id"))
        assertEquals("remove", actions.last().getString("op"))
        assertEquals("rain", actions.last().getString("itemId"))
        assertFalse(actions.last().has("checked"))
        assertEquals(2, actions.last().getInt("revision"))
    }

    @Test fun onlySentPrivateAssistantRowsMayUseTheProjection() {
        val json = frames.getJSONObject(2)
        val row = json.getJSONArray("rows").getJSONObject(1)
        for (kind in listOf("direct", "group")) {
            assertNull(ChatFrame.decode(json.put("roomKind", kind)).rows.last().checklist)
        }
        assertEquals(initial, ChatFrame.decode(json.put("roomKind", "topic")).rows.last().checklist)
        row.put("mine", true)
        assertNull(ChatFrame.decode(json).rows.last().checklist)
        row.put("mine", false)
        for (status in listOf("streaming", "failed", "stopped")) {
            row.put("status", status)
            assertNull(ChatFrame.decode(json).rows.last().checklist)
        }
        val previous = input
        page.update(patch.copy(roomKind = "group", rows = emptyList()))
        assertNull(page.frame.rows.last().checklist)
        assertNull(page.checklist("pack"))
        previous.save()
        assertTrue(actions.isEmpty())
    }

    @Test fun loadingAndAvailableCannotEditAndUseHasNoRevision() {
        val json = frames.getJSONObject(3)
        val state = JSONObject().put("state", "loading")
        json.getJSONArray("rows").getJSONObject(0).put("checklist", state)
        page.update(ChatFrame.decode(json))
        assertSame(ChatChecklist.Loading, input.state)
        input.use()
        input.check("pass", true)
        state.put("state", "available")
        page.update(ChatFrame.decode(json.put("revision", 3).put("base", 2)))
        assertSame(ChatChecklist.Available, input.state)
        input.edit(TextFieldValue("私人物品"))
        input.add()
        input.save()
        input.use()
        input.use()
        assertEquals("use", actions.single().getString("op"))
        assertEquals("pack", actions.single().getString("id"))
        assertFalse(actions.single().has("revision"))
        project(initial)
        assertEquals(initial.draft, input.value.text)
    }

    @Test fun imeSelectionRapidTypingAndAddSurviveAsyncAcksAndPendingWrites() {
        val composing = TextFieldValue("chong", TextRange(5), TextRange(0, 5))
        input.edit(composing)
        input.add()
        project(initial.copy(pending = true))
        assertEquals(composing, input.value)
        assertTrue(actions.isEmpty())
        input.edit(TextFieldValue("充"))
        val selected = TextFieldValue("充电线", TextRange(1))
        input.edit(selected.copy(selection = TextRange(3)))
        input.edit(selected)
        project(initial.copy(draft = "充", pending = true), ack = 1)
        assertEquals(selected, input.value)
        input.add()
        input.add()
        assertEquals("", input.value.text)
        val next = TextFieldValue("外套", TextRange(1))
        input.edit(next)
        project(initial.copy(draft = "", revision = 2), ack = 3)
        assertEquals(next, input.value)
        project(initial.copy(draft = next.text, revision = 3))
        assertEquals(next, input.value)
        assertEquals("", page.editor.text)
        assertEquals(listOf("draft", "draft", "add", "draft"), actions.map { it.getString("op") })
        assertEquals(listOf("充", "充电线", "充电线", "外套"), actions.map { it.getString("text") })
        assertEquals(listOf(1, 2, 3, 4), actions.map { it.getInt("serial") })
    }

    @Test fun controlOnlyAckAndStaleProjectionCannotUndoCurrentInput() {
        val selected = TextFieldValue("新草稿", TextRange(2))
        input.edit(selected)
        page.update(patch.copy(rows = emptyList(), ack = 1))
        project(initial.copy(pending = true))
        assertEquals(selected, input.value)
        project(initial.copy(draft = selected.text, revision = 2))
        project(initial.copy(draft = "早先的输入", revision = 2), ack = 0)
        project(initial)
        pages.present(kyoto.copy(revision = page.frame.revision + 1))
        assertEquals(selected, input.value)
        input.save()
        assertEquals(2, actions.last().getInt("revision"))
    }

    @Test fun projectionBeforeAckAndTwoChecklistsKeepTheirOwnSelectionsAndRevisions() {
        val second = reply.copy(id = "gifts", seq = 3, checklist = initial.copy(revision = 7, draft = ""))
        page.update(patch.copy(rows = listOf(second)))
        val other = requireNotNull(page.checklist("gifts"))
        val selected = TextFieldValue("礼物", TextRange(1))
        other.edit(selected)
        input.edit(TextFieldValue("帽子", TextRange(1)))
        page.update(patch.copy(base = 2, revision = 3, ack = 0,
            rows = listOf(second.copy(checklist = initial.copy(revision = 8, draft = selected.text)))))
        page.update(patch.copy(base = 3, revision = 4, ack = 2, rows = emptyList()))
        assertEquals(selected, other.value)
        assertEquals(TextFieldValue("帽子", TextRange(1)), input.value)
        other.add()
        assertEquals(listOf("gifts", "pack", "gifts"), actions.map { it.getString("id") })
        assertEquals(listOf(7, 1, 8), actions.map { it.getInt("revision") })
    }

    @Test fun saveRetryAndConflictReloadRequireTheCurrentState() {
        input.retry()
        input.reload()
        input.save()
        input.save()
        project(initial.copy(pending = true))
        input.save()
        project(initial.copy(error = "save", pending = true))
        input.save()
        input.retry()
        input.retry()
        project(initial.copy(saved = true, revision = 2))
        input.save()
        input.check("rain", true)
        project(initial.copy(saved = true, revision = 2, pending = true, error = "conflict"))
        input.retry()
        input.reload()
        input.reload()
        project(initial.copy(saved = true, revision = 3, draft = "其他编辑"))
        assertEquals("其他编辑", input.value.text)
        assertEquals(listOf("save", "retry", "check", "reload"), actions.map { it.getString("op") })
        assertEquals(listOf(1, 1, 2, 2), actions.map { it.getInt("revision") })
    }

    @Test fun utf16LengthBlankAndCapacityLimitsApplyToBothDraftAndAdd() {
        input.edit(TextFieldValue("   "))
        input.add()
        val limit = "🧳".repeat(120)
        input.edit(TextFieldValue(limit))
        input.edit(TextFieldValue(limit + "超"))
        assertTrue(input.tooLong)
        input.add()
        assertFalse(input.tooLong)
        assertEquals(listOf("draft", "draft", "add"), actions.map { it.getString("op") })
        assertEquals(limit, actions.last().getString("text"))
        project(initial.copy(items = List(100) { ChecklistItem(it.toString(), "物品 $it", false) }))
        input.edit(TextFieldValue("超过上限"))
        input.add()
        assertFalse(input.canEdit)
        assertEquals(3, actions.size)
        input.remove("0")
        assertEquals("remove", actions.last().getString("op"))
    }

    @Test fun pinyinAtTheLimitOnlyCommitsResolvedCharacters() {
        val prefix = "水".repeat(239)
        val composing = TextFieldValue(prefix + "bei", TextRange(242), TextRange(239, 242))
        input.edit(composing)
        assertEquals(composing, input.value)
        assertFalse(input.canAdd)
        input.edit(TextFieldValue(prefix + "杯"))
        assertEquals(prefix + "杯", actions.single().getString("text"))
    }

    @Test fun removalReplacementAndPageRetirementRejectStaleCallbacks() {
        val removed = input
        page.update(patch.copy(removed = setOf("pack")))
        removed.add()
        assertNull(page.checklist("pack"))
        project(initial)
        removed.check("pass", true)
        val old = input
        page.update(kyoto.copy(revision = 4, rows = listOf(reply.copy(version = 5))))
        old.edit(TextFieldValue("旧版"))
        val retired = input
        pages.dismiss("kyoto")
        retired.save()
        assertTrue(actions.isEmpty())
    }

    @Test fun leavingCommitsOnlyTheChecklistCompositionBeforeTheHandoff() {
        input.edit(TextFieldValue("水杯", TextRange(2), TextRange(0, 2)))
        page.close(full = true)
        input.add()
        assertEquals(listOf("checklist", "full"), actions.map { it.getString("kind") })
        assertEquals("draft", actions.first().getString("op"))
        assertEquals("水杯", actions.first().getString("text"))
    }

    @Test fun malformedProjectionsCannotIntroduceAmbiguousActions() {
        val json = frames.getJSONObject(2)
        val list = json.getJSONArray("rows").getJSONObject(1).getJSONObject("checklist")
        list.put("revision", 0)
        assertThrows(IllegalArgumentException::class.java) { ChatFrame.decode(json) }
        list.put("revision", 1).put("error", "unknown")
        assertThrows(IllegalArgumentException::class.java) { ChatFrame.decode(json) }
        list.remove("error")
        list.getJSONArray("items").getJSONObject(1).put("id", "pass")
        assertThrows(IllegalArgumentException::class.java) { ChatFrame.decode(json) }
    }
}
