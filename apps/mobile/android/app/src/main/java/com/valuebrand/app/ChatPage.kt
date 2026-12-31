package com.valuebrand.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.json.JSONObject

internal class ChatPages(private val emit: (JSONObject) -> Unit) {
    private val retired = mutableSetOf<String>()
    var current: ChatPage? = null
        private set

    fun present(frame: ChatFrame): ChatPage {
        require(frame.base == null && frame.pageId !in retired)
        val active = current
        if (active?.frame?.pageId == frame.pageId) {
            active.update(frame)
            return active
        }
        if (active != null) dismiss(active.frame.pageId)
        return ChatPage(frame, emit).also { current = it }
    }

    fun dismiss(pageId: String) {
        retired.add(pageId)
        val page = current ?: return
        if (page.frame.pageId == pageId) {
            page.retire()
            current = null
        }
    }
}

private fun ChatFrame.merged(previous: List<ChatRow>): ChatFrame {
    if (base != null && rows.isEmpty() && removed.isEmpty()) return copy(rows = previous)
    val byId = mutableMapOf<String, ChatRow>()
    if (base != null) previous.associateByTo(byId) { it.id }
    for (row in rows) {
        val existing = byId[row.id]
        if (existing == null || row.version >= existing.version) byId[row.id] = row
    }
    for (id in removed) byId.remove(id)
    return copy(rows = byId.values.sortedBy { it.seq })
}

private fun editorValue(text: String) = TextFieldValue(text, selection = TextRange(text.length))

internal class ChatPage(initial: ChatFrame, private val emit: (JSONObject) -> Unit) {
    var frame by mutableStateOf(initial.copy(ack = 0).merged(emptyList()))
        private set
    var editor by mutableStateOf(editorValue(initial.draft.text))
        private set
    var closing by mutableStateOf(false)
        private set
    private var serial = 0L
    private var lastRead = 0L
    private var lastEdit by mutableLongStateOf(0)
    private var submission by mutableLongStateOf(0)
    private var lastControl by mutableLongStateOf(0)
    private var pagination by mutableLongStateOf(0)
    private var committed = initial.draft.text
    private var awaitingHandoff = false

    val sending get() = frame.draft.pending || submission > frame.ack
    val retryingDraft get() = frame.draft.retry && lastEdit <= frame.ack
    val canSend get() = !closing && !sending && editor.composition == null && (retryingDraft || editor.text.isNotBlank())
    val canCompose get() = !closing && !sending
    val canCall get() = canCompose && frame.personal && !retryingDraft && frame.draft.replyTo == null &&
        editor.text.isEmpty() && editor.composition == null && frame.rows.none { it.status == "streaming" }
    val canControl get() = !closing && lastControl <= frame.ack
    val canLoadEarlier get() = !closing && frame.earlier && pagination <= frame.ack

    // Only a gap on the active page needs a replacement snapshot.
    fun update(next: ChatFrame): Boolean {
        if (next.pageId != frame.pageId || next.revision <= frame.revision) return false
        if (next.base != null && next.base != frame.revision) return true
        // A delayed draft must not re-lock an acknowledged send or undo a later edit.
        val accepted = when {
            next.ack < frame.ack -> next.copy(ack = frame.ack, draft = frame.draft)
            next.ack > serial -> next.copy(ack = serial)
            else -> next
        }
        frame = accepted.merged(frame.rows)
        // A successful handoff dismisses this page. An acknowledgement here means it was declined.
        if (awaitingHandoff && frame.ack == serial) {
            awaitingHandoff = false
            closing = false
        }
        if (editor.composition == null && frame.ack >= lastEdit) {
            committed = frame.draft.text
            if (editor.text != committed) editor = editorValue(committed)
        }
        return false
    }

    private fun action(kind: String): JSONObject = JSONObject()
        .put("pageId", frame.pageId).put("serial", ++serial).put("kind", kind)

    fun edit(value: TextFieldValue) {
        if (closing || sending) return
        editor = value
        if (value.composition != null || value.text == committed) return
        committed = value.text
        lastEdit = serial + 1
        emit(action("edit").put("text", value.text))
    }

    fun send() {
        if (!canSend) return
        submission = serial + 1
        emit(if (retryingDraft) action("retry") else action("send").put("text", editor.text))
    }

    fun read(seq: Long) {
        if (closing || seq <= lastRead) return
        lastRead = seq
        emit(action("read").put("seq", seq))
    }

    fun earlier() {
        if (!canLoadEarlier) return
        pagination = serial + 1
        emit(action("earlier"))
    }

    fun refresh() {
        if (!closing) emit(action("refresh"))
    }

    fun reply(id: String?) {
        if (closing || sending) return
        if (id == null) emit(action("clearReply"))
        else if (frame.rows.any { it.id == id && it.status != "streaming" }) emit(action("reply").put("id", id))
    }

    fun control(id: String, stop: Boolean) {
        if (!canControl) return
        val row = frame.rows.find { it.id == id } ?: return
        val allowed = if (stop) row.stopAllowed else row.regenerateAllowed
        if (!allowed) return
        lastControl = serial + 1
        emit(action(if (stop) "stop" else "regenerate").put("id", id))
    }

    fun navigate(tab: MobileTab) {
        if (frame.tabs.none { it.destination == tab }) return
        leave("navigate", tab)
    }

    fun compose(tool: ComposerTool) {
        if (!canCompose || (tool != ComposerTool.Add && !frame.personal)) return
        if (tool == ComposerTool.Call && !canCall) return
        leave("compose", tool = tool)
    }

    fun close(full: Boolean = false) = leave(if (full) "full" else "back")

    private fun leave(kind: String, tab: MobileTab? = null, tool: ComposerTool? = null) {
        if (closing) return
        if (editor.composition != null) edit(editor.copy(composition = null))
        closing = true
        awaitingHandoff = tab != null || tool != null
        val request = action(kind)
        if (tab != null) request.put("tab", tab.id)
        if (tool != null) request.put("tool", tool.id)
        emit(request)
    }

    fun retire() {
        awaitingHandoff = false
        closing = true
    }
}
