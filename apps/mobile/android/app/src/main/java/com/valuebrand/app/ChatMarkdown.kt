package com.valuebrand.app

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.ListBlock
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text as LiteralText
import org.commonmark.parser.Parser

private val parser = Parser.builder().build()
internal data class ChatBlock(val text: AnnotatedString, val code: Boolean)

internal fun chatBlocks(raw: String, codeBackground: Color): List<ChatBlock> {
    val codeStyle = SpanStyle(fontFamily = FontFamily.Monospace, background = codeBackground)
    fun AnnotatedString.Builder.children(parent: Node, depth: Int = 0) {
        if (depth > 64) return
        var index = 0
        val start = (parent as? OrderedList)?.markerStartNumber
        for (node in generateSequence(parent.firstChild) { it.next }) {
            if (parent is ListBlock) {
                if (length > 0) append("\n")
                append(if (start == null) "•  " else (start + index).toString() + ".  ")
            } else if (node is Paragraph && node.previous != null) append("\n")
            when (node) {
                is LiteralText -> append(node.literal)
                is SoftLineBreak, is HardLineBreak -> append("\n")
                is Code -> withStyle(codeStyle) { append(node.literal) }
                is FencedCodeBlock -> withStyle(codeStyle) { append(node.literal.trimEnd('\n')) }
                is IndentedCodeBlock -> withStyle(codeStyle) { append(node.literal.trimEnd('\n')) }
                is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { children(node, depth + 1) }
                is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { children(node, depth + 1) }
                // Only descend into visible link and image labels. Never interpret HTML or destinations.
                else -> children(node, depth + 1)
            }
            index++
        }
    }
    return generateSequence(parser.parse(raw).firstChild) { it.next }.mapNotNull { node ->
        val code = when (node) {
            is FencedCodeBlock -> node.literal
            is IndentedCodeBlock -> node.literal
            else -> null
        }
        val text = buildAnnotatedString {
            when {
                code != null -> append(code.removeSuffix("\n"))
                node is Heading -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, fontSize = 18.sp)) { children(node) }
                else -> children(node)
            }
        }
        if (text.isEmpty()) null else ChatBlock(text, code != null)
    }.toList()
}

@Composable
internal fun ChatMarkdown(raw: String) {
    val ambient = LocalAmbient.current
    val tint = if (ambient.serif) ambient.accent.copy(alpha = 0.08f) else ambient.cloud
    val blocks = remember(raw, tint) { chatBlocks(raw, tint) }
    for ((index, block) in blocks.withIndex()) {
        val spacing = Modifier.padding(top = if (index == 0) 0.dp else 8.dp)
        if (block.code) {
            Box(spacing.fillMaxWidth().background(tint, RoundedCornerShape(14.dp))) {
                Text(block.text, Modifier.horizontalScroll(rememberScrollState()).padding(12.dp), color = ambient.ink,
                    fontFamily = FontFamily.Monospace, fontSize = 14.sp, lineHeight = 21.sp, softWrap = false)
            }
        } else Text(block.text, spacing, color = ambient.ink, fontSize = 16.sp, lineHeight = 26.sp)
    }
}
