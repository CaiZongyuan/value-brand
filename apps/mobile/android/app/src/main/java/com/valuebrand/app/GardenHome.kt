package com.valuebrand.app

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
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
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val short = maxHeight < 325.dp
        val spacing = if (short) 0.dp else (maxHeight * 0.054f).coerceAtMost(40.dp)
        val inset = (maxWidth * 0.07f).coerceIn(18.dp, 36.dp)
        val heading = if (short) 24f else (maxWidth.value * 0.091f).coerceIn(28f, 46f)
        val size = (maxHeight * 0.31f).coerceIn(88.dp, 164.dp)
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).heightIn(min = maxHeight),
            verticalArrangement = Arrangement.SpaceBetween) {
            Column {
                GardenHeader(page, home)
                Column(Modifier.padding(horizontal = inset).padding(top = spacing)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically) {
                        LightMenu(page, home, Modifier.weight(1f, fill = false))
                        GardenButton(page, ChatIcon.Sliders, page.frame.t("装扮花园", "Style your garden")) {
                            page.garden(GardenAction.Style)
                        }
                    }
                    Text(home.greeting, Modifier.semantics { heading() }, color = MaterialTheme.colorScheme.onSurface,
                        fontSize = heading.sp, lineHeight = (heading * 1.25f).sp, fontWeight = FontWeight.SemiBold,
                        letterSpacing = (-0.7).sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        home.notice?.takeIf { it.isNotBlank() }?.let { GardenLink(page, it, GardenAction.Follow) }
                        home.resume?.takeIf { it.isNotBlank() }?.let { GardenLink(page, it, GardenAction.Continue) }
                    }
                }
            }
            if (!short) GardenCompanion(page, home, art, motion, size)
            Spacer(Modifier.size(4.dp))
        }
    }
}

@Composable
private fun GardenHeader(page: ChatPage, home: GardenHome) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(top = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        GardenButton(page, ChatIcon.Menu, frame.t("菜单", "Menu")) { page.garden(GardenAction.Topics) }
        Row(Modifier.weight(1f).clip(CircleShape).clickable(enabled = !page.closing, role = Role.Button) {
            page.garden(GardenAction.Profile)
        }.semantics {
            contentDescription = frame.t("打开" + frame.title + "的助手主页", "Open " + frame.title + "’s assistant profile")
        }.heightIn(min = 48.dp).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(frame.title, Modifier.weight(1f, fill = false), fontSize = 25.sp, lineHeight = 31.sp,
                fontFamily = FontFamily.Serif, fontWeight = FontWeight.SemiBold, color = colors.onSurface,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(ChatIcon.ChevronDown, null, Modifier.padding(start = 4.dp).size(16.dp), tint = colors.onSurface)
        }
        GardenButton(page, ChatIcon.Bell, frame.t("待跟进", "Follow-ups"), !home.notice.isNullOrBlank()) {
            page.garden(GardenAction.Follow)
        }
        GardenButton(page, ChatIcon.NewTopic, frame.t("创建独立话题", "Create a topic")) { page.garden(GardenAction.NewTopic) }
        GardenButton(page, ChatIcon.Expand, frame.t("完整对话", "Full chat")) { page.close(full = true) }
    }
    if (frame.connection.isNotBlank()) {
        Text(frame.connection, Modifier.padding(horizontal = 24.dp).semantics { liveRegion = LiveRegionMode.Polite },
            color = colors.onSurfaceVariant, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun GardenButton(page: ChatPage, icon: ImageVector, label: String, badge: Boolean = false, action: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val night = page.frame.home?.phase == GardenMode.Night
    IconButton(onClick = action, enabled = !page.closing, modifier = Modifier.size(48.dp)) {
        Box(Modifier.size(42.dp).background(colors.surface.copy(alpha = if (night) 0.66f else 0.46f), CircleShape)
            .border(1.dp, Color.White.copy(alpha = if (night) 0.2f else 0.56f), CircleShape), contentAlignment = Alignment.Center) {
            Icon(icon, label, Modifier.size(20.dp), tint = colors.onSurface)
            if (badge) Box(Modifier.align(Alignment.TopEnd).offset(x = (-5).dp, y = 5.dp).size(8.dp).background(colors.error, CircleShape))
        }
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

@Composable
private fun LightMenu(page: ChatPage, home: GardenHome, modifier: Modifier) {
    val frame = page.frame
    val colors = MaterialTheme.colorScheme
    var expanded by remember { mutableStateOf(false) }
    val label = frame.t("花园光线", "Garden light")
    Box(modifier) {
        Row(Modifier.clip(CircleShape).clickable(enabled = !page.closing, role = Role.Button) { expanded = true }
            .semantics {
                contentDescription = label
                stateDescription = home.date + " · " + frame.modeLabel(home.mode)
            }.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(if (home.phase == GardenMode.Night) ChatIcon.Moon else ChatIcon.Sun, null,
                Modifier.size(18.dp), tint = colors.onSurfaceVariant)
            Text(home.date, Modifier.weight(1f, fill = false), color = colors.onSurfaceVariant,
                fontSize = 14.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.4.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(ChatIcon.ChevronDown, null, Modifier.size(15.dp), tint = colors.onSurfaceVariant)
        }
        DropdownMenu(expanded, onDismissRequest = { expanded = false }, shape = RoundedCornerShape(22.dp),
            containerColor = colors.surface, modifier = Modifier.selectableGroup().semantics { contentDescription = label }) {
            for (mode in home.modes) key(mode) {
                val chosen = mode == home.mode
                DropdownMenuItem(
                    text = { Text(frame.modeLabel(mode), color = colors.onSurface) },
                    modifier = Modifier.semantics {
                        selected = chosen
                        role = Role.RadioButton
                    },
                    leadingIcon = { RadioButton(selected = chosen, onClick = null) },
                    onClick = {
                        expanded = false
                        page.light(mode)
                    },
                )
            }
        }
    }
}

@Composable
private fun GardenLink(page: ChatPage, title: String, command: GardenAction) {
    val color = MaterialTheme.colorScheme.onSurface
    Row(Modifier.clip(CircleShape).clickable(role = Role.Button, enabled = !page.closing) { page.garden(command) }
        .heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f, fill = false), color = color, fontSize = 14.sp, fontWeight = FontWeight.Medium,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
        Icon(ChatIcon.ChevronDown, null, Modifier.size(16.dp).rotate(-90f), tint = color)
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
    val colors = MaterialTheme.colorScheme
    val name = home.petName ?: frame.title
    val hint = home.hint?.takeIf { it.isNotBlank() && home.pet != null }
    val pet = home.pet?.let { if (hint != null) art["$it-laugh"] ?: art[it] else art[it] }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        if (hint != null) {
            Surface(Modifier.widthIn(max = 240.dp), color = colors.surface.copy(alpha = 0.9f),
                shape = RoundedCornerShape(18.dp, 18.dp, 18.dp, 4.dp), shadowElevation = 2.dp) {
                Text(hint, Modifier.padding(horizontal = 14.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    fontSize = 14.sp, lineHeight = 19.sp, color = colors.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        val touch = if (home.pet == null) Modifier else Modifier.clip(CircleShape).clickable(
            enabled = !page.closing, role = Role.Button, onClick = { page.garden(GardenAction.Pet) },
        ).semantics { contentDescription = frame.t("摸摸" + name, "Pet " + name) }
        Box(Modifier.size(size).then(touch).drawWithCache {
            val halo = Brush.radialGradient(listOf(Color(0x90FFF0C8), Color.Transparent))
            onDrawBehind { drawCircle(halo) }
        }, contentAlignment = Alignment.Center) {
            if (pet != null) {
                Image(pet, null, Modifier.fillMaxSize().graphicsLayer {
                    val hover = motion.wave(6.4f)
                    translationY = hover * 5.dp.toPx()
                    rotationZ = hover * 2.8f
                })
            } else {
                Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(size * 0.46f), tint = colors.primary)
            }
        }
    }
}

@Composable
internal fun GardenPrompts(page: ChatPage, home: GardenHome, input: FocusRequester) {
    if (home.prompts.isEmpty()) return
    val colors = MaterialTheme.colorScheme
    val night = home.phase == GardenMode.Night
    val icons = listOf(ChatIcon.Pin, ChatIcon.Compass, ChatIcon.Calendar)
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp)) {
        val minimumWidth = 40.dp + 52.dp * LocalDensity.current.fontScale
        val scroll = minimumWidth * home.prompts.size > maxWidth
        val overflow = if (scroll) Modifier.horizontalScroll(rememberScrollState()) else Modifier
        Row(Modifier.fillMaxWidth().then(overflow), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
            for ((index, prompt) in home.prompts.withIndex()) key(prompt) {
                val width = if (scroll) Modifier.widthIn(min = 96.dp, max = 180.dp) else Modifier.weight(1f)
                Surface(onClick = {
                    page.prompt(index)
                    input.requestFocus()
                }, modifier = width.semantics { role = Role.Button }, shape = CircleShape,
                    color = colors.surface.copy(alpha = if (night) 0.86f else 0.76f),
                    border = BorderStroke(1.dp, Color.White.copy(alpha = if (night) 0.22f else 0.72f))) {
                    Row(Modifier.heightIn(min = 48.dp).padding(horizontal = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically) {
                        icons.getOrNull(index)?.let { Icon(it, null, Modifier.size(16.dp), tint = colors.onSurface) }
                        Text(prompt.label, color = colors.onSurface, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}
