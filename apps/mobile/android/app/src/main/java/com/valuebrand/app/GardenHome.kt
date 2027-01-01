package com.valuebrand.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun GardenHero(
    page: ChatPage,
    home: GardenHome,
    art: Map<String, ImageBitmap>,
    motion: GardenMotion,
    modifier: Modifier,
) {
    var lightPanel by rememberSaveable { mutableStateOf(false) }
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val short = maxHeight < 325.dp
        val spacing = if (short) 0.dp else (maxHeight * 0.02f).coerceAtMost(14.dp)
        val inset = (maxWidth * 0.066f).coerceIn(18.dp, 36.dp)
        val heading = if (short) 24f else (maxWidth.value * 0.077f).coerceIn(26f, 30f)
        val size = (maxHeight * 0.27f).coerceIn(88.dp, 140.dp)
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).heightIn(min = maxHeight),
            verticalArrangement = Arrangement.SpaceBetween) {
            Column {
                GardenHeader(page, home)
                Column(Modifier.padding(horizontal = inset).padding(top = spacing)) {
                    LightLabel(page, home) { lightPanel = true }
                    Text(home.greeting, Modifier.semantics { heading() }, color = LocalAmbient.current.ink,
                        fontSize = heading.sp, lineHeight = (heading * 1.27f).sp, fontWeight = FontWeight.Medium,
                        letterSpacing = (-0.01f * heading).sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    GardenStatus(page, home, Modifier.padding(top = if (short) 0.dp else 4.dp))
                }
            }
            if (!short) GardenCompanion(page, home, art, motion, size)
            Spacer(Modifier.size(4.dp))
        }
    }
    if (lightPanel) LightPanel(page, home) { lightPanel = false }
}

@Composable
private fun GardenHeader(page: ChatPage, home: GardenHome) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp).padding(top = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(0.dp), verticalAlignment = Alignment.CenterVertically) {
        PetalIconButton(ChatIcon.Menu, frame.t("菜单", "Menu"), !page.closing) { page.garden(GardenAction.Topics) }
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            Row(Modifier.clip(CircleShape).clickable(enabled = !page.closing, role = Role.Button) {
                page.garden(GardenAction.Profile)
            }.semantics {
                contentDescription = frame.t("打开" + frame.title + "的助手主页", "Open " + frame.title + "’s assistant profile")
            }.heightIn(min = 48.dp).padding(start = 8.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(frame.title, Modifier.weight(1f, fill = false), fontSize = 17.sp, lineHeight = 24.sp,
                    fontWeight = FontWeight.Medium, color = ambient.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(ChatIcon.ChevronDown, null, Modifier.padding(start = 2.dp).size(18.dp), tint = ambient.ink2)
            }
        }
        PetalIconButton(ChatIcon.Bell, frame.t("待跟进", "Follow-ups"), !page.closing, badge = !home.notice.isNullOrBlank()) {
            page.garden(GardenAction.Follow)
        }
        PetalIconButton(ChatIcon.NewTopic, frame.t("创建独立话题", "Create a topic"), !page.closing) {
            page.garden(GardenAction.NewTopic)
        }
    }
    if (frame.connection.isNotBlank()) {
        Text(frame.connection, Modifier.padding(horizontal = 24.dp).semantics { liveRegion = LiveRegionMode.Polite },
            color = ambient.ink2, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

private fun ChatFrame.modeLabel(mode: GardenMode) = when (mode) {
    GardenMode.Auto -> t("跟随时间", "Time of day")
    GardenMode.Morning -> t("清晨", "Morning")
    GardenMode.Golden -> t("金色时刻", "Golden hour")
    GardenMode.Dusk -> t("暮色", "Dusk")
    GardenMode.Night -> t("夜晚", "Night")
    GardenMode.Cycle -> t("循环播放", "Cycle through scenes")
}

private fun GardenMode.icon() = when (this) {
    GardenMode.Dusk -> ChatIcon.Sunset
    GardenMode.Night -> ChatIcon.Moon
    GardenMode.Cycle -> ChatIcon.Refresh
    else -> ChatIcon.Sun
}

@Composable
private fun LightLabel(page: ChatPage, home: GardenHome, open: () -> Unit) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    Row(Modifier.clip(CircleShape).clickable(enabled = !page.closing, role = Role.Button, onClick = open)
        .semantics {
            contentDescription = frame.t("花园光线", "Garden light")
            stateDescription = home.date + " · " + frame.modeLabel(home.mode)
        }.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(home.phase.icon(), null, Modifier.size(15.dp), tint = ambient.ink2)
        Text(frame.modeLabel(home.phase) + " · " + home.date, Modifier.weight(1f, fill = false), color = ambient.ink2,
            fontSize = 12.5.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, letterSpacing = 1.sp,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(ChatIcon.ChevronDown, null, Modifier.size(15.dp), tint = ambient.ink2.copy(alpha = ambient.ink2.alpha * 0.7f))
    }
}

/** The single most important thing: a pending follow-up, the conversation to resume, or the main chat. */
@Composable
private fun GardenStatus(page: ChatPage, home: GardenHome, modifier: Modifier) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val notice = home.notice?.takeIf { it.isNotBlank() }
    val resume = home.resume?.takeIf { it.isNotBlank() }
    val title = notice ?: resume ?: frame.t("继续主对话", "Continue chat")
    PetalChip(onClick = {
        when {
            notice != null -> page.garden(GardenAction.Follow)
            resume != null -> page.garden(GardenAction.Continue)
            else -> page.close(full = true)
        }
    }, modifier.widthIn(max = 420.dp), enabled = !page.closing, contentPadding = PaddingValues(start = if (notice != null) 13.dp else 14.dp, end = 12.dp)) {
        if (notice != null) PollenDot(size = 7.dp)
        Text(title, Modifier.weight(1f, fill = false).padding(vertical = 6.dp), color = ambient.ink, fontSize = 13.5.sp,
            lineHeight = 19.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Icon(ChatIcon.ChevronRight, null, Modifier.size(15.dp), tint = ambient.ink3)
    }
}

private val phaseTiles = listOf(GardenMode.Morning, GardenMode.Golden, GardenMode.Dusk, GardenMode.Night)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LightPanel(page: ChatPage, home: GardenHome, dismiss: () -> Unit) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    LaunchedEffect(page.closing) { if (page.closing) dismiss() }
    val label = frame.t("花园光线", "Garden light")
    ModalBottomSheet(
        onDismissRequest = dismiss,
        modifier = Modifier.padding(horizontal = 8.dp).padding(bottom = 8.dp),
        sheetState = state,
        shape = RoundedCornerShape(34.dp),
        containerColor = if (ambient.night) Color(0xF52E3560) else Color(0xF5FFFFFF),
        contentColor = ambient.ink,
        tonalElevation = 0.dp,
        scrimColor = Color(0x29283454),
        dragHandle = {
            Box(Modifier.padding(top = 10.dp, bottom = 14.dp).size(36.dp, 4.dp).background(ambient.hair, CircleShape))
        },
    ) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)
            .padding(bottom = 18.dp).selectableGroup()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(label, Modifier.weight(1f).semantics { heading() }, fontSize = 19.sp, lineHeight = 26.sp,
                    fontWeight = FontWeight.Medium, color = ambient.ink)
                Text(frame.t("现在 · ", "Now · ") + frame.modeLabel(home.phase), color = ambient.ink3, fontSize = 12.sp,
                    lineHeight = 16.sp, fontWeight = FontWeight.Medium)
            }
            Row(Modifier.fillMaxWidth().padding(top = 16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                for (mode in phaseTiles) key(mode) {
                    if (mode in home.modes) PhaseTile(page, mode, chosen = home.mode == mode, current = home.phase == mode)
                }
            }
            val options = listOf(GardenMode.Auto, GardenMode.Cycle).filter { it in home.modes }
            if (options.isNotEmpty()) {
                Column(Modifier.padding(top = 14.dp).fillMaxWidth().background(ambient.cloud, RoundedCornerShape(22.dp))
                    .padding(4.dp)) {
                    for (mode in options) key(mode) { LightOption(page, mode, home.mode == mode) }
                }
            }
            val style = frame.t("装扮花园", "Style your garden")
            Row(Modifier.padding(top = 10.dp).fillMaxWidth().heightIn(min = 56.dp).petal(RoundedCornerShape(20.dp))
                .clip(RoundedCornerShape(20.dp)).clickable(enabled = !page.closing, role = Role.Button) {
                    dismiss()
                    page.garden(GardenAction.Style)
                }.padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Icon(ChatIcon.Sliders, null, Modifier.size(20.dp), tint = ambient.ink2)
                Column(Modifier.weight(1f)) {
                    Text(style, color = ambient.ink, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium)
                    Text(frame.t("天气、天空、远景和花枝", "Weather, sky, views and flowers"), color = ambient.ink3,
                        fontSize = 12.sp, lineHeight = 16.sp)
                }
                Icon(ChatIcon.ChevronRight, null, Modifier.size(18.dp), tint = ambient.ink3)
            }
        }
    }
}

@Composable
private fun androidx.compose.foundation.layout.RowScope.PhaseTile(page: ChatPage, mode: GardenMode, chosen: Boolean, current: Boolean) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val light = ambientFor(mode)
    val shape = RoundedCornerShape(22.dp)
    Column(Modifier.weight(1f).clip(RoundedCornerShape(24.dp)).selectable(chosen, enabled = !page.closing,
        role = Role.RadioButton) { page.light(mode) }.padding(vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.fillMaxWidth().height(96.dp).padding(3.dp).drawBehind {
            if (current) {
                val ring = 1.5.dp.toPx()
                drawRoundRect(Air.sky300, Offset(-2.5.dp.toPx(), -2.5.dp.toPx()),
                    Size(size.width + 5.dp.toPx(), size.height + 5.dp.toPx()),
                    androidx.compose.ui.geometry.CornerRadius(24.5.dp.toPx()), style = Stroke(ring))
            }
        }.airShadow(1, shape).clip(shape).background(Brush.verticalGradient(listOf(light.a1, light.a3)))) {
            if (mode == GardenMode.Night) Canvas(Modifier.fillMaxSize()) {
                for ((x, y, r) in listOf(Triple(0.24f, 0.18f, 1f), Triple(0.68f, 0.34f, 0.8f), Triple(0.46f, 0.54f, 1f))) {
                    drawCircle(Color.White.copy(alpha = if (y > 0.5f) 0.6f else 1f), r.dp.toPx(), Offset(size.width * x, size.height * y))
                }
            }
        }
        Text(frame.modeLabel(mode) + if (current) frame.t(" · 现在", " · Now") else "", Modifier.padding(top = 6.dp),
            color = if (current) ambient.accent else ambient.ink2, fontSize = 13.sp, lineHeight = 18.sp,
            fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun LightOption(page: ChatPage, mode: GardenMode, chosen: Boolean) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val shape = RoundedCornerShape(18.dp)
    val surface = if (chosen) Modifier.petal(shape, fill = if (ambient.night) ambient.petalStrong else Color.White) else Modifier
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).then(surface).clip(shape)
        .selectable(chosen, enabled = !page.closing, role = Role.RadioButton) { page.light(mode) }
        .padding(horizontal = 14.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(mode.icon(), null, Modifier.size(20.dp), tint = if (chosen) ambient.accent else ambient.ink2)
        Text(frame.modeLabel(mode), Modifier.weight(1f), color = ambient.ink, fontSize = 15.sp, lineHeight = 20.sp,
            fontWeight = if (chosen) FontWeight.Medium else FontWeight.Normal)
        if (chosen) Icon(ChatIcon.Check, null, Modifier.size(18.dp), tint = ambient.accent)
        else if (mode == GardenMode.Cycle) {
            Text(frame.t("依次换景", "One after another"), color = ambient.ink3, fontSize = 12.sp, lineHeight = 16.sp,
                fontWeight = FontWeight.Medium)
        }
    }
}

@Composable
private fun GardenCompanion(
    page: ChatPage,
    home: GardenHome,
    art: Map<String, ImageBitmap>,
    motion: GardenMotion,
    size: Dp,
) {
    val frame = page.frame
    val ambient = LocalAmbient.current
    val name = home.petName ?: frame.title
    val hint = home.hint?.takeIf { it.isNotBlank() && home.pet != null }
    val pet = home.pet?.let { if (hint != null) art["$it-laugh"] ?: art[it] else art[it] }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        if (hint != null) {
            Box(Modifier.widthIn(max = 240.dp).padding(bottom = 6.dp).petal(RoundedCornerShape(18.dp, 18.dp, 18.dp, 4.dp), strong = true)) {
                Text(hint, Modifier.padding(horizontal = 14.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    fontSize = 14.sp, lineHeight = 20.sp, color = ambient.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        val touch = if (home.pet == null) Modifier else Modifier.clip(CircleShape).clickable(
            enabled = !page.closing, role = Role.Button, onClick = { page.garden(GardenAction.Pet) },
        ).semantics { contentDescription = frame.t("摸摸" + name, "Pet " + name) }
        val halo = if (ambient.night) listOf(0f to Color(0x4DBEC6FF), 0.4f to Color(0x1A96A0F0), 0.66f to Color.Transparent)
            else listOf(0f to ambient.glow.copy(alpha = ambient.glow.alpha * 0.8f), 0.66f to Color.Transparent)
        Box(Modifier.size(size).drawBehind {
            val radius = this.size.minDimension * 1.1f
            drawCircle(Brush.radialGradient(*halo.toTypedArray(), center = center, radius = radius), radius)
            // A soft contact shadow in the hue of the light (scaled circle so both axes fade smoothly to zero).
            val ground = Offset(center.x, this.size.height * 0.99f)
            val shadowRadius = this.size.width * 0.34f
            scale(scaleX = 1f, scaleY = 0.26f, pivot = ground) {
                drawCircle(
                    Brush.radialGradient(
                        listOf(ambient.shadow.copy(alpha = if (ambient.night) 0.26f else 0.12f), Color.Transparent),
                        center = ground, radius = shadowRadius,
                    ),
                    radius = shadowRadius, center = ground,
                )
            }
        }.then(touch), contentAlignment = Alignment.Center) {
            if (pet != null) {
                Image(pet, null, Modifier.fillMaxSize().graphicsLayer {
                    val hover = motion.wave(6.4f)
                    val scale = 1f + 0.03f * motion.breath(4f)
                    scaleX = scale
                    scaleY = scale
                    translationY = hover * 4.dp.toPx()
                    rotationZ = hover * 2.2f
                })
            } else {
                Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(size * 0.46f), tint = ambient.accent)
            }
        }
    }
}

@Composable
internal fun GardenPrompts(page: ChatPage, home: GardenHome) {
    if (home.prompts.isEmpty()) return
    val ambient = LocalAmbient.current
    val icons = listOf(ChatIcon.Pin, ChatIcon.Compass, ChatIcon.Calendar)
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((index, prompt) in home.prompts.withIndex()) key(prompt) {
            PetalChip(onClick = {
                page.prompt(index)
                page.showKeyboard()
            }, Modifier.widthIn(max = 220.dp), enabled = page.canPrompt, height = 38.dp,
                contentPadding = PaddingValues(start = 12.dp, end = 15.dp)) {
                icons.getOrNull(index)?.let { Icon(it, null, Modifier.size(15.dp), tint = ambient.ink3) }
                Text(prompt.label, color = ambient.ink2, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
