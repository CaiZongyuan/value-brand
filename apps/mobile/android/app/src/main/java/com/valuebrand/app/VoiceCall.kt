package com.valuebrand.app

import android.os.SystemClock
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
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
    val color = LocalAmbient.current.dew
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

private enum class CallStage { Listening, Thinking, Answering }

private fun ChatVoice.callStage(): CallStage = when {
    speaking || playing -> CallStage.Answering
    phase == "preparing" || phase == "finishing" -> CallStage.Thinking
    else -> CallStage.Listening
}

@Composable
internal fun VoiceCall(page: ChatPage, voice: ChatVoice, active: Boolean) = key(voice.id) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    LaunchedEffect(Unit) {
        focus.clearFocus()
        keyboard?.hide()
    }
    var captions by remember { mutableStateOf(true) }
    val hasCaptions = !voice.sent.isNullOrBlank() || !voice.reply.isNullOrBlank() || voice.preview.isNotBlank()
    BoxWithConstraints(
        Modifier.fillMaxSize().drawWithCache {
            val sky = Brush.verticalGradient(
                0f to ambient.a1, 0.36f to ambient.a2, 0.64f to ambient.a3, 0.92f to ambient.paper, 1f to ambient.paper,
            )
            val sun = Brush.radialGradient(
                listOf(ambient.glow, Color.Transparent),
                Offset(size.width * 0.85f, size.height * 0.14f),
                size.maxDimension * 0.56f,
            )
            val grain = grainBrush()
            onDrawBehind {
                drawRect(ambient.paper)
                drawRect(sky)
                drawRect(sun)
                drawGrain(grain)
            }
        },
        contentAlignment = Alignment.Center,
    ) {
        val short = maxHeight < 460.dp
        val horizontal = short && maxWidth > 480.dp && captions && hasCaptions
        val transcriptHeight = (maxHeight * 0.22f).coerceIn(104.dp, 188.dp)
        Column(
            Modifier.widthIn(max = 660.dp).fillMaxSize().padding(horizontal = 18.dp, vertical = if (short) 4.dp else 14.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 44.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
            ) {
                Text(
                    frame.title + frame.t(" · 通话中", " · Voice call"),
                    Modifier.semantics { heading() },
                    color = ambient.ink2, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Text(" · ", color = ambient.ink3, fontSize = 13.sp)
                Elapsed(active)
            }
            Row(Modifier.weight(1f).fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                    CallPet(frame, voice, active, Modifier.weight(1f).fillMaxWidth())
                    CallStateChips(frame, voice.callStage())
                    if (voice.status.isNotBlank()) {
                        Text(
                            voice.status,
                            Modifier.padding(top = 6.dp).semantics { liveRegion = LiveRegionMode.Polite },
                            color = ambient.ink2, fontSize = 12.5.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium,
                            textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (horizontal) CaptionsCard(frame, voice, Modifier.weight(1f).padding(start = 12.dp))
            }
            if (captions && !horizontal && hasCaptions) {
                Spacer(Modifier.height(12.dp))
                CaptionsCard(frame, voice, Modifier.fillMaxWidth().heightIn(min = 96.dp, max = transcriptHeight))
            }
            Row(
                Modifier.fillMaxWidth().padding(top = if (short) 8.dp else 20.dp, bottom = if (short) 6.dp else 18.dp),
                horizontalArrangement = Arrangement.spacedBy(20.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PetalIconButton(
                    icon = ChatIcon.Captions,
                    label = frame.t("通话字幕", "Call captions"),
                    strong = true,
                    size = 60.dp,
                    iconSize = 22.dp,
                    tint = if (captions) ambient.accent else ambient.ink,
                    fill = if (captions) ambient.wash else null,
                    modifier = Modifier.semantics { selected = captions },
                ) { captions = !captions }
                PetalIconButton(
                    icon = if (voice.muted) ChatIcon.Muted else ChatIcon.Microphone,
                    label = if (voice.muted) frame.t("取消静音", "Unmute") else frame.t("麦克风静音", "Mute microphone"),
                    strong = true,
                    size = 60.dp,
                    iconSize = 22.dp,
                    tint = if (voice.muted) ambient.accent else ambient.ink,
                    fill = if (voice.muted) ambient.wash else null,
                    modifier = Modifier.semantics { selected = voice.muted },
                ) {
                    page.call(voice.id, if (voice.muted) CallOp.Unmute else CallOp.Mute)
                }
                DewButton(
                    icon = ChatIcon.HangUp,
                    label = frame.t("结束对话", "End conversation"),
                    size = 60.dp,
                    kind = Dew.Rose,
                    iconSize = 24.dp,
                ) {
                    page.call(voice.id, CallOp.End)
                }
                if (voice.playing) {
                    PetalIconButton(
                        icon = ChatIcon.Stop,
                        label = frame.t("停止播报", "Stop speaking"),
                        strong = true,
                        size = 60.dp,
                        iconSize = 22.dp,
                    ) {
                        page.call(voice.id, CallOp.Stop)
                    }
                } else {
                    PetalIconButton(
                        icon = ChatIcon.NewTopic,
                        label = frame.t("转文字", "Switch to text"),
                        strong = true,
                        size = 60.dp,
                        iconSize = 22.dp,
                    ) {
                        page.showKeyboard()
                        page.call(voice.id, CallOp.End)
                    }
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
    val label = (seconds / 60).toString().padStart(2, '0') + ":" + (seconds % 60).toString().padStart(2, '0')
    Text(label, color = LocalAmbient.current.ink2, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
}

@Composable
private fun CallStateChips(frame: ChatFrame, current: CallStage) {
    val ambient = LocalAmbient.current
    val stages = listOf(
        Triple(CallStage.Listening, frame.t("在听", "Listening"), Air.leaf),
        Triple(CallStage.Thinking, frame.t("思考", "Thinking"), ambient.dew),
        Triple(CallStage.Answering, frame.t("回答", "Answering"), Air.pollen),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        for ((stage, label, dotColor) in stages) {
            val on = stage == current
            val surface = if (on) Modifier.petal(CircleShape, strong = true) else Modifier
            Row(
                Modifier.height(28.dp).then(surface).padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (on) {
                    Box(Modifier.size(6.dp).drawBehind {
                        drawCircle(Brush.radialGradient(listOf(dotColor.copy(alpha = 0.65f), Color.Transparent),
                            center, 6.dp.toPx()), 6.dp.toPx())
                        drawCircle(dotColor)
                    })
                }
                Text(label, color = if (on) ambient.ink else ambient.ink2, fontSize = 12.sp, lineHeight = 16.sp,
                    fontWeight = FontWeight.Medium)
            }
        }
    }
}

@Composable
private fun CallPet(frame: ChatFrame, voice: ChatVoice, active: Boolean, modifier: Modifier) {
    val ambient = LocalAmbient.current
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
        val diameter = minOf(maxWidth, maxHeight, 330.dp)
        val petSize = (diameter * 0.46f).coerceIn(88.dp, 154.dp)
        val touch = if (pet == null) Modifier else Modifier.clip(CircleShape)
            .clickable(role = Role.Button) { touched = true }
            .semantics { contentDescription = frame.t("摸摸助手", "Pet assistant") }
        Box(
            Modifier.size(diameter).drawBehind {
                val base = size.minDimension / 2
                // Three concentric translucent rings expanding with volume.
                val ringSpecs = listOf(
                    Triple(0.64f * (1f + level * 0.06f), if (ambient.night) 0.46f else 0.90f, true),
                    Triple(0.81f * (1f + level * 0.10f), if (ambient.night) 0.30f else 0.60f, false),
                    Triple(0.98f * (1f + level * 0.14f), if (ambient.night) 0.18f else 0.35f, false),
                )
                for ((ratio, alpha, fillInner) in ringSpecs) {
                    val radius = (base * ratio).coerceAtMost(base * 1.08f)
                    if (fillInner) {
                        drawCircle(Color.White.copy(alpha = if (ambient.night) 0.06f else 0.15f), radius)
                    }
                    drawCircle(Color.White.copy(alpha = alpha), radius, style = Stroke(1.dp.toPx()))
                }
                val haloRadius = base * if (speaking) (0.78f + level * 0.14f) else 0.72f
                val haloAlpha = if (speaking) 0.92f else 0.68f
                val halo = if (ambient.night) {
                    listOf(0f to Color(0x52BEC6FF), 0.45f to Color(0x1C96A0F0), 1f to Color.Transparent)
                } else {
                    listOf(0f to ambient.glow.copy(alpha = ambient.glow.alpha * haloAlpha), 1f to Color.Transparent)
                }
                drawCircle(Brush.radialGradient(*halo.toTypedArray(), center = center, radius = haloRadius), haloRadius)
            },
            contentAlignment = Alignment.Center,
        ) {
            Box(Modifier.size(petSize).then(touch), contentAlignment = Alignment.Center) {
                if (bitmap != null) {
                    Image(bitmap, null, Modifier.fillMaxSize(0.94f + level * 0.05f))
                } else {
                    Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(petSize * 0.56f),
                        tint = ambient.accent)
                }
            }
        }
    }
}

@Composable
private fun CaptionsCard(frame: ChatFrame, voice: ChatVoice, modifier: Modifier) {
    val ambient = LocalAmbient.current
    val shape = RoundedCornerShape(26.dp)
    Box(modifier.petal(shape, strong = true, level = 1)) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState(), reverseScrolling = true)
                .padding(horizontal = 18.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.Bottom),
        ) {
            val sent = voice.sent?.takeIf { it.isNotBlank() }
            val reply = voice.reply?.takeIf { it.isNotBlank() }
            val preview = voice.preview.takeIf { it.isNotBlank() }
            if (sent != null) {
                Text(frame.t("你", "You"), color = ambient.ink3, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium)
                if (reply == null && preview != null) {
                    val combined = buildAnnotatedString {
                        withStyle(SpanStyle(color = ambient.ink)) { append(sent) }
                        withStyle(SpanStyle(color = ambient.ink3)) { append(preview) }
                    }
                    Text(combined, fontSize = 17.sp, lineHeight = 26.sp)
                } else {
                    Text(sent, color = if (reply != null) ambient.ink2 else ambient.ink, fontSize = 16.sp, lineHeight = 24.sp)
                }
            }
            if (reply != null) {
                Text(frame.title, color = ambient.ink3, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium)
                Text(reply, color = ambient.ink, fontSize = 17.sp, lineHeight = 26.sp)
            }
            if (preview != null && (sent == null || reply != null)) {
                if (sent == null) {
                    Text(frame.t("你", "You"), color = ambient.ink3, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium)
                }
                Text(preview, color = ambient.ink3, fontSize = 17.sp, lineHeight = 26.sp)
            }
        }
    }
}
