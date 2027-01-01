package com.valuebrand.app

import android.os.Build
import android.os.SystemClock
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.BoxWithConstraintsScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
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
import androidx.compose.ui.draw.BlurredEdgeTreatment
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlin.math.PI
import kotlin.math.cos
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

    fun breath(period: Float) = (1f - cos(seconds * (2f * PI.toFloat() / period))) * 0.5f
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

// RenderEffect blur is available from Android 12. Older devices keep the sharp layers and skip the near bokeh.
private val softFocus = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

/** CSS filter functions as 3×3 colour matrices, composed left to right like a CSS `filter` list. */
private object Grade {
    private fun sepia(a: Float): FloatArray {
        val k = 1f - a
        return floatArrayOf(
            0.393f + 0.607f * k, 0.769f - 0.769f * k, 0.189f - 0.189f * k,
            0.349f - 0.349f * k, 0.686f + 0.314f * k, 0.168f - 0.168f * k,
            0.272f - 0.272f * k, 0.534f - 0.534f * k, 0.131f + 0.869f * k,
        )
    }

    fun saturate(s: Float) = floatArrayOf(
        0.213f + 0.787f * s, 0.715f - 0.715f * s, 0.072f - 0.072f * s,
        0.213f - 0.213f * s, 0.715f + 0.285f * s, 0.072f - 0.072f * s,
        0.213f - 0.213f * s, 0.715f - 0.715f * s, 0.072f + 0.928f * s,
    )

    private fun hue(degrees: Float): FloatArray {
        val c = cos(degrees * PI / 180).toFloat()
        val s = sin(degrees * PI / 180).toFloat()
        return floatArrayOf(
            0.213f + c * 0.787f - s * 0.213f, 0.715f - c * 0.715f - s * 0.715f, 0.072f - c * 0.072f + s * 0.928f,
            0.213f - c * 0.213f + s * 0.143f, 0.715f + c * 0.285f + s * 0.140f, 0.072f - c * 0.072f - s * 0.283f,
            0.213f - c * 0.213f - s * 0.787f, 0.715f - c * 0.715f + s * 0.715f, 0.072f + c * 0.928f + s * 0.072f,
        )
    }

    private fun brightness(b: Float) = floatArrayOf(b, 0f, 0f, 0f, b, 0f, 0f, 0f, b)

    private fun times(a: FloatArray, b: FloatArray) = FloatArray(9) { i ->
        val row = i / 3
        val column = i % 3
        (0..2).sumOf { (a[row * 3 + it] * b[it * 3 + column]).toDouble() }.toFloat()
    }

    private fun filter(vararg steps: FloatArray): ColorFilter {
        // Later filters apply to the output of earlier ones.
        val m = steps.reduce { total, next -> times(next, total) }
        return ColorFilter.colorMatrix(ColorMatrix(floatArrayOf(
            m[0], m[1], m[2], 0f, 0f,
            m[3], m[4], m[5], 0f, 0f,
            m[6], m[7], m[8], 0f, 0f,
            0f, 0f, 0f, 1f, 0f,
        )))
    }

    // Gentle grading only: golden sepia ≤ 18%, dusk hue ≤ 14°, night desaturated and dimmed under moonlight.
    val golden = filter(sepia(0.18f), saturate(1.1f))
    val dusk = filter(sepia(0.12f), hue(-14f))
    val night = filter(saturate(0.55f), brightness(0.72f), hue(12f))
    val far = filter(saturate(0.8f))
    val farNight = filter(saturate(0.5f), brightness(0.7f), hue(20f))
}

private fun flowerGrade(phase: GardenMode) = when (phase) {
    GardenMode.Golden -> Grade.golden
    GardenMode.Dusk -> Grade.dusk
    GardenMode.Night -> Grade.night
    else -> null
}

private val moonRim = ColorFilter.tint(Color(0xFFBEC6FF), BlendMode.SrcIn)

@Composable
internal fun GardenLandscape(home: GardenHome, art: Map<String, ImageBitmap>, motion: GardenMotion, active: Boolean) {
    val scale = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
    val moving = home.canAnimate(active, scale)
    val night = home.phase == GardenMode.Night
    val ambient = ambientFor(home.phase)
    val grade = remember(home.phase) { flowerGrade(home.phase) }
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
        if (active && scale > 0f) {
            Crossfade(home.phase, animationSpec = tween(if (home.reduced) 120 else 1200), label = "Daylight") { phase ->
                GardenSky(phase, art)
            }
        } else GardenSky(home.phase, art)
        if (home.sky == "stars") Stars()
        art[home.sky]?.let { cloud ->
            val soft = if (softFocus) Modifier.blur(2.dp, BlurredEdgeTreatment.Unbounded) else Modifier
            Canvas(Modifier.fillMaxSize().graphicsLayer { translationX = size.width * 0.025f * motion.wave(56f) }.then(soft)) {
                val width = maxOf(size.width * 1.12f, size.height * 0.86f)
                val alpha = when (home.phase) {
                    GardenMode.Night -> 0.26f
                    GardenMode.Morning -> 0.6f
                    else -> 0.46f
                }
                layer(cloud, size.width * 1.06f - width, 0f, width, width * cloud.height / cloud.width, alpha)
            }
        }
        Horizon(home, art)
        val portrait = maxWidth < maxHeight
        for (left in listOf(true, false)) {
            val name = if (left) home.left else home.right
            val bitmap = art[name] ?: continue
            Flower(home, bitmap, name, left, portrait, motion, grade)
        }
        // A large, heavily blurred near branch gives the scene depth of field.
        if (softFocus && portrait) art[home.left]?.let { near ->
            val width = maxWidth * 0.84f
            Image(near, null,
                Modifier.align(Alignment.TopEnd).offset(x = maxWidth * 0.38f, y = maxHeight * 0.6f)
                    .width(width).aspectRatio(if (home.left == "cosmos" || home.left == "flax") 2f / 3f else 1f)
                    .graphicsLayer {
                        rotationZ = -1.2f * motion.wave(14f)
                        translationX = motion.drift.x * 1.4f
                        translationY = motion.drift.y * 1.2f
                    }
                    .blur(10.dp, BlurredEdgeTreatment.Unbounded),
                contentScale = ContentScale.Fit, alpha = if (night) 0.24f else 0.38f, colorFilter = grade)
        }
        if (home.weather != "fair") Atmosphere(home.weather, night, motion)
        val short = maxHeight < 520.dp
        // Mist: rises from the paper over the lower half so text stays readable in every light.
        Canvas(Modifier.fillMaxSize()) {
            val paper = ambient.paper
            val gradient = if (short) {
                Brush.verticalGradient(0.08f to Color.Transparent, 0.29f to paper.copy(alpha = 0.72f),
                    0.61f to paper.copy(alpha = 0.8f), 1f to paper)
            } else Brush.verticalGradient(0.48f to Color.Transparent, 0.64f to paper.copy(alpha = 0.7f),
                0.8f to paper.copy(alpha = 0.96f), 1f to paper)
            drawRect(gradient)
        }
        Spacer(Modifier.fillMaxSize().paperGrain())
    }
}

@Composable
private fun BoxWithConstraintsScope.Flower(
    home: GardenHome,
    bitmap: ImageBitmap,
    name: String,
    left: Boolean,
    portrait: Boolean,
    motion: GardenMotion,
    grade: ColorFilter?,
) {
    val night = home.phase == GardenMode.Night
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
    val place = Modifier.align(if (left) Alignment.BottomStart else Alignment.BottomEnd)
        .offset(x = width * if (left) inset else -inset, y = maxHeight * baseline)
        .width(width).aspectRatio(if (tall) 2f / 3f else 1f)
        .graphicsLayer {
            transformOrigin = TransformOrigin(0.5f, 1f)
            scaleX = if (left == (name == "flax")) -1f else 1f
            rotationZ = if (left) 2.1f * motion.wave(9.6f) else -1.8f * motion.wave(12.8f)
            translationX = motion.drift.x * if (left) 1f else -0.7f
            translationY = motion.drift.y * if (left) 1f else -0.65f
        }
    // Moonlit edge light: a blurred pale-blue silhouette behind the dimmed branch.
    if (night && softFocus) {
        Image(bitmap, null, place.blur(7.dp, BlurredEdgeTreatment.Unbounded), contentScale = ContentScale.Fit,
            alpha = 0.34f, colorFilter = moonRim)
    }
    Image(bitmap, null, place.then(soft(1.2.dp)), contentScale = ContentScale.Fit,
        alpha = if (night) 0.84f else 0.92f, colorFilter = grade)
}

private fun soft(radius: Dp) = if (softFocus) Modifier.blur(radius, BlurredEdgeTreatment.Unbounded) else Modifier

private fun DrawScope.layer(
    image: ImageBitmap,
    x: Float,
    y: Float,
    width: Float,
    height: Float,
    alpha: Float,
    filter: ColorFilter? = null,
) {
    drawImage(image, dstOffset = IntOffset(x.roundToInt(), y.roundToInt()),
        dstSize = IntSize(width.roundToInt(), height.roundToInt()), alpha = alpha, colorFilter = filter)
}

@Composable
private fun GardenSky(phase: GardenMode, art: Map<String, ImageBitmap>) {
    val ambient = ambientFor(phase)
    Spacer(Modifier.fillMaxSize().drawWithCache {
        val gradient = Brush.verticalGradient(
            0f to ambient.a1, 0.3f to ambient.a2, 0.52f to ambient.a3, 0.74f to ambient.paper,
        )
        val glow = Brush.radialGradient(listOf(ambient.glow, Color.Transparent),
            Offset(size.width * 0.82f, size.height * 0.13f), size.width * 0.62f)
        onDrawBehind {
            drawRect(gradient)
            art[phase.id]?.let { layer(it, 0f, 0f, size.width, size.height * 0.74f, 0.1f) }
            art["meadow"]?.let {
                val width = maxOf(size.width, size.height * 1.12f)
                val alpha = when (phase) {
                    GardenMode.Night -> 0.08f
                    GardenMode.Morning -> 0.34f
                    else -> 0.2f
                }
                layer(it, (size.width - width) * 0.68f, 0f, width, size.height, alpha)
            }
            drawRect(glow)
        }
    })
}

@Composable
private fun Horizon(home: GardenHome, art: Map<String, ImageBitmap>) {
    val night = home.phase == GardenMode.Night
    val opacity = when (home.phase) {
        GardenMode.Night -> 0.24f
        GardenMode.Dusk -> 0.4f
        GardenMode.Golden -> 0.46f
        else -> 0.52f
    }
    val layered = home.views.size > 1
    val filter = if (night) Grade.farNight else Grade.far
    Canvas(Modifier.fillMaxSize().then(soft(1.6.dp))) {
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
            layer(image, (size.width - width) * anchor, size.height * start, width, height, opacity, filter)
        }
    }
}

@Composable
private fun Stars() {
    Canvas(Modifier.fillMaxSize()) {
        for (i in 1..90) {
            val x = size.width * ((i * 317) % 997) / 997f
            val y = size.height * ((i * i * 37) % 601) / 1000f
            drawCircle(Color(0xFFFFF6E0).copy(alpha = 0.35f + i % 4 * 0.15f), (0.5f + i % 5 * 0.18f).dp.toPx(), Offset(x, y))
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
