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
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathBuilder
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.unit.dp

private val daylight = lightColorScheme(
    background = Color(0xFFF7F9F8), surface = Color.White,
    onSurface = Color(0xFF192E30), onSurfaceVariant = Color(0xFF435B60),
    primary = Color(0xFF245953), onPrimary = Color.White,
    primaryContainer = Color(0xFFDCEAE5), error = Color(0xFFA23240), outline = Color(0xFF738589),
)
private val night = darkColorScheme(
    background = Color(0xFF111626), surface = Color(0xFF202639),
    onSurface = Color(0xFFF7F5FF), onSurfaceVariant = Color(0xFFC4C6DB),
    primary = Color(0xFFC7C8FF), onPrimary = Color(0xFF151B2C),
    primaryContainer = Color(0xFF363B53), error = Color(0xFFFFA5A9), outline = Color(0xFF8791AF),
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

internal data class ChatPalette(
    val colors: ColorScheme,
    val sky: Color = Color.Transparent,
    val haze: Color = Color.Transparent,
    val meadow: Color = Color.Transparent,
)

private val morning = ChatPalette(
    daylight.copy(surface = Color(0xFFFBFEFB), onSurface = Color(0xFF122927), onSurfaceVariant = Color(0xFF304240)),
    Color(0x63A4C9E8), Color(0x50C7B9DF), Color(0x60AFC699),
)
private val golden = ChatPalette(
    daylight.copy(background = Color(0xFFFBF8F1), surface = Color(0xFFFFFFEF), onSurface = Color(0xFF302815),
        onSurfaceVariant = Color(0xFF483D24), primary = Color(0xFF675021), primaryContainer = Color(0xFFF7E8C6),
        outline = Color(0xFF897C62)),
    Color(0x63EDC888), Color(0x50F3D8B6), Color(0x60B0B66F),
)
private val dusk = ChatPalette(
    daylight.copy(background = Color(0xFFFAF5F9), surface = Color(0xFFFFF8FF), onSurface = Color(0xFF2A1C31),
        onSurfaceVariant = Color(0xFF42324C), primary = Color(0xFF704260), primaryContainer = Color(0xFFF3DFEE),
        outline = Color(0xFF8B7285)),
    Color(0x63EEB4AC), Color(0x50C3A4D9), Color(0x60A59ABD),
)
private val moonlight = ChatPalette(
    night.copy(surface = Color(0xFF242336), onSurface = Color(0xFFFFFAF4), onSurfaceVariant = Color(0xFFE5E2F0)),
    Color(0x268A99DC), Color(0x24A58ACF), Color(0x217574B7),
)
private val warm = ChatPalette(classic)
private val charcoal = ChatPalette(classicDark)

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

internal fun Modifier.chatBackground(palette: ChatPalette) = drawWithCache {
    fun glow(color: Color, x: Float, y: Float) = Brush.radialGradient(
        listOf(color, color.copy(alpha = 0f)), Offset(size.width * x, size.height * y),
        radius = size.maxDimension * 0.64f,
    )
    val sky = glow(palette.sky, 0.12f, 0f)
    val haze = glow(palette.haze, 0.96f, 0.02f)
    val meadow = glow(palette.meadow, 0.04f, 1.08f)
    onDrawBehind {
        drawRect(palette.colors.background)
        if (palette.sky != Color.Transparent) {
            drawRect(sky)
            drawRect(haze)
            drawRect(meadow)
        }
    }
}

internal object ChatIcon {
    private fun line(name: String, draw: PathBuilder.() -> Unit) =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.75f,
                strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round, pathBuilder = draw)
        }.build()

    val Messages = line("Messages") {
        moveTo(4f, 3f)
        horizontalLineTo(14f)
        quadTo(16f, 3f, 16f, 5f)
        verticalLineTo(11f)
        quadTo(16f, 13f, 14f, 13f)
        horizontalLineTo(7f)
        lineTo(2f, 16f)
        verticalLineTo(5f)
        quadTo(2f, 3f, 4f, 3f)
        moveTo(19f, 8f)
        quadTo(22f, 8f, 22f, 11f)
        verticalLineTo(21f)
        lineTo(17f, 18f)
        horizontalLineTo(11f)
        quadTo(9f, 18f, 9f, 16f)
    }
    val Apps = line("Apps") {
        for (y in listOf(5f, 12f, 19f)) {
            moveTo(3f, y)
            lineTo(4.5f, y + 1.5f)
            lineTo(7f, y - 1.5f)
            moveTo(11f, y)
            horizontalLineTo(21f)
        }
    }
    val Services = line("Services") {
        moveTo(2f, 12f)
        arcTo(10f, 10f, 0f, false, true, 22f, 12f)
        arcTo(10f, 10f, 0f, false, true, 2f, 12f)
        horizontalLineTo(22f)
        moveTo(12f, 2f)
        curveTo(6f, 7f, 6f, 17f, 12f, 22f)
        curveTo(18f, 17f, 18f, 7f, 12f, 2f)
    }
    val Profile = line("Profile") {
        moveTo(7.5f, 7f)
        arcTo(4.5f, 4.5f, 0f, false, true, 16.5f, 7f)
        arcTo(4.5f, 4.5f, 0f, false, true, 7.5f, 7f)
        moveTo(4f, 21f)
        curveTo(4f, 12f, 20f, 12f, 20f, 21f)
    }
    val Add = line("Add") {
        moveTo(5f, 12f)
        horizontalLineTo(19f)
        moveTo(12f, 5f)
        verticalLineTo(19f)
    }
    val Microphone = line("Microphone") {
        moveTo(8.5f, 6f)
        arcTo(3.5f, 3.5f, 0f, false, true, 15.5f, 6f)
        verticalLineTo(11f)
        arcTo(3.5f, 3.5f, 0f, false, true, 8.5f, 11f)
        close()
        moveTo(5f, 11f)
        arcTo(7f, 7f, 0f, false, false, 19f, 11f)
        moveTo(12f, 18f)
        verticalLineTo(22f)
    }
    val Keyboard = line("Keyboard") {
        moveTo(2f, 5f)
        horizontalLineTo(22f)
        verticalLineTo(19f)
        horizontalLineTo(2f)
        close()
        for (x in 6..18 step 4) {
            moveTo(x.toFloat(), 9f)
            horizontalLineTo(x + 0.2f)
            moveTo(x.toFloat(), 12f)
            horizontalLineTo(x + 0.2f)
        }
        moveTo(8f, 15.5f)
        horizontalLineTo(16f)
    }
    private fun PathBuilder.speaker() {
        moveTo(2f, 9f)
        horizontalLineTo(6f)
        lineTo(12f, 4f)
        verticalLineTo(20f)
        lineTo(6f, 15f)
        horizontalLineTo(2f)
        close()
    }
    val Read = line("Read") {
        speaker()
        moveTo(16f, 8f)
        quadTo(19f, 12f, 16f, 16f)
        moveTo(19f, 5f)
        quadTo(25f, 12f, 19f, 19f)
    }
    val Silent = line("Silent") {
        speaker()
        moveTo(16f, 9f)
        lineTo(22f, 15f)
        moveTo(16f, 15f)
        lineTo(22f, 9f)
    }
    val Pause = line("Pause") {
        moveTo(8f, 5f)
        verticalLineTo(19f)
        moveTo(16f, 5f)
        verticalLineTo(19f)
    }
    val Play = line("Play") {
        moveTo(6f, 4f)
        lineTo(20f, 12f)
        lineTo(6f, 20f)
        close()
    }
    val Captions = line("Captions") {
        moveTo(4f, 4f)
        horizontalLineTo(20f)
        quadTo(22f, 4f, 22f, 6f)
        verticalLineTo(18f)
        quadTo(22f, 20f, 20f, 20f)
        horizontalLineTo(4f)
        quadTo(2f, 20f, 2f, 18f)
        verticalLineTo(6f)
        quadTo(2f, 4f, 4f, 4f)
        moveTo(6f, 11f)
        horizontalLineTo(9f)
        moveTo(13f, 11f)
        horizontalLineTo(18f)
        moveTo(6f, 15f)
        horizontalLineTo(18f)
    }
    val Muted = line("Muted") {
        moveTo(3f, 3f)
        lineTo(21f, 21f)
        moveTo(8.5f, 8.5f)
        verticalLineTo(11f)
        quadTo(9f, 16f, 14f, 14f)
        moveTo(9f, 4f)
        arcTo(3.5f, 3.5f, 0f, false, true, 15.5f, 6f)
        verticalLineTo(10f)
        moveTo(5f, 11f)
        arcTo(7f, 7f, 0f, false, false, 17f, 16f)
        moveTo(19f, 11f)
        verticalLineTo(12f)
        moveTo(12f, 18f)
        verticalLineTo(22f)
    }
    val HangUp = line("HangUp") {
        moveTo(2f, 12f)
        curveTo(6f, 6f, 18f, 6f, 22f, 12f)
        quadTo(23f, 14f, 21f, 16f)
        lineTo(16f, 14f)
        verticalLineTo(11.5f)
        quadTo(12f, 10f, 8f, 11.5f)
        verticalLineTo(14f)
        lineTo(3f, 16f)
        quadTo(1f, 14f, 2f, 12f)
    }
    val Waveform = line("Waveform") {
        for ((index, halfHeight) in listOf(2f, 6f, 9f, 5f, 2f).withIndex()) {
            moveTo(4f + index * 4f, 12f - halfHeight)
            verticalLineTo(12f + halfHeight)
        }
    }
    val ChevronDown = line("ChevronDown") {
        moveTo(6f, 9f)
        lineTo(12f, 15f)
        lineTo(18f, 9f)
    }
    val Menu = line("Menu") {
        moveTo(3f, 6f)
        horizontalLineTo(21f)
        moveTo(3f, 12f)
        horizontalLineTo(17f)
        moveTo(3f, 18f)
        horizontalLineTo(21f)
    }
    val Bell = line("Bell") {
        moveTo(5f, 9f)
        arcTo(7f, 7f, 0f, false, true, 19f, 9f)
        curveTo(19f, 15f, 22f, 16f, 21f, 17f)
        horizontalLineTo(3f)
        curveTo(2f, 16f, 5f, 15f, 5f, 9f)
        moveTo(10f, 20f)
        quadTo(12f, 23f, 14f, 20f)
    }
    val NewTopic = line("NewTopic") {
        moveTo(12f, 4f)
        horizontalLineTo(6f)
        quadTo(3f, 4f, 3f, 7f)
        verticalLineTo(18f)
        quadTo(3f, 21f, 6f, 21f)
        horizontalLineTo(17f)
        quadTo(20f, 21f, 20f, 18f)
        verticalLineTo(12f)
        moveTo(9f, 15f)
        lineTo(10f, 11f)
        lineTo(18f, 3f)
        quadTo(19.5f, 1.5f, 21f, 3f)
        quadTo(22.5f, 4.5f, 21f, 6f)
        lineTo(13f, 14f)
        close()
    }
    val Expand = line("Expand") {
        moveTo(14f, 4f)
        horizontalLineTo(20f)
        verticalLineTo(10f)
        moveTo(20f, 4f)
        lineTo(4f, 20f)
        verticalLineTo(14f)
        moveTo(4f, 20f)
        horizontalLineTo(10f)
    }
    val Sliders = line("Sliders") {
        for ((x, y) in listOf(9f to 7f, 15f to 17f)) {
            moveTo(3f, y)
            horizontalLineTo(x - 3f)
            arcTo(3f, 3f, 0f, false, true, x + 3f, y)
            arcTo(3f, 3f, 0f, false, true, x - 3f, y)
            moveTo(x + 3f, y)
            horizontalLineTo(21f)
        }
    }
    val Sun = line("Sun") {
        moveTo(7f, 12f)
        arcTo(5f, 5f, 0f, false, true, 17f, 12f)
        arcTo(5f, 5f, 0f, false, true, 7f, 12f)
        for (i in 0..7) {
            val angle = i * Math.PI / 4
            val x = kotlin.math.cos(angle).toFloat()
            val y = kotlin.math.sin(angle).toFloat()
            moveTo(12f + 8f * x, 12f + 8f * y)
            lineTo(12f + 10f * x, 12f + 10f * y)
        }
    }
    val Moon = line("Moon") {
        moveTo(10f, 3f)
        arcTo(9f, 9f, 0f, true, false, 21f, 14f)
        arcTo(8f, 8f, 0f, false, true, 10f, 3f)
    }
    val Compass = line("Compass") {
        moveTo(2f, 12f)
        arcTo(10f, 10f, 0f, false, true, 22f, 12f)
        arcTo(10f, 10f, 0f, false, true, 2f, 12f)
        moveTo(16.5f, 7.5f)
        lineTo(14f, 14f)
        lineTo(7.5f, 16.5f)
        lineTo(10f, 10f)
        close()
    }
    val Pin = line("Pin") {
        moveTo(12f, 22f)
        curveTo(10f, 19f, 4f, 15f, 4f, 10f)
        arcTo(8f, 8f, 0f, false, true, 20f, 10f)
        curveTo(20f, 15f, 14f, 19f, 12f, 22f)
        moveTo(9f, 10f)
        arcTo(3f, 3f, 0f, false, true, 15f, 10f)
        arcTo(3f, 3f, 0f, false, true, 9f, 10f)
    }
    val Calendar = line("Calendar") {
        moveTo(3f, 5f)
        horizontalLineTo(21f)
        verticalLineTo(21f)
        horizontalLineTo(3f)
        close()
        moveTo(3f, 10f)
        horizontalLineTo(21f)
        moveTo(8f, 3f)
        verticalLineTo(7f)
        moveTo(16f, 3f)
        verticalLineTo(7f)
    }
    val Back = line("Back") {
        moveTo(20f, 12f)
        horizontalLineTo(4f)
        moveTo(11f, 5f)
        lineTo(4f, 12f)
        lineTo(11f, 19f)
    }
    val Up = line("Up") {
        moveTo(12f, 20f)
        verticalLineTo(4f)
        moveTo(5f, 11f)
        lineTo(12f, 4f)
        lineTo(19f, 11f)
    }
    val Reply = line("Reply") {
        moveTo(9f, 4f)
        lineTo(3f, 10f)
        lineTo(9f, 16f)
        moveTo(3f, 10f)
        horizontalLineTo(14f)
        curveTo(19f, 10f, 21f, 13f, 21f, 19f)
    }
    val Refresh = line("Refresh") {
        moveTo(3f, 4f)
        verticalLineTo(10f)
        horizontalLineTo(9f)
        moveTo(3.5f, 9.5f)
        arcTo(9f, 9f, 0f, true, true, 4f, 16f)
    }
    val Close = line("Close") {
        moveTo(6f, 6f)
        lineTo(18f, 18f)
        moveTo(18f, 6f)
        lineTo(6f, 18f)
    }
    val Stop = line("Stop") {
        moveTo(5f, 5f)
        horizontalLineTo(19f)
        verticalLineTo(19f)
        horizontalLineTo(5f)
        close()
    }
    val Copy = line("Copy") {
        moveTo(14f, 8f)
        verticalLineTo(5f)
        quadTo(14f, 3f, 12f, 3f)
        horizontalLineTo(5f)
        quadTo(3f, 3f, 3f, 5f)
        verticalLineTo(14f)
        quadTo(3f, 16f, 5f, 16f)
        horizontalLineTo(8f)
        moveTo(10f, 8f)
        horizontalLineTo(19f)
        quadTo(21f, 8f, 21f, 10f)
        verticalLineTo(19f)
        quadTo(21f, 21f, 19f, 21f)
        horizontalLineTo(10f)
        quadTo(8f, 21f, 8f, 19f)
        verticalLineTo(10f)
        quadTo(8f, 8f, 10f, 8f)
    }
}

@Composable
internal fun ChatButton(
    icon: ImageVector,
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    IconButton(onClick, enabled = enabled,
        colors = IconButtonDefaults.iconButtonColors(contentColor = MaterialTheme.colorScheme.onSurfaceVariant)) {
        Icon(icon, label, Modifier.size(20.dp))
    }
}
