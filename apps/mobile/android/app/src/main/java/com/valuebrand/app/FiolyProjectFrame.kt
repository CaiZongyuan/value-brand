package com.valuebrand.app

import android.view.View
import java.util.UUID
import kotlin.math.roundToInt
import org.json.JSONObject

internal data class ProjectFrameBounds(val left: Int, val top: Int, val width: Int, val height: Int) {
    val visible get() = width > 0 && height > 0

    companion object {
        fun from(data: JSONObject, scale: Float): ProjectFrameBounds {
            fun pixels(name: String, minimum: Int): Int {
                val css = (data.opt(name) as? Number)?.toDouble() ?: error("Missing frame coordinate")
                val value = css * scale
                require(value >= minimum && value <= View.MEASURED_SIZE_MASK)
                return value.roundToInt()
            }
            return ProjectFrameBounds(
                pixels("x", -View.MEASURED_SIZE_MASK), pixels("y", -View.MEASURED_SIZE_MASK),
                pixels("width", 0), pixels("height", 0),
            )
        }
    }
}

internal class ProjectFrameChannel(val id: String) {
    val origin = "https://fioly-${UUID.randomUUID()}.invalid"
    val url = "$origin/"

    fun accepts(source: String, mainFrame: Boolean) = mainFrame && (source == origin || source == url)

    companion object {
        private const val MAX_BYTES = 5 * 1024 * 1024

        fun message(value: Any?): String? {
            if (value !is String || value.length > MAX_BYTES) return null
            if (value.length > MAX_BYTES / 3 && value.toByteArray().size > MAX_BYTES) return null
            return value
        }

        fun receiveScript(json: String) = "window.fiolyReceive(${JSONObject.quote(json)});void 0"
    }
}

private const val SECURITY_POLICY = """
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none';
    base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
    img-src data: blob:; media-src data: blob:; font-src data:; frame-src 'self'; worker-src 'none'">
<meta http-equiv="x-dns-prefetch-control" content="off">
"""

internal fun projectFramePage(html: String): String {
    val header = Regex("""(?i)^\s*(?:<!doctype\s+html>\s*)?(?:<html\b[^>]*>\s*)?(?:<head\b[^>]*>\s*)?""")
    return header.replaceFirst(html, "$0$SECURITY_POLICY")
}
