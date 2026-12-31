package com.valuebrand.app

import androidx.compose.foundation.layout.size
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

internal fun chatColors(garden: Boolean, dark: Boolean) = when {
    garden && dark -> night
    garden -> daylight
    dark -> classicDark
    else -> classic
}

internal fun Modifier.chatBackground(garden: Boolean, dark: Boolean) = drawWithCache {
    val background = chatColors(garden, dark).background
    fun glow(color: Color, x: Float, y: Float) = Brush.radialGradient(
        listOf(color, color.copy(alpha = 0f)), Offset(size.width * x, size.height * y),
        radius = size.maxDimension * 0.64f,
    )
    val sky = glow(if (dark) Color(0x268A99DC) else Color(0x63A4C9E8), 0.12f, 0f)
    val haze = glow(if (dark) Color(0x24A58ACF) else Color(0x50C7B9DF), 0.96f, 0.02f)
    val meadow = glow(if (dark) Color(0x217574B7) else Color(0x60AFC699), 0.04f, 1.08f)
    onDrawBehind {
        drawRect(background)
        if (garden) {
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
