package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withAnnotation
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.TaskLinkStore
import cc.romeos.mobile.chat.DeviceLinks
import cc.romeos.mobile.chat.TaskLinks
import cc.romeos.mobile.net.TaskLinkInfo
import com.mikepenz.markdown.compose.extendedspans.ExtendedSpanPainter
import com.mikepenz.markdown.compose.extendedspans.ExtendedSpans
import com.mikepenz.markdown.compose.extendedspans.SpanDrawInstructions
import com.mikepenz.markdown.model.DefaultMarkdownExtendedSpans
import com.mikepenz.markdown.model.DefaultMarkdownInlineContent
import com.mikepenz.markdown.model.MarkdownAnnotator
import com.mikepenz.markdown.model.MarkdownExtendedSpans
import com.mikepenz.markdown.model.MarkdownInlineContent
import com.mikepenz.markdown.model.markdownAnnotator
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.ast.getTextInNode

/** The task links of the Concierge chat on screen; null where a task link reads as the link it is. */
val LocalTaskLinks = compositionLocalOf<TaskLinkStore?> { null }

/** What a reply's Markdown takes to draw its task links and device links as chips. */
class ChatLinkMarkdown(
    val annotator: MarkdownAnnotator,
    val inlineContent: MarkdownInlineContent,
    val extendedSpans: MarkdownExtendedSpans,
)

/**
 * A reply's task links, `[name](#rome-task=ID)`, drawn as the iOS app and the dashboard draw them
 * (docs/domains/chats.md#task-link): a chip of the task chat's status mark and its current name on
 * one rounded faint fill, which opens the task chat. The link's own text shows while the name is
 * unknown, and a task chat that is not this chat's owner's reads as plain text. The task chats
 * the text names are watched while it is drawn. A device link (docs/domains/chats.md#device-link) is
 * the same chip of a device mark and its name, and opens nothing. Null when the text has neither.
 */
@Composable
fun rememberChatLinkMarkdown(content: String): ChatLinkMarkdown? {
    val store = LocalTaskLinks.current
    val ids = remember(content, store) { if (store == null) emptySet() else TaskLinks.ids(content) }
    if (ids.isEmpty() && DeviceLinks.PREFIX !in content) return null
    val known = if (store == null || ids.isEmpty()) emptyMap() else knownTasks(store, ids)
    val fill = surfaceColors().taskChip
    val text = MaterialTheme.colorScheme.onSurface
    val fallback = stringResource(R.string.task_chat)
    val links = LocalUriHandler.current
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    val marks = remember(known, quiet) { taskMarks(known.values) + deviceMark(quiet) }
    val painter = remember(fill) { ChipPainter(fill) }
    return remember(known, marks, painter, text, fallback, links) {
        ChatLinkMarkdown(
            annotator = markdownAnnotator { source, child ->
                if (child.type != MarkdownElementTypes.INLINE_LINK) return@markdownAnnotator false
                val href = child.children.firstOrNull { it.type == MarkdownElementTypes.LINK_DESTINATION }?.getTextInNode(source)?.toString()
                val id = TaskLinks.chatId(href).takeIf { store != null }
                if (id == null && DeviceLinks.deviceId(href) == null) return@markdownAnnotator false
                val written = child.children.firstOrNull { it.type == MarkdownElementTypes.LINK_TEXT }
                    ?.getTextInNode(source)?.toString()?.removePrefix("[")?.removeSuffix("]")?.trim().orEmpty()
                if (id == null) {
                    appendDeviceChip(written.removePrefix("@").ifEmpty { return@markdownAnnotator false })
                    return@markdownAnnotator true
                }
                val task = known[id]
                if (task == null) {
                    // Not read yet, or none of this chat's owner's: the link's own text.
                    append(written.ifEmpty { fallback })
                    return@markdownAnnotator true
                }
                // A chip takes a space before it only right after text.
                if (toAnnotatedString().text.lastOrNull()?.isWhitespace() == false) append(' ')
                val styles = TextLinkStyles(SpanStyle(color = text, background = fill))
                appendTaskChip(task, written.ifEmpty { fallback }, href!!, styles, links::openUri)
                true
            },
            inlineContent = DefaultMarkdownInlineContent(marks),
            extendedSpans = DefaultMarkdownExtendedSpans { remember(painter) { ExtendedSpans(painter) } },
        )
    }
}

@Composable
private fun knownTasks(store: TaskLinkStore, ids: Set<String>): Map<String, TaskLinkInfo> {
    DisposableEffect(store, ids) {
        store.watch(ids)
        onDispose { store.unwatch(ids) }
    }
    val all by store.info.collectAsStateWithLifecycle()
    return ids.mapNotNull { all[it] }.associateBy { it.id }
}

internal fun AnnotatedString.Builder.appendTaskChip(
    task: TaskLinkInfo,
    fallback: String,
    href: String,
    styles: TextLinkStyles,
    open: (String) -> Unit,
) {
    // TalkBack needs an explicit listener to open a relative task link through the chat’s URI handler.
    withLink(LinkAnnotation.Url(href, styles) { open(href) }) {
        append(NBSP)
        // Compose needs nonempty alternate text. A space keeps the decorative mark silent.
        appendInlineContent(markKey(task), alternateText = NBSP)
        append(NBSP + task.name.ifEmpty { fallback } + NBSP)
    }
}

internal fun taskMarks(tasks: Collection<TaskLinkInfo>) = tasks.associate { task ->
    markKey(task) to InlineTextContent(Placeholder(1.em, 1.em, PlaceholderVerticalAlign.TextCenter)) {
        TaskMark(task.status, task.endReason, strokeWidth = 1.5.dp, modifier = Modifier.fillMaxSize().clearAndSetSemantics { })
    }
}

/** The device's name with its mark before it. The mark stands for an `@`, which a copy of the message takes along. */
private fun AnnotatedString.Builder.appendDeviceChip(name: String) {
    withAnnotation(CHIP, DEVICE_MARK) {
        append(NBSP)
        appendInlineContent(DEVICE_MARK, alternateText = "@")
        append(name + NBSP)
    }
}

private fun deviceMark(tint: Color) = mapOf(
    // With the space after it.
    DEVICE_MARK to InlineTextContent(Placeholder(1.25.em, 1.em, PlaceholderVerticalAlign.TextCenter)) {
        Icon(RomeIcons.Devices, contentDescription = null, tint = tint, modifier = Modifier.fillMaxSize().wrapContentSize(Alignment.CenterStart).fillMaxHeight().aspectRatio(1f))
    },
)

/** The guardian's own words, which are no Markdown here, with each device link in them as its chip. */
@Composable
fun DeviceLinkText(words: String, style: TextStyle, color: Color) {
    val text = remember(words) {
        buildAnnotatedString {
            for (piece in DeviceLinks.pieces(words)) {
                when (piece) {
                    is DeviceLinks.Piece.Text -> append(piece.text)
                    is DeviceLinks.Piece.Device -> appendDeviceChip(piece.name)
                }
            }
        }
    }
    val marks = remember(color) { deviceMark(color) }
    val painter = remember(color) { ChipPainter(color.copy(alpha = color.alpha * OWN_FILL)) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    Text(
        text,
        style = style,
        color = color,
        inlineContent = marks,
        onTextLayout = { layout = it },
        modifier = Modifier.drawBehind { layout?.let { with(painter.drawInstructionsFor(it, null)) { draw() } } },
    )
}

/**
 * A task's status mark, the one its task link and its row on the Agent page both draw, in the
 * iOS app's set and colours (`TaskLinkInfo.symbol`, `TaskMarkTone`): needs you an alert, active
 * the running ring, later a clock, and done, failed, stopped and no response each a circle of
 * their own. It fills its box.
 */
@Composable
fun TaskMark(status: String, endReason: String?, modifier: Modifier = Modifier, strokeWidth: Dp = 2.dp) {
    val color = TaskMarkTone.of(status, endReason).color()
    Box(modifier, contentAlignment = Alignment.Center) {
        val icon = when (status) {
            "needs_you" -> RomeIcons.Error
            "later" -> RomeIcons.Schedule
            "ended" -> when (endReason) {
                "failed" -> RomeIcons.Cancel
                "stopped" -> RomeIcons.StopCircle
                "no_response" -> RomeIcons.Circle
                else -> RomeIcons.CheckCircleOutline
            }
            // A status this build does not know reads as active.
            else -> null
        }
        if (icon != null) {
            Icon(icon, contentDescription = null, tint = color, modifier = Modifier.fillMaxSize(20f / 24))
        } else {
            CircularProgressIndicator(
                Modifier.fillMaxSize(18f / 24),
                color = color,
                strokeWidth = strokeWidth,
                trackColor = color.copy(alpha = color.alpha * 0.22f),
            )
        }
    }
}

/**
 * The colour family of a task's status mark, as iOS `TaskMarkTone`: the running blue while active,
 * warning while it needs its owner, green for done, red for failed, and the quiet grey for later,
 * stopped and no response. A status this build does not know is active, and an ended task with no
 * reason is done.
 */
enum class TaskMarkTone {
    Running, NeedsYou, Done, Failed, Quiet;

    /** The hue at 80%, a little softer than the full-strength token; the quiet grey stays as it is. */
    @Composable
    fun color(): Color {
        val status = LocalStatusColors.current
        return when (this) {
            Running -> status.running.copy(alpha = HUE)
            NeedsYou -> status.warning.copy(alpha = HUE)
            Done -> status.success.copy(alpha = HUE)
            Failed -> MaterialTheme.colorScheme.error.copy(alpha = HUE)
            Quiet -> MaterialTheme.colorScheme.onSurfaceVariant
        }
    }

    companion object {
        private const val HUE = 0.8f

        fun of(status: String, endReason: String?): TaskMarkTone = when (status) {
            "needs_you" -> NeedsYou
            "later" -> Quiet
            "ended" -> when (endReason) {
                "failed" -> Failed
                "stopped", "no_response" -> Quiet
                else -> Done
            }
            else -> Running
        }
    }
}

private const val MARK = "rome-task-mark:"
private const val DEVICE_MARK = "rome-device-mark"
/** The annotation of the text one chip's fill goes behind. */
private const val CHIP = "rome-chip"
/** How much of the text's own color fills a chip in the guardian's bubble. */
private const val OWN_FILL = 0.18f
private const val NBSP = " "

private fun markKey(task: TaskLinkInfo) = MARK + task.status + ":" + (task.endReason ?: "")

/**
 * Draws the fill behind each chip, one rounded rectangle per line it spans; Compose's own
 * span background can only be square. Other spans and links are left as they are.
 */
private class ChipPainter(private val fill: Color) : ExtendedSpanPainter() {
    override fun decorate(span: SpanStyle, start: Int, end: Int, text: AnnotatedString, builder: AnnotatedString.Builder) = span

    override fun decorate(linkAnnotation: LinkAnnotation, start: Int, end: Int, text: AnnotatedString, builder: AnnotatedString.Builder): LinkAnnotation {
        val url = linkAnnotation as? LinkAnnotation.Url ?: return linkAnnotation
        val style = url.styles?.style
        if (TaskLinks.chatId(url.url) == null || style == null || style.background == Color.Unspecified) return linkAnnotation
        builder.addStringAnnotation(CHIP, "", start, end)
        return LinkAnnotation.Url(url.url, TextLinkStyles(style.copy(background = Color.Unspecified)), url.linkInteractionListener)
    }

    override fun drawInstructionsFor(layoutResult: TextLayoutResult, color: Color?): SpanDrawInstructions {
        val text = layoutResult.layoutInput.text
        val chips = text.getStringAnnotations(CHIP, 0, text.length)
        return SpanDrawInstructions {
            val inset = 1.dp.toPx()
            for (chip in chips) {
                for (box in layoutResult.getBoundingBoxes(chip.start, chip.end)) {
                    val height = box.height - 2 * inset
                    drawRoundRect(
                        color = fill,
                        topLeft = Offset(box.left, box.top + inset),
                        size = Size(box.width, height),
                        cornerRadius = CornerRadius(minOf((if (chip.item == DEVICE_MARK) DEVICE_CORNER else 6.dp).toPx(), height / 2)),
                    )
                }
            }
        }
    }
}
