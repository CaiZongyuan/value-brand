package com.valuebrand.app

import android.content.ClipData
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.util.Locale

@Composable
internal fun ChatMessage(page: ChatPage, row: ChatRow, quote: ChatRow?, reply: (String) -> Unit, locate: () -> Unit) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    val side = if (row.mine) Alignment.End else Alignment.Start
    Column(Modifier.fillMaxWidth().padding(top = 12.dp).semantics { isTraversalGroup = true }, horizontalAlignment = side) {
        val conversation = frame.roomKind == "group" || frame.roomKind == "direct"
        if (!row.mine || conversation) {
            Text(row.name, Modifier.padding(bottom = 4.dp), color = colors.primary, fontWeight = FontWeight.SemiBold,
                fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Box(Modifier.fillMaxWidth(if (row.mine) 0.9f else 1f), contentAlignment = Alignment.CenterEnd) {
            val bubble = if (row.mine) Modifier.background(colors.primaryContainer,
                RoundedCornerShape(20.dp, 20.dp, 8.dp, 20.dp)).padding(horizontal = 16.dp, vertical = 12.dp)
                else Modifier.fillMaxWidth()
            Column(bubble) {
                if (quote != null && (row.mine || conversation)) {
                    TextButton(onClick = locate) {
                        Text(quote.excerpt(), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                for (file in row.attachments) {
                    TextButton(onClick = { page.close(full = true) }, enabled = !page.closing) {
                        Column {
                            Text(file.name, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            val size = remember(file.size, frame.locale) {
                                NumberFormat.getIntegerInstance(Locale.forLanguageTag(frame.locale)).format(file.size)
                            }
                            Text(frame.t("在完整对话中查看附件 · ", "View attachment in full chat · ") + size +
                                frame.t(" 字节", " bytes"), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                for (step in row.toolSteps) {
                    val status = when (step.status) {
                        "running" -> frame.t("进行中", "Running")
                        "failed" -> frame.t("失败", "Failed")
                        else -> frame.t("已完成", "Done")
                    }
                    Text(step.name + " · " + status, Modifier.padding(vertical = 4.dp),
                        color = if (step.status == "failed") colors.error else colors.onSurfaceVariant,
                        fontSize = 14.sp, lineHeight = 20.sp)
                }
                val checklist = page.checklist(row.id)
                if (checklist == null) MessageText(row)
                else ChecklistMessage(frame, checklist) { MessageText(row) }
            }
        }
        MessageActions(page, row, reply)
    }
}

@Composable
private fun MessageText(row: ChatRow) {
    if (row.text.isEmpty()) return
    SelectionContainer {
        if (row.mine) Text(row.text, color = MaterialTheme.colorScheme.onSurface, fontSize = 16.sp, lineHeight = 25.sp)
        else Column { ChatMarkdown(row.text) }
    }
}

@Composable
internal fun AutoReadButton(page: ChatPage) {
    val frame = page.frame
    val enabled = frame.automatic ?: return
    val label = if (enabled) frame.t("关闭自动朗读", "Disable auto-read") else frame.t("开启自动朗读", "Enable auto-read")
    ChatButton(if (enabled) ChatIcon.Read else ChatIcon.Silent, label, !page.closing) { page.automatic(!enabled) }
}

@Composable
private fun NarrationButtons(page: ChatPage, row: ChatRow) {
    val frame = page.frame
    val suffix = " · " + row.seq
    val enabled = !page.closing && !page.voiceBusy
    when (row.narration) {
        "idle" -> ChatButton(ChatIcon.Read, frame.t("朗读回复", "Read aloud") + suffix, enabled) {
            page.narrate(row, NarrationOp.Start)
        }
        "playing" -> ChatButton(ChatIcon.Pause, frame.t("暂停朗读", "Pause reading") + suffix, enabled) {
            page.narrate(row, NarrationOp.Pause)
        }
        "paused" -> ChatButton(ChatIcon.Play, frame.t("继续朗读", "Resume reading") + suffix, enabled) {
            page.narrate(row, NarrationOp.Resume)
        }
    }
    if (row.allows(NarrationOp.Stop)) {
        ChatButton(ChatIcon.Stop, frame.t("停止朗读", "Stop reading") + suffix, enabled) { page.narrate(row, NarrationOp.Stop) }
    }
}

@Composable
private fun MessageActions(page: ChatPage, row: ChatRow, reply: (String) -> Unit) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    if (copied) LaunchedEffect(Unit) {
        delay(1600)
        copied = false
    }
    val status = when {
        copied -> frame.t("已复制", "Copied")
        row.status == "streaming" -> frame.t("处理中…", "Working…")
        row.status == "stopped" -> frame.t("已停止", "Stopped")
        row.status == "failed" -> frame.t("回复未完成", "Reply incomplete")
        row.mine -> frame.t("已送达", "Delivered")
        else -> ""
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (status.isNotEmpty()) {
            Text(status, Modifier.weight(1f, fill = false).semantics { liveRegion = LiveRegionMode.Polite },
                color = if (row.status == "failed") colors.error else colors.onSurfaceVariant,
                fontSize = 13.sp, lineHeight = 18.sp)
        }
        if (row.stopAllowed) {
            ChatButton(ChatIcon.Stop, frame.t("停止回复 · ", "Stop reply from ") + row.name, page.canControl) {
                page.control(row.id, stop = true)
            }
        }
        if (row.status != "streaming") {
            if (row.text.isNotEmpty()) {
                ChatButton(ChatIcon.Copy, frame.t("复制", "Copy")) {
                    scope.launch {
                        clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(row.name, row.text)))
                        copied = true
                    }
                }
            }
            ChatButton(ChatIcon.Reply, frame.t("引用回复", "Reply"), page.canCompose) { reply(row.id) }
            if (row.narration != null) NarrationButtons(page, row)
        }
        if (row.regenerateAllowed) {
            ChatButton(ChatIcon.Refresh, frame.t("重新生成", "Regenerate"), page.canControl) {
                page.control(row.id, stop = false)
            }
        }
    }
}
