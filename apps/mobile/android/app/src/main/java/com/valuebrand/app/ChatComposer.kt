package com.valuebrand.app

import android.os.SystemClock
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal fun ChatRow.excerpt(): String = name + " · " + text.ifBlank {
    attachments.joinToString { it.name }
}.take(120).replace('\n', ' ')

@Composable
internal fun DestinationButton(page: ChatPage, modifier: Modifier = Modifier) {
    val frame = page.frame
    val label = frame.t("执行位置", "Run on")
    TextButton(
        onClick = { page.compose(ComposerTool.Destination) },
        enabled = page.composerReady,
        modifier = modifier.semantics {
            contentDescription = label
            if (frame.target.isNotBlank()) stateDescription = frame.target
        },
        contentPadding = PaddingValues(horizontal = 12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(frame.target.ifBlank { label }, Modifier.weight(1f, fill = false), fontSize = 13.sp,
                lineHeight = 18.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(ChatIcon.ChevronDown, null, Modifier.size(16.dp))
        }
    }
}

@Composable
internal fun ChatComposer(page: ChatPage, reply: ChatRow?, active: Boolean, compact: Boolean) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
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
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(bottom = if (compact) 4.dp else 12.dp)) {
        val warning = when {
            !frame.error.isNullOrBlank() -> frame.error
            page.retryingDraft && !page.sending -> frame.t("尚未确认送达，可重试", "Delivery unconfirmed. Retry to check.")
            else -> null
        }
        if (warning != null) {
            val backdrop = if (home) Modifier.background(colors.surface, RoundedCornerShape(16.dp)) else Modifier
            Row(backdrop.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(warning, Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
                    color = colors.error, fontSize = 14.sp, lineHeight = 18.sp,
                    maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis)
                if (!page.retryingDraft) {
                    ChatButton(ChatIcon.Refresh, frame.t("重新加载对话", "Reload conversation"), !page.closing, page::refresh)
                }
            }
        }
        if (!compact && frame.personal && !home) DestinationButton(page)
        Surface(
            shape = RoundedCornerShape(if (frame.garden) 28.dp else 20.dp),
            color = if (home) colors.surface.copy(alpha = 0.9f) else colors.surface,
            border = when {
                focused -> BorderStroke(2.dp, colors.primary)
                home -> BorderStroke(1.dp, Color.White.copy(alpha = if (frame.home?.phase == GardenMode.Night) 0.25f else 0.8f))
                else -> BorderStroke(1.dp, colors.outline)
            },
            shadowElevation = 4.dp,
        ) {
            Column(Modifier.padding(4.dp)) {
                if (frame.draft.replyTo != null) {
                    Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(reply?.excerpt() ?: frame.t("原消息不可用，请取消引用", "Original unavailable. Remove this reply."),
                            Modifier.weight(1f), color = colors.primary, fontSize = 14.sp,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        ChatButton(ChatIcon.Close, frame.t("取消引用", "Cancel reply"), page.canCompose) {
                            page.reply(null)
                            page.showKeyboard()
                        }
                    }
                }
                Row(verticalAlignment = Alignment.Bottom) {
                    if (!home) AddButton(page)
                    Box(Modifier.weight(1f).dictationGesture(page, active)) {
                        if (page.holdMode) HoldButton(page) else BasicTextField(
                            value = page.editor,
                            onValueChange = { value ->
                                if (home && page.editor.text != value.text) page.wakeGarden(SystemClock.uptimeMillis())
                                page.edit(value)
                            },
                            modifier = Modifier.fillMaxWidth().padding(horizontal = if (home) 14.dp else 4.dp)
                                .focusRequester(input).onFocusChanged { focused = it.isFocused }
                                .semantics { contentDescription = frame.t("输入消息", "Message") },
                            textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
                            cursorBrush = SolidColor(colors.primary),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Default),
                            readOnly = !page.canCompose,
                            maxLines = if (compact) 2 else if (home) 4 else 5,
                            decorationBox = { field ->
                                Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 12.dp),
                                    contentAlignment = Alignment.CenterStart) {
                                    if (page.editor.text.isEmpty()) {
                                        Text(frame.t("输入消息…", "Write a message…"), color = colors.onSurfaceVariant,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    field()
                                }
                            },
                        )
                    }
                    if (!home) SendButtons(page)
                }
                if (home) Row(verticalAlignment = Alignment.CenterVertically) {
                    AddButton(page)
                    Box(Modifier.weight(1f)) { DestinationButton(page) }
                    SendButtons(page)
                }
            }
        }
    }
}

@Composable
private fun AddButton(page: ChatPage) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    FilledTonalIconButton(
        onClick = { page.compose(ComposerTool.Add) },
        enabled = page.composerReady,
        colors = IconButtonDefaults.filledTonalIconButtonColors(
            containerColor = colors.primaryContainer, contentColor = colors.primary,
        ),
    ) {
        val add = if (frame.personal) frame.t("添加到对话", "Add to conversation") else frame.t("添加附件", "Attach files")
        Icon(ChatIcon.Add, add, Modifier.size(22.dp))
    }
}

@Composable
private fun SendButtons(page: ChatPage) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    if (frame.personal) {
        val label = if (page.holdMode) frame.t("切换键盘输入", "Switch to keyboard")
            else frame.t("切换语音输入", "Switch to voice input")
        val enabled = if (page.holdMode) page.composerReady else page.dictationReady
        ChatButton(if (page.holdMode) ChatIcon.Keyboard else ChatIcon.Microphone, label, enabled, page::toggleVoiceInput)
    }
    val call = page.showCall
    FilledIconButton(
        onClick = { if (call) page.compose(ComposerTool.Call) else page.send() },
        enabled = call || page.sendReady,
    ) {
        when {
            call -> Icon(ChatIcon.Waveform, frame.t("开始实时对话", "Start voice conversation"))
            page.sending -> CircularProgressIndicator(
                Modifier.size(20.dp).semantics { contentDescription = frame.t("正在发送", "Sending") },
                color = colors.primary, strokeWidth = 2.dp,
            )
            page.retryingDraft -> Icon(ChatIcon.Refresh, frame.t("重试发送", "Retry send"))
            else -> Icon(ChatIcon.Up, frame.t("发送", "Send"))
        }
    }
}
