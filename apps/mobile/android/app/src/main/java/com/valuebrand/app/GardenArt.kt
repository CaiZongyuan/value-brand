package com.valuebrand.app

import android.content.res.AssetManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Shader
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONObject

private val gardenFile = Regex("""assets/[A-Za-z0-9_-]+\.webp""")

internal fun gardenPath(manifest: JSONObject, key: String): String? {
    val file = manifest.opt(key) as? String ?: return null
    return if (gardenFile.matches(file)) "public/$file" else null
}

internal fun gardenSample(width: Int, height: Int, maxPixels: Int): Int {
    require(width > 0 && height > 0 && maxPixels > 0)
    var sample = 1
    while ((width.toLong() / sample) * (height.toLong() / sample) > maxPixels) sample *= 2
    return sample
}

private enum class Fade(val start: Float, val end: Float, val bottom: Float) {
    Flower(0f, 0f, 0.58f), Horizon(0f, 0.19f, 0.68f), Pines(0f, 0.4f, 0.68f), Shore(0.4f, 0.63f, 0.75f),
}

private data class Layer(val name: String, val fade: Fade? = null, val maxPixels: Int = 410_000)

// Keep only the last set of bundled bitmaps across ComposeView lifetimes, never a page or a rendered frame.
private var lastGardenArt = emptyMap<Layer, ImageBitmap>()

private fun petLayers(pet: String) = setOf(Layer(pet), Layer("$pet-laugh"))

private fun layers(home: GardenHome) = buildSet {
    add(Layer("meadow", maxPixels = 600_000))
    if (home.sky == "clouds" || home.sky == "cirrus") add(Layer(home.sky))
    for (view in home.views) {
        val fade = when {
            home.views.size == 1 -> Fade.Horizon
            view == "lake" -> Fade.Shore
            view == "forest" -> Fade.Pines
            else -> Fade.Horizon
        }
        add(Layer(view, fade, 600_000))
    }
    for (flower in listOf(home.left, home.right)) if (flower != "none") add(Layer(flower, Fade.Flower))
    home.pet?.let { addAll(petLayers(it)) }
    // Keep the four small sky textures across the automatic lighting cycle.
    for (phase in listOf("morning", "golden", "dusk", "night")) add(Layer(phase, maxPixels = 100_000))
}

private fun Bitmap.fade(edge: Fade) {
    val colors = intArrayOf(Color.TRANSPARENT, Color.BLACK, Color.BLACK, Color.TRANSPARENT)
    if (edge == Fade.Flower) colors[0] = Color.BLACK
    val paint = Paint().apply {
        shader = LinearGradient(0f, 0f, 0f, height.toFloat(), colors,
            floatArrayOf(edge.start, edge.end, edge.bottom, 1f), Shader.TileMode.CLAMP)
        xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN)
    }
    Canvas(this).drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
}

private fun AssetManager.decode(path: String, layer: Layer): ImageBitmap? {
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    open(path).use { BitmapFactory.decodeStream(it, null, options) }
    if (options.outWidth <= 0 || options.outHeight <= 0 || options.outMimeType != "image/webp") return null
    options.inSampleSize = gardenSample(options.outWidth, options.outHeight, layer.maxPixels)
    options.inJustDecodeBounds = false
    options.inMutable = layer.fade != null
    val bitmap = open(path).use { BitmapFactory.decodeStream(it, null, options) } ?: return null
    layer.fade?.let { bitmap.fade(it) }
    bitmap.prepareToDraw()
    return bitmap.asImageBitmap()
}

@Composable
internal fun rememberGardenArt(home: GardenHome): Map<String, ImageBitmap> {
    val wanted = remember(home.sky, home.views, home.left, home.right, home.pet) { layers(home) }
    return rememberArt(wanted, garden = true)
}

@Composable
internal fun rememberCallPet(pet: String): Map<String, ImageBitmap> = rememberArt(remember(pet) { petLayers(pet) })

@Composable
private fun rememberArt(wanted: Set<Layer>, garden: Boolean = false): Map<String, ImageBitmap> {
    val assets = LocalContext.current.assets
    val initial = remember(wanted) { lastGardenArt.filterKeys { it in wanted } }
    val images by produceState(initial, assets, wanted) {
        val previous = value
        if (previous.keys == wanted) {
            if (garden) lastGardenArt = previous
            return@produceState
        }
        value = withContext(Dispatchers.IO) {
            val manifest = runCatching {
                assets.open("public/fioly-garden.json").bufferedReader().use { JSONObject(it.readText()) }
            }.getOrNull() ?: return@withContext emptyMap()
            buildMap {
                for (layer in wanted) {
                    ensureActive()
                    val path = gardenPath(manifest, layer.name) ?: continue
                    val image = previous[layer] ?: runCatching { assets.decode(path, layer) }.getOrNull()
                    if (image != null) put(layer, image)
                }
            }
        }
        if (garden) lastGardenArt = value
    }
    return remember(images) { images.mapKeys { it.key.name } }
}
