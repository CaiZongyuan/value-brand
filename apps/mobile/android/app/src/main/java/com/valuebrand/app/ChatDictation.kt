package com.valuebrand.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToUp
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun Modifier.dictationGesture(page: ChatPage, active: Boolean): Modifier {
    val view = LocalView.current
    val orientation = LocalConfiguration.current.orientation
    var origin by remember { mutableStateOf(Offset.Zero) }
    val frame = page.frame
    val positioned = onGloballyPositioned { origin = it.positionInWindow() }
    // Preview and level updates must not restart the gesture. IME resizing can move the field under a still finger.
    return positioned.pointerInput(page, active, orientation, frame.roomKind, frame.home != null, frame.locale) {
        if (!active) return@pointerInput
        awaitEachGesture {
            val down = awaitFirstDown(pass = PointerEventPass.Initial)
            if (!page.canDictate || (!page.holdMode && page.editor.text.isNotEmpty())) {
                return@awaitEachGesture
            }
            down.consume()
            val start = origin + down.position
            val tap = withTimeoutOrNull(280L) {
                while (true) {
                    val change = awaitPointerEvent(PointerEventPass.Initial).changes.singleOrNull() ?: break
                    if (change.id != down.id || change.isConsumed) break
                    val up = change.changedToUp()
                    change.consume()
                    if ((origin + change.position - start).getDistance() > 14.dp.toPx()) break
                    if (up) return@withTimeoutOrNull true
                }
                false
            }
            if (!view.hasWindowFocus()) return@awaitEachGesture
            if (tap != null) {
                if (tap && !page.holdMode) page.showKeyboard()
                return@awaitEachGesture
            }
            if (!page.holdMode && page.editor.text.isNotEmpty()) return@awaitEachGesture
            val id = page.startDictation() ?: return@awaitEachGesture
            try {
                while (page.capture?.id == id) {
                    val change = awaitPointerEvent(PointerEventPass.Initial).changes.singleOrNull() ?: break
                    if (change.id != down.id || change.isConsumed || !view.hasWindowFocus()) break
                    val delta = origin + change.position - start
                    page.dragDictation(id, delta.x / density, delta.y / density)
                    val up = change.changedToUp()
                    change.consume()
                    if (up) {
                        page.finishDictation(id, page.releaseOp)
                        break
                    }
                }
            } finally {
                page.finishDictation(id, DictationOp.Cancel)
            }
        }
    }
}

@Composable
internal fun HoldButton(page: ChatPage) {
    val ambient = LocalAmbient.current
    val holding = page.capture?.held == true
    val label = if (holding) {
        if (page.releaseOp == DictationOp.Cancel) page.frame.t("松开取消", "Release to cancel")
        else page.frame.t("松开发送 · 上滑取消", "Release to send · Slide up to cancel")
    } else {
        page.frame.t("按住说话", "Hold to talk")
    }
    Box(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(CircleShape)
            .clickable(enabled = page.canDictate, role = Role.Button) { page.startDictation(held = false) },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            color = if (holding && page.releaseOp == DictationOp.Cancel) Air.rose else ambient.ink,
            fontWeight = FontWeight.Medium, fontSize = 15.sp, lineHeight = 20.sp,
            maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun DictationFeedback(page: ChatPage, voice: ChatVoice?, active: Boolean, modifier: Modifier) {
    val frame = page.frame
    val input = page.capture
    val ambient = LocalAmbient.current
    val cancelling = input?.held == true && page.releaseOp == DictationOp.Cancel
    val prompt = when {
        input?.held != true -> voice?.status ?: frame.t("正在准备麦克风…", "Preparing microphone…")
        page.releaseOp == DictationOp.Cancel -> frame.t("松开取消", "Release to cancel")
        page.releaseOp == DictationOp.Edit -> frame.t("松开转文字", "Release to edit")
        else -> frame.t("松开发送", "Release to send")
    }
    val shape = RoundedCornerShape(28.dp)
    Box(
        modifier.widthIn(max = 400.dp).fillMaxWidth().padding(horizontal = 24.dp)
            .petal(shape, strong = true, level = 2),
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (voice != null && voice.preview.isNotBlank()) {
                Text(voice.preview, color = ambient.ink, fontSize = 16.sp, lineHeight = 24.sp,
                    textAlign = TextAlign.Center, maxLines = 3, overflow = TextOverflow.Ellipsis)
            } else if (input?.held == true && voice != null) {
                Text(voice.status, color = ambient.ink2, fontSize = 14.sp, lineHeight = 20.sp, textAlign = TextAlign.Center)
            }
            Box(
                Modifier.fillMaxWidth().cloudWell(RoundedCornerShape(18.dp)).padding(vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                VoiceLevel(voice, active)
            }
            Text(
                prompt,
                Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = if (cancelling) Air.rose else ambient.accent,
                fontSize = 15.sp, lineHeight = 22.sp, fontWeight = FontWeight.Medium, textAlign = TextAlign.Center,
            )
            if (input?.held == true) {
                val hint = if (input.canSend) frame.t("上滑取消 · 右滑转文字", "Slide up to cancel · Right to edit")
                    else frame.t("上滑取消", "Slide up to cancel")
                Text(hint, color = ambient.ink3, textAlign = TextAlign.Center, fontSize = 12.5.sp, lineHeight = 16.sp)
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TextButton(onClick = { page.cancelDictation(input?.id ?: voice?.id) }) {
                        Text(frame.t("取消听写", "Cancel dictation"), color = ambient.ink2, fontWeight = FontWeight.Medium)
                    }
                    if (input != null) TextButton(onClick = { page.finishDictation(input.id, DictationOp.Edit) }) {
                        Text(frame.t("完成听写", "Finish dictation"), color = ambient.accent, fontWeight = FontWeight.Medium)
                    }
                }
            }
        }
    }
}
