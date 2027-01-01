package com.valuebrand.app

import androidx.compose.foundation.layout.size
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathBuilder
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Fioly Air neutrals and brand colours. They stay the same in every light; only [Ambient] changes. */
internal object Air {
    val paper = Color(0xFFFAFBFD)
    val cloud = Color(0xFFF2F4F8)
    val ink = Color(0xFF1B2130)
    val ink2 = Color(0xFF586074)
    val ink3 = Color(0xFF9198A9)
    val hair = ink.copy(alpha = 0.08f)
    val sky600 = Color(0xFF3F7BE0)
    val sky500 = Color(0xFF5B95F2)
    val sky300 = Color(0xFFA9C8FA)
    val sky100 = Color(0xFFE6F0FE)
    val pollen = Color(0xFFF2B53A)
    val pollenInk = Color(0xFF4A3200)
    val rose = Color(0xFFE66A78)
    val leaf = Color(0xFF4FAE86)
    val danger = Color(0xFFB93E4E)
    val moon = Color(0xFFF2F3FA)
}

/**
 * The light layer: sky band, glow, a paper tint within 4% of [Air.paper] and the shadow hue.
 * Night also switches text to moonlight and petals to 10–16% white.
 */
@Immutable
internal data class Ambient(
    val a1: Color,
    val a2: Color,
    val a3: Color,
    val glow: Color,
    val paper: Color,
    val shadow: Color,
    val night: Boolean = false,
    val ink: Color = Air.ink,
    val ink2: Color = Air.ink2,
    val ink3: Color = Air.ink3,
    val hair: Color = Air.hair,
    val cloud: Color = Air.cloud,
    // Compose has no backdrop blur, so day petals use the opaque fallback from the standard.
    val petal: Color = Color.White.copy(alpha = 0.8f),
    val petalStrong: Color = Color.White.copy(alpha = 0.88f),
    val rim: Color = Color.White.copy(alpha = 0.92f),
    val edge: Color = Air.ink.copy(alpha = 0.06f),
    val bubble: Color = Color.White.copy(alpha = 0.72f),
    val accent: Color = Air.sky600,
    val dew: Color = Air.sky500,
    val soft: Color = Air.sky300,
    val wash: Color = Air.sky100,
    val serif: Boolean = false,
)

private val morningLight = Ambient(
    Color(0xFFA7C8EE), Color(0xFFCADFF3), Color(0xFFE9F0F5), Color(0xF2FFFBE8), Color(0xFFF9FBFD), Color(0xFF344A80),
)
private val goldenLight = Ambient(
    Color(0xFFEDC38F), Color(0xFFF6DBB7), Color(0xFFF8EEE2), Color(0xF2FFEEC4), Color(0xFFFCFAF6), Color(0xFF7A5828),
)
private val duskLight = Ambient(
    Color(0xFFD2A4C0), Color(0xFFE6C8DA), Color(0xFFF0E6F0), Color(0xE6FFE0D4), Color(0xFFFBF9FC), Color(0xFF684670),
)
private val nightLight = Ambient(
    Color(0xFF121834), Color(0xFF1D2550), Color(0xFF2C3464), Color(0x57B0BAFF), Color(0xFF242A4B), Color(0xFF040614),
    night = true, ink = Air.moon, ink2 = Air.moon.copy(alpha = 0.74f), ink3 = Air.moon.copy(alpha = 0.5f),
    hair = Color.White.copy(alpha = 0.1f), cloud = Color.White.copy(alpha = 0.08f),
    petal = Color.White.copy(alpha = 0.1f), petalStrong = Color.White.copy(alpha = 0.16f),
    rim = Color.White.copy(alpha = 0.24f), edge = Color.Black.copy(alpha = 0.25f), bubble = Color.White.copy(alpha = 0.13f),
    accent = Color(0xFFB4C6FF), dew = Color(0xFF8FAAF8), soft = Color(0xB38FAAF8), wash = Color(0x338FAAF8),
)
private val classicLight = Ambient(
    Color(0xFFFAF9F6), Color(0xFFFAF9F6), Color(0xFFFAF9F6), Color(0x00FFFFFF), Color(0xFFFAF9F6), Color(0xFF5A4030),
    ink = Color(0xFF292721), ink2 = Color(0xFF69665E), ink3 = Color(0xFF908B80), cloud = Color(0xFFF2EFE9),
    petal = Color(0xFFFFFEFA), petalStrong = Color(0xFFFFFEFA), bubble = Color(0xFFF7E5DB),
    accent = Color(0xFFA14428), dew = Color(0xFFA14428), soft = Color(0x73A14428), wash = Color(0xFFF7E5DB), serif = true,
)
private val classicNight = Ambient(
    Color(0xFF22211F), Color(0xFF22211F), Color(0xFF22211F), Color(0x00FFFFFF), Color(0xFF22211F), Color(0xFF000000),
    night = true, ink = Color(0xFFF2EFE7), ink2 = Color(0xFFBEB9B0), ink3 = Color(0xFF8E887F),
    hair = Color.White.copy(alpha = 0.1f), cloud = Color.White.copy(alpha = 0.07f),
    petal = Color(0xFF2E2D2A), petalStrong = Color(0xFF2E2D2A), rim = Color.White.copy(alpha = 0.1f),
    edge = Color.Black.copy(alpha = 0.3f), bubble = Color(0xFF4A3026),
    accent = Color(0xFFF1A487), dew = Color(0xFFF1A487), soft = Color(0x73F1A487), wash = Color(0xFF4A3026), serif = true,
)

internal fun ambientFor(phase: GardenMode?): Ambient = when (phase) {
    GardenMode.Golden -> goldenLight
    GardenMode.Dusk -> duskLight
    GardenMode.Night -> nightLight
    else -> morningLight
}

internal val LocalAmbient = compositionLocalOf { morningLight }

// Text, primary and selection are identical in morning, golden hour and dusk. Only the background tint follows the light.
private val airDay = lightColorScheme(
    background = Air.paper, onBackground = Air.ink, surface = Color.White, onSurface = Air.ink,
    surfaceVariant = Air.cloud, onSurfaceVariant = Air.ink2,
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color.White, surfaceContainer = Color.White,
    surfaceContainerHigh = Color.White, surfaceContainerHighest = Air.cloud,
    primary = Air.sky600, onPrimary = Color.White, primaryContainer = Air.sky100, onPrimaryContainer = Color(0xFF2A5FC2),
    secondaryContainer = Air.sky100, onSecondaryContainer = Color(0xFF2A5FC2),
    error = Air.danger, errorContainer = Color(0xFFFCE9EC), onErrorContainer = Air.danger,
    outline = Air.ink3, outlineVariant = Color(0xFFE3E5EA),
)
private val airNight = darkColorScheme(
    background = nightLight.paper, onBackground = Air.moon, surface = Color(0xFF2E3560), onSurface = Air.moon,
    surfaceVariant = Color(0xFF363D68), onSurfaceVariant = Color(0xFFC6C8D8),
    surfaceContainerLowest = Color(0xFF242A4B), surfaceContainerLow = Color(0xFF2E3560), surfaceContainer = Color(0xFF2E3560),
    surfaceContainerHigh = Color(0xFF363D68), surfaceContainerHighest = Color(0xFF3E4570),
    primary = Color(0xFFB4C6FF), onPrimary = Color(0xFF1B2350), primaryContainer = Color(0xFF3A4580),
    onPrimaryContainer = Color(0xFFDDE5FF), secondaryContainer = Color(0xFF3A4580), onSecondaryContainer = Color(0xFFDDE5FF),
    error = Color(0xFFFFA5A9), outline = Color(0xFF9A9DB5), outlineVariant = Color(0xFF474E78),
)
private val classic = lightColorScheme(
    background = Color(0xFFFAF9F6), surface = Color(0xFFFFFEFA),
    onSurface = Color(0xFF292721), onSurfaceVariant = Color(0xFF69665E),
    primary = Color(0xFFA14428), onPrimary = Color(0xFFFFFAF7),
    primaryContainer = Color(0xFFF7E5DB), error = Color(0xFFAB322B), outline = Color(0xFF908B80),
)
private val classicDark = darkColorScheme(
    background = Color(0xFF22211F), surface = Color(0xFF2E2D2A),
    onSurface = Color(0xFFF2EFE7), onSurfaceVariant = Color(0xFFBEB9B0),
    primary = Color(0xFFF1A487), onPrimary = Color(0xFF36190E),
    primaryContainer = Color(0xFF4A3026), error = Color(0xFFFF9E94), outline = Color(0xFF8E887F),
)

internal data class ChatPalette(val colors: ColorScheme, val ambient: Ambient)

private val morning = ChatPalette(airDay.copy(background = morningLight.paper), morningLight)
private val golden = ChatPalette(airDay.copy(background = goldenLight.paper), goldenLight)
private val dusk = ChatPalette(airDay.copy(background = duskLight.paper), duskLight)
private val moonlight = ChatPalette(airNight, nightLight)
private val warm = ChatPalette(classic, classicLight)
private val charcoal = ChatPalette(classicDark, classicNight)

internal fun chatPalette(garden: Boolean, dark: Boolean, light: GardenMode?): ChatPalette {
    if (!garden) return if (dark) charcoal else warm
    return when (light) {
        GardenMode.Morning -> morning
        GardenMode.Golden -> golden
        GardenMode.Dusk -> dusk
        GardenMode.Night -> moonlight
        else -> if (dark) moonlight else morning
    }
}

@Composable
internal fun AirTheme(palette: ChatPalette, content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = palette.colors) {
        CompositionLocalProvider(LocalAmbient provides palette.ambient, content = content)
    }
}

/** Page background: a ~300dp band of the current light fading into the tinted paper, with the paper grain on top. */
internal fun Modifier.chatBackground(palette: ChatPalette) = drawWithCache {
    val ambient = palette.ambient
    val band = 300.dp.toPx().coerceAtMost(size.height)
    val sky = Brush.verticalGradient(
        0f to ambient.a1, 0.38f to lerp(ambient.a2, ambient.paper, 0.3f), 1f to ambient.paper,
        startY = 0f, endY = band,
    )
    val glow = Brush.radialGradient(
        listOf(ambient.glow.copy(alpha = ambient.glow.alpha * 0.45f), Color.Transparent),
        androidx.compose.ui.geometry.Offset(size.width * 0.12f, band * 0.18f),
        (band * 0.85f).coerceAtLeast(1f),
    )
    val grain = grainBrush()
    onDrawBehind {
        drawRect(ambient.paper)
        if (ambient.a1 != ambient.paper) {
            drawRect(sky, size = size.copy(height = band))
            drawRect(glow, size = size.copy(height = band))
        }
        drawGrain(grain)
    }
}

internal object ChatIcon {
    private fun line(name: String, draw: PathBuilder.() -> Unit) =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.6f,
                strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round, pathBuilder = draw)
        }.build()

    // Line icons drawn from the Fioly Air path data (24 grid, 1.6 stroke).
    private fun svg(name: String, vararg paths: String) =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            for (data in paths) {
                addPath(addPathNodes(data), stroke = SolidColor(Color.Black), strokeLineWidth = 1.6f,
                    strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round)
            }
        }.build()

    private fun circle(cx: Float, cy: Float, r: Float) =
        "M${cx - r} ${cy}a$r $r 0 1 0 ${2 * r} 0a$r $r 0 1 0 ${-2 * r} 0Z"

    private fun rect(x: Float, y: Float, w: Float, h: Float, r: Float) =
        "M${x + r} ${y}h${w - 2 * r}a$r $r 0 0 1 $r ${r}v${h - 2 * r}a$r $r 0 0 1 ${-r} ${r}h${2 * r - w}" +
            "a$r $r 0 0 1 ${-r} ${-r}v${2 * r - h}a$r $r 0 0 1 $r ${-r}Z"

    private const val SPEAKER = "M4 9.5h3l4.5-4v13l-4.5-4H4z"

    val Messages = svg("Messages", "M4 11.5C4 7.9 7.6 5 12 5s8 2.9 8 6.5S16.4 18 12 18c-1 0-2-.1-2.9-.4L5 19l1.1-3.1C4.8 14.7 4 13.2 4 11.5Z")
    val Apps = svg("Apps", rect(4f, 4f, 6.5f, 6.5f, 2f), rect(13.5f, 4f, 6.5f, 6.5f, 3.25f),
        rect(4f, 13.5f, 6.5f, 6.5f, 2f), rect(13.5f, 13.5f, 6.5f, 6.5f, 2f))
    val Services = svg("Services", circle(12f, 12f, 8.5f), "M3.5 12h17M12 3.5c-3.2 4.6-3.2 12.4 0 17M12 3.5c3.2 4.6 3.2 12.4 0 17")
    val Profile = svg("Profile", circle(12f, 8.5f, 3.8f), "M4.5 20c.8-3.8 3.9-6 7.5-6s6.7 2.2 7.5 6")
    /** The petal cluster from the Fioly mark, used for the assistant tab. */
    val Petals = svg("Petals",
        "M10.5 13.5C8.2 12.8 7 10.9 7.6 8.9c.5-1.7 2.4-2.5 3.9-1.6 1.2.7 1.5 2.6-1 6.2Z",
        "M10.5 13.5c-1 2.2-3 3.4-4.8 2.6-1.5-.7-1.7-2.7-.3-3.8 1-.8 2.9-.7 5.1 1.2Z",
        "M10.5 13.5c2.3-.9 4.4-.3 5.1 1.5.6 1.6-.5 3.3-2.3 3.3-1.4 0-2.7-1.3-2.8-4.8Z",
        "M14.5 9.5c.3-2.8 2.2-4.8 5-5.3-.2 2.9-2.1 4.9-5 5.3Z")
    val Add = svg("Add", "M12 5v14M5 12h14")
    val Microphone = svg("Microphone", rect(9f, 3.5f, 6f, 11f, 3f), "M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5")
    val Keyboard = line("Keyboard") {
        moveTo(3f, 6f)
        horizontalLineTo(21f)
        verticalLineTo(18f)
        horizontalLineTo(3f)
        close()
        for (x in 7..17 step 5) {
            moveTo(x.toFloat(), 10f)
            horizontalLineTo(x + 0.2f)
        }
        moveTo(8f, 14.5f)
        horizontalLineTo(16f)
    }
    val Read = svg("Read", SPEAKER, "M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11")
    val Silent = svg("Silent", SPEAKER, "M15.5 9.5l5 5M20.5 9.5l-5 5")
    val Pause = svg("Pause", "M8.5 5.5v13M15.5 5.5v13")
    val Play = svg("Play", "M7 5.2v13.6a.6.6 0 0 0 .9.5l11-6.8a.6.6 0 0 0 0-1L7.9 4.7a.6.6 0 0 0-.9.5Z")
    val Captions = svg("Captions", rect(3.5f, 5.5f, 17f, 13f, 3f), "M7.5 12h3M13 12h3.5M7.5 15h9")
    val Muted = svg("Muted", "M4 4l16 16M9 9v2.5a3 3 0 0 0 5 2.2M15 11V6.5a3 3 0 0 0-5.6-1.5M5.5 11.5a6.5 6.5 0 0 0 10.6 5M18.5 11.5c0 .7-.1 1.4-.3 2M12 18v2.5")
    val HangUp = svg("HangUp", "M3.5 13.5c4.7-4.7 12.3-4.7 17 0l-1.9 2.4-3.6-1.2v-2.4c-2-.7-4-.7-6 0v2.4l-3.6 1.2z")
    val Waveform = svg("Waveform", "M5 10v4M9 7v10M13 5v14M17 8v8M21 11v2")
    val ChevronDown = svg("ChevronDown", "M7.5 10l4.5 4.5 4.5-4.5")
    val ChevronRight = svg("ChevronRight", "M9.5 5.5L16 12l-6.5 6.5")
    val Menu = svg("Menu", "M4 8.5h16M4 15.5h10")
    val Bell = svg("Bell", "M6 10a6 6 0 0 1 12 0c0 4.5 1.6 6 2.2 6.8.2.3 0 .7-.4.7H4.2c-.4 0-.6-.4-.4-.7C4.4 16 6 14.5 6 10Z",
        "M10 20.2a2.2 2.2 0 0 0 4 0")
    val NewTopic = svg("NewTopic", "M11.5 4.5H7a2.5 2.5 0 0 0-2.5 2.5v10A2.5 2.5 0 0 0 7 19.5h10a2.5 2.5 0 0 0 2.5-2.5v-4.5",
        "M9.5 14.5l.6-3 7.6-7.6a1.5 1.5 0 0 1 2.1 2.1l-7.6 7.6-2.7.9Z")
    val Expand = svg("Expand", "M14 4.5h5.5V10M19.5 4.5l-6 6M10 19.5H4.5V14M4.5 19.5l6-6")
    val Sliders = svg("Sliders", "M4 7.5h9M17 7.5h3M4 16.5h3M11 16.5h9", circle(15f, 7.5f, 2f), circle(9f, 16.5f, 2f))
    val Sun = svg("Sun", circle(12f, 12f, 4f),
        "M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4")
    val Sunset = svg("Sunset", "M7 16a5 5 0 0 1 10 0M3 19.5h18M12 4v4M5.6 9.6l1.4 1.4M18.4 9.6 17 11")
    val Moon = svg("Moon", "M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z")
    val Compass = svg("Compass", circle(12f, 12f, 8.5f), "M15.5 8.5l-2 5-5 2 2-5z")
    val Pin = svg("Pin", "M12 21s-6.5-5.3-6.5-10.5a6.5 6.5 0 0 1 13 0C18.5 15.7 12 21 12 21Z", circle(12f, 10.5f, 2.3f))
    val Calendar = svg("Calendar", rect(4f, 5.5f, 16f, 14f, 3f), "M4 10h16M8.5 3.5v3M15.5 3.5v3")
    val Device = svg("Device", rect(4f, 5f, 16f, 11f, 2f), "M9 19.5h6M12 16v3.5")
    val Check = svg("Check", "M5.5 12.5l4 4 9-9")
    val Spark = svg("Spark", "M12 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5Z",
        "M18.5 16v4M16.5 18h4")
    val Back = svg("Back", "M14.5 5.5L8 12l6.5 6.5")
    val Up = svg("Up", "M12 18.5v-13M6.5 11L12 5.5 17.5 11")
    val Reply = svg("Reply", "M9.5 6L4 11.5 9.5 17M4 11.5h9.5a6.5 6.5 0 0 1 6.5 6.5")
    val Refresh = svg("Refresh", "M19 12a7 7 0 1 1-2.1-5", "M19 4.5v4h-4")
    val Close = svg("Close", "M6.5 6.5l11 11M17.5 6.5l-11 11")
    val Stop = svg("Stop", rect(6f, 6f, 12f, 12f, 2.5f))
    val Copy = svg("Copy", rect(8.5f, 8.5f, 11f, 11f, 2.5f), "M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2")
}

/** A bare icon button: 48dp touch target, no container. */
@Composable
internal fun ChatButton(
    icon: ImageVector,
    label: String,
    enabled: Boolean = true,
    iconSize: Dp = 20.dp,
    tint: Color = MaterialTheme.colorScheme.onSurfaceVariant,
    onClick: () -> Unit,
) {
    IconButton(onClick, enabled = enabled, colors = IconButtonDefaults.iconButtonColors(contentColor = tint)) {
        Icon(icon, label, Modifier.size(iconSize))
    }
}
