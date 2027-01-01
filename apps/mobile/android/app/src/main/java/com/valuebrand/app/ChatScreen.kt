package com.valuebrand.app

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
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
    val palette = chatPalette(frame.garden, frame.dark, home?.phase ?: frame.light)
    val background = when {
        home == null -> Modifier.chatBackground(palette)
        active && !home.reduced -> Modifier.gardenInput(page, motion)
        else -> Modifier
    }
    AirTheme(palette) {
        val voice = frame.voice
        if (voice != null && voice.live) {
            VoiceCall(page, voice, active)
            return@AirTheme
        }
        BoxWithConstraints(Modifier.fillMaxSize().then(background), contentAlignment = Alignment.TopCenter) {
            val compact = maxHeight < 320.dp
            val showPrompts = maxHeight >= 440.dp && page.showPrompts
            val art = if (home != null) rememberGardenArt(home) else emptyMap()
            if (home != null) GardenLandscape(home, art, motion, active && !page.closing && !page.voiceBusy)
            Column(Modifier.widthIn(max = 760.dp).fillMaxSize()) {
                if (home != null) {
                    GardenHero(page, home, art, motion, Modifier.weight(1f))
                    if (showPrompts) GardenPrompts(page, home)
                } else {
                    ChatHeader(page, compact, active)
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
private fun ChatHeader(page: ChatPage, compact: Boolean, active: Boolean) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val working = frame.rows.any { it.status == "streaming" }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = if (compact) 0.dp else 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        PetalIconButton(ChatIcon.Back, frame.backLabel, enabled = !page.closing) { page.close() }
        if (!compact && frame.personal) ChatAvatar(working, active)
        Column(Modifier.weight(1f).padding(start = 4.dp)) {
            Text(frame.title, Modifier.semantics { heading() }, color = ambient.ink,
                fontSize = 17.sp, lineHeight = 24.sp, fontWeight = FontWeight.Medium,
                fontFamily = if (ambient.serif) FontFamily.Serif else FontFamily.SansSerif,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (frame.connection.isNotBlank()) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    if (working) Box(Modifier.size(6.dp).drawBehind {
                        drawCircle(Brush.radialGradient(listOf(ambient.dew.copy(alpha = 0.6f), Color.Transparent),
                            center, 6.dp.toPx()), 6.dp.toPx())
                        drawCircle(ambient.dew)
                    })
                    Text(frame.connection, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = ambient.ink2,
                        fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        AutoReadButton(page)
        PetalIconButton(ChatIcon.Expand, frame.t("完整对话", "Full chat"), !page.closing) { page.close(full = true) }
    }
}

/** The assistant's mark in a white circle. A turning sky arc marks a reply in progress. */
@Composable
private fun ChatAvatar(working: Boolean, active: Boolean) {
    val ambient = LocalAmbient.current
    val angle = if (working && active) {
        val transition = rememberInfiniteTransition(label = "ThinkingArc")
        val sweep by transition.animateFloat(
            initialValue = -60f, targetValue = 300f,
            animationSpec = infiniteRepeatable(tween(1800, easing = LinearEasing)), label = "ArcAngle",
        )
        sweep
    } else -60f
    Box(Modifier.size(34.dp).drawBehind {
        val radius = size.minDimension / 2
        drawCircle(ambient.shadow.copy(alpha = 0.1f), radius + 1.dp.toPx(), center + Offset(0f, 1.5.dp.toPx()))
        drawCircle(if (ambient.night) Color.White.copy(alpha = 0.92f) else Color.White, radius)
        drawCircle(ambient.hair, radius, style = Stroke(0.5.dp.toPx()))
        if (working) {
            val inset = -3.dp.toPx()
            drawArc(ambient.soft, angle, 270f, false, Offset(inset, inset),
                Size(size.width - 2 * inset, size.height - 2 * inset), style = Stroke(1.5.dp.toPx(), cap = StrokeCap.Round))
        }
    }, contentAlignment = Alignment.Center) {
        Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(20.dp),
            tint = if (ambient.serif) ambient.accent else Air.sky600)
    }
}
