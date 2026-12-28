package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.layout.AlignmentLine
import androidx.compose.ui.layout.FirstBaseline
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.ImageAuth
import cc.romeos.mobile.chat.ChatLinks
import cc.romeos.mobile.chat.ElementPick
import cc.romeos.mobile.chat.PictureSet
import cc.romeos.mobile.chat.Diagrams
import cc.romeos.mobile.chat.Pictures
import com.mikepenz.markdown.compose.LocalMarkdownComponents
import com.mikepenz.markdown.compose.LocalMarkdownTypography
import com.mikepenz.markdown.compose.MarkdownElement
import com.mikepenz.markdown.compose.components.CurrentComponentsBridge
import com.mikepenz.markdown.compose.components.MarkdownComponentModel
import com.mikepenz.markdown.compose.components.MarkdownComponents
import com.mikepenz.markdown.compose.components.markdownComponents
import com.mikepenz.markdown.compose.elements.MarkdownCodeBlock
import com.mikepenz.markdown.compose.elements.MarkdownCodeFence
import com.mikepenz.markdown.compose.elements.MarkdownHeader
import com.mikepenz.markdown.compose.elements.MarkdownListItems
import com.mikepenz.markdown.compose.elements.MarkdownTableBasicText
import com.mikepenz.markdown.compose.elements.listDepth
import com.mikepenz.markdown.m3.markdownColor
import com.mikepenz.markdown.m3.markdownTypography
import com.mikepenz.markdown.model.MarkdownColors
import com.mikepenz.markdown.model.MarkdownDimens
import com.mikepenz.markdown.model.MarkdownPadding
import com.mikepenz.markdown.model.MarkdownTypography
import com.mikepenz.markdown.model.State
import com.mikepenz.markdown.utils.resolveImageAlt
import com.mikepenz.markdown.utils.resolveImageLink
import com.mikepenz.markdown.model.markdownDimens
import com.mikepenz.markdown.model.markdownPadding
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.MarkdownTokenTypes
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.flavours.gfm.GFMElementTypes
import org.intellij.markdown.flavours.gfm.GFMTokenTypes
import kotlin.math.roundToInt

/*
 * A chat message's Markdown, laid out as the iOS app draws it (ios/Rome/Markdown/Markdown.swift
 * `MarkdownText`, the design's chat type): one body size for text, lists, quotes and table cells,
 * headings only a step or two larger, 10 dp between blocks, code in a quiet rounded panel.
 */

/** The body size of a message, as iOS's 16 pt. */
private val BodySize = 16.sp

/** The space between two blocks: paragraphs, a heading and its text, a list, a table. */
internal val BlockSpacing = 10.dp

/** A line of message text: iOS's 16 pt with 5 pt between lines, which runs 24 pt a line in Latin and Chinese alike. */
val ChatTextStyle = TextStyle(
    fontSize = BodySize,
    lineHeight = 24.sp,
    letterSpacing = 0.sp,
    lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.Both),
)

/** Headings: semibold, `#` 4 sp over the body, `##` 2 sp over, the rest at body size, with 3 sp between lines. */
private fun heading(size: TextUnit) = TextStyle(
    fontSize = size,
    fontWeight = FontWeight.SemiBold,
    lineHeight = (size.value * 1.2f + 3f).sp,
    letterSpacing = 0.sp,
    lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.Both),
)

/** The message's type, in `color` (a quote's text is the secondary color). */
@Composable
fun chatMarkdownTypography(color: Color = Color.Unspecified): MarkdownTypography {
    val text = ChatTextStyle.copy(color = color)
    val h1 = heading(20.sp).copy(color = color)
    val h2 = heading(18.sp).copy(color = color)
    val h3 = heading(BodySize).copy(color = color)
    return markdownTypography(
        h1 = h1,
        h2 = h2,
        h3 = h3,
        h4 = h3,
        h5 = h3,
        h6 = h3,
        text = text,
        code = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 20.sp, letterSpacing = 0.sp),
        inlineCode = text.copy(fontFamily = FontFamily.Monospace, fontSize = TextUnit.Unspecified),
        quote = text,
        paragraph = text,
        ordered = text,
        bullet = text,
        list = text,
        textLink = TextLinkStyles(SpanStyle(color = MaterialTheme.colorScheme.tertiary)),
        table = text.copy(fontSize = 15.sp, lineHeight = 21.sp),
    )
}

/** Text in the theme's text color; inline code on the quiet fill code blocks take. */
@Composable
fun chatMarkdownColors(): MarkdownColors {
    val fill = surfaceColors().fill
    return markdownColor(
        text = MaterialTheme.colorScheme.onSurface,
        codeBackground = fill,
        inlineCodeBackground = fill,
        dividerColor = surfaceColors().hair,
        tableBackground = Color.Transparent,
    )
}

/** No padding of the library's own: the blocks space themselves ([ChatMarkdownBlocks]) and a list's items 4 dp apart. */
@Composable
fun chatMarkdownPadding(): MarkdownPadding = markdownPadding(
    block = 0.dp,
    list = 0.dp,
    listItemTop = 2.dp,
    listItemBottom = 2.dp,
    listIndent = 0.dp,
)

@Composable
fun chatMarkdownDimens(): MarkdownDimens = markdownDimens(dividerThickness = 1.dp)

/**
 * The message's blocks, one under another, [BlockSpacing] apart. The library's own column puts a
 * spacer before every node, blank lines included, so its gaps grew with the source's line breaks.
 */
val ChatMarkdownBlocks: @Composable (State.Success, MarkdownComponents, Modifier) -> Unit = { state, components, modifier ->
    Column(modifier, verticalArrangement = Arrangement.spacedBy(BlockSpacing)) {
        for (node in state.node.children.filter(::isBlock)) {
            MarkdownElement(node, components, state.content, includeSpacer = false)
        }
    }
}

/** Whether `node` draws something: line breaks and spaces between blocks, and a quote's `>`, do not. */
internal fun isBlock(node: ASTNode) = node.type != MarkdownTokenTypes.EOL &&
    node.type != MarkdownTokenTypes.WHITE_SPACE &&
    node.type != MarkdownTokenTypes.BLOCK_QUOTE

/** How a message draws each kind of block. */
fun chatMarkdownComponents(document: Boolean = false): MarkdownComponents = markdownComponents(
    heading1 = { Header(it) { it.typography.h1 } },
    heading2 = { Header(it) { it.typography.h2 } },
    heading3 = { Header(it) { it.typography.h3 } },
    heading4 = { Header(it) { it.typography.h4 } },
    heading5 = { Header(it) { it.typography.h5 } },
    heading6 = { Header(it) { it.typography.h6 } },
    codeFence = { model ->
        // In a file, a fenced example stays code even when a reply would turn it into a card.
        if (document) {
            MarkdownCodeFence(model.content, model.node, block = { code, _, _ -> CodePanel(code) })
            return@markdownComponents
        }
        val set = remember(model.node, model.content) { pictureSetOf(model) }
        val pick = remember(model.node, model.content) { if (set == null) pickOf(model) else null }
        val diagram = remember(model.node, model.content) { if (set == null && pick == null) diagramOf(model) else null }
        val code: @Composable () -> Unit = { MarkdownCodeFence(model.content, model.node, block = { code, _, _ -> CodePanel(code) }) }
        when {
            set != null -> ReplyPictureSet(set)
            pick != null -> ElementPickCard(pick)
            diagram != null -> MarkdownDiagram(diagram, fallback = code)
            else -> code()
        }
    },
    paragraph = { model ->
        val pictures = if (document) null else remember(model.node, model.content) { picturesOnly(model.node, model.content) }
        if (pictures == null) {
            CurrentComponentsBridge.paragraph(model)
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(BlockSpacing)) {
                for ((link, alt) in pictures) ReplyPicture(link, alt)
            }
        }
    },
    // A picture the library lifts out of a line of text once it knows it is tall.
    image = { model ->
        imageOf(model.node, model.content)?.let { (link, alt) ->
            if (document) Text(alt ?: link) else ReplyPicture(link, alt)
        }
    },
    // A picture in a table cell, or in a line of text until the library lifts it out: its address alone.
    inlineImage = { model ->
        val media = if (document) null else ChatLinks.media(model.content)
        if (media == null) {
            CurrentComponentsBridge.inlineImage(model)
        } else {
            LocalCellImages.current?.let { names -> MediaTile(model.content, media, names[model.content], Modifier.fillMaxSize()) }
        }
    },
    codeBlock = { MarkdownCodeBlock(it.content, it.node, block = { code, _, _ -> CodePanel(code) }) },
    orderedList = { ChatList(it, ordered = true) },
    unorderedList = { ChatList(it, ordered = false) },
    blockQuote = { Quote(it) },
    horizontalRule = { Box(Modifier.padding(vertical = 4.dp).fillMaxWidth().height(1.dp).background(surfaceColors().hair)) },
    table = { Table(it) },
)

/** The address and alt text of the Markdown image `node`. */
private fun imageOf(node: ASTNode, content: String): Pair<String, String?>? {
    val link = node.resolveImageLink(content, null)?.trim()?.removePrefix("<")?.removeSuffix(">")?.trim()
    return link?.takeIf { it.isNotEmpty() }?.let { it to node.resolveImageAlt(content) }
}

/** The alt texts of the images in the table cell being drawn, by address as written; null outside a table. */
private val LocalCellImages = compositionLocalOf<Map<String, String?>?> { null }

private fun imagesIn(cell: ASTNode, content: String): Map<String, String?> = buildMap {
    fun visit(node: ASTNode) {
        if (node.type != MarkdownElementTypes.IMAGE) return node.children.forEach(::visit)
        node.resolveImageLink(content, null)?.let { put(it, node.resolveImageAlt(content)) }
    }
    visit(cell)
}

/** The pictures of a paragraph that holds only pictures, one under another; null for one with any text. */
private fun picturesOnly(node: ASTNode, content: String): List<Pair<String, String?>>? {
    val parts = node.children.filter { it.type != MarkdownTokenTypes.EOL && it.type != MarkdownTokenTypes.WHITE_SPACE }
    if (parts.isEmpty() || parts.any { it.type != MarkdownElementTypes.IMAGE }) return null
    return parts.map { imageOf(it, content) ?: return null }
}

/** A fence's opening line after its marker, its body, and whether it is closed yet. */
private class Fence(val info: String, val body: List<String>, val closed: Boolean)

private fun fenceOf(model: MarkdownComponentModel): Fence? {
    val lines = model.content.substring(model.node.startOffset, model.node.endOffset).lines()
    val opener = lines.firstOrNull()?.trimStart() ?: return null
    val marker = opener.takeWhile { it == '`' || it == '~' }
    if (marker.length < 3) return null
    // The body runs to the closing fence, or to the end while the reply is still being written.
    val rest = lines.drop(1)
    val closed = rest.lastOrNull()?.trim()?.startsWith(marker) == true
    return Fence(opener.removePrefix(marker), if (closed) rest.dropLast(1) else rest, closed)
}

/** The pictures of a ```pictures fence, or null for any other fence. */
private fun pictureSetOf(model: MarkdownComponentModel): PictureSet? {
    val fence = fenceOf(model) ?: return null
    return Pictures.pictureSet(fence.info, fence.body.joinToString("\n"), ImageAuth.session?.origin)
}

/** The element of an ```element_pick fence (Point and Chat); null for any other fence, or one that does not read as a pick (it stays code). */
private fun pickOf(model: MarkdownComponentModel): ElementPick? {
    val fence = fenceOf(model) ?: return null
    return if (ElementPick.isFence(fence.info)) ElementPick.parse(fence.body, fence.closed) else null
}

/** The source of a closed ```mermaid fence ([Diagrams.source]); null for any other fence. */
private fun diagramOf(model: MarkdownComponentModel): String? {
    val fence = fenceOf(model) ?: return null
    return Diagrams.source(fence.info, fence.body.joinToString("\n"), fence.closed)
}

/** A heading, 2 dp lower than the block above it leaves room for. */
@Composable
private fun Header(model: MarkdownComponentModel, style: () -> TextStyle) {
    Box(Modifier.padding(top = 2.dp)) {
        MarkdownHeader(model.content, model.node, style = style())
    }
}

/** A fenced code block: 13 sp monospace, unwrapped in a sideways scroll, on the fill with 14 dp corners. In an image of the chat it wraps. */
@Composable
private fun CodePanel(code: String) {
    val still = LocalChatImageLoads.current != null
    Box(
        Modifier
            .fillMaxWidth()
            .background(surfaceColors().fill, RoundedCornerShape(14.dp)),
    ) {
        Text(
            code,
            style = LocalMarkdownTypography.current.code,
            color = MaterialTheme.colorScheme.onSurface,
            softWrap = still,
            modifier = (if (still) Modifier else Modifier.horizontalScroll(rememberScrollState())).padding(horizontal = 16.dp, vertical = 14.dp),
        )
    }
}

/**
 * A list: each item's marker in the secondary color, at least 12 dp wide and 8 dp from its text, a
 * bold dot or the item's number. A nested list sits under its item's text, so each level steps in
 * by one marker's width.
 */
@Composable
private fun ChatList(model: MarkdownComponentModel, ordered: Boolean) {
    val style = model.typography.bullet
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    // The marker sits on its item's first baseline: a Latin marker and a Chinese line trim their
    // line heights differently, so tops alone would set the marker high.
    MarkdownListItems(
        model.content,
        model.node,
        depth = model.listDepth,
        markerModifier = { Modifier.alignByBaseline() },
        listModifier = { Modifier.alignByBaseline() },
    ) { index, listNumber, _ ->
        Text(
            if (ordered) "${listNumber + index}." else "•",
            style = style.copy(
                color = sub,
                fontWeight = if (ordered) FontWeight.Normal else FontWeight.Bold,
                fontFeatureSettings = "tnum",
                textAlign = TextAlign.End,
            ),
            modifier = Modifier.widthIn(min = 12.dp).padding(end = 8.dp),
        )
    }
}

/** A quote: a 3 dp bar in the secondary color, faint, and its text 10 dp past it in the secondary color. */
@Composable
private fun Quote(model: MarkdownComponentModel) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val typography = chatMarkdownTypography(color = sub)
    val components = LocalMarkdownComponents.current
    Row(Modifier.height(IntrinsicSize.Min)) {
        Box(Modifier.width(3.dp).fillMaxHeight().background(sub.copy(alpha = 0.5f), RoundedCornerShape(1.5.dp)))
        Spacer(Modifier.width(10.dp))
        CompositionLocalProvider(LocalMarkdownTypography provides typography) {
            Column(verticalArrangement = Arrangement.spacedBy(BlockSpacing)) {
                for (child in model.node.children.filter(::isBlock)) {
                    MarkdownElement(child, components, model.content, includeSpacer = false)
                }
            }
        }
    }
}

/** How a table's column lines its cells up, from the `:` of its separator row. */
private enum class Align { Start, Center, End }

/** The alignments of a table's columns, from the row of dashes under its header. */
private fun alignments(node: ASTNode, content: String): List<Align> {
    val separator = node.children.firstOrNull { it.type == GFMTokenTypes.TABLE_SEPARATOR } ?: return emptyList()
    return content.substring(separator.startOffset, separator.endOffset)
        .trim().trim('|').split('|')
        .map { it.trim() }
        .map {
            when {
                it.startsWith(':') && it.endsWith(':') -> Align.Center
                it.endsWith(':') -> Align.End
                else -> Align.Start
            }
        }
}

/** The widest a table's column grows before its cells wrap. */
private val MaxColumn = 220.dp

/** The space between a table's columns. */
private val ColumnGap = 16.dp

/** The same in an image, where the columns share the bubble's width, and the smallest such a table is drawn. */
private val FitGap = 10.dp
private const val SmallestTable = 0.7f

/**
 * A table: the header in medium weight, hairlines between rows, no borders or fills. Each column is
 * as wide as its widest cell up to [MaxColumn], past which its cells wrap; wider than the bubble, it
 * scrolls sideways inside it. In an image of the chat its columns share the bubble's width.
 */
@Composable
private fun Table(model: MarkdownComponentModel) {
    val rows = remember(model.node) {
        model.node.children.filter { it.type == GFMElementTypes.HEADER || it.type == GFMElementTypes.ROW }
            .map { row -> row.children.filter { it.type == GFMTokenTypes.CELL } }
    }
    if (rows.isEmpty()) return
    val columns = rows.first().size
    val aligns = remember(model.node, model.content) { alignments(model.node, model.content) }
    val style = model.typography.table
    val line = surfaceColors().hair
    val still = LocalChatImageLoads.current != null
    Box(if (still) Modifier else Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
        TableLayout(columns = columns, rows = rows.size, line = line, fit = still) {
            for ((rowIndex, row) in rows.withIndex()) {
                for (column in 0 until columns) {
                    val cell = row.getOrNull(column)
                    val align = when (aligns.getOrNull(column)) {
                        Align.Center -> TextAlign.Center
                        Align.End -> TextAlign.End
                        else -> TextAlign.Start
                    }
                    Box(Modifier.padding(vertical = 7.dp)) {
                        if (cell != null) {
                            val images = remember(cell, model.content) { imagesIn(cell, model.content) }
                            CompositionLocalProvider(LocalCellImages provides images) {
                                MarkdownTableBasicText(
                                    content = model.content,
                                    cell = cell,
                                    style = style.copy(fontWeight = if (rowIndex == 0) FontWeight.Medium else FontWeight.Normal, textAlign = align),
                                    maxLines = Int.MAX_VALUE,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Lays a table's cells (row by row, `columns` to a row) in a grid: each column as wide as its
 * widest cell up to [MaxColumn], [ColumnGap] between columns, a hairline between rows. With `fit`
 * the columns share the width offered ([tableWidths]), and a table whose longest words need more
 * is drawn smaller.
 */
@Composable
private fun TableLayout(columns: Int, rows: Int, line: Color, fit: Boolean, content: @Composable () -> Unit) {
    var rowTops = IntArray(0)
    Layout(
        content = content,
        modifier = Modifier.drawBehind {
            val stroke = 0.5.dp.toPx()
            for (top in rowTops.drop(1)) {
                drawLine(line, Offset(0f, top - stroke / 2), Offset(size.width, top - stroke / 2), stroke)
            }
        },
    ) { measurables, constraints ->
        val cap = MaxColumn.roundToPx()
        val ideal = IntArray(columns) { column ->
            (0 until rows).maxOf { row -> measurables[row * columns + column].maxIntrinsicWidth(Constraints.Infinity).coerceAtMost(cap) }
        }
        val gap = (if (fit) FitGap else ColumnGap).roundToPx()
        val gaps = gap * (columns - 1).coerceAtLeast(0)
        val least = IntArray(columns) { column ->
            if (!fit) 0 else (0 until rows).maxOf { row -> measurables[row * columns + column].minIntrinsicWidth(Constraints.Infinity) }.coerceAtMost(ideal[column])
        }
        val scale = if (fit) (constraints.maxWidth.toFloat() / (least.sum() + gaps).coerceAtLeast(1)).coerceIn(SmallestTable, 1f) else 1f
        val widths = if (fit) tableWidths(ideal, least, (constraints.maxWidth / scale).toInt() - gaps) else ideal
        val placeables = measurables.mapIndexed { index, measurable ->
            val width = widths[index % columns]
            measurable.measure(Constraints(minWidth = width, maxWidth = width))
        }
        // A row's cells line up on their first line's baseline, as iOS's grid rows do: a Latin cell
        // and a Chinese one start their text at different heights.
        fun baseline(index: Int) = placeables[index][FirstBaseline].takeIf { it != AlignmentLine.Unspecified } ?: 0
        val baselines = IntArray(rows) { row -> (0 until columns).maxOf { baseline(row * columns + it) } }
        val heights = IntArray(rows) { row -> (0 until columns).maxOf { placeables[row * columns + it].height + baselines[row] - baseline(row * columns + it) } }
        val tops = IntArray(rows).also { for (row in 1 until rows) it[row] = it[row - 1] + heights[row - 1] }
        rowTops = IntArray(rows) { (tops[it] * scale).roundToInt() }
        val width = widths.sum() + gaps
        layout((width * scale).roundToInt(), (heights.sum() * scale).roundToInt()) {
            for ((index, placeable) in placeables.withIndex()) {
                val row = index / columns
                val column = index % columns
                val x = (0 until column).sumOf { widths[it] + gap }
                val y = tops[row] + baselines[row] - baseline(index)
                if (scale == 1f) {
                    placeable.place(x, y)
                } else {
                    placeable.placeWithLayer((x * scale).roundToInt(), (y * scale).roundToInt()) {
                        scaleX = scale
                        scaleY = scale
                        transformOrigin = TransformOrigin(0f, 0f)
                    }
                }
            }
        }
    }
}
