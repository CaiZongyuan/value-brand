package com.valuebrand.app

import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class FiolyProjectFrameTest {
    private val rect = JSONObject().put("x", -1.25).put("y", 16.5).put("width", 132.75).put("height", 80)

    @Test fun mapsViewportCoordinatesIncludingPartialScrollAndFractionalDensity() {
        val bounds = ProjectFrameBounds.from(rect, 2.625f)
        assertTrue(bounds.visible)
        assertEquals(ProjectFrameBounds(-3, 43, 348, 210), bounds)
    }

    @Test fun eitherZeroDimensionHidesThePreview() {
        assertFalse(ProjectFrameBounds.from(rect.put("width", 0), 3f).visible)
        assertFalse(ProjectFrameBounds.from(rect.put("width", 180).put("height", 0), 3f).visible)
    }

    @Test fun rejectsCoercionsNegativeSizesAndOverflow() {
        for (invalid in listOf("100", false, -0.001, Double.MAX_VALUE, JSONObject.NULL)) {
            assertThrows(RuntimeException::class.java) { ProjectFrameBounds.from(rect.put("height", invalid), 2f) }
        }
        assertThrows(RuntimeException::class.java) { ProjectFrameBounds.from(JSONObject(), 1f) }
    }

    @Test fun onlyTheCurrentMainOriginCanPostEvenWhenAnIdIsReused() {
        val first = ProjectFrameChannel("same")
        val next = ProjectFrameChannel("same")
        assertNotEquals(first.origin, next.origin)
        assertTrue(next.accepts(next.origin, true))
        assertTrue(next.accepts(next.url, true))
        assertFalse(next.accepts(next.origin, false))
        for (other in listOf(first.origin, "null", "https://localhost", next.origin + ".example", next.url + "other")) {
            assertFalse(next.accepts(other, true))
        }
    }

    @Test fun acceptsOnlyStringsAndBoundsUtf8BytesInBothDirections() {
        val max = 5 * 1024 * 1024
        val text = "🌱".repeat(max / 4)
        assertSame(text, ProjectFrameChannel.message(text))
        assertNull(ProjectFrameChannel.message(text + "x"))
        assertNull(ProjectFrameChannel.message("a".repeat(max + 1)))
        assertNull(ProjectFrameChannel.message(JSONObject()))
        assertNull(ProjectFrameChannel.message(byteArrayOf(1, 2)))
        assertNull(ProjectFrameChannel.message(null))
    }

    @Test fun passesEvenHostileInputAsExactlyOneStringArgument() {
        val payload = "\");window.location='file:///';//\n\\\u0000\u2028</script>"
        val script = ProjectFrameChannel.receiveScript(payload)
        assertTrue(script.startsWith("window.fiolyReceive("))
        val arguments = JSONTokener(script.substringAfter('('))
        assertEquals(payload, arguments.nextValue())
        assertEquals(");void 0", arguments.next(8))
        assertFalse(arguments.more())
    }

    @Test fun blocksNetworkBeforeAnyInlineScriptWithExplicitOrImplicitHead() {
        val script = "<script>window.fiolyReceive = () => {}</script>"
        val header = "<!doctype html><html lang='zh'><head>"
        for (prefix in listOf(header, "")) {
            val page = projectFramePage(prefix + script)
            assertTrue(page.startsWith(prefix))
            assertTrue(page.endsWith(script))
            assertTrue(page.substringBefore(script).contains("default-src 'none'; connect-src 'none'"))
        }
    }
}
