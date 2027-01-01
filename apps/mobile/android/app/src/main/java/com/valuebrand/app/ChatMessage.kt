package com.valuebrand.app

import android.content.ClipData
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.customActions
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

private val ownBubbleShape = RoundedCornerShape(22.dp, 22.dp, 8.dp, 22.dp)

@Composable
internal fun ChatMessage(
    page: ChatPage,
    row: ChatRow,
    quote: ChatRow?,
    latestAssistant: Boolean,
    latestOwn: Boolean,
    active: Boolean,
    reply: (String) -> Unit,
    locate: () -> Unit,
) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember(row.id) { mutableStateOf(false) }
    var revealed by remember(row.id) { mutableStateOf(false) }
    if (copied) LaunchedEffect(Unit) {
        delay(1600)
        copied = false
    }
    fun copyText() {
        scope.launch {
            clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(row.name, row.text)))
            copied = true
        }
    }
    val urgent = row.stopAllowed || row.status == "stopped" || row.status == "failed" ||
        (row.narration != null && row.narration != "idle")
    val showActions = latestAssistant || urgent || revealed
    val a11yActions = remember(
        row.id, row.version, row.status, row.text, row.narration, row.stopAllowed, row.regenerateAllowed,
        page.canControl, page.canCompose, page.closing, page.voiceBusy, frame.locale,
    ) {
        buildList {
            if (row.stopAllowed && page.canControl) {
                add(CustomAccessibilityAction(frame.t("停止回复 · ", "Stop reply from ") + row.name) {
                    page.control(row.id, stop = true)
                    true
                })
            }
            if (row.status != "streaming") {
                if (row.text.isNotEmpty()) {
                    add(CustomAccessibilityAction(frame.t("复制", "Copy")) {
                        copyText()
                        true
                    })
                }
                if (page.canCompose) {
                    add(CustomAccessibilityAction(frame.t("引用回复", "Reply")) {
                        reply(row.id)
                        true
                    })
                }
                if (row.narration != null && !page.closing && !page.voiceBusy) {
                    val suffix = " · " + row.seq
                    when (row.narration) {
                        "idle" -> add(CustomAccessibilityAction(frame.t("朗读回复", "Read aloud") + suffix) {
                            page.narrate(row, NarrationOp.Start)
                            true
                        })
                        "playing" -> add(CustomAccessibilityAction(frame.t("暂停朗读", "Pause reading") + suffix) {
                            page.narrate(row, NarrationOp.Pause)
                            true
                        })
                        "paused" -> add(CustomAccessibilityAction(frame.t("继续朗读", "Resume reading") + suffix) {
                            page.narrate(row, NarrationOp.Resume)
                            true
                        })
                    }
                    if (row.allows(NarrationOp.Stop)) {
                        add(CustomAccessibilityAction(frame.t("停止朗读", "Stop reading") + suffix) {
                            page.narrate(row, NarrationOp.Stop)
                            true
                        })
                    }
                }
            }
            if (row.regenerateAllowed && page.canControl) {
                add(CustomAccessibilityAction(frame.t("重新生成", "Regenerate")) {
                    page.control(row.id, stop = false)
                    true
                })
            }
        }
    }

    val side = if (row.mine) Alignment.End else Alignment.Start
    val conversation = frame.roomKind == "group" || frame.roomKind == "direct"
    Column(
        Modifier.fillMaxWidth().padding(top = if (row.mine) 12.dp else 8.dp).semantics {
            isTraversalGroup = true
            if (!showActions && a11yActions.isNotEmpty()) customActions = a11yActions
        },
        horizontalAlignment = side,
    ) {
        if (conversation) {
            Text(row.name, Modifier.padding(bottom = 4.dp), color = ambient.ink2, fontWeight = FontWeight.Medium,
                fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        val pressInteraction = remember { MutableInteractionSource() }
        val longPress = if (!latestAssistant && !urgent) {
            Modifier.combinedClickable(
                interactionSource = pressInteraction,
                indication = null,
                onClick = { if (revealed) revealed = false },
                onLongClick = { revealed = !revealed },
            )
        } else Modifier
        Box(
            Modifier.fillMaxWidth(if (row.mine) 0.82f else 1f),
            contentAlignment = if (row.mine) Alignment.CenterEnd else Alignment.CenterStart,
        ) {
            val surface = if (row.mine) {
                Modifier.petal(ownBubbleShape, fill = ambient.bubble).then(longPress)
                    .padding(horizontal = 16.dp, vertical = 11.dp)
            } else {
                Modifier.fillMaxWidth().then(longPress)
            }
            Column(surface, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (quote != null && (row.mine || conversation)) {
                    Row(
                        Modifier.clip(RoundedCornerShape(12.dp)).background(ambient.cloud)
                            .clickable(role = Role.Button, onClick = locate)
                            .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(ChatIcon.Reply, null, Modifier.size(14.dp), tint = ambient.ink3)
                        Text(quote.excerpt(), color = ambient.ink2, fontSize = 13.sp, lineHeight = 18.sp,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                for (file in row.attachments) {
                    Row(
                        Modifier.clip(RoundedCornerShape(14.dp)).background(ambient.cloud)
                            .clickable(enabled = !page.closing, role = Role.Button) { page.close(full = true) }
                            .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(Modifier.weight(1f, fill = false)) {
                            Text(file.name, color = ambient.ink, fontSize = 14.sp, lineHeight = 20.sp,
                                fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            val size = remember(file.size, frame.locale) {
                                NumberFormat.getIntegerInstance(Locale.forLanguageTag(frame.locale)).format(file.size)
                            }
                            Text(frame.t("在完整对话中查看附件 · ", "View attachment in full chat · ") + size +
                                frame.t(" 字节", " bytes"), color = ambient.ink3, fontSize = 12.sp, lineHeight = 16.sp)
                        }
                        Icon(ChatIcon.ChevronRight, null, Modifier.size(16.dp), tint = ambient.ink3)
                    }
                }
                if (row.toolSteps.isNotEmpty()) ToolSteps(frame, row.toolSteps, active)
                val checklist = page.checklist(row.id)
                if (checklist == null) MessageText(row, selectable = showActions)
                else ChecklistMessage(frame, checklist) { MessageText(row, selectable = showActions) }
            }
        }
        MessageActions(page, row, latestOwn, copied, showActions, ::copyText, reply)
    }
}

@Composable
private fun ToolSteps(frame: ChatFrame, steps: List<ChatStep>, active: Boolean) {
    val ambient = LocalAmbient.current
    val colors = MaterialTheme.colorScheme
    val running = steps.filter { it.status == "running" }
    val finished = steps.filter { it.status != "running" }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (step in running) {
            RunningToolCard(frame, step, active)
        }
        for (step in finished) {
            val failed = step.status == "failed"
            val label = if (failed) frame.t("失败", "Failed") else frame.t("已完成", "Done")
            Row(
                Modifier.padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(if (failed) ChatIcon.Close else ChatIcon.Check, null, Modifier.size(14.dp),
                    tint = if (failed) colors.error else ambient.ink3)
                Text(step.name + " · " + label, color = if (failed) colors.error else ambient.ink3,
                    fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

/** Petal progress card with a spinner, title, step status, 3dp gradient bar and soft ambient glow beneath. */
@Composable
private fun RunningToolCard(frame: ChatFrame, step: ChatStep, active: Boolean) {
    val ambient = LocalAmbient.current
    val shape = RoundedCornerShape(22.dp)
    val spin: Float
    val travel: Float
    if (active) {
        val transition = rememberInfiniteTransition(label = "ToolStep")
        val angle by transition.animateFloat(
            initialValue = 0f, targetValue = 360f,
            animationSpec = infiniteRepeatable(tween(1400, easing = LinearEasing)), label = "Spinner",
        )
        val slide by transition.animateFloat(
            initialValue = 0f, targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(1800, easing = LinearEasing)), label = "Track",
        )
        spin = angle
        travel = slide
    } else {
        spin = 0f
        travel = 0.25f
    }
    Row(
        Modifier.fillMaxWidth().padding(bottom = 10.dp).drawBehind {
            val leftTint = if (ambient.serif) ambient.accent.copy(alpha = 0.22f) else Color(0x476F97E8)
            val rightTint = if (ambient.serif) ambient.accent.copy(alpha = 0.14f) else Color(0x38BE96E6)
            val glowLeft = Brush.radialGradient(
                listOf(leftTint, Color.Transparent),
                Offset(size.width * 0.3f, size.height + 2.dp.toPx()),
                (size.width * 0.45f).coerceAtLeast(1f),
            )
            val glowRight = Brush.radialGradient(
                listOf(rightTint, Color.Transparent),
                Offset(size.width * 0.72f, size.height + 2.dp.toPx()),
                (size.width * 0.4f).coerceAtLeast(1f),
            )
            val bandTop = size.height - 10.dp.toPx()
            val bandHeight = 26.dp.toPx()
            drawOval(glowLeft, Offset(20.dp.toPx(), bandTop), Size((size.width - 40.dp.toPx()).coerceAtLeast(1f), bandHeight))
            drawOval(glowRight, Offset(20.dp.toPx(), bandTop), Size((size.width - 40.dp.toPx()).coerceAtLeast(1f), bandHeight))
        }.petal(shape, strong = true, level = 1).padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Canvas(Modifier.size(30.dp)) {
            val stroke = 2.dp.toPx()
            val inset = stroke / 2
            val arcSize = Size(size.width - stroke, size.height - stroke)
            drawArc(ambient.wash, 0f, 360f, false, Offset(inset, inset), arcSize, style = Stroke(stroke))
            drawArc(ambient.dew, spin - 90f, 110f, false, Offset(inset, inset), arcSize,
                style = Stroke(stroke, cap = StrokeCap.Round))
        }
        Column(Modifier.weight(1f)) {
            Text(step.name, color = ambient.ink, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(frame.t("进行中", "Running"), Modifier.padding(top = 1.dp), color = ambient.ink2,
                fontSize = 12.sp, lineHeight = 16.sp)
            Box(Modifier.fillMaxWidth().padding(top = 8.dp).height(3.dp).clip(CircleShape).background(ambient.hair)) {
                Canvas(Modifier.fillMaxSize()) {
                    val barWidth = size.width * 0.45f
                    val startX = (size.width + barWidth) * travel - barWidth
                    val brush = Brush.horizontalGradient(
                        listOf(ambient.soft, ambient.dew, Color(0xFFC9DBFB)),
                        startX = startX, endX = startX + barWidth,
                    )
                    drawRect(brush, Offset(startX, 0f), Size(barWidth, size.height))
                }
            }
        }
    }
}

@Composable
private fun MessageText(row: ChatRow, selectable: Boolean) {
    if (row.text.isEmpty()) return
    val ambient = LocalAmbient.current
    val body: @Composable () -> Unit = {
        if (row.mine) {
            Text(row.text, color = ambient.ink, fontSize = 15.5.sp, lineHeight = 24.sp)
        } else {
            Column { ChatMarkdown(row.text) }
        }
    }
    if (selectable) SelectionContainer(content = body) else body()
}

@Composable
internal fun AutoReadButton(page: ChatPage) {
    val frame = page.frame
    val enabled = frame.automatic ?: return
    val ambient = LocalAmbient.current
    val label = if (enabled) frame.t("关闭自动朗读", "Disable auto-read") else frame.t("开启自动朗读", "Enable auto-read")
    PetalIconButton(
        icon = if (enabled) ChatIcon.Read else ChatIcon.Silent,
        label = label,
        enabled = !page.closing,
        tint = if (enabled) ambient.ink else ambient.ink3,
        onClick = { page.automatic(!enabled) },
    )
}

@Composable
private fun NarrationButtons(page: ChatPage, row: ChatRow) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val suffix = " · " + row.seq
    val enabled = !page.closing && !page.voiceBusy
    when (row.narration) {
        "idle" -> ChatButton(ChatIcon.Read, frame.t("朗读回复", "Read aloud") + suffix, enabled, 18.dp, ambient.ink3) {
            page.narrate(row, NarrationOp.Start)
        }
        "playing" -> ChatButton(ChatIcon.Pause, frame.t("暂停朗读", "Pause reading") + suffix, enabled, 18.dp, ambient.accent) {
            page.narrate(row, NarrationOp.Pause)
        }
        "paused" -> ChatButton(ChatIcon.Play, frame.t("继续朗读", "Resume reading") + suffix, enabled, 18.dp, ambient.accent) {
            page.narrate(row, NarrationOp.Resume)
        }
    }
    if (row.allows(NarrationOp.Stop)) {
        ChatButton(ChatIcon.Stop, frame.t("停止朗读", "Stop reading") + suffix, enabled, 18.dp, ambient.accent) {
            page.narrate(row, NarrationOp.Stop)
        }
    }
}

@Composable
private fun MessageActions(
    page: ChatPage,
    row: ChatRow,
    latestOwn: Boolean,
    copied: Boolean,
    showActions: Boolean,
    copy: () -> Unit,
    reply: (String) -> Unit,
) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    val ambient = LocalAmbient.current
    val status = when {
        copied -> frame.t("已复制", "Copied")
        row.status == "streaming" -> frame.t("处理中…", "Working…")
        row.status == "stopped" -> frame.t("已停止", "Stopped")
        row.status == "failed" -> frame.t("回复未完成", "Reply incomplete")
        row.mine && latestOwn -> frame.t("已送达", "Delivered")
        else -> ""
    }
    if (status.isEmpty() && !showActions) return
    val flushIcons = !row.mine && status.isEmpty() && showActions
    Row(
        Modifier.padding(top = if (row.mine) 4.dp else 2.dp).offset(x = if (flushIcons) (-12).dp else 0.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (status.isNotEmpty()) {
            Text(
                status,
                Modifier.weight(1f, fill = false).padding(end = if (showActions) 4.dp else 0.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = if (row.status == "failed") colors.error else ambient.ink3,
                fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium,
            )
        }
        if (!showActions) return
        if (row.stopAllowed) {
            ChatButton(ChatIcon.Stop, frame.t("停止回复 · ", "Stop reply from ") + row.name, page.canControl, 18.dp, ambient.ink2) {
                page.control(row.id, stop = true)
            }
        }
        if (row.status != "streaming") {
            if (row.text.isNotEmpty()) {
                ChatButton(ChatIcon.Copy, frame.t("复制", "Copy"), iconSize = 18.dp, tint = ambient.ink3, onClick = copy)
            }
            if (row.narration != null) NarrationButtons(page, row)
            ChatButton(ChatIcon.Reply, frame.t("引用回复", "Reply"), page.canCompose, 18.dp, ambient.ink3) { reply(row.id) }
        }
        if (row.regenerateAllowed) {
            ChatButton(ChatIcon.Refresh, frame.t("重新生成", "Regenerate"), page.canControl, 18.dp, ambient.ink3) {
                page.control(row.id, stop = false)
            }
        }
    }
}
