package com.valuebrand.app

import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun ChatHistory(
    page: ChatPage,
    rows: Map<String, ChatRow>,
    active: Boolean,
    modifier: Modifier,
    reply: (String) -> Unit,
) {
    val frame = page.frame
    val latest = frame.rows.lastOrNull()
    val editingChecklist = page.editingChecklist
    val headerCount = if (frame.earlier) 1 else 0
    val lastIndex = frame.rows.lastIndex + headerCount
    val list = rememberLazyListState(initialFirstVisibleItemIndex = lastIndex.coerceAtLeast(0))
    val currentRows by rememberUpdatedState(rows)
    var pausedAt by remember { mutableStateOf<Pair<String, Long>?>(null) }
    fun pause() {
        if (pausedAt == null && latest != null) pausedAt = latest.id to latest.version
    }

    LaunchedEffect(list) {
        snapshotFlow {
            when {
                !list.canScrollForward -> false
                list.isScrollInProgress && list.lastScrolledBackward -> true
                else -> null
            }
        }.collect { paused ->
            if (paused == true && pausedAt == null) {
                pausedAt = page.frame.rows.lastOrNull()?.let { it.id to it.version }
            } else if (paused == false) pausedAt = null
        }
    }
    LaunchedEffect(list, active) {
        if (!active) return@LaunchedEffect
        snapshotFlow {
            val layout = list.layoutInfo
            val visible = layout.visibleItemsInfo.lastOrNull {
                it.offset < layout.viewportEndOffset && it.offset + it.size > layout.viewportStartOffset
            }
            currentRows[visible?.key as? String]?.seq
        }.collect { seq -> if (seq != null) page.read(seq) }
    }
    LaunchedEffect(active, pausedAt, latest?.id, lastIndex, editingChecklist) {
        if (!active || pausedAt != null || latest == null || editingChecklist) return@LaunchedEffect
        // Streaming text and IME resizing can change the last row after composition.
        snapshotFlow {
            val layout = list.layoutInfo
            val tail = layout.visibleItemsInfo.lastOrNull()
            when {
                tail == null || list.isScrollInProgress || pausedAt != null || !list.canScrollForward -> 0
                tail.key != latest.id -> null
                else -> tail.offset + tail.size + layout.afterContentPadding - layout.viewportEndOffset
            }
        }.collect { overflow ->
            if (overflow == null) list.scrollToItem(lastIndex)
            else if (overflow > 0) list.scrollBy(overflow.toFloat())
        }
    }

    val ambient = LocalAmbient.current
    val latestAssistantId = remember(frame.rows) { frame.rows.lastOrNull { !it.mine }?.id }
    val latestOwnId = remember(frame.rows) { frame.rows.lastOrNull { it.mine }?.id }

    Box(modifier.fillMaxWidth()) {
        LazyColumn(
            Modifier.fillMaxSize().semantics { contentDescription = frame.t("对话记录", "Conversation history") },
            state = list,
            contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp),
        ) {
            if (frame.earlier) {
                item(key = -1) {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        TextButton(enabled = page.canLoadEarlier, onClick = {
                            pause()
                            page.earlier()
                        }) {
                            Text(frame.t("加载更早的消息", "Load earlier messages"), color = ambient.ink2,
                                fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }
            items(frame.rows, key = { it.id }) { row ->
                val quote = rows[row.replyTo]
                ChatMessage(
                    page = page,
                    row = row,
                    quote = quote,
                    latestAssistant = !row.mine && row.id == latestAssistantId,
                    latestOwn = row.mine && row.id == latestOwnId,
                    active = active,
                    reply = reply,
                ) {
                    val index = frame.rows.indexOfFirst { it.id == row.replyTo }
                    if (index >= 0) {
                        pause()
                        list.requestScrollToItem(index + headerCount)
                    }
                }
            }
        }
        if (latest == null && !frame.earlier && frame.error == null) {
            Text(frame.t("今天想聊什么？", "What’s on your mind?"), Modifier.align(Alignment.Center),
                color = ambient.ink2, fontSize = 16.sp, lineHeight = 24.sp, fontWeight = FontWeight.Medium)
        }
        if (pausedAt != null && latest != null && !editingChecklist) {
            val changed = pausedAt != (latest.id to latest.version)
            PetalChip(
                onClick = { pausedAt = null },
                modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp),
                height = 38.dp,
                strong = true,
            ) {
                Icon(ChatIcon.Up, null, Modifier.size(16.dp).rotate(180f), tint = ambient.accent)
                Text(if (changed) frame.t("有新消息", "New messages") else frame.t("回到最新", "Jump to latest"),
                    color = ambient.ink, fontSize = 13.5.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}
