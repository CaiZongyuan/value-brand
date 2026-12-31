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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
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
    val rows = remember(frame.rows) { frame.rows.associateBy { it.id } }
    val active = resumed && LocalWindowInfo.current.isWindowFocused
    val orientation = LocalConfiguration.current.orientation
    DisposableEffect(page, active, orientation) {
        onDispose { if (active) page.cancelDictation() }
    }
    val home = frame.home
    val motion = remember(page, home != null) { GardenMotion() }
    val background = when {
        home == null -> Modifier.chatBackground(frame.garden, frame.dark)
        active && !home.reduced -> Modifier.gardenInput(page, motion)
        else -> Modifier
    }
    val colors = remember(frame.garden, frame.dark, home?.phase) {
        if (home != null) gardenColors(home.phase) else chatColors(frame.garden, frame.dark)
    }
    MaterialTheme(colorScheme = colors) {
        val voice = frame.voice
        if (voice != null && voice.live) {
            VoiceCall(page, voice, active)
            return@MaterialTheme
        }
        BoxWithConstraints(Modifier.fillMaxSize().then(background), contentAlignment = Alignment.TopCenter) {
            val compact = maxHeight < 320.dp
            val showPrompts = maxHeight >= 440.dp && page.canPrompt
            val art = if (home != null) rememberGardenArt(home) else emptyMap()
            if (home != null) GardenLandscape(home, art, motion, active && !page.closing && !page.voiceBusy)
            Column(Modifier.widthIn(max = 760.dp).fillMaxSize()) {
                if (home != null) {
                    GardenHero(page, home, art, motion, Modifier.weight(1f))
                    if (showPrompts) GardenPrompts(page, home)
                } else {
                    ChatHeader(page, compact)
                    ChatHistory(page, rows, active, Modifier.weight(1f)) { id ->
                        page.reply(id)
                        page.showKeyboard()
                    }
                }
                ChatComposer(page, rows[frame.draft.replyTo], active, compact)
                if (!keyboardVisible && frame.tabs.isNotEmpty()) ChatNavigation(page)
            }
            if (page.capture != null || voice != null) {
                DictationFeedback(page, voice, active, Modifier.align(Alignment.Center))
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
            if (frame.connection.isNotBlank()) {
                Text(frame.connection, color = colors.onSurfaceVariant, fontSize = 13.sp, lineHeight = 17.sp,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (compact && frame.personal) DestinationButton(page, Modifier.widthIn(max = 96.dp))
        AutoReadButton(page)
        if (compact && frame.automatic != null) {
            ChatButton(ChatIcon.Expand, frame.t("完整对话", "Full chat"), !page.closing) { page.close(full = true) }
        } else TextButton(onClick = { page.close(full = true) }, enabled = !page.closing) {
            Text(frame.t("完整对话", "Full chat"), maxLines = 1)
        }
    }
}
