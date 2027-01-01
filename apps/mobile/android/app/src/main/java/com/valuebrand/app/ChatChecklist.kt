package com.valuebrand.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.maxTextLength
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun ChecklistMessage(frame: ChatFrame, input: ChatPage.ChecklistEditor, original: @Composable () -> Unit) {
    val ambient = LocalAmbient.current
    when (val list = input.state) {
        ChatChecklist.Loading -> Text(frame.t("正在加载清单…", "Loading checklist…"),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = ambient.ink2, fontSize = 14.sp)
        ChatChecklist.Available -> {
            original()
            PetalChip(onClick = input::use, enabled = input.canAct, height = 36.dp) {
                Text(frame.t("在本机使用清单", "Use checklist on this device"), color = ambient.accent,
                    fontSize = 13.5.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
            }
        }
        is ChatChecklist.Ready -> {
            val shape = RoundedCornerShape(if (frame.garden) 22.dp else 16.dp)
            Column(Modifier.fillMaxWidth().petal(shape, strong = true, level = 1).padding(16.dp)) {
                ChecklistSummary(frame, list)
                for (item in list.items) key(item.id) {
                    ChecklistEntry(frame, input, item)
                }
                ChecklistField(frame, input, list.full)
                if (list.error != null) ChecklistError(frame, input, list.error)
                var expanded by remember(input) { mutableStateOf(false) }
                FlowRow(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.SpaceBetween,
                    itemVerticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = { expanded = !expanded }) {
                        Text(
                            if (expanded) frame.t("收起原回复", "Hide original reply") else frame.t("查看原回复", "View original reply"),
                            color = ambient.ink2, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                        )
                    }
                    if (list.saved) {
                        Row(
                            Modifier.padding(horizontal = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(ChatIcon.Check, null, Modifier.size(15.dp), tint = Air.leaf)
                            Text(frame.t("已保存到应用", "Saved to apps"), color = ambient.accent,
                                fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
                        }
                    } else {
                        AirPrimaryButton(frame.t("保存到应用", "Save to apps"), enabled = input.canSave, onClick = input::save)
                    }
                }
                if (expanded) {
                    Box(Modifier.padding(top = 8.dp)) { original() }
                }
            }
        }
    }
}

/** Fioly Air primary button: light sky gradient wash with deep sky text (or classic tint). */
@Composable
private fun AirPrimaryButton(label: String, enabled: Boolean, onClick: () -> Unit) {
    val ambient = LocalAmbient.current
    val fill = when {
        !enabled -> Brush.horizontalGradient(listOf(ambient.cloud, ambient.cloud))
        ambient.serif || ambient.night -> Brush.horizontalGradient(listOf(ambient.wash, ambient.wash))
        else -> Brush.horizontalGradient(listOf(Color(0xFFEAF2FF), Color(0xFFD9E7FD)))
    }
    val textColor = when {
        !enabled -> ambient.ink3
        ambient.serif || ambient.night -> ambient.accent
        else -> Color(0xFF2A5FC2)
    }
    Box(
        Modifier.heightIn(min = 48.dp).clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.height(36.dp).clip(CircleShape).background(fill)
                .border(0.5.dp, if (enabled) ambient.soft.copy(alpha = 0.6f) else ambient.hair, CircleShape)
                .padding(horizontal = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(label, color = textColor, fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
        }
    }
}

@Composable
private fun ChecklistSummary(frame: ChatFrame, list: ChatChecklist.Ready) {
    val ambient = LocalAmbient.current
    val done = list.items.count { it.checked }
    val count = "$done/${list.items.size}"
    val fraction = done.toFloat() / list.items.size.coerceAtLeast(1)
    Text(list.title, Modifier.semantics { heading() }, color = ambient.ink, fontSize = 17.sp, lineHeight = 24.sp,
        fontWeight = FontWeight.Medium)
    FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(frame.t("已完成 $count", "$count done"), color = ambient.accent, fontSize = 12.5.sp, lineHeight = 16.sp,
            fontWeight = FontWeight.Medium)
        val hint = if (list.pending && list.error == null) frame.t("正在保存到本机…", "Saving on this device…")
            else frame.t("更改仅保存在本机", "Edits stay on this device")
        Text(hint, color = ambient.ink3, fontSize = 12.sp, lineHeight = 16.sp)
    }
    Box(
        Modifier.fillMaxWidth().padding(vertical = 10.dp).height(3.dp).clip(CircleShape).background(ambient.hair)
            .clearAndSetSemantics {},
    ) {
        if (fraction > 0f) {
            Box(
                Modifier.fillMaxWidth(fraction).fillMaxHeight().clip(CircleShape)
                    .background(Brush.horizontalGradient(listOf(ambient.soft, ambient.dew))),
            )
        }
    }
}

@Composable
private fun ChecklistEntry(frame: ChatFrame, input: ChatPage.ChecklistEditor, item: ChecklistItem) {
    val ambient = LocalAmbient.current
    Row(verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).toggleable(value = item.checked, enabled = input.canChange, role = Role.Checkbox,
                onValueChange = { input.check(item.id, it) }).heightIn(min = 48.dp).padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Checkbox(
                checked = item.checked,
                onCheckedChange = null,
                enabled = input.canChange,
                colors = CheckboxDefaults.colors(
                    checkedColor = ambient.dew,
                    uncheckedColor = ambient.ink3,
                    checkmarkColor = Color.White,
                ),
            )
            Text(
                item.text,
                Modifier.padding(start = 10.dp),
                color = if (item.checked) ambient.ink3 else ambient.ink,
                fontSize = 15.sp, lineHeight = 22.sp,
                textDecoration = if (item.checked) TextDecoration.LineThrough else TextDecoration.None,
            )
        }
        ChatButton(ChatIcon.Close, frame.t("移除「${item.text}」", "Remove “${item.text}”"), input.canChange,
            iconSize = 18.dp, tint = ambient.ink3) {
            input.remove(item.id)
        }
    }
}

@Composable
private fun ChecklistField(frame: ChatFrame, input: ChatPage.ChecklistEditor, full: Boolean) {
    val ambient = LocalAmbient.current
    val shape = RoundedCornerShape(14.dp)
    val label = frame.t("添加一项", "Add an item")
    var focused by remember { mutableStateOf(false) }
    val fieldBackground = if (focused && !ambient.night) Modifier.background(Color.White, shape)
        else Modifier.cloudWell(shape)
    val ring = if (focused) Modifier.border(1.5.dp, ambient.soft, shape) else Modifier
    Row(
        Modifier.fillMaxWidth().padding(top = 6.dp).heightIn(min = 48.dp).then(fieldBackground).then(ring)
            .padding(start = 14.dp, end = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BasicTextField(
            value = input.value,
            onValueChange = input::edit,
            modifier = Modifier.weight(1f).onFocusChanged {
                focused = it.isFocused
                input.focused = it.isFocused
            }.semantics {
                contentDescription = label
                maxTextLength = CHECKLIST_ITEM_LENGTH
            },
            textStyle = TextStyle(color = ambient.ink, fontSize = 15.sp, lineHeight = 21.sp),
            cursorBrush = SolidColor(ambient.accent),
            readOnly = !input.canEdit,
            singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { input.add() }),
            decorationBox = { inner ->
                Box(Modifier.fillMaxWidth().padding(vertical = 12.dp), contentAlignment = Alignment.CenterStart) {
                    if (input.value.text.isEmpty()) {
                        Text(label, color = ambient.ink3, fontSize = 15.sp, lineHeight = 21.sp)
                    }
                    inner()
                }
            },
        )
        ChatButton(
            ChatIcon.Add,
            frame.t("添加到清单", "Add to checklist"),
            enabled = input.canAdd,
            iconSize = 20.dp,
            tint = if (input.canAdd) ambient.accent else ambient.ink3,
            onClick = input::add,
        )
    }
    if (full || input.tooLong) {
        val limit = if (full) frame.t("最多 $CHECKLIST_CAPACITY 项", "Limit of $CHECKLIST_CAPACITY items")
            else frame.t("每项最多 $CHECKLIST_ITEM_LENGTH 个字符", "Limit of $CHECKLIST_ITEM_LENGTH characters per item")
        Text(limit, Modifier.padding(top = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
            color = ambient.ink2, fontSize = 12.sp, lineHeight = 16.sp)
    }
}

@Composable
private fun ChecklistError(frame: ChatFrame, input: ChatPage.ChecklistEditor, error: String) {
    val ambient = LocalAmbient.current
    val message = if (error == "save") frame.t("更改尚未保存。", "Changes haven’t been saved.")
        else frame.t("清单已在别处更改。", "This checklist changed elsewhere.")
    Text(message, Modifier.padding(top = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
        color = MaterialTheme.colorScheme.error, fontSize = 14.sp, lineHeight = 20.sp)
    FlowRow {
        if (error == "save") {
            TextButton(onClick = input::retry, enabled = input.canAct) {
                Text(frame.t("重试保存", "Retry save"), color = ambient.accent, fontWeight = FontWeight.Medium)
            }
        }
        TextButton(onClick = input::reload, enabled = input.canAct) {
            Text(frame.t("放弃更改并重新加载", "Discard edits and reload"), color = ambient.ink2, fontWeight = FontWeight.Medium)
        }
    }
}
