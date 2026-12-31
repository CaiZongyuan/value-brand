package com.valuebrand.app

import java.util.UUID

internal enum class DictationOp(val id: String) { Send("send"), Edit("edit"), Cancel("cancel") }
internal enum class CallOp(val id: String) { Mute("mute"), Unmute("unmute"), Stop("stop"), End("end") }
internal enum class NarrationOp(val id: String) { Start("start"), Pause("pause"), Resume("resume"), Stop("stop") }

internal data class Dictation(
    val text: String,
    val replyTo: String?,
    val held: Boolean,
    val id: String = UUID.randomUUID().toString(),
) {
    val canSend get() = held && text.isEmpty() && replyTo == null

    fun release(dx: Float, dy: Float) = when {
        dy <= -48f -> DictationOp.Cancel
        !canSend || dx >= 56f -> DictationOp.Edit
        else -> DictationOp.Send
    }
}

internal fun ChatVoice.allows(op: CallOp): Boolean = live && when (op) {
    CallOp.Mute -> !muted && phase != "ended"
    CallOp.Unmute -> muted
    CallOp.Stop -> playing
    CallOp.End -> true
}

internal fun ChatRow.allows(op: NarrationOp): Boolean = !mine && status == "sent" && when (op) {
    NarrationOp.Start -> narration == "idle"
    NarrationOp.Pause -> narration == "playing"
    NarrationOp.Resume -> narration == "paused"
    NarrationOp.Stop -> narration == "playing" || narration == "paused"
}
