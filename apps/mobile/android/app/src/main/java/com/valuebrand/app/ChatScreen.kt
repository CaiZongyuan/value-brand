package com.valuebrand.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal fun ChatFrame.t(chinese: String, english: String) = if (locale == "en") english else chinese

internal val ChatFrame.backLabel get() = when {
    roomKind == "direct" || roomKind == "group" -> t("返回消息", "Back to messages")
    roomKind == "main" && garden -> t("返回花园", "Back to garden")
    else -> t("返回", "Back")
}

@Composable
internal fun ChatScreen(page: ChatPage, resumed: Boolean, keyboardVisible: Boolean) {
    val frame = page.frame
    val input = remember { FocusRequester() }
    val rows = remember(frame.rows) { frame.rows.associateBy { it.id } }
    val active = resumed && LocalWindowInfo.current.isWindowFocused
    MaterialTheme(colorScheme = chatColors(frame.garden, frame.dark)) {
        BoxWithConstraints(Modifier.fillMaxSize().chatBackground(frame.garden, frame.dark), contentAlignment = Alignment.TopCenter) {
            val compact = maxHeight < 320.dp
            Column(Modifier.widthIn(max = 760.dp).fillMaxSize()) {
                ChatHeader(page, compact)
                ChatHistory(page, rows, active, Modifier.weight(1f)) { id ->
                    page.reply(id)
                    input.requestFocus()
                }
                ChatComposer(page, rows[frame.draft.replyTo], input, compact)
                if (!keyboardVisible && frame.tabs.isNotEmpty()) ChatNavigation(page)
            }
        }
    }
}

@Composable
private fun ChatHeader(page: ChatPage, compact: Boolean) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        ChatButton(ChatIcon.Back, frame.backLabel, enabled = !page.closing) {
            page.close()
        }
        Column(Modifier.weight(1f)) {
            Text(frame.title, Modifier.semantics { heading() }, color = colors.onSurface,
                fontSize = 20.sp, fontWeight = FontWeight.SemiBold,
                fontFamily = if (frame.garden) FontFamily.SansSerif else FontFamily.Serif,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            val status = if (compact) listOf(frame.connection, frame.target).filter { it.isNotBlank() }.joinToString(" · ")
                else frame.connection
            if (status.isNotBlank()) {
                Text(status, color = colors.onSurfaceVariant, fontSize = 13.sp, lineHeight = 17.sp,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        TextButton(onClick = { page.close(full = true) }, enabled = !page.closing) {
            Text(frame.t("完整对话", "Full chat"), maxLines = 1)
        }
    }
}
