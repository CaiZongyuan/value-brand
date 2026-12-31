package com.valuebrand.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.maxTextLength
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp

@Composable
internal fun ChecklistMessage(frame: ChatFrame, input: ChatPage.ChecklistEditor, original: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    when (val list = input.state) {
        ChatChecklist.Loading -> Text(frame.t("正在加载清单…", "Loading checklist…"),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.onSurfaceVariant)
        ChatChecklist.Available -> {
            original()
            TextButton(onClick = input::use, enabled = input.canAct) {
                Text(frame.t("在本机使用清单", "Use checklist on this device"))
            }
        }
        is ChatChecklist.Ready -> Surface(
            shape = RoundedCornerShape(if (frame.garden) 24.dp else 16.dp),
            color = colors.surface.copy(alpha = if (frame.garden) 0.88f else 1f),
            contentColor = colors.onSurface,
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp)) {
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
                        Text(if (expanded) frame.t("收起原回复", "Hide original reply") else frame.t("查看原回复", "View original reply"))
                    }
                    if (list.saved) {
                        Text(frame.t("已保存到应用", "Saved to apps"), Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            color = colors.primary, style = MaterialTheme.typography.labelLarge)
                    } else {
                        Button(onClick = input::save, enabled = input.canSave) {
                            Text(frame.t("保存到应用", "Save to apps"))
                        }
                    }
                }
                if (expanded) original()
            }
        }
    }
}

@Composable
private fun ChecklistSummary(frame: ChatFrame, list: ChatChecklist.Ready) {
    val colors = MaterialTheme.colorScheme
    val done = list.items.count { it.checked }
    val count = "$done/${list.items.size}"
    Text(list.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold)
    FlowRow(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(frame.t("已完成 $count", "$count done"), color = colors.primary, style = MaterialTheme.typography.labelLarge)
        val hint = if (list.pending && list.error == null) frame.t("正在保存到本机…", "Saving on this device…")
            else frame.t("更改仅保存在本机", "Edits stay on this device")
        Text(hint, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
    }
    LinearProgressIndicator(
        progress = { done.toFloat() / list.items.size.coerceAtLeast(1) },
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp).clearAndSetSemantics {},
        trackColor = colors.primaryContainer,
    )
}

@Composable
private fun ChecklistEntry(frame: ChatFrame, input: ChatPage.ChecklistEditor, item: ChecklistItem) {
    val colors = MaterialTheme.colorScheme
    Row(verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).toggleable(value = item.checked, enabled = input.canChange, role = Role.Checkbox,
            onValueChange = { input.check(item.id, it) }).heightIn(min = 48.dp).padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Checkbox(checked = item.checked, onCheckedChange = null, enabled = input.canChange)
            Text(item.text, Modifier.padding(start = 12.dp), style = MaterialTheme.typography.bodyLarge,
                color = if (item.checked) colors.onSurfaceVariant else colors.onSurface,
                textDecoration = if (item.checked) TextDecoration.LineThrough else TextDecoration.None)
        }
        ChatButton(ChatIcon.Close, frame.t("移除「${item.text}」", "Remove “${item.text}”"), input.canChange) {
            input.remove(item.id)
        }
    }
}

@Composable
private fun ChecklistField(frame: ChatFrame, input: ChatPage.ChecklistEditor, full: Boolean) {
    OutlinedTextField(
        value = input.value,
        onValueChange = input::edit,
        modifier = Modifier.fillMaxWidth().onFocusChanged { input.focused = it.isFocused }
            .semantics { maxTextLength = CHECKLIST_ITEM_LENGTH },
        label = { Text(frame.t("添加一项", "Add an item")) },
        readOnly = !input.canEdit,
        singleLine = true,
        shape = RoundedCornerShape(12.dp),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { input.add() }),
        trailingIcon = {
            FilledIconButton(onClick = input::add, enabled = input.canAdd) {
                Icon(ChatIcon.Add, frame.t("添加到清单", "Add to checklist"), Modifier.size(20.dp))
            }
        },
    )
    if (full || input.tooLong) {
        val limit = if (full) frame.t("最多 $CHECKLIST_CAPACITY 项", "Limit of $CHECKLIST_CAPACITY items")
            else frame.t("每项最多 $CHECKLIST_ITEM_LENGTH 个字符", "Limit of $CHECKLIST_ITEM_LENGTH characters per item")
        Text(limit,
            Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun ChecklistError(frame: ChatFrame, input: ChatPage.ChecklistEditor, error: String) {
    val message = if (error == "save") frame.t("更改尚未保存。", "Changes haven’t been saved.")
        else frame.t("清单已在别处更改。", "This checklist changed elsewhere.")
    Text(message, Modifier.padding(top = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
        color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
    FlowRow {
        if (error == "save") {
            TextButton(onClick = input::retry, enabled = input.canAct) { Text(frame.t("重试保存", "Retry save")) }
        }
        TextButton(onClick = input::reload, enabled = input.canAct) {
            Text(frame.t("放弃更改并重新加载", "Discard edits and reload"))
        }
    }
}
