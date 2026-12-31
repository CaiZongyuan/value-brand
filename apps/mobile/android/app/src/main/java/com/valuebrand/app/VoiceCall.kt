package com.valuebrand.app

import android.os.SystemClock
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlin.math.abs
import kotlin.math.sqrt

@Composable
private fun ChatVoice.animateLevel(active: Boolean): Boolean {
    val scale = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
    return active && !reduced && scale > 0f
}

@Composable
internal fun VoiceLevel(voice: ChatVoice?, active: Boolean) {
    val color = MaterialTheme.colorScheme.primary
    val amplitude = when {
        !active || voice == null || voice.muted -> 0f
        !voice.animateLevel(active) -> 0.32f
        else -> sqrt(voice.level)
    }
    Canvas(Modifier.size(144.dp, 32.dp)) {
        for (i in -12..12) {
            val x = center.x + i * 5.5.dp.toPx()
            val height = amplitude * (0.45f + abs(i * 17) % 11 * 0.055f) * (1f - abs(i) / 15f)
            val half = 1.dp.toPx() + 13.dp.toPx() * height
            drawLine(color.copy(alpha = 1f - abs(i) / 20f), Offset(x, center.y - half),
                Offset(x, center.y + half), 3.dp.toPx(), StrokeCap.Round)
        }
    }
}

@Composable
internal fun VoiceCall(page: ChatPage, voice: ChatVoice, active: Boolean) = key(voice.id) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    LaunchedEffect(Unit) {
        focus.clearFocus()
        keyboard?.hide()
    }
    var captions by remember { mutableStateOf(true) }
    val tint = when (voice.pet) {
        "bonbon" -> Color(0xFFF7BE85)
        "dew" -> Color(0xFF8DCEC0)
        "iris" -> Color(0xFFBDA8E9)
        "coral" -> Color(0xFFED99AD)
        else -> colors.primaryContainer
    }
    BoxWithConstraints(Modifier.fillMaxSize().drawWithCache {
        val glow = Brush.radialGradient(listOf(tint.copy(alpha = 0.36f), Color.Transparent),
            Offset(size.width * 0.5f, size.height * 0.34f), size.maxDimension * 0.63f)
        onDrawBehind {
            drawRect(colors.surface)
            drawRect(glow)
        }
    }, contentAlignment = Alignment.Center) {
        val short = maxHeight < 460.dp
        val horizontal = short && maxWidth > 480.dp && captions
        val transcriptHeight = (maxHeight * 0.23f).coerceAtMost(196.dp)
        Column(Modifier.widthIn(max = 660.dp).fillMaxSize().padding(horizontal = 16.dp, vertical = if (short) 4.dp else 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(frame.title + frame.t(" · 实时对话", " · Voice conversation"),
                    Modifier.weight(1f).semantics { heading() }, color = colors.onSurface, fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Elapsed(active)
                IconToggleButton(checked = captions, onCheckedChange = { captions = it }) {
                    Icon(ChatIcon.Captions, frame.t("通话字幕", "Call captions"), tint = if (captions) colors.primary else colors.outline)
                }
            }
            Row(Modifier.weight(1f).fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                    CallPet(frame, voice, tint, active, Modifier.weight(1f).fillMaxWidth())
                    Text(voice.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        color = colors.onSurface, fontWeight = FontWeight.Medium, fontSize = if (short) 16.sp else 20.sp,
                        textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    VoiceLevel(voice, active)
                }
                if (horizontal) Captions(voice, Modifier.weight(1f))
            }
            if (captions && !horizontal) Captions(voice, Modifier.fillMaxWidth().height(transcriptHeight))
            Row(Modifier.fillMaxWidth().padding(vertical = if (short) 4.dp else 16.dp),
                horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.CenterVertically) {
                CallButton(if (voice.muted) ChatIcon.Muted else ChatIcon.Microphone,
                    if (voice.muted) frame.t("取消静音", "Unmute") else frame.t("麦克风静音", "Mute microphone"),
                    selected = voice.muted) {
                    page.call(voice.id, if (voice.muted) CallOp.Unmute else CallOp.Mute)
                }
                if (voice.playing) CallButton(ChatIcon.Stop, frame.t("停止播报", "Stop speaking")) {
                    page.call(voice.id, CallOp.Stop)
                }
                CallButton(ChatIcon.HangUp, frame.t("结束对话", "End conversation"), end = true) {
                    page.call(voice.id, CallOp.End)
                }
            }
        }
    }
}

@Composable
private fun Elapsed(active: Boolean) {
    val start = remember { SystemClock.elapsedRealtime() }
    var seconds by remember { mutableLongStateOf(0) }
    if (active) LaunchedEffect(start) {
        while (true) {
            val elapsed = SystemClock.elapsedRealtime() - start
            seconds = elapsed / 1000
            delay(1000 - elapsed % 1000)
        }
    }
    val label = (seconds / 60).toString() + ":" + (seconds % 60).toString().padStart(2, '0')
    Text(label, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 16.sp)
}

@Composable
private fun CallPet(frame: ChatFrame, voice: ChatVoice, tint: Color, active: Boolean, modifier: Modifier) {
    val pet = voice.pet
    val art = if (pet == null) emptyMap() else rememberCallPet(pet)
    var touched by remember(pet) { mutableStateOf(false) }
    if (touched) LaunchedEffect(Unit) {
        delay(900L)
        touched = false
    }
    val speaking = voice.speaking && voice.preview.isEmpty()
    val react = touched || speaking
    val bitmap = if (pet == null) null else if (react) art["$pet-laugh"] ?: art[pet] else art[pet]
    val level = if (voice.animateLevel(active)) sqrt(voice.level) else 0f
    BoxWithConstraints(modifier, contentAlignment = Alignment.Center) {
        val diameter = minOf(maxWidth, maxHeight, 340.dp)
        val touch = if (pet == null) Modifier else Modifier.clip(CircleShape)
            .clickable(role = Role.Button) { touched = true }
            .semantics { contentDescription = frame.t("摸摸助手", "Pet assistant") }
        Box(Modifier.size(diameter).then(touch).drawWithCache {
            val halo = Brush.radialGradient(listOf(tint, tint.copy(alpha = 0.55f), Color.Transparent))
            onDrawBehind {
                if (speaking) drawCircle(halo)
            }
        }, contentAlignment = Alignment.Center) {
            if (bitmap != null) Image(bitmap, null, Modifier.fillMaxSize(0.78f + level * 0.05f))
            else Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(diameter * 0.46f),
                tint = MaterialTheme.colorScheme.primary)
        }
    }
}

@Composable
private fun Captions(voice: ChatVoice, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.padding(10.dp).verticalScroll(rememberScrollState(), reverseScrolling = true),
        verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.Bottom),
        horizontalAlignment = Alignment.CenterHorizontally) {
        voice.sent?.let { Text(it, color = colors.onSurfaceVariant, textAlign = TextAlign.Center) }
        voice.reply?.let { Text(it, color = colors.onSurface, fontSize = 18.sp, lineHeight = 26.sp, textAlign = TextAlign.Center) }
        if (voice.preview.isNotBlank()) Text(voice.preview, color = colors.primary, textAlign = TextAlign.Center)
    }
}

@Composable
private fun CallButton(icon: ImageVector, label: String, selected: Boolean = false, end: Boolean = false, click: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val background = when {
        end -> Color(0xFFBC3447)
        selected -> colors.primary
        else -> colors.primaryContainer
    }
    val foreground = when {
        end -> Color.White
        selected -> colors.onPrimary
        else -> colors.primary
    }
    Surface(onClick = click, modifier = Modifier.size(64.dp).semantics { role = Role.Button }, shape = CircleShape,
        color = background, border = BorderStroke(1.dp, Color.White.copy(alpha = 0.3f)), shadowElevation = 2.dp) {
        Box(contentAlignment = Alignment.Center) { Icon(icon, label, Modifier.size(26.dp), tint = foreground) }
    }
}
