package com.valuebrand.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.json.JSONObject

internal data class NavigationFrame(
    val pageId: String,
    val revision: Long,
    val tabs: List<ChatTab>,
    val locale: String,
    val garden: Boolean,
    val dark: Boolean,
    val light: GardenMode? = null,
) {
    companion object {
        fun decode(data: JSONObject): NavigationFrame = with(data) {
            val tabs = getJSONArray("tabs").decodeTabs()
            require(tabs.isNotEmpty() && tabs.count { it.selected } <= 1)
            val garden = get("garden") as Boolean
            NavigationFrame(
                requiredString("pageId"), number("revision").also { require(it > 0) }, tabs,
                requiredString("locale").also { require(it == "zh-CN" || it == "en") },
                garden, get("dark") as Boolean, if (garden) gardenLight() else null,
            )
        }
    }
}

internal class NavigationPages {
    private val retired = mutableSetOf<String>()
    private var owner: String? = null
    private var lastTab: MobileTab? = null
    private var lastTap = 0L
    var current by mutableStateOf<NavigationFrame?>(null)
        private set
    var height: Double? = null
        private set

    fun show(frame: NavigationFrame, generation: String): Boolean {
        if (frame.pageId in retired) return false
        val previous = current
        if (previous != null && previous.pageId == frame.pageId) {
            if (generation != owner || frame.revision < previous.revision) return false
            if (frame.revision == previous.revision) return frame == previous
        } else if (previous != null) dismiss(previous.pageId)
        owner = generation
        current = frame
        return true
    }

    fun dismiss(pageId: String): Boolean {
        retired.add(pageId)
        if (current?.pageId != pageId) return false
        current = null
        owner = null
        lastTab = null
        height = null
        return true
    }

    fun accepts(frame: NavigationFrame, generation: String?) = current === frame && generation == owner

    fun measured(frame: NavigationFrame, generation: String?, pixels: Int, density: Float): Double? {
        if (!accepts(frame, generation) || pixels <= 0 || density <= 0f) return null
        val logical = pixels.toDouble() / density
        if (logical !in 44.0..180.0) return null
        height = logical
        return logical
    }

    fun select(frame: NavigationFrame, generation: String?, tab: MobileTab, now: Long): JSONObject? {
        if (!accepts(frame, generation) || height == null || frame.tabs.none { it.destination == tab }) return null
        // A selected tab can return to its section root without changing the projected revision.
        if (tab == lastTab && now - lastTap < 400L) return null
        lastTab = tab
        lastTap = now
        return JSONObject().put("pageId", frame.pageId).put("revision", frame.revision).put("tab", tab.id)
    }
}
