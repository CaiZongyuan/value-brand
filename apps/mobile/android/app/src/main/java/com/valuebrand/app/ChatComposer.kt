package com.valuebrand.app

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal fun ChatRow.excerpt(): String = name + " · " + text.ifBlank {
    attachments.joinToString { it.name }
}.take(120).replace('\n', ' ')

/** Where this turn runs, shown as an inline `cloud` tag inside the field. */
@Composable
internal fun DestinationButton(page: ChatPage, modifier: Modifier = Modifier) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val label = frame.t("执行位置", "Run on")
    val source = remember { MutableInteractionSource() }
    Box(modifier.heightIn(min = 48.dp).widthIn(min = 48.dp)
        .clickable(source, null, enabled = page.composerReady, role = Role.Button) { page.compose(ComposerTool.Destination) }
        .semantics {
            contentDescription = label
            if (frame.target.isNotBlank()) stateDescription = frame.target
        }, contentAlignment = Alignment.Center) {
        Row(Modifier.height(28.dp).clip(CircleShape).background(ambient.cloud).indication(source, ripple())
            .padding(start = 8.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            Icon(ChatIcon.Device, null, Modifier.size(14.dp), tint = ambient.ink2)
            Text(frame.target.ifBlank { label }, Modifier.weight(1f, fill = false), color = ambient.ink2, fontSize = 12.sp,
                lineHeight = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(ChatIcon.ChevronDown, null, Modifier.size(12.dp), tint = ambient.ink3)
        }
    }
}

@Composable
internal fun ChatComposer(page: ChatPage, reply: ChatRow?, active: Boolean, compact: Boolean) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    val ambient = LocalAmbient.current
    val home = frame.home != null
    val input = remember { FocusRequester() }
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(page.holdMode, page.requestKeyboard, page.voiceBusy, active) {
        if (page.holdMode) {
            focus.clearFocus()
            keyboard?.hide()
        } else if (page.requestKeyboard && active && !page.voiceBusy) {
            page.requestKeyboard = false
            input.requestFocus()
            keyboard?.show()
        }
    }
    var focused by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(bottom = if (compact) 4.dp else 10.dp)) {
        val warning = when {
            !frame.error.isNullOrBlank() -> frame.error
            page.retryingDraft && !page.sending -> frame.t("尚未确认送达，可重试", "Delivery unconfirmed. Retry to check.")
            else -> null
        }
        if (warning != null) {
            Row(Modifier.padding(horizontal = 2.dp).padding(bottom = 8.dp).fillMaxWidth()
                .petal(RoundedCornerShape(18.dp), strong = true).padding(start = 14.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(warning, Modifier.weight(1f).padding(vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = colors.error, fontSize = 14.sp, lineHeight = 19.sp,
                    maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis)
                if (!page.retryingDraft) {
                    ChatButton(ChatIcon.Refresh, frame.t("重新加载对话", "Reload conversation"), !page.closing,
                        tint = ambient.ink2, onClick = page::refresh)
                }
            }
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            val add = if (frame.personal) frame.t("添加到对话", "Add to conversation") else frame.t("添加附件", "Attach files")
            PetalIconButton(ChatIcon.Add, add, page.composerReady, size = 52.dp, iconSize = 22.dp) {
                page.compose(ComposerTool.Add)
            }
            val shape = RoundedCornerShape(26.dp)
            val material = if (page.holdMode) Modifier.cloudWell(shape) else Modifier.petal(shape, strong = true, level = 2)
            val ring = if (focused) Modifier.border(1.5.dp, ambient.soft, shape) else Modifier
            Column(Modifier.weight(1f).heightIn(min = 52.dp).then(material).then(ring)) {
                if (frame.draft.replyTo != null) {
                    Row(Modifier.padding(start = 16.dp, top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(width = 2.dp, height = 16.dp).background(ambient.accent.copy(alpha = 0.6f), CircleShape))
                        Text(reply?.excerpt() ?: frame.t("原消息不可用，请取消引用", "Original unavailable. Remove this reply."),
                            Modifier.weight(1f).padding(start = 8.dp), color = ambient.ink2, fontSize = 13.sp, lineHeight = 18.sp,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        ChatButton(ChatIcon.Close, frame.t("取消引用", "Cancel reply"), page.canCompose, 16.dp, ambient.ink3) {
                            page.reply(null)
                            page.showKeyboard()
                        }
                    }
                }
                Row(Modifier.heightIn(min = 52.dp).padding(start = if (page.holdMode) 4.dp else 18.dp, end = 2.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f).dictationGesture(page, active)) {
                        if (page.holdMode) HoldButton(page) else BasicTextField(
                            value = page.editor,
                            onValueChange = { value ->
                                if (home && page.editor.text != value.text) page.wakeGarden(SystemClock.uptimeMillis())
                                page.edit(value)
                            },
                            modifier = Modifier.fillMaxWidth()
                                .focusRequester(input).onFocusChanged { focused = it.isFocused }
                                .semantics { contentDescription = frame.t("输入消息", "Message") },
                            textStyle = TextStyle(color = ambient.ink, fontSize = 16.sp, lineHeight = 22.sp),
                            cursorBrush = SolidColor(ambient.accent),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Default),
                            readOnly = !page.canCompose,
                            maxLines = if (compact) 2 else if (home) 4 else 5,
                            decorationBox = { field ->
                                Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 13.dp),
                                    contentAlignment = Alignment.CenterStart) {
                                    if (page.editor.text.isEmpty()) {
                                        val hint = if (frame.personal) frame.t("和 " + frame.title + " 聊聊…", "Chat with " + frame.title + "…")
                                            else frame.t("输入消息…", "Write a message…")
                                        Text(hint, color = ambient.ink3, fontSize = 16.sp, lineHeight = 22.sp,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    field()
                                }
                            },
                        )
                    }
                    if (frame.personal) DestinationButton(page, Modifier.widthIn(max = 108.dp))
                    ComposerAction(page)
                }
            }
        }
    }
}

/** The field's trailing control morphs in place: microphone, dew send, sending, retry. */
@Composable
private fun ComposerAction(page: ChatPage) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val empty = page.editor.text.isEmpty()
    if (frame.personal && (page.holdMode || (empty && !page.sending && !page.retryingDraft))) {
        val label = if (page.holdMode) frame.t("切换键盘输入", "Switch to keyboard")
            else frame.t("切换语音输入", "Switch to voice input")
        val enabled = if (page.holdMode) page.composerReady else page.dictationReady
        ChatButton(if (page.holdMode) ChatIcon.Keyboard else ChatIcon.Microphone, label, enabled, tint = ambient.ink2,
            onClick = page::toggleVoiceInput)
    }
    when {
        page.showCall -> ChatButton(ChatIcon.Waveform, frame.t("开始实时对话", "Start voice conversation"),
            tint = ambient.ink2) { page.compose(ComposerTool.Call) }
        page.sending -> Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(
                Modifier.size(22.dp).semantics { contentDescription = frame.t("正在发送", "Sending") },
                color = ambient.dew, trackColor = ambient.wash, strokeWidth = 2.dp,
            )
        }
        page.retryingDraft -> DewButton(ChatIcon.Refresh, frame.t("重试发送", "Retry send"), page.sendReady, onClick = page::send)
        frame.personal && empty -> Unit
        else -> DewButton(ChatIcon.Up, frame.t("发送", "Send"), page.sendReady, onClick = page::send)
    }
}
