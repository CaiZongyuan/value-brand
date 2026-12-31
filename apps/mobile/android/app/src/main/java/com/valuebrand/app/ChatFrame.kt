package com.valuebrand.app

import org.json.JSONArray
import org.json.JSONObject

internal data class ChatDraft(val text: String, val pending: Boolean, val retry: Boolean, val replyTo: String?)
internal data class ChatStep(val name: String, val status: String)
internal data class ChatAttachment(val id: String, val name: String, val mime: String, val size: Long)

internal enum class MobileTab(val id: String) {
    Chat("chat"), Messages("messages"), Apps("apps"), Services("services"), Me("me"),
}

internal enum class ComposerTool(val id: String) {
    Add("add"), Voice("voice"), Call("call"), Destination("destination"),
}

internal data class ChatTab(val destination: MobileTab, val label: String, val selected: Boolean, val unread: Long)

internal fun JSONArray.decodeTabs(): List<ChatTab> {
    require(length() <= MobileTab.entries.size)
    val tabs = objects { tab ->
        val id = tab.string("id")
        ChatTab(
            MobileTab.entries.first { it.id == id }, tab.requiredString("label"),
            tab.get("selected") as Boolean, if (tab.has("unread")) tab.number("unread") else 0,
        )
    }
    require(tabs.distinctBy { it.destination }.size == tabs.size)
    return tabs
}

internal data class ChatVoice(
    val id: String,
    val mode: String,
    val phase: String,
    val status: String,
    val preview: String,
    val sent: String?,
    val reply: String?,
    val playing: Boolean,
    val speaking: Boolean,
    val pet: String?,
    val reduced: Boolean,
    val level: Float,
) {
    val live get() = mode == "live"
    val muted get() = phase == "muted"
}

internal enum class GardenMode(val id: String) {
    Auto("auto"), Morning("morning"), Golden("golden"), Dusk("dusk"), Night("night"), Cycle("cycle"),
}

private fun JSONObject.gardenPhase(key: String): GardenMode {
    val value = string(key)
    return GardenMode.entries.first { it.id == value && it != GardenMode.Auto && it != GardenMode.Cycle }
}

internal fun JSONObject.gardenLight(): GardenMode? = if (has("light")) gardenPhase("light") else null

internal data class GardenPrompt(val label: String, val text: String)

internal data class GardenHome(
    val date: String,
    val greeting: String,
    val phase: GardenMode,
    val mode: GardenMode,
    val sky: String,
    val views: List<String>,
    val left: String,
    val right: String,
    val weather: String,
    val pet: String?,
    val petName: String?,
    val hint: String?,
    val notice: String?,
    val resume: String?,
    val moving: Boolean,
    val reduced: Boolean,
    val prompts: List<GardenPrompt>,
) {
    val modes get() = GardenMode.entries.filterNot { reduced && it == GardenMode.Cycle }
}

internal const val CHECKLIST_ITEM_LENGTH = 240
internal const val CHECKLIST_CAPACITY = 100

internal data class ChecklistItem(val id: String, val text: String, val checked: Boolean)

internal sealed interface ChatChecklist {
    data object Loading : ChatChecklist
    data object Available : ChatChecklist
    data class Ready(
        val revision: Long,
        val title: String,
        val items: List<ChecklistItem>,
        val draft: String,
        val saved: Boolean,
        val pending: Boolean,
        val error: String?,
    ) : ChatChecklist {
        val full get() = items.size >= CHECKLIST_CAPACITY
    }
}

internal data class ChatRow(
    val id: String,
    val seq: Long,
    val version: Long,
    val mine: Boolean,
    val name: String,
    val text: String,
    val status: String,
    val replyTo: String?,
    val attachments: List<ChatAttachment>,
    val toolSteps: List<ChatStep>,
    val canStop: Boolean,
    val canRegenerate: Boolean,
    val checklist: ChatChecklist? = null,
    val narration: String? = null,
) {
    val stopAllowed get() = canStop && !mine && status == "streaming"
    val regenerateAllowed get() = canRegenerate && !mine && status != "streaming"
}

internal data class ChatFrame(
    val pageId: String,
    val revision: Long,
    val base: Long?,
    val rows: List<ChatRow>,
    val removed: Set<String>,
    val title: String,
    val roomKind: String,
    val tabs: List<ChatTab>,
    val locale: String,
    val dark: Boolean,
    val garden: Boolean,
    val connection: String,
    val target: String,
    val earlier: Boolean,
    val draft: ChatDraft,
    val ack: Long,
    val error: String?,
    val home: GardenHome? = null,
    val voice: ChatVoice? = null,
    val automatic: Boolean? = null,
    val light: GardenMode? = null,
) {
    val personal get() = roomKind == "main" || roomKind == "topic"

    companion object {
        fun decode(json: JSONObject): ChatFrame = with(json) {
            require(number("protocol") == 1L)
            val draft = getJSONObject("draft")
            val removed = getJSONArray("removed")
            val roomKind = optionalString("roomKind") ?: "main"
            require(roomKind in listOf("main", "topic", "direct", "group"))
            val personal = roomKind == "main" || roomKind == "topic"
            val garden = get("garden") as Boolean
            ChatFrame(
                pageId = string("pageId").also { require(it.isNotBlank()) },
                revision = number("revision"),
                base = if (has("base")) number("base") else null,
                rows = getJSONArray("rows").objects { decodeRow(it, personal) },
                removed = (0 until removed.length()).mapTo(mutableSetOf()) { removed.get(it) as String },
                title = string("title"),
                roomKind = roomKind,
                tabs = optionalArray("tabs")?.decodeTabs().orEmpty(),
                locale = string("locale").also { require(it == "zh-CN" || it == "en") },
                dark = get("dark") as Boolean,
                garden = garden,
                light = if (garden) gardenLight() else null,
                connection = string("connection"),
                target = string("target"),
                earlier = get("earlier") as Boolean,
                draft = ChatDraft(draft.string("text"), draft.get("pending") as Boolean,
                    draft.get("retry") as Boolean, draft.optionalString("replyTo")),
                ack = number("ack"),
                error = optionalString("error"),
                home = if (garden && roomKind == "main" && has("home")) decodeGarden(getJSONObject("home")) else null,
                voice = if (personal && has("voice")) decodeVoice(getJSONObject("voice")) else null,
                automatic = if (personal && has("automatic")) get("automatic") as Boolean else null,
            )
        }
    }
}

private fun JSONObject.pet() = optionalString("pet")?.also { require(it in listOf("bonbon", "dew", "iris", "coral")) }

private fun decodeVoice(json: JSONObject): ChatVoice = with(json) {
    ChatVoice(
        id = requiredString("id"),
        mode = string("mode").also { require(it == "dictate" || it == "live") },
        phase = string("phase").also { require(it in listOf("preparing", "listening", "finishing", "ended", "muted")) },
        status = string("status"), preview = string("preview"),
        sent = optionalString("sent"), reply = optionalString("reply"),
        playing = get("playing") as Boolean, speaking = get("speaking") as Boolean,
        pet = pet(), reduced = get("reduced") as Boolean,
        level = (get("level") as Number).toFloat().also { require(it.isFinite()) }.coerceIn(0f, 1f),
    )
}

private fun decodeGarden(json: JSONObject): GardenHome = with(json) {
    fun mode(key: String): GardenMode {
        val value = string(key)
        return GardenMode.entries.first { it.id == value }
    }
    fun flower(key: String) = string(key).also {
        require(it in listOf("cosmos", "flax", "chamomile", "tulips", "pink", "hydrangea", "none"))
    }
    val layers = getJSONArray("views")
    val views = listOf("alpine", "forest", "lake")
    require(layers.length() <= views.size)
    val selected = List(layers.length()) { layers.get(it) as String }
    val ordered = views.filter { it in selected }
    require(ordered.size == selected.size)
    GardenHome(
        date = requiredString("date"), greeting = requiredString("greeting"),
        phase = gardenPhase("phase"),
        mode = mode("mode"),
        sky = string("sky").also { require(it in listOf("clear", "clouds", "cirrus", "stars")) },
        views = ordered, left = flower("left"), right = flower("right"),
        weather = string("weather").also { require(it in listOf("fair", "mist", "rain", "snow")) },
        pet = pet(),
        petName = optionalString("petName"), hint = optionalString("hint"),
        notice = optionalString("notice"), resume = optionalString("resume"),
        moving = get("moving") as Boolean, reduced = get("reduced") as Boolean,
        prompts = getJSONArray("prompts").objects { GardenPrompt(it.requiredString("label"), it.requiredString("text")) },
    )
}

private fun decodeRow(json: JSONObject, personal: Boolean): ChatRow = with(json) {
    val mine = get("mine") as Boolean
    val status = string("status").also { require(it in listOf("sent", "streaming", "stopped", "failed")) }
    ChatRow(
        id = string("id").also { require(it.isNotBlank()) },
        seq = number("seq"),
        version = number("version"),
        mine = mine,
        name = string("name"),
        text = string("text"),
        status = status,
        replyTo = optionalString("replyTo"),
        attachments = optionalArray("attachments").objects {
            ChatAttachment(it.string("id"), it.string("name"), it.string("mime"), it.number("size"))
        },
        toolSteps = optionalArray("toolSteps").objects {
            val status = it.string("status")
            require(status in listOf("running", "done", "failed"))
            ChatStep(it.string("name"), status)
        },
        canStop = get("canStop") as Boolean,
        canRegenerate = get("canRegenerate") as Boolean,
        narration = if (personal && !mine && status == "sent") {
            optionalString("narration")?.also { require(it in listOf("idle", "playing", "paused")) }
        } else null,
        checklist = if (personal && !mine && status == "sent" && has("checklist")) {
            decodeChecklist(getJSONObject("checklist"))
        } else null,
    )
}

private fun decodeChecklist(json: JSONObject): ChatChecklist = with(json) {
    when (string("state")) {
        "loading" -> ChatChecklist.Loading
        "available" -> ChatChecklist.Available
        "ready" -> {
            val entries = getJSONArray("items")
            require(entries.length() <= CHECKLIST_CAPACITY)
            val items = entries.objects {
                ChecklistItem(it.requiredString("id"), it.requiredString("text"), it.get("checked") as Boolean)
            }
            require(items.all { it.text.length <= CHECKLIST_ITEM_LENGTH } && items.distinctBy { it.id }.size == items.size)
            ChatChecklist.Ready(
                revision = number("revision").also { require(it > 0) },
                title = requiredString("title"),
                items = items,
                draft = string("draft").also { require(it.length <= CHECKLIST_ITEM_LENGTH) },
                saved = get("saved") as Boolean,
                pending = get("pending") as Boolean,
                error = optionalString("error").also { require(it == null || it == "save" || it == "conflict") },
            )
        }
        else -> throw IllegalArgumentException("Unsupported checklist state")
    }
}

private fun JSONObject.string(key: String) = get(key) as String
private fun JSONObject.optionalString(key: String) = if (has(key)) string(key) else null
private fun JSONObject.optionalArray(key: String) = if (has(key)) getJSONArray(key) else null
private fun <T> JSONArray?.objects(decode: (JSONObject) -> T): List<T> =
    if (this == null) emptyList() else List(length()) { decode(getJSONObject(it)) }
