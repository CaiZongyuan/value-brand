package com.valuebrand.app

import android.graphics.BlurMaskFilter
import android.graphics.Bitmap
import android.os.Build
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.ImageShader
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.addOutline
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.random.Random

/** One CSS-like box shadow layer: offset y, blur and spread in dp, opacity of the light's shadow hue. */
private data class ShadowLayer(val y: Float, val blur: Float, val spread: Float, val alpha: Float)

private val e1 = listOf(ShadowLayer(1f, 2f, 0f, 0.05f), ShadowLayer(8f, 20f, -8f, 0.16f))
private val e2 = listOf(ShadowLayer(2f, 6f, 0f, 0.05f), ShadowLayer(20f, 44f, -16f, 0.26f))

private class ShadowPaint(val path: Path, val paint: android.graphics.Paint)

// Skia-backed HWUI (API 28+) renders mask filters; older devices keep the hairline edge only.
private val softShadows = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P

private fun Density.shadowPaints(
    shape: Shape, size: Size, direction: LayoutDirection, layers: List<ShadowLayer>, color: Color,
): List<ShadowPaint> {
    if (!softShadows || size.minDimension <= 0f) return emptyList()
    return layers.map { layer ->
        val spread = layer.spread.dp.toPx()
        val inner = Size((size.width + 2 * spread).coerceAtLeast(1f), (size.height + 2 * spread).coerceAtLeast(1f))
        val path = Path().apply {
            addOutline(shape.createOutline(inner, direction, this@shadowPaints))
            translate(Offset(-spread, -spread + layer.y.dp.toPx()))
        }
        val blur = layer.blur.dp.toPx()
        val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color.copy(alpha = layer.alpha * color.alpha).toArgb()
            if (blur > 1f) maskFilter = BlurMaskFilter(((blur / 2f - 0.5f) / 0.57735f).coerceAtLeast(0.5f), BlurMaskFilter.Blur.NORMAL)
        }
        ShadowPaint(path, paint)
    }
}

/** Draws soft shadows outside [outline] only, so translucent petals never show a grey core. */
private fun DrawScope.drawShadows(outline: Path, shadows: List<ShadowPaint>) {
    if (shadows.isEmpty()) return
    drawIntoCanvas { canvas ->
        val native = canvas.nativeCanvas
        native.save()
        native.clipOutPath(outline.asAndroidPath())
        for (shadow in shadows) native.drawPath(shadow.path.asAndroidPath(), shadow.paint)
        native.restore()
    }
}

/** `e1`/`e2` elevation tinted by the current light. */
@Composable
internal fun Modifier.airShadow(level: Int, shape: Shape): Modifier {
    val color = LocalAmbient.current.shadow
    return drawWithCache {
        val outline = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawWithCache)) }
        val shadows = shadowPaints(shape, size, layoutDirection, if (level >= 2) e2 else e1, color)
        onDrawBehind { drawShadows(outline, shadows) }
    }
}

/**
 * Petal material: translucent white with a bright rim, a top highlight, a 0.5dp ink hairline and a soft shadow in the
 * hue of the current light. Night petals are 10–16% white.
 */
@Composable
internal fun Modifier.petal(
    shape: Shape = CircleShape,
    strong: Boolean = false,
    fill: Color? = null,
    level: Int = 1,
): Modifier {
    val ambient = LocalAmbient.current
    val color = fill ?: if (strong) ambient.petalStrong else ambient.petal
    return drawWithCache {
        val outline = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawWithCache)) }
        val shadows = if (level > 0) shadowPaints(shape, size, layoutDirection, if (level >= 2) e2 else e1, ambient.shadow)
            else emptyList()
        val hairline = 0.5.dp.toPx()
        val highlight = Brush.verticalGradient(
            0f to ambient.rim, (10.dp.toPx() / size.height).coerceIn(0.05f, 0.5f) to Color.Transparent,
        )
        onDrawBehind {
            drawShadows(outline, shadows)
            drawPath(outline, color)
            clipPath(outline) {
                drawPath(outline, ambient.rim, style = Stroke(hairline * 2))
                drawPath(outline, highlight, style = Stroke(hairline * 4))
            }
            drawPath(outline, ambient.edge, style = Stroke(hairline))
        }
    }
}

/** Recessed `cloud` well, used for hold-to-talk and inline tags. */
@Composable
internal fun Modifier.cloudWell(shape: Shape = CircleShape): Modifier {
    val ambient = LocalAmbient.current
    return drawWithCache {
        val outline = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawWithCache)) }
        val inset = Brush.verticalGradient(
            0f to ambient.shadow.copy(alpha = if (ambient.night) 0.3f else 0.08f),
            (8.dp.toPx() / size.height).coerceIn(0.05f, 0.5f) to Color.Transparent,
        )
        onDrawBehind {
            drawPath(outline, ambient.cloud)
            clipPath(outline) { drawRect(inset) }
            drawPath(outline, ambient.hair, style = Stroke(0.5.dp.toPx()))
        }
    }
}

private var grainBitmap: ImageBitmap? = null

// Fine paper fibre from the Fioly petal: a small grey noise tile, generated once and repeated.
private fun grainTile(): ImageBitmap = grainBitmap ?: run {
    val side = 160
    val random = Random(7)
    val raw = IntArray(side * side) { random.nextInt(256) }
    val pixels = IntArray(side * side) { index ->
        val x = index % side
        val y = index / side
        var sum = 0
        for (dx in -1..1) for (dy in -1..1) sum += raw[(y + dy + side) % side * side + (x + dx + side) % side]
        // Keep some of the original pixel so the grain stays crisp after smoothing.
        val value = ((sum / 9) * 0.55f + raw[index] * 0.45f).toInt().coerceIn(0, 255)
        (0xFF shl 24) or (value shl 16) or (value shl 8) or value
    }
    Bitmap.createBitmap(pixels, side, side, Bitmap.Config.ARGB_8888).asImageBitmap().also { grainBitmap = it }
}

internal fun grainBrush(): Brush = ShaderBrush(ImageShader(grainTile(), TileMode.Repeated, TileMode.Repeated))

private val overlay = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

internal fun DrawScope.drawGrain(grain: Brush) {
    if (overlay) drawRect(grain, alpha = 0.07f, blendMode = BlendMode.Overlay)
    else drawRect(grain, alpha = 0.025f)
}

/** The 7% paper grain as a standalone layer. */
internal fun Modifier.paperGrain() = drawWithCache {
    val grain = grainBrush()
    onDrawBehind { drawGrain(grain) }
}

/** Pollen: the single warm signal for follow-ups and unread items. Never decorative, never blinking. */
@Composable
internal fun PollenDot(modifier: Modifier = Modifier, size: Dp = 8.dp) {
    val paper = LocalAmbient.current.paper
    Canvas(modifier.size(size)) {
        val radius = this.size.minDimension / 2
        drawCircle(Brush.radialGradient(listOf(Air.pollen.copy(alpha = 0.55f), Color.Transparent), center, radius + 6.dp.toPx()),
            radius + 6.dp.toPx())
        drawCircle(paper, radius + 2.dp.toPx())
        drawCircle(Air.pollen, radius)
    }
}

internal enum class Dew { Sky, Rose }

@Composable
private fun pressScale(source: MutableInteractionSource): Float {
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) 0.97f else 1f,
        animationSpec = spring(dampingRatio = 0.8f, stiffness = 500f),
        label = "AirPress",
    )
    return scale
}

/** Dew: the one emphasised action on a screen (send, start a call, end a call). */
@Composable
internal fun DewButton(
    icon: ImageVector,
    label: String,
    enabled: Boolean = true,
    size: Dp = 40.dp,
    kind: Dew = Dew.Sky,
    iconSize: Dp = 18.dp,
    onClick: () -> Unit,
) {
    val ambient = LocalAmbient.current
    val source = remember { MutableInteractionSource() }
    val scale = pressScale(source)
    Box(Modifier.size(maxOf(size, 48.dp)).clickable(
        interactionSource = source, indication = ripple(bounded = false, radius = size / 2),
        enabled = enabled, role = Role.Button, onClick = onClick,
    ), contentAlignment = Alignment.Center) {
        Box(Modifier.size(size).graphicsLayer { scaleX = scale; scaleY = scale }.dew(kind, enabled, ambient),
            contentAlignment = Alignment.Center) {
            val tint = when {
                !enabled -> ambient.ink3
                else -> Color.White
            }
            Icon(icon, label, Modifier.size(iconSize), tint = tint)
        }
    }
}

internal fun Modifier.dew(kind: Dew, enabled: Boolean, ambient: Ambient) = drawWithCache {
    val radius = size.minDimension / 2
    val stops = when {
        kind == Dew.Rose -> listOf(0f to Color(0xFFEC7C89), 0.6f to Color(0xFFF2A3AD), 1f to Color(0xFFFBDDE1))
        ambient.serif && ambient.night -> listOf(0f to Color(0xFFF1A487), 0.55f to Color(0xFFD98A6E), 1f to Color(0xFFB86A52))
        ambient.serif -> listOf(0f to Color(0xFFA14428), 0.48f to Color(0xFFC9775C), 0.86f to Color(0xFFEBC9BC), 1f to Color(0xFFFBF1EC))
        ambient.night -> listOf(0f to Color(0xFF9DB4FA), 0.55f to Color(0xFF7E97E6), 1f to Color(0xFF5E73C4))
        else -> listOf(0f to Air.sky500, 0.48f to Color(0xFF8DB7F7), 0.86f to Color(0xFFD6E6FD), 1f to Color(0xFFF4F8FF))
    }
    val fill = Brush.radialGradient(*stops.toTypedArray(), center = Offset(size.width / 2, size.height * 0.52f), radius = radius)
    val glowColor = when {
        kind == Dew.Rose -> Color(0xB3E66A78)
        ambient.serif -> ambient.accent.copy(alpha = 0.55f)
        ambient.night -> Color(0x9996AAFF)
        else -> Color(0x8C3F7BE0)
    }
    val circle = CircleShape
    val outline = Path().apply { addOutline(circle.createOutline(size, layoutDirection, this@drawWithCache)) }
    val glow = shadowPaints(circle, size, layoutDirection, listOf(ShadowLayer(8f, 18f, -6f, 1f)), glowColor)
    val ring = Color.White.copy(alpha = if (ambient.night && kind == Dew.Sky) 0.45f else 0.95f)
    val oval = Size(size.width * 0.3f, size.height * 0.18f)
    val corner = Offset(size.width * 0.22f, size.height * 0.12f)
    val shine = Brush.radialGradient(listOf(Color.White.copy(alpha = 0.75f), Color.Transparent),
        corner + Offset(oval.width / 2, oval.height / 2), oval.width / 2)
    onDrawBehind {
        if (!enabled) {
            drawCircle(ambient.cloud, radius)
            drawCircle(ambient.hair, radius, style = Stroke(0.5.dp.toPx()))
            return@onDrawBehind
        }
        drawShadows(outline, glow)
        drawCircle(fill, radius)
        drawCircle(ring, radius - 0.75.dp.toPx(), style = Stroke(1.5.dp.toPx()))
        drawCircle(Color(0x472850A0), radius, style = Stroke(0.5.dp.toPx()))
        rotate(-20f, corner + Offset(oval.width / 2, oval.height / 2)) { drawOval(shine, corner, oval) }
    }
}

/** A petal pill with a 48dp touch target around the visible [height]. */
@Composable
internal fun PetalChip(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 34.dp,
    strong: Boolean = false,
    contentPadding: PaddingValues = PaddingValues(start = 12.dp, end = 14.dp),
    content: @Composable RowScope.() -> Unit,
) {
    val source = remember { MutableInteractionSource() }
    val scale = pressScale(source)
    Box(modifier.heightIn(min = 48.dp).clickable(source, null, enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.CenterStart) {
        Row(Modifier.heightIn(min = height).graphicsLayer { scaleX = scale; scaleY = scale }
            .petal(CircleShape, strong).clip(CircleShape).indication(source, ripple())
            .padding(contentPadding), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp), content = content)
    }
}

/** A 40dp petal circle icon button inside a 48dp touch target. */
@Composable
internal fun PetalIconButton(
    icon: ImageVector,
    label: String,
    enabled: Boolean = true,
    badge: Boolean = false,
    strong: Boolean = false,
    size: Dp = 40.dp,
    iconSize: Dp = 20.dp,
    tint: Color = LocalAmbient.current.ink,
    fill: Color? = null,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val source = remember { MutableInteractionSource() }
    val scale = pressScale(source)
    Box(modifier.size(maxOf(size, 48.dp)).clickable(
        interactionSource = source, indication = ripple(bounded = false, radius = size / 2),
        enabled = enabled, role = Role.Button, onClick = onClick,
    ), contentAlignment = Alignment.Center) {
        Box(Modifier.size(size).graphicsLayer { scaleX = scale; scaleY = scale }.petal(CircleShape, strong, fill),
            contentAlignment = Alignment.Center) {
            CompositionLocalProvider(LocalContentColor provides tint) {
                Icon(icon, label, Modifier.size(iconSize), tint = if (enabled) tint else tint.copy(alpha = 0.38f))
            }
            if (badge) PollenDot(Modifier.align(Alignment.TopEnd).offset(x = (-size * 0.2f), y = size * 0.2f), 7.dp)
        }
    }
}
