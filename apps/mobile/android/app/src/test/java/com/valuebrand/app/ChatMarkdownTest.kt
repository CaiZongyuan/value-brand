package com.valuebrand.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatMarkdownTest {
    @Test fun formatsEmphasisAndLeavesInlineCodeLiteral() {
        val raw = "这是 **重要** *提醒* 和 `**原样**`"
        val text = chatBlocks(raw, Color.Gray).single().text
        assertEquals("这是 重要 提醒 和 **原样**", text.text)
        assertTrue(text.spanStyles.any { it.item.fontWeight == FontWeight.Bold })
        assertTrue(text.spanStyles.any { it.item.fontStyle == FontStyle.Italic })
        assertTrue(text.spanStyles.any { it.item.fontFamily == FontFamily.Monospace })
    }

    @Test fun hidesLinkTargetsAndDoesNotCreateActionsFromMarkup() {
        val raw = "[打开](javascript:alert(1)) ![相片](https://example.test/img) <b>普通</b> &amp; <https://example.test>"
        val text = chatBlocks(raw, Color.Gray).single().text
        assertEquals("打开 相片 普通 & https://example.test", text.text)
        assertTrue(text.getLinkAnnotations(0, text.length).isEmpty())
    }

    @Test fun codePreservesWhitespaceAndPartialStreamingFences() {
        val blocks = chatBlocks("## 示例\n\n3. One\n4. Two\n\n~~~kotlin\n  **raw**\nnext", Color.Gray)
        assertEquals(listOf("示例", "3.  One\n4.  Two", "  **raw**\nnext"), blocks.map { it.text.text })
        assertTrue(blocks.last().code)
        assertFalse(blocks.first().code)
    }
}
