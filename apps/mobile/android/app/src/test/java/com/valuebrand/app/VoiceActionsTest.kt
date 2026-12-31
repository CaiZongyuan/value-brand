package com.valuebrand.app

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class VoiceActionsTest {
    private val samples = JSONArray(File(requireNotNull(System.getProperty("fioly.chat.voice"))).readText())
    private val source = JSONArray(File(requireNotNull(System.getProperty("fioly.chat.frames"))).readText())
        .getJSONObject(2).put("automatic", false)
    private val initial = ChatFrame.decode(source)
    private val actions = mutableListOf<JSONObject>()
    private val pages = ChatPages { actions.add(it) }
    private val page = pages.present(initial)
    private val dictation = sample(0)
    private val live = sample(1)
    private val ops get() = actions.map { it.optString("op", it.getString("kind")) }

    private fun sample(index: Int): ChatVoice {
        val frame = JSONObject(source.toString()).put("voice", samples.getJSONObject(index))
        return requireNotNull(ChatFrame.decode(frame).voice)
    }

    private fun update(voice: ChatVoice? = null, draft: ChatDraft = initial.draft, ack: Long = actions.size.toLong()) {
        val base = page.frame.revision
        assertFalse(page.update(initial.copy(voice = voice, draft = draft, ack = ack, base = base,
            revision = base + 1, rows = emptyList())))
    }

    @Test fun sampleDecodesAndRejectsUnrecognizedControls() {
        assertEquals(ChatVoice("capture-1", "dictate", "listening", "正在听", "周末去看展", null, null,
            false, false, "bonbon", false, 0.26f), dictation)
        assertEquals(ChatVoice("call-1", "live", "listening", "正在说话", "", "周末去看展", "周六上午有一场花展。",
            true, true, "dew", true, 0.39f), live)
        assertEquals(false, initial.automatic)
        for ((field, invalid) in mapOf("id" to "", "mode" to "audio", "phase" to "ready", "level" to "0.7",
            "playing" to 1, "pet" to "assets/evil.webp")) {
            val voice = JSONObject(samples.getJSONObject(0).toString()).put(field, invalid)
            assertThrows(Exception::class.java) { ChatFrame.decode(source.put("voice", voice)) }
        }
        assertThrows(Exception::class.java) { ChatFrame.decode(source.put("voice", samples.getJSONObject(1)).put("automatic", "false")) }
    }

    @Test fun cancelAndReleaseBeforeFirstFrameArePairedOnceAndOldIdsCannotFinishNewInput() {
        val first = requireNotNull(page.startDictation())
        page.dragDictation(first, 90f, -48f)
        assertEquals(DictationOp.Cancel, page.releaseOp)
        page.finishDictation(first, page.releaseOp)
        val second = requireNotNull(page.startDictation())
        assertNotEquals(first, second)
        page.finishDictation(first, DictationOp.Send)
        page.cancelDictation(first)
        page.dragDictation(second, 55.99f, -47.99f)
        assertEquals(DictationOp.Send, page.releaseOp)
        page.finishDictation(second, page.releaseOp)
        page.finishDictation(second, DictationOp.Cancel)
        assertEquals(listOf("start", "cancel", "start", "send"), ops)
        assertEquals(listOf(first, first, second, second), actions.map { it.getString("id") })
        assertTrue(actions.all { it.getString("kind") == "dictate" && it.getString("pageId") == initial.pageId })
        assertEquals(listOf(1, 2, 3, 4), actions.map { it.getInt("serial") })
        assertTrue(actions.none { it.has("text") })
    }

    @Test fun rightSlideReturnsToKeyboardAndOnlyOwnerInsertsRecognizedText() {
        page.toggleVoiceInput()
        assertTrue(page.holdMode)
        assertFalse(page.closing)
        val id = requireNotNull(page.startDictation())
        update(dictation.copy(id = id, phase = "preparing"))
        page.dragDictation(id, 56f, 0f)
        update(dictation.copy(id = id))
        assertEquals(DictationOp.Edit, page.releaseOp)
        assertEquals("", page.editor.text)
        page.finishDictation(id, page.releaseOp)
        assertFalse(page.holdMode)
        assertTrue(page.requestKeyboard)
        update(dictation.copy(id = id, phase = "finishing"))
        page.send()
        assertEquals(listOf("start", "edit"), ops)
        update(draft = initial.draft.copy(text = dictation.preview))
        assertEquals(dictation.preview, page.editor.text)
        assertTrue(page.canSend)
    }

    @Test fun composingIsProtectedAndReversedSelectionUsesUtf16Offsets() {
        val value = TextFieldValue("甲🌷乙丙", TextRange(4, 1))
        page.edit(value.copy(composition = TextRange(3, 4)))
        page.toggleVoiceInput()
        assertFalse(page.holdMode)
        assertNull(page.startDictation())
        assertTrue(actions.isEmpty())
        page.edit(value)
        page.toggleVoiceInput()
        val id = requireNotNull(page.startDictation())
        val start = actions.last()
        assertEquals(1, start.getInt("start"))
        assertEquals(4, start.getInt("end"))
        assertEquals(DictationOp.Edit, page.releaseOp)
        page.finishDictation(id, DictationOp.Send)
        assertEquals("edit", ops.last())
        assertEquals("dictate", actions.last().getString("kind"))
        assertEquals(value, page.editor)
        update(draft = initial.draft.copy(text = "甲听写结果丙"))
        assertEquals(TextRange(5), page.editor.selection)
    }

    @Test fun quoteAndAccessibleRecordingNeverAutoSendAndPendingDraftBlocksCapture() {
        update(draft = initial.draft.copy(replyTo = "ask"))
        val id = requireNotNull(page.startDictation())
        page.finishDictation(id, DictationOp.Send)
        assertEquals(listOf("start", "edit"), ops)
        update(draft = initial.draft.copy(pending = true))
        assertNull(page.startDictation())
        update(draft = initial.draft.copy(retry = true))
        assertNull(page.startDictation())
        update()
        val accessible = requireNotNull(page.startDictation(held = false))
        page.finishDictation(accessible, DictationOp.Send)
        assertEquals("edit", ops.last())
    }

    @Test fun interruptsRetirementAndLateRecognitionCannotSendOrOverwriteTheDraft() {
        val id = requireNotNull(page.startDictation())
        update(dictation.copy(id = id))
        assertTrue(page.interruptVoice())
        assertFalse(page.interruptVoice())
        page.finishDictation(id, DictationOp.Send)
        page.edit(TextFieldValue("保留"))
        update(dictation.copy(id = id), initial.draft.copy(text = "迟到的听写"))
        assertEquals("保留", page.editor.text)
        assertNull(page.frame.voice)
        val next = requireNotNull(page.startDictation())
        pages.present(initial.copy(pageId = "changed"))
        page.finishDictation(next, DictationOp.Send)
        page.automatic(true)
        assertNull(page.startDictation())
        assertEquals(listOf("start", "cancel", "edit", "start", "cancel"), ops)
    }

    @Test fun firstPermissionDialogPrecedesCaptureAndTheOriginalCallMustStillBeEligible() {
        var granted = false
        val requests = mutableListOf<Boolean>()
        val host = ChatPages(microphone = { _, live ->
            requests.add(live)
            granted
        }) { actions.add(it) }
        val screen = host.present(initial)
        screen.toggleVoiceInput()
        assertNull(screen.startDictation())
        assertFalse(screen.interruptVoice())
        assertFalse(screen.voiceBusy)
        screen.toggleVoiceInput()
        screen.compose(ComposerTool.Call)
        assertEquals(listOf(false, true), requests)
        assertTrue(actions.isEmpty())
        granted = true
        screen.edit(TextFieldValue("保留这段文字"))
        screen.compose(ComposerTool.Call)
        assertEquals(listOf("edit"), ops)
        screen.edit(TextFieldValue(""))
        screen.compose(ComposerTool.Call)
        assertEquals("call", actions.last().getString("tool"))
        host.dismiss(initial.pageId)
        screen.compose(ComposerTool.Call)
        assertEquals(listOf("edit", "edit", "compose"), ops)
    }

    @Test fun permissionsFailureAndConcurrentDraftChangeCancelTheHeldRecording() {
        val permission = requireNotNull(page.startDictation())
        update(dictation.copy(id = permission, phase = "preparing"))
        update()
        page.finishDictation(permission, DictationOp.Send)
        assertTrue(page.canCompose)
        val second = requireNotNull(page.startDictation())
        update(dictation.copy(id = second), initial.draft.copy(text = "更新后的草稿"))
        page.finishDictation(second, DictationOp.Send)
        assertEquals("更新后的草稿", page.editor.text)
        assertEquals(listOf("start", "cancel", "start", "cancel"), ops)
    }

    @Test fun gardenAndTopicUseNativeInputAndLeavingCancelsBeforeNavigation() {
        val garden = JSONObject(File(requireNotNull(System.getProperty("fioly.chat.garden"))).readText())
        val gardenFrame = ChatFrame.decode(source.put("home", garden).put("pageId", "garden"))
        for (frame in listOf(gardenFrame, initial.copy(pageId = "topic", roomKind = "topic", automatic = null))) {
            actions.clear()
            val screen = pages.present(frame)
            screen.toggleVoiceInput()
            assertTrue(screen.holdMode)
            screen.toggleVoiceInput()
            assertFalse(screen.holdMode)
            val id = requireNotNull(screen.startDictation())
            screen.close(full = true)
            screen.finishDictation(id, DictationOp.Send)
            assertEquals(listOf("start", "cancel", "full"), ops)
        }
    }

    @Test fun declinedCallAndInterruptedFinalizationReturnControlToTheEditor() {
        page.compose(ComposerTool.Call)
        update()
        assertTrue(page.canCompose)
        val id = requireNotNull(page.startDictation())
        page.finishDictation(id, DictationOp.Edit)
        assertFalse(page.canCompose)
        assertTrue(page.interruptVoice())
        assertTrue(page.canCompose)
        page.edit(TextFieldValue("重新输入"))
        update(dictation.copy(id = id, phase = "finishing"), ack = 3)
        assertEquals("重新输入", page.editor.text)
        assertNull(page.frame.voice)
        assertEquals(listOf("compose", "start", "edit", "cancel", "edit"), ops)
    }

    @Test fun liveCallStaysOnPageAndUsesOnlyItsOwnControls() {
        page.compose(ComposerTool.Call)
        page.compose(ComposerTool.Call)
        assertEquals("call", actions.single().getString("tool"))
        assertFalse(page.closing)
        update(live)
        page.read(2)
        assertNull(page.startDictation())
        page.call("other", CallOp.End)
        page.call(live.id, CallOp.Unmute)
        page.call(live.id, CallOp.Stop)
        page.call(live.id, CallOp.Mute)
        update(live.copy(playing = false, speaking = false, phase = "muted"))
        page.call(live.id, CallOp.Mute)
        page.call(live.id, CallOp.Stop)
        page.call(live.id, CallOp.Unmute)
        page.interruptVoice()
        page.call(live.id, CallOp.End)
        update(live)
        assertNull(page.frame.voice)
        assertEquals(listOf("compose", "stop", "mute", "unmute", "end"), ops)
        assertTrue(actions.drop(1).all { it.getString("kind") == "call" && it.getString("id") == live.id })
        assertTrue(page.canCall)
    }

    @Test fun narrationAndAutoReadOnlyUseCurrentlyOfferedControls() {
        val original = initial.rows.last()
        page.narrate(original, NarrationOp.Start)
        page.automatic(false)
        page.automatic(true)
        assertTrue(actions.single().getBoolean("enabled"))
        val row = source.getJSONArray("rows").getJSONObject(1)
        for (state in listOf("idle", "playing", "paused")) {
            row.put("narration", state)
            val frame = ChatFrame.decode(source).copy(revision = page.frame.revision + 1, base = page.frame.revision)
            page.update(frame)
            for (op in NarrationOp.entries) page.narrate(page.frame.rows.last(), op)
        }
        assertEquals(listOf("automatic", "start", "pause", "stop", "resume", "stop"), ops)
        assertTrue(actions.drop(1).all { it.getString("kind") == "narrate" && it.getString("id") == original.id })
        page.update(initial.copy(revision = 5, automatic = null))
        page.automatic(false)
        page.narrate(original.copy(narration = "idle"), NarrationOp.Start)
        assertEquals(6, actions.size)
    }

    @Test fun directAndGroupFramesStripPrivateVoiceControlsIncludingCarriedRows() {
        source.getJSONArray("rows").getJSONObject(1).put("narration", "idle")
        val withVoice = ChatFrame.decode(source.put("voice", samples.getJSONObject(1)))
        page.update(withVoice.copy(revision = 2))
        for (kind in listOf("direct", "group")) {
            val room = ChatFrame.decode(source.put("roomKind", kind))
            assertNull(room.automatic)
            assertNull(room.voice)
            assertNull(room.rows.last().narration)
            page.update(room.copy(base = page.frame.revision, revision = page.frame.revision + 1, rows = emptyList()))
            assertNull(page.frame.rows.last().narration)
            page.call(live.id, CallOp.End)
            page.automatic(true)
            page.narrate(withVoice.rows.last(), NarrationOp.Start)
            assertNull(page.startDictation())
            page.toggleVoiceInput()
            assertFalse(page.holdMode)
            page.compose(ComposerTool.Call)
        }
        assertTrue(actions.isEmpty())
    }
}
