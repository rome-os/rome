package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Diagrams
import cc.romeos.mobile.chat.Picture
import coil3.compose.AsyncImage

private val DiagramCorner = RoundedCornerShape(14.dp)

/**
 * A Mermaid diagram in a reply, as on iOS (ios/Rome/Markdown/MarkdownDiagram.swift): drawn
 * on the code block's fill with its corners and insets, at its own size (its text at the
 * reader's text size), a wide one scaled down to the message's width. A tap opens it full
 * screen in the picture viewer, on the same fill, to zoom in. `fallback`, its source as
 * code, stands in while it is drawn and when it cannot be.
 */
@Composable
fun MarkdownDiagram(source: String, fallback: @Composable () -> Unit) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val theme = diagramTheme()
    val key = remember(source, theme) { Diagrams.key(source, theme) }
    // A drawing made before, by this row or another, shows at once, so the row keeps its height.
    var drawing by remember(key) { mutableStateOf(DiagramRenderer.cached(context, key)) }
    LaunchedEffect(key) {
        if (drawing == null) drawing = DiagramRenderer.draw(context, key, source, theme, density.density)
    }
    val shown = drawing
    if (shown == null) {
        fallback()
        return
    }
    val openViewer = LocalPictureViewer.current
    val label = stringResource(R.string.diagram)
    Box(
        Modifier
            .fillMaxWidth()
            .clip(DiagramCorner)
            .background(MaterialTheme.colorScheme.surfaceContainerHighest)
            .clickable(role = Role.Image) {
                openViewer(listOf(Picture(shown.link, shown.link, label, onFill = true)), 0)
            }
            .semantics(mergeDescendants = true) { contentDescription = label }
            .padding(horizontal = 16.dp, vertical = 14.dp),
    ) {
        AsyncImage(
            model = shown.link,
            contentDescription = null,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .widthIn(max = (shown.width * density.fontScale).dp)
                .fillMaxWidth()
                .aspectRatio(shown.width.toFloat() / shown.height),
        )
    }
}

/**
 * Rome's colors in Pele's slots, so a diagram reads as part of the message, as on iOS: drawn
 * on the code block's fill, its shapes on the same fill inside an outline, its text in the text
 * color, its labels in the secondary color, its lines in the outline's, a group or note a step off the fill, and
 * Rome's coral where a diagram marks something.
 */
@Composable
private fun diagramTheme(): String {
    val colors = MaterialTheme.colorScheme
    val fill = colors.surfaceContainerHighest
    val fg = colors.onSurface
    val sub = colors.onSurfaceVariant
    val alt = colors.surfaceContainerHigh
    val border = colors.outline
    val accent = colors.primary
    return remember(fill, fg, sub, alt, border, accent) {
        Diagrams.theme(
            linkedMapOf(
                "bg" to Diagrams.css(fill.toArgb()),
                "fg" to Diagrams.css(fg.toArgb()),
                "muted" to Diagrams.css(sub.toArgb()),
                "line" to Diagrams.css(border.toArgb()),
                "surface" to Diagrams.css(fill.toArgb()),
                "surface-alt" to Diagrams.css(alt.toArgb()),
                "border" to Diagrams.css(border.toArgb()),
                "accent" to Diagrams.css(accent.toArgb()),
            ),
        )
    }
}
