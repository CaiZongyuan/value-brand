package com.valuebrand.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.json.JSONObject

internal enum class GardenAction(val op: String) {
    Continue("continue"), Style("style"), Profile("profile"), Follow("follow"), Topics("topics"), NewTopic("newTopic"), Pet("pet"),
}

internal class ChatPages(
    private val microphone: (ChatPage, Boolean) -> Boolean = { _, _ -> true },
    private val emit: (JSONObject) -> Unit,
) {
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
        return ChatPage(frame, microphone, emit).also { current = it }
    }

    fun dismiss(pageId: String): Boolean {
        retired.add(pageId)
        val page = current ?: return false
        if (page.frame.pageId != pageId) return false
        page.retire()
        current = null
        return true
    }
}

private fun ChatFrame.merged(previous: ChatFrame? = null): ChatFrame {
    val delayed = previous != null && ack < previous.ack
    val beforeSnapshot = if (base == null && delayed) previous?.rows?.associateBy { it.id } else null
    val byId = mutableMapOf<String, ChatRow>()
    if (base != null && previous != null) {
        if (rows.isEmpty() && removed.isEmpty() && personal == previous.personal) return copy(rows = previous.rows)
        for (row in previous.rows) {
            byId[row.id] = if (!personal && (row.checklist != null || row.narration != null)) {
                row.copy(checklist = null, narration = null)
            } else row
        }
    }
    for (row in rows) {
        val existing = byId[row.id]
        if (existing != null && row.version < existing.version) continue
        val prior = existing ?: beforeSnapshot?.get(row.id)
        val current = prior?.checklist as? ChatChecklist.Ready
        val incoming = row.checklist
        // A checklist write can finish without advancing the message version.
        byId[row.id] = when {
            incoming == null -> row
            !personal || row.mine || row.status != "sent" -> row.copy(checklist = null)
            current != null && incoming is ChatChecklist.Ready && row.version == prior.version &&
                (incoming.revision < current.revision || delayed) -> row.copy(checklist = current)
            else -> row
        }
    }
    for (id in removed) byId.remove(id)
    return copy(rows = byId.values.sortedBy { it.seq })
}

private fun editorValue(text: String, caret: Int = text.length) = TextFieldValue(text, selection = TextRange(caret))

internal class ChatPage(
    initial: ChatFrame,
    private val microphone: (ChatPage, Boolean) -> Boolean,
    private val emit: (JSONObject) -> Unit,
) {
    var frame by mutableStateOf(initial.copy(ack = 0).merged())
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
    private var lastPrompt by mutableLongStateOf(0)
    private var lastWake: Long? = null
    private var pagination by mutableLongStateOf(0)
    private var committed = initial.draft.text
    private var awaitingHandoff = false
    private var checklists = bindChecklists(emptyMap())
    var holdMode by mutableStateOf(false)
        private set
    var requestKeyboard by mutableStateOf(false)
    var capture by mutableStateOf<Dictation?>(null)
        private set
    var releaseOp by mutableStateOf(DictationOp.Edit)
        private set
    private var finishingId = frame.voice?.takeUnless { it.live }?.id
    private var endedCall: String? = null
    private var voiceRequest by mutableLongStateOf(0)

    val sending get() = frame.draft.pending || submission > frame.ack
    val retryingDraft get() = frame.draft.retry && lastEdit <= frame.ack
    val voiceBusy get() = capture != null || frame.voice != null || voiceRequest > frame.ack
    // Retiring input must not dim the outgoing dock or swap its call icon for a send arrow.
    val composerReady get() = !sending && !voiceBusy
    val sendReady get() = composerReady && editor.composition == null && (retryingDraft || editor.text.isNotBlank())
    val dictationReady get() = composerReady && frame.personal && !retryingDraft && editor.composition == null && lastPrompt <= frame.ack
    val showCall get() = dictationReady && frame.draft.replyTo == null && editor.text.isEmpty() &&
        frame.rows.none { it.status == "streaming" }
    val canSend get() = !closing && sendReady
    val canCompose get() = !closing && composerReady
    val canDictate get() = !closing && dictationReady
    val canCall get() = !closing && showCall
    val showPrompts get() = frame.home != null && composerReady && !retryingDraft && lastPrompt <= frame.ack &&
        editor.text.isEmpty() && editor.composition == null
    val canPrompt get() = showPrompts && !closing
    private val historyVisible get() = !closing && frame.home == null && frame.voice?.live != true
    val canControl get() = historyVisible && lastControl <= frame.ack
    val canLoadEarlier get() = historyVisible && frame.earlier && pagination <= frame.ack
    val editingChecklist get() = checklists.values.any { it.focused }

    // Only a gap on the active page needs a replacement snapshot.
    fun update(next: ChatFrame): Boolean {
        if (next.pageId != frame.pageId || next.revision <= frame.revision) return false
        if (next.base != null && next.base != frame.revision) return true
        val previous = frame
        val merged = next.merged(previous)
        val voice = merged.voice
        // A delayed draft must not re-lock an acknowledged send or undo a later edit.
        frame = when {
            next.ack < previous.ack -> merged.copy(ack = previous.ack, draft = previous.draft,
                voice = previous.voice.takeIf { merged.personal })
            voice != null && !voice.live && voice.id != capture?.id && voice.id != finishingId ->
                merged.copy(voice = previous.voice, draft = previous.draft.copy(text = committed), ack = minOf(serial, next.ack))
            voice != null && voice.live && voice.id == endedCall ->
                merged.copy(voice = previous.voice?.takeUnless { it.id == endedCall }, ack = minOf(serial, next.ack))
            next.ack > serial -> merged.copy(ack = serial)
            else -> merged
        }
        if (previous.rows !== frame.rows) checklists = bindChecklists(checklists)
        if (previous.home?.moving != frame.home?.moving || previous.home?.reduced != frame.home?.reduced) lastWake = null
        // A successful handoff dismisses this page. An acknowledgement here means it was declined.
        if (awaitingHandoff && frame.ack == serial) {
            awaitingHandoff = false
            closing = false
        }
        if (editor.composition == null && frame.ack >= lastEdit) {
            committed = frame.draft.text
            if (editor.text != committed) {
                val suffix = if (finishingId != null && requestKeyboard) editor.text.substring(editor.selection.max) else ""
                val caret = if (committed.endsWith(suffix)) committed.length - suffix.length else committed.length
                editor = editorValue(committed, caret)
            }
        }
        if (frame.voice == null && frame.ack >= voiceRequest) finishingId = null
        if (!frame.personal || previous.locale != frame.locale || previous.roomKind != frame.roomKind ||
            (previous.home == null) != (frame.home == null)) {
            holdMode = false
            cancelDictation()
        }
        capture?.let { current ->
            if (editor.text != current.text || frame.draft.replyTo != current.replyTo || sending || retryingDraft ||
                frame.voice?.live == true || (previous.voice?.id == current.id && frame.voice == null)) cancelDictation()
        }
        return false
    }

    private fun action(kind: String): JSONObject = JSONObject()
        .put("pageId", frame.pageId).put("serial", ++serial).put("kind", kind)

    fun checklist(id: String) = checklists[id]

    private fun bindChecklists(previous: Map<String, ChecklistEditor>): Map<String, ChecklistEditor> = buildMap {
        for (row in frame.rows) {
            val state = row.checklist ?: continue
            val current = previous[row.id]?.takeIf { it.version == row.version && it.state::class == state::class }
            current?.update(state)
            put(row.id, current ?: ChecklistEditor(row.id, row.version, state))
        }
    }

    inner class ChecklistEditor(val id: String, val version: Long, initial: ChatChecklist) {
        var state by mutableStateOf(initial)
            private set
        private val ready get() = state as? ChatChecklist.Ready
        private var committed = ready?.draft.orEmpty()
        var value by mutableStateOf(editorValue(committed))
            private set
        var tooLong by mutableStateOf(false)
            private set
        var focused by mutableStateOf(false)
        private var lastEdit = 0L
        private var lastAdd by mutableLongStateOf(0)
        private var lastCommand by mutableLongStateOf(0)
        private val itemActions = mutableMapOf<String, Long>()

        private val active get() = historyVisible && checklists[id] === this
        val canAct get() = active && frame.ack >= lastCommand
        val canChange get() = active && ready != null && ready?.error == null
        val canEdit get() = canChange && ready?.full == false
        val canAdd get() = canEdit && frame.ack >= lastAdd && value.composition == null && value.text.isNotBlank()
        val canSave get() = canAct && canChange && ready?.saved == false && ready?.pending == false && value.composition == null

        internal fun update(next: ChatChecklist) {
            if (next == state) return
            val prior = ready
            state = next
            itemActions.entries.removeAll { it.value <= frame.ack }
            if (next !is ChatChecklist.Ready || frame.ack < lastEdit || value.composition != null) return
            // The ack and a pending indicator may both precede the new draft.
            if (prior?.draft == next.draft && prior.revision == next.revision && prior.error == next.error) return
            committed = next.draft
            if (value.text != committed) {
                value = editorValue(committed)
                tooLong = false
            }
        }

        private fun request(op: String): JSONObject {
            val event = action("checklist").put("id", id).put("op", op)
            ready?.let { event.put("revision", it.revision) }
            return event
        }

        fun edit(next: TextFieldValue) {
            if (!canEdit) return
            // A pinyin composition can be longer than the characters it will commit.
            tooLong = next.text.length - (next.composition?.length ?: 0) > CHECKLIST_ITEM_LENGTH
            if (tooLong) {
                if (value.composition != null) value = editorValue(committed)
                return
            }
            value = next
            if (next.composition != null || committed == next.text) return
            committed = next.text
            lastEdit = serial + 1
            emit(request("draft").put("text", committed))
        }

        fun add() {
            if (!canAdd) return
            val text = value.text
            committed = ""
            value = editorValue("")
            tooLong = false
            lastEdit = serial + 1
            lastAdd = lastEdit
            emit(request("add").put("text", text))
        }

        fun check(itemId: String, checked: Boolean) = changeItem(itemId, checked)
        fun remove(itemId: String) = changeItem(itemId, null)

        private fun changeItem(itemId: String, checked: Boolean?) {
            if (!canChange || (itemActions[itemId] ?: 0) > frame.ack) return
            val item = ready?.items?.find { it.id == itemId } ?: return
            if (item.checked == checked) return
            itemActions[itemId] = serial + 1
            val event = request(if (checked == null) "remove" else "check").put("itemId", itemId)
            if (checked != null) event.put("checked", checked)
            emit(event)
        }

        fun use() {
            if (state == ChatChecklist.Available) command("use")
        }

        fun save() {
            if (canSave) command("save")
        }

        fun retry() {
            if (ready?.error == "save") command("retry")
        }

        fun reload() {
            if (ready?.error == null || !canAct) return
            value = editorValue(committed)
            tooLong = false
            command("reload")
        }

        private fun command(op: String) {
            if (!canAct) return
            lastCommand = serial + 1
            emit(request(op))
        }
    }

    fun edit(value: TextFieldValue) {
        if (!canCompose) return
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
        if (!historyVisible || seq <= lastRead) return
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
        if (!canCompose || (id != null && frame.home != null)) return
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

    fun garden(command: GardenAction) {
        val home = frame.home ?: return
        if (closing || (command == GardenAction.Pet && home.pet == null)) return
        if (command != GardenAction.Pet) cancelDictation()
        if (command != GardenAction.Pet && editor.composition != null) edit(editor.copy(composition = null))
        emit(action("garden").put("op", command.op))
    }

    fun light(mode: GardenMode) {
        val home = frame.home ?: return
        if (!closing && mode in home.modes) emit(action("garden").put("op", "light").put("mode", mode.id))
    }

    fun prompt(index: Int) {
        val home = frame.home ?: return
        if (!canPrompt || index !in home.prompts.indices) return
        lastPrompt = serial + 1
        emit(action("garden").put("op", "prompt").put("index", index))
    }

    fun wakeGarden(now: Long) {
        val home = frame.home ?: return
        if (closing || home.reduced) return
        val interval = if (home.moving) 3000L else 500L
        if (lastWake?.let { now - it < interval } == true) return
        lastWake = now
        emit(action("garden").put("op", "wake"))
    }

    fun navigate(tab: MobileTab) {
        if (frame.tabs.none { it.destination == tab }) return
        leave("navigate", tab)
    }

    fun showKeyboard() {
        holdMode = false
        requestKeyboard = true
    }

    fun toggleVoiceInput() {
        if (!canCompose || !frame.personal) return
        if (holdMode) showKeyboard()
        else if (canDictate) holdMode = true
    }

    fun startDictation(held: Boolean = true): String? {
        if (!canDictate || !microphone(this, false)) return null
        val input = Dictation(editor.text, frame.draft.replyTo, held)
        capture = input
        releaseOp = input.release(0f, 0f)
        val range = editor.selection
        emit(action("dictate").put("op", "start").put("id", input.id).put("start", range.min).put("end", range.max))
        return input.id
    }

    fun dragDictation(id: String, dx: Float, dy: Float) {
        val input = capture?.takeIf { it.id == id } ?: return
        releaseOp = input.release(dx, dy)
    }

    fun finishDictation(id: String, op: DictationOp) {
        val input = capture?.takeIf { it.id == id } ?: return
        val choice = if (op == DictationOp.Send && !input.canSend) DictationOp.Edit else op
        capture = null
        finishingId = if (choice == DictationOp.Cancel) null else id
        if (choice == DictationOp.Edit) showKeyboard()
        if (choice == DictationOp.Cancel && frame.voice?.id == id) frame = frame.copy(voice = null)
        if (choice != DictationOp.Cancel) voiceRequest = serial + 1
        emit(action("dictate").put("id", id).put("op", choice.id))
    }

    fun cancelDictation(id: String? = capture?.id ?: finishingId) {
        if (id == null) return
        val input = capture
        if (input != null) return finishDictation(id, DictationOp.Cancel)
        if (id != finishingId) return
        finishingId = null
        voiceRequest = 0
        if (frame.voice?.id == id) frame = frame.copy(voice = null)
        emit(action("dictate").put("id", id).put("op", "cancel"))
    }

    fun call(id: String, op: CallOp) {
        val voice = frame.voice ?: return
        if (closing || !frame.personal || voice.id != id || endedCall == id || !voice.allows(op)) return
        if (op == CallOp.End) endedCall = id
        emit(action("call").put("id", id).put("op", op.id))
    }

    fun interruptVoice(): Boolean {
        val voice = frame.voice
        if (voice?.live == true) call(voice.id, CallOp.End)
        else if (capture != null || finishingId != null) cancelDictation()
        else return false
        return true
    }

    fun narrate(row: ChatRow, op: NarrationOp) {
        if (closing || !frame.personal || frame.home != null || voiceBusy) return
        val current = frame.rows.find { it.id == row.id } ?: return
        if (row.version != current.version || !current.allows(op)) return
        emit(action("narrate").put("op", op.id).put("id", row.id))
    }

    fun automatic(enabled: Boolean) {
        val current = frame.automatic ?: return
        if (closing || !frame.personal || current == enabled) return
        emit(action("automatic").put("enabled", enabled))
    }

    fun compose(tool: ComposerTool) {
        if (!canCompose || (tool != ComposerTool.Add && !frame.personal)) return
        if (tool == ComposerTool.Call) {
            if (!canCall || !microphone(this, true)) return
            voiceRequest = serial + 1
            emit(action("compose").put("tool", tool.id))
            return
        }
        leave("compose", tool = tool)
    }

    fun close(full: Boolean = false) = leave(if (full) "full" else "back")

    private fun leave(kind: String, tab: MobileTab? = null, tool: ComposerTool? = null) {
        if (closing) return
        interruptVoice()
        for (input in checklists.values) {
            if (input.value.composition != null) input.edit(input.value.copy(composition = null))
        }
        if (editor.composition != null) edit(editor.copy(composition = null))
        closing = true
        awaitingHandoff = tab != null || tool != null
        val request = action(kind)
        if (tab != null) request.put("tab", tab.id)
        if (tool != null) request.put("tool", tool.id)
        emit(request)
    }

    fun retire() {
        if (!closing) interruptVoice()
        awaitingHandoff = false
        closing = true
    }
}
