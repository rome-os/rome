package cc.romeos.mobile.ui

import android.text.format.DateFormat
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.ImageAuth
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatLinks
import cc.romeos.mobile.chat.ElementPick
import cc.romeos.mobile.chat.LinkTargets
import cc.romeos.mobile.chat.Picture
import cc.romeos.mobile.chat.Pictures
import cc.romeos.mobile.chat.Position
import cc.romeos.mobile.chat.Quote
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.chat.SendState
import cc.romeos.mobile.chat.Upload
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.model.markdownAnnotator
import com.mikepenz.markdown.model.markdownExtendedSpans
import com.mikepenz.markdown.model.markdownInlineContent
import com.mikepenz.markdown.model.rememberMarkdownState
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val BubbleRadius = 20.dp
private val BubbleTight = 4.dp

/** The time line between messages an hour or more apart: "Today 09:12", "Yesterday 18:20", a weekday, or a date. */
@Composable
fun TimeLine(at: Instant) {
    val context = LocalContext.current
    val zone = ZoneId.systemDefault()
    val day = at.atZone(zone).toLocalDate()
    val today = LocalDate.now(zone)
    val locale = LocalConfiguration.current.locales[0] ?: Locale.ROOT
    val time = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, if (DateFormat.is24HourFormat(context)) "Hm" else "hm"), locale)
        .format(at.atZone(zone))
    val text = when {
        day == today -> stringResource(R.string.today_at, time)
        day == today.minusDays(1) -> stringResource(R.string.yesterday_at, time)
        day.isAfter(today.minusDays(7)) -> DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, "EEEE"), locale).format(day) + " " + time
        else -> DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, "MMMd"), locale).format(day) + " " + time
    }
    Box(Modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = Alignment.Center) {
        Text(text, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/**
 * The guardian's message: a bubble on the right, with the photos it sent above it and the
 * Concierge's mark on the bubble's corner. In a chat on a connection, anyone's said on its
 * platform, under their name.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun UserBubble(row: TranscriptRow.UserText, canReply: Boolean, onReply: (Quote) -> Unit, onJump: ((String) -> Unit)?, onShare: (() -> Unit)? = null, onSendAgain: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val press = rememberPressPoint()
    // The elements it picked with Point and Chat, each a card above the bubble, and its words without them.
    val pieces = remember(row.text) { ElementPick.pieces(row.text) }
    val picks = pieces.filterIsInstance<ElementPick.Piece.Pick>().map { it.pick }
    val words = pieces.filterIsInstance<ElementPick.Piece.Words>().joinToString("\n\n") { it.text }
    val pickPicture = ElementPick.picture(row.uploads, picks.size)
    val images = row.uploads.filter { it.isImage && it != pickPicture }
    val files = row.uploads.filterNot(Upload::isImage)
    val openViewer = LocalPictureViewer.current
    val selection = LocalTextSelection.current
    val selecting = selection.isSelecting(row.key, words)
    val hasBubble = hasUserBubble(words, row.quote != null, files.isNotEmpty())
    // 56 dp clear of the row's start, as on iOS.
    Column(Modifier.fillMaxWidth().padding(start = 56.dp), horizontalAlignment = Alignment.End) {
        // Someone said it on a chat on a connection's platform: their name over the first of their messages.
        row.sender?.let {
            Text(
                it,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 4.dp, end = 4.dp, bottom = 4.dp),
            )
        }
        // Words a voice conversation still hears are faint until they are sent.
        Box(Modifier.notePress(press).alpha(if (row.state == SendState.Heard) 0.55f else 1f)) {
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (images.isNotEmpty()) {
                    // Held to its widest line, so its start corner is the first photo's, where a mark of photos sent alone goes.
                    Box {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            for ((index, image) in images.withIndex()) {
                                UploadImage(image, single = images.size == 1) { openViewer(uploadGallery(images), index) }
                            }
                        }
                        if (!hasBubble && picks.isEmpty()) row.mark?.let { MarkBadge(it, Modifier.align(Alignment.TopStart)) }
                    }
                }
                if (picks.isNotEmpty()) Box {
                    Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((index, pick) in picks.withIndex()) ElementPickCard(pick, if (index == 0) pickPicture else null)
                    }
                    if (!hasBubble) row.mark?.let { MarkBadge(it, Modifier.align(Alignment.TopStart)) }
                }
                if (hasBubble) Box {
                    Surface(
                        color = MaterialTheme.colorScheme.primary,
                        contentColor = MaterialTheme.colorScheme.onPrimary,
                        shape = RoundedCornerShape(BubbleRadius),
                        modifier = Modifier.clip(RoundedCornerShape(BubbleRadius)).pressMenu(!selecting && row.state != SendState.Heard) { menu = true },
                    ) {
                        Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                            row.quote?.let { QuoteLine(it, onPrimary = true, onJump = onJump) }
                            if (words.isNotBlank()) {
                                // A white highlight on the coral bubble, as on iOS; the handles in the text's color, seen on the bubble and off it.
                                val onPrimary = MaterialTheme.colorScheme.onPrimary
                                val handles = MaterialTheme.colorScheme.onSurface
                                SelectableMessage(row.key, words, TextSelectionColors(handleColor = handles, backgroundColor = onPrimary.copy(alpha = 0.35f))) {
                                    Text(
                                        words,
                                        style = ChatTextStyle,
                                        color = onPrimary.copy(alpha = if (row.state == SendState.Sending) 0.7f else 1f),
                                    )
                                }
                            }
                            for (file in files) FileChip(file, selecting) { menu = true }
                        }
                    }
                    row.mark?.let { MarkBadge(it, Modifier.align(Alignment.TopStart)) }
                }
            }
            MessageMenu(
                point = press,
                expanded = menu,
                onDismiss = { menu = false },
                text = words,
                select = { selection.begin(row.key, words) },
                reply = if (canReply && row.messageId != null && row.state == SendState.Sent) {
                    { onReply(Quote(row.messageId, "guardian", null, row.text)) }
                } else {
                    null
                },
                share = onShare,
            )
        }
        when (row.state) {
            SendState.Failed, SendState.Unknown -> Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(if (row.state == SendState.Failed) R.string.not_sent else R.string.not_sure_sent),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
                // Send again as a retry icon (iOS: arrow.clockwise); TalkBack still reads its name.
                IconButton(onClick = onSendAgain) {
                    Icon(
                        RomeIcons.Refresh,
                        contentDescription = stringResource(R.string.send_again),
                        tint = MaterialTheme.colorScheme.error,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            else -> Unit
        }
    }
}

/**
 * The message draws a bubble under its photos: words, a quote or files go in it. Its mark goes
 * on the bubble's corner, as on iOS and the web; only photos sent alone carry it on theirs.
 */
internal fun hasUserBubble(text: String, quoted: Boolean, files: Boolean): Boolean = text.isNotBlank() || quoted || files

/** The Concierge's mark (its status or reaction) over the top start corner of what it marks. */
@Composable
private fun MarkBadge(mark: String, modifier: Modifier) {
    Surface(
        shape = CircleShape,
        color = surfaceColors().markFill,
        shadowElevation = 2.dp,
        modifier = modifier.offset(x = (-12).dp, y = (-10).dp).size(28.dp),
    ) {
        Box(contentAlignment = Alignment.Center) { Text(mark, style = MaterialTheme.typography.bodyMedium) }
    }
}

/**
 * An agent reply: a bubble on the left. Bubbles of one run share their inner corners. Its menu
 * ends with Report, apart (`onReport`).
 * `parseNow` lays its words out in the first frame instead of a few frames later, for a
 * bubble that must show whole the moment it appears: in a reply chain opening, or among the
 * rows a chat opens on.
 */
@Composable
fun AgentBubble(
    row: TranscriptRow.AgentText,
    canReply: Boolean,
    onReply: (Quote) -> Unit,
    onJump: ((String) -> Unit)?,
    onReport: () -> Unit,
    onShare: (() -> Unit)? = null,
    parseNow: Boolean = false,
) {
    var menu by remember { mutableStateOf(false) }
    val press = rememberPressPoint()
    val top = if (row.position == Position.Middle || row.position == Position.Last) BubbleTight else BubbleRadius
    val bottom = if (row.position == Position.First || row.position == Position.Middle) BubbleTight else BubbleRadius
    val shape = RoundedCornerShape(topStart = top, topEnd = BubbleRadius, bottomEnd = BubbleRadius, bottomStart = bottom)
    val absolute = ImageAuth.absolute(row.text)
    val content = remember(absolute) { LinkTargets.prepare(absolute) }
    val openViewer = LocalPictureViewer.current
    val selection = LocalTextSelection.current
    val selecting = selection.isSelecting(row.key, row.text)
    val imageName = stringResource(R.string.image)
    // A tap on a picture opens the viewer there, among the reply's pictures.
    val images = remember(content, openViewer, imageName) {
        ViewerImages { link ->
            val gallery = Pictures.ofMarkdown(content, imageName).ifEmpty { listOf(Picture(link, link, imageName)) }
            openViewer(gallery, Pictures.start(gallery, link))
        }
    }
    // As wide as its words, up to the whole row, as on iOS.
    Box(Modifier.fillMaxWidth().notePress(press)) {
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
            shape = shape,
            modifier = Modifier.clip(shape).pressMenu(!selecting) { menu = true },
        ) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                row.quote?.let { QuoteLine(it, onPrimary = false, onJump = onJump) }
                val taskLinks = rememberTaskLinkMarkdown(content)
                SelectableMessage(row.key, row.text) {
                    Markdown(
                        markdownState = rememberMarkdownState(content, immediate = parseNow),
                        colors = chatMarkdownColors(),
                        typography = chatMarkdownTypography(),
                        padding = chatMarkdownPadding(),
                        dimens = chatMarkdownDimens(),
                        components = remember { chatMarkdownComponents() },
                        success = ChatMarkdownBlocks,
                        imageTransformer = images,
                        annotator = taskLinks?.annotator ?: markdownAnnotator(),
                        inlineContent = taskLinks?.inlineContent ?: markdownInlineContent(),
                        extendedSpans = taskLinks?.extendedSpans ?: markdownExtendedSpans(),
                        modifier = Modifier,
                    )
                }
            }
        }
        MessageMenu(
            point = press,
            expanded = menu,
            onDismiss = { menu = false },
            text = row.text,
            select = { selection.begin(row.key, row.text) },
            reply = if (canReply) {
                { onReply(Quote(row.messageId, "agent", null, row.text)) }
            } else {
                null
            },
            share = onShare,
            report = onReport,
        )
    }
}

/** A long press opens the message's menu, where the finger is. In select mode it selects text instead. */
@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.pressMenu(enabled: Boolean, open: () -> Unit) = if (enabled) combinedClickable(onClick = {}, onLongClick = open) else this

@Composable
private fun MessageMenu(
    point: PressPoint,
    expanded: Boolean,
    onDismiss: () -> Unit,
    text: String,
    select: () -> Unit,
    reply: (() -> Unit)?,
    share: (() -> Unit)?,
    report: (() -> Unit)? = null,
) {
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val actions = buildList {
        if (reply != null) add(MenuAction(stringResource(R.string.reply), RomeIcons.Reply, onClick = reply))
        if (text.isNotBlank()) {
            add(MenuAction(stringResource(R.string.copy), RomeIcons.Copy) { clipboard.setText(AnnotatedString(text)) })
            add(MenuAction(stringResource(R.string.select_text), RomeIcons.SelectText, onClick = select))
        }
        if (share != null) add(MenuAction(stringResource(R.string.share), RomeIcons.Share, onClick = share))
    }
    // Report on the Agent's replies, apart from the rest, as on iOS.
    val apart = report?.let { listOf(MenuAction(stringResource(R.string.report), RomeIcons.Report, onClick = it)) }.orEmpty()
    PressMenu(point, expanded, onDismiss, actions, apart)
}

/** A reply's quote: one line of what it answers; a tap opens the reply chain. Plain text where `onJump` is null. */
@Composable
fun QuoteLine(quote: Quote, onPrimary: Boolean, onJump: ((String) -> Unit)?) {
    val color = if (onPrimary) MaterialTheme.colorScheme.onPrimary.copy(alpha = 0.8f) else MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.padding(bottom = 6.dp).clip(RoundedCornerShape(6.dp)).then(
            if (onJump == null) Modifier else Modifier.combinedClickableCompat { onJump(quote.messageId) },
        ),
    ) {
        Icon(RomeIcons.Reply, contentDescription = null, tint = color, modifier = Modifier.size(14.dp))
        Spacer(Modifier.size(6.dp))
        Text(quote.line, style = MaterialTheme.typography.bodySmall, color = color, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.combinedClickableCompat(onClick: () -> Unit) = combinedClickable(onClick = onClick)

/** A stored picture: the instance's asset at the width it shows at; a pending one from the phone itself. A tap opens the viewer. */
@Composable
private fun UploadImage(upload: Upload, single: Boolean, onOpen: () -> Unit) =
    SentPhoto(imageAddress(upload.link, uploadWidth(single)), upload.name, single, onOpen)

/** The width a sent photo's tile loads at: one photo alone, or one of several. */
private fun uploadWidth(single: Boolean) = if (single) Pictures.CHAT_WIDTH else Pictures.SMALL_TILE_WIDTH

/** A message's photos, for the viewer: each shows its tile while the original loads. */
private fun uploadGallery(images: List<Upload>): List<Picture> =
    images.map { it.picture(imageAddress(it.link, uploadWidth(images.size == 1))) }

/** Where a picture's bytes come from: the instance's `/api/assets/…`, the projects asset route for an older `/projects/…` link, or the phone. */
fun imageAddress(link: String, width: Int): String = Pictures.address(link, ImageAuth.session?.origin, width)

@Composable
private fun FileChip(upload: Upload, selecting: Boolean, onLongClick: () -> Unit) {
    val opener = LocalUriHandler.current as? ChatLinkOpener
    val file = remember(upload) { ChatLinks.attachment(upload) }
    val action = if (file != null && opener != null && !selecting) {
        Modifier.combinedClickable(role = Role.Button, onLongClick = onLongClick, onClick = { opener.open(file) })
    } else Modifier
    Row(verticalAlignment = Alignment.CenterVertically, modifier = action.padding(vertical = 4.dp)) {
        val color = MaterialTheme.colorScheme.onPrimary
        Icon(RomeIcons.AttachFile, contentDescription = null, tint = color, modifier = Modifier.size(16.dp))
        Spacer(Modifier.size(6.dp))
        Text(
            upload.name,
            style = MaterialTheme.typography.bodyMedium,
            color = color,
            textDecoration = if (file != null) TextDecoration.Underline else null,
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis,
        )
    }
}

/** A quiet line: what only the web shows, or a card this app cannot answer; with `onOpen`, an Open that shows it on the dashboard's page. */
@Composable
fun Line(text: String, onOpen: (() -> Unit)? = null) {
    val color = MaterialTheme.colorScheme.onSurfaceVariant
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(RomeIcons.Info, contentDescription = null, tint = color, modifier = Modifier.size(16.dp))
        Spacer(Modifier.size(8.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = color, modifier = Modifier.weight(1f, fill = false))
        if (onOpen != null) {
            Spacer(Modifier.size(4.dp))
            androidx.compose.material3.TextButton(onClick = onOpen) { Text(stringResource(R.string.open)) }
        }
    }
}

