package com.valuebrand.app

import androidx.compose.ui.graphics.luminance
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NavigationPageTest {
    private val sample = JSONObject("""{
        "pageId":"directory", "revision":1, "locale":"zh-CN", "dark":false, "garden":true,
        "tabs":[{"id":"chat","label":"助手","selected":false},
                {"id":"messages","label":"消息","selected":true,"unread":3}]
    }""")
    private val first = NavigationFrame.decode(sample)
    private val pages = NavigationPages()
    private val login = "first-login"

    @Test fun revisingTheMeasuredBarKeepsItsHeightAndOnlyAcceptsTheNewSelection() {
        assertTrue(pages.show(first, login))
        assertEquals(80.5, pages.measured(first, login, 161, 2f))
        val next = first.copy(revision = 2, light = GardenMode.Dusk, tabs = first.tabs.map { it.copy(selected = !it.selected) })
        assertTrue(pages.show(next, login))
        assertEquals(80.5, pages.height)
        assertNull(pages.measured(first, login, 100, 2f))
        assertNull(pages.select(first, login, MobileTab.Chat, 1))
        assertEquals(2L, pages.select(next, login, MobileTab.Messages, 2)?.getLong("revision"))
        assertTrue(pages.show(next.copy(pageId = "other"), login))
        assertNull(pages.height)
    }

    @Test fun staticLightSelectsReadablePaperAndInkAndClassicIgnoresGardenLight() {
        val modes = listOf(GardenMode.Morning, GardenMode.Golden, GardenMode.Dusk, GardenMode.Night)
        val palettes = modes.map { mode ->
            val frame = NavigationFrame.decode(sample.put("light", mode.id).put("dark", mode == GardenMode.Night))
            assertEquals(mode, frame.light)
            chatPalette(frame.garden, frame.dark, frame.light)
        }
        assertEquals(4, palettes.map { it.ambient.a1 }.distinct().size)
        assertEquals(4, palettes.map { it.ambient.paper }.distinct().size)
        assertEquals(4, palettes.map { it.ambient.shadow }.distinct().size)
        // Fioly Air keeps day text, primary and selection constant across morning, golden hour and dusk.
        val day = palettes.take(3)
        assertEquals(1, day.map { it.colors.onSurface }.distinct().size)
        assertEquals(1, day.map { it.colors.primary }.distinct().size)
        assertEquals(1, day.map { it.colors.primaryContainer }.distinct().size)
        assertFalse(day.any { it.ambient.night })
        val night = palettes.last().ambient
        assertTrue(night.night)
        assertEquals(Air.moon, night.ink)
        assertTrue(night.petal.alpha in 0.09f..0.17f && night.petalStrong.alpha in 0.09f..0.17f)
        for (palette in palettes + listOf(chatPalette(false, false, null), chatPalette(false, true, null))) {
            val colors = palette.colors
            for ((text, paper) in listOf(colors.onPrimaryContainer to colors.primaryContainer,
                colors.onSurface to colors.background, colors.onSurfaceVariant to colors.surface)) {
                val a = text.luminance() + 0.05f
                val b = paper.luminance() + 0.05f
                assertTrue(maxOf(a, b) / minOf(a, b) >= 4.5f)
            }
        }
        assertSame(palettes.first(), chatPalette(true, false, null))
        assertSame(palettes.last(), chatPalette(true, true, null))
        assertNull(NavigationFrame.decode(sample.put("garden", false)).light)
        assertSame(chatPalette(false, true, null), chatPalette(false, true, GardenMode.Dusk))
    }

    @Test fun mobileNavigationUsesChatTabsAndMeasuresOnlyTheContentBar() {
        assertEquals(listOf(ChatTab(MobileTab.Chat, "助手", false, 0),
            ChatTab(MobileTab.Messages, "消息", true, 3)), first.tabs)
        assertTrue(first.garden)
        assertFalse(first.dark)
        assertTrue(pages.show(first, login))
        assertNull(pages.select(first, login, MobileTab.Chat, 10))
        assertNull(pages.measured(first, login, 0, 2f))
        assertNull(pages.measured(first, login, 160, 0f))
        assertNull(pages.measured(first, login, 362, 2f))
        assertEquals(80.5, pages.measured(first, login, 161, 2f))
        assertNull(pages.select(first, login, MobileTab.Services, 20))
        val event = requireNotNull(pages.select(first, login, MobileTab.Chat, 30))
        assertEquals(3, event.length())
        assertEquals(first.pageId, event.getString("pageId"))
        assertEquals(first.revision, event.getLong("revision"))
        assertEquals("chat", event.getString("tab"))
    }

    @Test fun invalidFramesLeaveTheWebControlsAvailable() {
        for ((key, value) in mapOf("pageId" to "", "revision" to 0, "locale" to "unknown", "garden" to 1,
            "dark" to "true", "light" to "cycle", "tabs" to JSONArray())) {
            assertThrows(Exception::class.java) { NavigationFrame.decode(JSONObject(sample.toString()).put(key, value)) }
        }
        for ((key, value) in listOf("id" to "unknown", "id" to "messages", "label" to " ", "selected" to true,
            "selected" to "false", "unread" to -1, "unread" to 1.5)) {
            val data = JSONObject(sample.toString())
            data.getJSONArray("tabs").getJSONObject(0).put(key, value)
            assertThrows(Exception::class.java) { NavigationFrame.decode(data) }
        }
    }

    @Test fun latestRevisionOwnsLayoutAndOnlyCurrentDestinationsCanEmit() {
        assertTrue(pages.show(first, login))
        val later = first.copy(revision = 3, tabs = listOf(ChatTab(MobileTab.Me, "Profile", true, 0)),
            dark = true, garden = false, locale = "en")
        assertTrue(pages.show(later, login))
        assertFalse(pages.show(first.copy(revision = 2), login))
        assertFalse(pages.show(later.copy(tabs = first.tabs), login))
        assertNull(pages.measured(first, login, 180, 2f))
        assertNull(pages.height)
        assertEquals(76.0, pages.measured(later, login, 228, 3f))
        assertTrue(pages.show(later.copy(), login))
        assertSame(later, pages.current)
        assertEquals(76.0, pages.height)
        assertNull(pages.select(first, login, MobileTab.Chat, 1))
        assertNull(pages.select(later, login, MobileTab.Chat, 1))
        assertEquals(3L, pages.select(later, login, MobileTab.Me, 2)?.getLong("revision"))
    }

    @Test fun dismissBeforeShowAndLateDismissCannotResurrectOrReplaceTheCurrentBar() {
        assertFalse(pages.dismiss("closed"))
        assertFalse(pages.show(first.copy(pageId = "closed"), login))
        assertTrue(pages.show(first, login))
        val next = first.copy(pageId = "apps")
        assertTrue(pages.show(next, login))
        assertFalse(pages.dismiss(first.pageId))
        assertFalse(pages.show(first.copy(revision = 9), login))
        assertNull(pages.measured(first, login, 180, 2f))
        assertSame(next, pages.current)
        assertTrue(pages.dismiss(next.pageId))
        assertFalse(pages.dismiss(next.pageId))
        assertNull(pages.measured(next, login, 180, 2f))
        assertFalse(pages.show(next, login))
        assertNull(pages.current)
    }

    @Test fun changedOrClearedLoginRejectsInFlightLayoutAndOldGestures() {
        pages.show(first, login)
        assertNull(pages.measured(first, null, 180, 2f))
        assertNull(pages.measured(first, "new-login", 180, 2f))
        assertFalse(pages.show(first.copy(revision = 2), "new-login"))
        pages.measured(first, login, 180, 2f)
        assertNull(pages.select(first, null, MobileTab.Chat, 1))
        assertNull(pages.select(first, "new-login", MobileTab.Chat, 1))
        val next = first.copy(pageId = "other-user")
        pages.show(next, "new-login")
        pages.measured(next, "new-login", 180, 2f)
        assertNull(pages.select(first, login, MobileTab.Chat, 2))
        assertEquals("chat", pages.select(next, "new-login", MobileTab.Chat, 3)?.getString("tab"))
    }

    @Test fun repeatedTapsAreFilteredButReturningToAnAlreadySelectedSectionStillWorks() {
        val apps = first.copy(tabs = listOf(ChatTab(MobileTab.Apps, "应用", true, 0)) + first.tabs.take(1))
        pages.show(apps, login)
        pages.measured(apps, login, 180, 2f)
        assertEquals("apps", pages.select(apps, login, MobileTab.Apps, 1)?.getString("tab"))
        assertNull(pages.select(apps, login, MobileTab.Apps, 2))
        val refreshed = apps.copy(revision = 2)
        pages.show(refreshed, login)
        pages.measured(refreshed, login, 180, 2f)
        assertNull(pages.select(refreshed, login, MobileTab.Apps, 150))
        assertEquals("apps", pages.select(refreshed, login, MobileTab.Apps, 700)?.getString("tab"))
        assertEquals("chat", pages.select(refreshed, login, MobileTab.Chat, 710)?.getString("tab"))
    }
}
