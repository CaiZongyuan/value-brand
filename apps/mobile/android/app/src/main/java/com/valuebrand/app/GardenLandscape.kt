package com.valuebrand.app

import android.os.SystemClock
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlin.math.PI
import kotlin.math.roundToInt
import kotlin.math.sin

internal class GardenMotion {
    var seconds by mutableFloatStateOf(0f)
        private set
    var drift = Offset.Zero
        private set
    var target = Offset.Zero

    fun advance(elapsed: Long) {
        drift += (target - drift) * (elapsed / 420f).coerceAtMost(1f)
        seconds += elapsed / 1000f
    }

    fun wave(period: Float) = sin(seconds * (2f * PI.toFloat() / period))
}

internal fun Modifier.gardenInput(page: ChatPage, motion: GardenMotion) = onPreviewKeyEvent {
    page.wakeGarden(SystemClock.uptimeMillis())
    false
}.pointerInput(page, motion) {
    awaitPointerEventScope {
        while (true) {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            if (event.type != PointerEventType.Press && event.type != PointerEventType.Move &&
                event.type != PointerEventType.Scroll) continue
            page.wakeGarden(SystemClock.uptimeMillis())
            val point = event.changes.first().position
            motion.target = Offset(
                (point.x / size.width - 0.5f) * 24.dp.toPx(),
                (point.y / size.height - 0.5f) * 12.dp.toPx(),
            )
        }
    }
}

internal fun GardenHome.canAnimate(active: Boolean, scale: Float) = active && moving && !reduced && scale > 0f

@Composable
internal fun GardenLandscape(home: GardenHome, art: Map<String, ImageBitmap>, motion: GardenMotion, active: Boolean) {
    val scale = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
    val moving = home.canAnimate(active, scale)
    val night = home.phase == GardenMode.Night
    val light = remember(home.phase) {
        when (home.phase) {
            GardenMode.Golden -> ColorFilter.tint(Color(0x36FFC772), BlendMode.SrcAtop)
            GardenMode.Dusk -> ColorFilter.tint(Color(0x3AECAAD6), BlendMode.SrcAtop)
            GardenMode.Night -> ColorFilter.tint(Color(0x55483F72), BlendMode.SrcAtop)
            else -> null
        }
    }
    val interval = when (home.weather) {
        "rain" -> 33L
        "snow" -> 50L
        else -> 80L
    }
    if (moving) LaunchedEffect(motion, interval) {
        var last = SystemClock.uptimeMillis()
        while (isActive) {
            delay(interval)
            val now = SystemClock.uptimeMillis()
            motion.advance((now - last).coerceAtMost(120L))
            last = now
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
        if (moving) {
            Crossfade(home.phase, animationSpec = tween(850), label = "Daylight") { phase -> GardenSky(phase, art) }
        } else GardenSky(home.phase, art)
        if (home.sky == "stars") Stars()
        art[home.sky]?.let { cloud ->
            Canvas(Modifier.fillMaxSize().graphicsLayer { translationX = size.width * 0.025f * motion.wave(56f) }) {
                val width = maxOf(size.width * 1.12f, size.height * 0.86f)
                layer(cloud, size.width * 1.06f - width, 0f, width, width * cloud.height / cloud.width,
                    if (night) 0.26f else 0.76f, light)
            }
        }
        Horizon(home, art, light)
        val portrait = maxWidth < maxHeight
        for (left in listOf(true, false)) {
            val name = if (left) home.left else home.right
            val bitmap = art[name] ?: continue
            val tall = name == "cosmos" || name == "flax"
            val width = if (portrait) minOf(maxWidth * 0.54f, maxHeight * 0.34f)
                else minOf(maxWidth * 0.37f, maxHeight * 0.53f)
            val inset = when {
                !portrait -> -0.12f
                left -> -0.27f
                tall -> -0.44f
                else -> -0.31f
            }
            val baseline = when {
                !portrait -> 0.05f
                !tall -> if (left) -0.22f else -0.26f
                left -> -0.17f
                else -> -0.21f
            }
            Image(bitmap, null,
                Modifier.align(if (left) Alignment.BottomStart else Alignment.BottomEnd)
                    .offset(x = width * if (left) inset else -inset, y = maxHeight * baseline)
                    .width(width).aspectRatio(if (tall) 2f / 3f else 1f)
                    .graphicsLayer {
                        transformOrigin = TransformOrigin(0.5f, 1f)
                        scaleX = if (left == (name == "flax")) -1f else 1f
                        rotationZ = if (left) 2.1f * motion.wave(9.6f) else -1.8f * motion.wave(12.8f)
                        translationX = motion.drift.x * if (left) 1f else -0.7f
                        translationY = motion.drift.y * if (left) 1f else -0.65f
                    },
                contentScale = ContentScale.Fit, alpha = if (night) 0.76f else 0.95f, colorFilter = light)
        }
        if (home.weather != "fair") Atmosphere(home.weather, night, motion)
        val short = maxHeight < 520.dp
        val veil = MaterialTheme.colorScheme.surface.copy(alpha = when {
            short -> 0.72f
            portrait -> 0.18f
            else -> 0.52f
        })
        Canvas(Modifier.fillMaxSize()) {
            val gradient = if (short) {
                Brush.verticalGradient(0.08f to Color.Transparent, 0.29f to veil, 0.61f to veil, 0.81f to Color.Transparent)
            } else Brush.verticalGradient(0f to Color.Transparent, 0.32f to veil, 0.56f to Color.Transparent)
            drawRect(gradient)
        }
    }
}

private fun DrawScope.layer(
    image: ImageBitmap,
    x: Float,
    y: Float,
    width: Float,
    height: Float,
    alpha: Float,
    light: ColorFilter? = null,
) {
    drawImage(image, dstOffset = IntOffset(x.roundToInt(), y.roundToInt()),
        dstSize = IntSize(width.roundToInt(), height.roundToInt()), alpha = alpha, colorFilter = light)
}

@Composable
private fun GardenSky(phase: GardenMode, art: Map<String, ImageBitmap>) {
    Spacer(Modifier.fillMaxSize().drawWithCache {
        val sky = when (phase) {
            GardenMode.Golden -> listOf(Color(0xFFEDC49A), Color(0xFFFFE6B5), Color(0xFFC7B988), Color(0xFF778344))
            GardenMode.Dusk -> listOf(Color(0xFFCC9EAF), Color(0xFFFFC0B0), Color(0xFFAC8EB1), Color(0xFF75627D))
            GardenMode.Night -> listOf(Color(0xFF1B2035), Color(0xFF171932), Color(0xFF292441), Color(0xFF090E19))
            else -> listOf(Color(0xFF98C5E8), Color(0xFFD3E8F4), Color(0xFFC0CDCE), Color(0xFF91AD88))
        }
        val night = phase == GardenMode.Night
        val gradient = Brush.verticalGradient(sky)
        val sun = if (night) Color(0x4F8275B7) else Color(0x99FFFBE2)
        val glow = Brush.radialGradient(listOf(sun, Color.Transparent),
            Offset(size.width * 0.91f, size.height * 0.26f), size.maxDimension * 0.48f)
        onDrawBehind {
            drawRect(gradient)
            art[phase.id]?.let { layer(it, 0f, 0f, size.width, size.height, 0.12f) }
            art["meadow"]?.let {
                val width = maxOf(size.width, size.height * 1.12f)
                val alpha = when (phase) {
                    GardenMode.Night -> 0.12f
                    GardenMode.Morning -> 0.72f
                    else -> 0.36f
                }
                layer(it, (size.width - width) * 0.68f, 0f, width, size.height, alpha)
            }
            drawRect(glow)
        }
    })
}

@Composable
private fun Horizon(home: GardenHome, art: Map<String, ImageBitmap>, light: ColorFilter?) {
    val opacity = when (home.phase) {
        GardenMode.Night -> 0.29f
        GardenMode.Dusk -> 0.48f
        else -> 0.68f
    }
    val layered = home.views.size > 1
    Canvas(Modifier.fillMaxSize()) {
        for (view in home.views) {
            val image = art[view] ?: continue
            val start = when (view) {
                "forest" -> 0.38f
                "lake" -> if (layered) 0.37f else 0.29f
                else -> if (layered) 0.29f else 0.32f
            }
            val end = if (layered && view == "alpine") 0.7f else 0.81f
            val height = size.height * (end - start)
            val width = maxOf(size.width, height * image.width / image.height)
            val anchor = when (view) {
                "alpine" -> 0.64f
                "forest" -> if (layered) 0.08f else 0.75f
                else -> 0.5f
            }
            layer(image, (size.width - width) * anchor, size.height * start, width, height, opacity, light)
        }
    }
}

@Composable
private fun Stars() {
    Canvas(Modifier.fillMaxSize()) {
        for (i in 1..90) {
            val x = size.width * ((i * 317) % 997) / 997f
            val y = size.height * ((i * i * 37) % 601) / 1000f
            drawCircle(Color(0xDFFFF5DE), (0.5f + i % 5 * 0.18f).dp.toPx(), Offset(x, y))
        }
    }
}

@Composable
private fun Atmosphere(weather: String, night: Boolean, motion: GardenMotion) {
    val air = if (night) Color(0xFFA7B5DB) else Color(0xFFE4F2FF)
    if (weather == "mist") {
        Canvas(Modifier.fillMaxSize().graphicsLayer { translationY = size.height * 0.045f * motion.wave(24f) }) {
            drawRect(Brush.verticalGradient(0.23f to Color.Transparent, 0.54f to air.copy(alpha = 0.32f),
                0.61f to air.copy(alpha = 0.52f), 0.84f to Color.Transparent))
        }
        return
    }
    val rain = weather == "rain"
    Canvas(Modifier.fillMaxSize().graphicsLayer()) {
        drawRect(if (rain) Color(0x29537C9E) else air.copy(alpha = 0.1f))
        val span = size.height + 40.dp.toPx()
        val time = motion.seconds
        val wind = motion.wave(5f) * 9.dp.toPx()
        for (i in 1..105) {
            val speed = if (rain) (305 + i % 5 * 44).dp.toPx() else (22 + i % 7 * 5).dp.toPx()
            val y = (span * ((i * i * 17) % 997) / 997f + speed * time) % span - 20.dp.toPx()
            val start = (size.width + 36.dp.toPx()) * ((i * 293) % 997) / 997f
            if (rain) {
                val length = (9 + i % 6 * 2).dp.toPx()
                val x = start - y * 0.15f
                val point = Offset(if (x < 0f) x + size.width else x, y)
                drawLine(Color(0x7CEAF5FF), point, point + Offset(-length * 0.15f, length), 0.8.dp.toPx())
            } else {
                drawCircle(Color(0xCFFFFFFF), (1f + i % 4 * 0.55f).dp.toPx(), Offset(start - 18.dp.toPx() + wind, y))
            }
        }
    }
}
