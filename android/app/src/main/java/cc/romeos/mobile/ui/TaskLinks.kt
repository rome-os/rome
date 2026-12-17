package cc.romeos.mobile.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.TaskLinkStore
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

/** What a reply's Markdown takes to draw its task links as chips. */
class TaskLinkMarkdown(
    val annotator: MarkdownAnnotator,
    val inlineContent: MarkdownInlineContent,
    val extendedSpans: MarkdownExtendedSpans,
)

/**
 * A reply's task links, `[name](#rome-task=ID)`, drawn as the iOS app and the dashboard draw them
 * (docs/domains/chats.md#task-link): a chip of the task chat's status mark and its current name on
 * one rounded faint fill, which opens the task chat. The link's own text shows while the name is
 * unknown, and a task chat that is not this chat's owner's reads as plain text. The task chats
 * the text names are watched while it is drawn. Null when the text has none, or no chat reads them.
 */
@Composable
fun rememberTaskLinkMarkdown(content: String): TaskLinkMarkdown? {
    val store = LocalTaskLinks.current ?: return null
    val ids = remember(content) { TaskLinks.ids(content) }
    if (ids.isEmpty()) return null
    DisposableEffect(store, ids) {
        store.watch(ids)
        onDispose { store.unwatch(ids) }
    }
    val all by store.info.collectAsStateWithLifecycle()
    val known = ids.mapNotNull { all[it] }.associateBy { it.id }
    val fill = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f)
    val text = MaterialTheme.colorScheme.onSurface
    val fallback = stringResource(R.string.task_chat)
    val marks = remember(known) {
        known.values.map(::markKey).distinct().associateWith { key ->
            InlineTextContent(Placeholder(1.em, 1.em, PlaceholderVerticalAlign.TextCenter)) {
                val (status, endReason) = key.removePrefix(MARK).split(':').let { it[0] to it.getOrNull(1)?.takeIf(String::isNotEmpty) }
                val word = stringResource(statusWord(status, endReason))
                TaskMark(status, endReason, strokeWidth = 1.5.dp, modifier = Modifier.fillMaxSize().semantics { contentDescription = word })
            }
        }
    }
    val painter = remember(fill) { TaskChipPainter(fill) }
    return remember(known, marks, painter, text, fallback) {
        TaskLinkMarkdown(
            annotator = markdownAnnotator { source, child ->
                if (child.type != MarkdownElementTypes.INLINE_LINK) return@markdownAnnotator false
                val href = child.children.firstOrNull { it.type == MarkdownElementTypes.LINK_DESTINATION }?.getTextInNode(source)?.toString()
                val id = TaskLinks.chatId(href) ?: return@markdownAnnotator false
                val written = child.children.firstOrNull { it.type == MarkdownElementTypes.LINK_TEXT }
                    ?.getTextInNode(source)?.toString()?.removePrefix("[")?.removeSuffix("]")?.trim().orEmpty()
                val task = known[id]
                if (task == null) {
                    // Not read yet, or none of this chat's owner's: the link's own text.
                    append(written.ifEmpty { fallback })
                    return@markdownAnnotator true
                }
                // A chip takes a space before it only right after text.
                if (toAnnotatedString().text.lastOrNull()?.isWhitespace() == false) append(' ')
                withLink(LinkAnnotation.Url(href!!, TextLinkStyles(SpanStyle(color = text, background = fill)))) {
                    append(NBSP)
                    appendInlineContent(markKey(task))
                    append(NBSP + task.name.ifEmpty { written.ifEmpty { fallback } } + NBSP)
                }
                true
            },
            inlineContent = DefaultMarkdownInlineContent(marks),
            extendedSpans = DefaultMarkdownExtendedSpans { remember(painter) { ExtendedSpans(painter) } },
        )
    }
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

/** The status word of a mark, for a screen reader. */
@StringRes
private fun statusWord(status: String, endReason: String?): Int = when (status) {
    "needs_you" -> R.string.group_needs_you
    "later" -> R.string.group_later
    "ended" -> when (endReason) {
        "failed" -> R.string.ended_failed
        "stopped" -> R.string.ended_stopped
        "no_response" -> R.string.ended_no_response
        else -> R.string.ended_done
    }
    else -> R.string.group_active
}

private const val MARK = "rome-task-mark:"
private const val NBSP = " "

private fun markKey(task: TaskLinkInfo) = MARK + task.status + ":" + (task.endReason ?: "")

/**
 * Draws the fill behind each task chip, one rounded rectangle per line it spans; Compose's own
 * span background can only be square. Other spans and links are left as they are.
 */
private class TaskChipPainter(private val fill: Color) : ExtendedSpanPainter() {
    override fun decorate(span: SpanStyle, start: Int, end: Int, text: AnnotatedString, builder: AnnotatedString.Builder) = span

    override fun decorate(linkAnnotation: LinkAnnotation, start: Int, end: Int, text: AnnotatedString, builder: AnnotatedString.Builder): LinkAnnotation {
        val url = linkAnnotation as? LinkAnnotation.Url ?: return linkAnnotation
        val style = url.styles?.style
        if (TaskLinks.chatId(url.url) == null || style == null || style.background == Color.Unspecified) return linkAnnotation
        builder.addStringAnnotation(TAG, "", start, end)
        return LinkAnnotation.Url(url.url, TextLinkStyles(style.copy(background = Color.Unspecified)), url.linkInteractionListener)
    }

    override fun drawInstructionsFor(layoutResult: TextLayoutResult, color: Color?): SpanDrawInstructions {
        val text = layoutResult.layoutInput.text
        val chips = text.getStringAnnotations(TAG, 0, text.length)
        return SpanDrawInstructions {
            val inset = 1.dp.toPx()
            for (chip in chips) {
                for (box in layoutResult.getBoundingBoxes(chip.start, chip.end)) {
                    val height = box.height - 2 * inset
                    drawRoundRect(
                        color = fill,
                        topLeft = Offset(box.left, box.top + inset),
                        size = Size(box.width, height),
                        cornerRadius = CornerRadius(minOf(6.dp.toPx(), height / 2)),
                    )
                }
            }
        }
    }

    private companion object {
        const val TAG = "rome-task-chip"
    }
}
