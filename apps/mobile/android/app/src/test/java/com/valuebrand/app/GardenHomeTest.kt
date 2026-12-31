package com.valuebrand.app

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class GardenHomeTest {
    private val frames = JSONArray(File(requireNotNull(System.getProperty("fioly.chat.frames"))).readText())
    private val sample = JSONObject(File(requireNotNull(System.getProperty("fioly.chat.garden"))).readText())
    private val source = frames.getJSONObject(2).put("home", sample)
    private val first = ChatFrame.decode(source)
    private val home = requireNotNull(first.home)
    private val actions = mutableListOf<JSONObject>()
    private val pages = ChatPages { actions.add(it) }
    private val page = pages.present(first)

    @Test fun nonHomeRoomsUseTheProjectedLightWithoutEnablingTheGardenScene() {
        for (kind in listOf("topic", "direct", "group")) {
            source.put("roomKind", kind)
            for (mode in listOf(GardenMode.Morning, GardenMode.Golden, GardenMode.Dusk, GardenMode.Night)) {
                val frame = ChatFrame.decode(source.put("light", mode.id).put("dark", mode == GardenMode.Night))
                assertEquals(mode, frame.light)
                assertNull(frame.home)
            }
        }
        for (invalid in listOf("auto", "cycle", "unknown", true)) {
            assertThrows(Exception::class.java) { ChatFrame.decode(source.put("light", invalid)) }
        }
        assertNull(ChatFrame.decode(source.put("garden", false)).light)
    }

    @Test fun leavingKeepsPromptSpaceButRetiresAllActionsBeforeTheNextPaint() {
        val tab = ChatTab(MobileTab.Messages, "消息", false, 0)
        page.update(first.copy(revision = 2, tabs = listOf(tab)))
        assertTrue(page.canPrompt)
        assertTrue(page.canCall)
        page.navigate(tab.destination)
        assertTrue(page.showPrompts)
        assertTrue(page.showCall)
        assertFalse(page.canCall)
        assertFalse(page.canCompose)
        assertFalse(page.canPrompt)
        assertFalse(pages.dismiss("old"))
        assertTrue(pages.dismiss(first.pageId))
        assertNull(pages.current)
        page.prompt(0)
        page.navigate(tab.destination)
        assertEquals("navigate", actions.single().getString("kind"))
        assertThrows(IllegalArgumentException::class.java) { pages.present(first) }
        val next = pages.present(first.copy(pageId = "next"))
        assertFalse(pages.dismiss(first.pageId))
        assertSame(next, pages.current)
        assertTrue(next.canPrompt)
    }

    @Test fun sharedSamplePreservesLocalContentAndKeys() {
        assertEquals("12月31日 · 星期四", home.date)
        assertEquals("早上好，安然", home.greeting)
        assertEquals(GardenMode.Morning, home.phase)
        assertEquals(GardenMode.Auto, home.mode)
        assertEquals("cirrus", home.sky)
        assertEquals(listOf("alpine", "lake"), home.views)
        assertEquals("cosmos", home.left)
        assertEquals("hydrangea", home.right)
        assertEquals("mist", home.weather)
        assertEquals("bonbon", home.pet)
        assertEquals("绒糖", home.petName)
        assertEquals("有 1 项待跟进", home.notice)
        assertEquals("继续主对话", home.resume)
        assertNull(home.hint)
        assertTrue(home.moving)
        assertFalse(home.reduced)
        assertEquals(listOf("周末看展", "京都漫游", "每周新展"), home.prompts.map { it.label })
        source.remove("roomKind")
        assertEquals(home, ChatFrame.decode(source).home)
    }

    @Test fun classicRoomsAndOtherConversationsNeverExposePrivateGardenControls() {
        for (kind in listOf("topic", "direct", "group")) {
            val frame = ChatFrame.decode(source.put("roomKind", kind).put("pageId", kind))
            assertNull(frame.home)
            val other = pages.present(frame)
            other.prompt(0)
            other.garden(GardenAction.Profile)
            other.light(GardenMode.Dusk)
            other.wakeGarden(0)
        }
        page.garden(GardenAction.Style)
        page.wakeGarden(42)
        page.prompt(0)
        assertTrue(actions.isEmpty())
        assertNull(ChatFrame.decode(source.put("roomKind", "main").put("garden", false)).home)
    }

    @Test fun layersAndPetImagesAreClosedSets() {
        for (pet in listOf("bonbon", "dew", "iris", "coral")) {
            sample.put("pet", pet).put("hint", "我在这儿呢。")
            assertEquals(pet, ChatFrame.decode(source).home?.pet)
        }
        for ((key, value) in mapOf("pet" to "../../bonbon", "phase" to "auto", "mode" to "bad", "sky" to "https://host/sky.webp",
            "left" to "assets/test.webp", "right" to "../daisy", "weather" to "clouds", "reduced" to "true",
            "views" to JSONArray("[\"lake\",\"lake\"]"))) {
            val original = sample.get(key)
            sample.put(key, value)
            assertThrows(Exception::class.java) { ChatFrame.decode(source) }
            sample.put(key, original)
        }
        sample.remove("pet")
        sample.remove("petName")
        val off = ChatFrame.decode(source)
        assertNull(off.home?.pet)
        page.update(off.copy(revision = 2))
        page.garden(GardenAction.Pet)
        assertTrue(actions.isEmpty())
    }

    @Test fun pathsRejectAnythingOutsideBundledWebpNamesAndBitmapsAreSubsampled() {
        val manifest = JSONObject()
        assertNull(gardenPath(manifest, "left"))
        for (invalid in listOf("", "file:///assets/x.webp", "https://host/x.webp", "/assets/x.webp", "assets/.webp",
            "assets/../x.webp", "assets/dir/x.webp", "assets/dir\\x.webp", "assets/x.webp?token", "assets/x.jpg",
            "assets/x.webp\u0000", "assets/x.webp\n", "assets/%2e%2e%2fx.webp", 12)) {
            assertNull(gardenPath(manifest.put("left", invalid), "left"))
        }
        assertEquals("public/assets/bonbon-laugh-A_B-3.webp",
            gardenPath(manifest.put("left", "assets/bonbon-laugh-A_B-3.webp"), "left"))
        assertEquals(1, gardenSample(386, 386, 410_000))
        assertEquals(2, gardenSample(1024, 1536, 410_000))
        assertEquals(2, gardenSample(1672, 941, 600_000))
        assertEquals(8, gardenSample(4800, 3600, 600_000))
    }

    @Test fun samePageHidesHistoryUntilContinueAndRestoresLatestChecklistAndDraft() {
        val list = requireNotNull(page.checklist("pack"))
        page.read(2)
        page.reply("ask")
        list.check("pass", true)
        assertTrue(actions.isEmpty())
        val local = TextFieldValue("京都", TextRange(2), TextRange(0, 2))
        page.edit(local)
        page.garden(GardenAction.Continue)
        assertEquals(listOf("edit", "garden"), actions.map { it.getString("kind") })
        assertEquals("京都", actions.first().getString("text"))
        assertEquals("continue", actions.last().getString("op"))
        assertFalse(page.closing)
        val chat = ChatFrame.decode(frames.getJSONObject(3))
        page.update(chat.copy(ack = 2, draft = first.draft.copy(text = "京都")))
        assertSame(page, pages.current)
        assertNull(page.frame.home)
        assertEquals("京都", page.editor.text)
        assertSame(list, page.checklist("pack"))
        assertTrue((list.state as ChatChecklist.Ready).items.first().checked)
        page.read(2)
        page.garden(GardenAction.NewTopic)
        page.light(GardenMode.Golden)
        page.prompt(0)
        assertEquals("read", actions.last().getString("kind"))
        page.update(first.copy(base = 2, revision = 3, ack = 3, rows = emptyList(), earlier = true, draft = page.frame.draft))
        page.earlier()
        page.read(3)
        assertEquals(3, actions.size)
        assertNotNull(page.frame.home)
        assertEquals("京都", page.editor.text)
    }

    @Test fun promptOnlySendsAnIndexAndWaitsForTheOwnerToFillAnEditableDraft() {
        page.prompt(-1)
        page.prompt(home.prompts.size)
        page.prompt(1)
        page.prompt(1)
        assertFalse(page.canCall)
        assertFalse(page.canDictate)
        page.send()
        val prompt = actions.single()
        assertEquals("garden", prompt.getString("kind"))
        assertEquals("prompt", prompt.getString("op"))
        assertEquals(1, prompt.getInt("index"))
        assertFalse(prompt.has("text"))
        assertEquals("", page.editor.text)
        val draft = first.draft.copy(text = home.prompts[1].text)
        page.update(first.copy(revision = 2, ack = 1, draft = draft))
        assertEquals(draft.text, page.editor.text)
        page.prompt(0)
        page.edit(TextFieldValue("京都四天"))
        page.send()
        page.send()
        assertEquals(listOf("garden", "edit", "send"), actions.map { it.getString("kind") })
        assertEquals("京都四天", actions.last().getString("text"))
    }

    @Test fun losingFocusIdleAndBothMotionPreferencesStopTheClock() {
        assertTrue(home.canAnimate(active = true, scale = 1f))
        assertFalse(home.canAnimate(active = false, scale = 1f))
        assertFalse(home.canAnimate(active = true, scale = 0f))
        assertFalse(home.copy(reduced = true).canAnimate(active = true, scale = 1f))
        assertFalse(home.copy(moving = false).canAnimate(active = true, scale = 1f))
    }

    @Test fun wakeIsThrottledWhileMovingAndFirstTapAfterIdleStillWorks() {
        page.wakeGarden(0)
        page.wakeGarden(100)
        page.wakeGarden(3000)
        page.update(first.copy(revision = 2, ack = 2, home = home.copy(moving = false)))
        page.wakeGarden(3100)
        page.wakeGarden(3101)
        page.garden(GardenAction.Pet)
        assertEquals(listOf("wake", "wake", "wake", "pet"), actions.map { it.getString("op") })
        val reduced = home.copy(reduced = true, moving = false)
        page.update(first.copy(revision = 3, ack = 4, home = reduced))
        page.wakeGarden(10000)
        assertFalse(GardenMode.Cycle in reduced.modes)
        page.light(GardenMode.Cycle)
        page.light(GardenMode.Night)
        assertEquals(5, actions.size)
        assertEquals("night", actions.last().getString("mode"))
    }

    @Test fun everyGardenCommandUsesTheSameSerialAndUnclaimedActionsKeepTheEditorUsable() {
        for (command in GardenAction.entries) page.garden(command)
        for (mode in GardenMode.entries) page.light(mode)
        assertEquals(listOf("continue", "style", "profile", "follow", "topics", "newTopic", "pet"),
            actions.filterNot { it.getString("op") == "light" }.map { it.getString("op") })
        assertEquals(listOf("auto", "morning", "golden", "dusk", "night", "cycle"),
            actions.filter { it.getString("op") == "light" }.map { it.getString("mode") })
        assertTrue(actions.all { it.getString("kind") == "garden" && it.getString("pageId") == first.pageId })
        page.edit(TextFieldValue("回到完整页", TextRange(5), TextRange(3, 5)))
        page.close(full = true)
        page.wakeGarden(9999)
        page.garden(GardenAction.Profile)
        assertEquals(listOf("edit", "full"), actions.takeLast(2).map { it.getString("kind") })
        assertEquals((1..actions.size).toList(), actions.map { it.getInt("serial") })
    }
}
