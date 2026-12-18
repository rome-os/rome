package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ElementPick
import cc.romeos.mobile.chat.Picture
import cc.romeos.mobile.chat.Pictures
import cc.romeos.mobile.chat.Upload
import coil3.compose.AsyncImage
import kotlin.math.abs

/** As wide as the web's card, at phone scale (iOS `ElementPickCard.width`). */
private val CardWidth = 260.dp
private val CardShape = RoundedCornerShape(20.dp)
private val PictureMaxHeight = 320.dp

// Each line as tall as its size asks, as on iOS: the body style's 24 sp would leave gaps between them.
private val FieldLine = 17.sp

/**
 * A picked element in a message, as one card (iOS `ElementPickCard`): its picture when the message
 * carries one, then what was picked and where. A tap on the picture opens it full screen, and a
 * tap on the line under it opens the fields. The values come from another app, so they show as
 * plain text, links included.
 */
@Composable
fun ElementPickCard(pick: ElementPick, picture: Upload? = null) {
    var open by rememberSaveable(pick) { mutableStateOf(false) }
    val colors = drawerColors()
    val openViewer = LocalPictureViewer.current
    val list = LocalTranscriptList.current
    val hold = remember { TopHold() }
    Column(
        Modifier
            .width(CardWidth)
            .onGloballyPositioned { hold.placed(it.positionInRoot().y, list) }
            .clip(CardShape)
            .background(surfaceColors().elevated)
            .border(0.5.dp, colors.hair, CardShape),
    ) {
        if (picture != null) {
            PickPicture(picture, onOpen = { address -> openViewer(listOf(Picture(picture.link, address, picture.name)), 0) })
            Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.hair))
        }
        val toggle = stringResource(if (open) R.string.pick_show_less else R.string.pick_show_more)
        Column(
            Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClickLabel = toggle) {
                    if (open) hold.closing(list) else hold.opening()
                    open = !open
                }
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                titleOf(pick),
                fontSize = 15.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val sub = MaterialTheme.colorScheme.onSurfaceVariant
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                Icon(RomeIcons.Pick, contentDescription = null, tint = sub, modifier = Modifier.size(14.dp))
                Text(
                    pick.source,
                    fontSize = 13.sp,
                    lineHeight = 16.sp,
                    color = sub,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                // Turned at once with the card, as on iOS: it opens and closes without motion.
                Icon(RomeIcons.ChevronRight, contentDescription = null, tint = sub, modifier = Modifier.size(16.dp).rotate(if (open) 90f else 0f))
            }
        }
        if (open) PickFields(pick.shownEntries, Modifier.onSizeChanged { hold.fields = it.height })
    }
}

/**
 * Keeps the card's top where it was when it opens or closes, so it unfolds downward and folds
 * back upward (iOS `rowTopHold`). In the transcript, which runs upward from the composer, the
 * card would otherwise grow up from its bottom, or shrink down to it.
 *
 * Opening, the list scrolls by as much as the card's top moved, once it is placed open and
 * before that frame is drawn. Closing, it scrolls by the height the fields took before the card
 * shrinks: the opening scroll can leave the list's anchor deeper in the card than the closed card
 * is tall, and the list would then skip the card instead of placing it again.
 */
private class TopHold {
    /** The opened fields' height, padding included, while they show. */
    var fields = 0
    private var armed = false
    private var top: Float? = null

    fun opening() {
        armed = true
    }

    fun closing(list: LazyListState?) {
        armed = false
        if (list != null && fields > 0) list.dispatchRawDelta(-fields.toFloat())
        fields = 0
    }

    fun placed(y: Float, list: LazyListState?) {
        val was = top
        top = y
        if (!armed || was == null) return
        armed = false
        val moved = y - was
        if (list != null && abs(moved) >= 0.5f) list.dispatchRawDelta(-moved)
    }
}

/**
 * The pick's picture across the top of the card (iOS `UserImageShape.banner`): as wide as the
 * card, as tall as its shape asks up to 320 dp, cut from the top; a 4:3 box until it loads.
 */
@Composable
private fun PickPicture(picture: Upload, onOpen: (String) -> Unit) {
    val address = remember(picture.link) { imageAddress(picture.link, Pictures.CHAT_WIDTH) }
    var pixels by remember(address) { mutableStateOf(PictureSizes[address]) }
    val height = pixels?.let { (CardWidth * (it.height / it.width)).coerceAtMost(PictureMaxHeight) } ?: (CardWidth * 0.75f)
    val openPicture = stringResource(R.string.pick_open_picture)
    AsyncImage(
        model = address,
        contentDescription = picture.name,
        contentScale = ContentScale.Crop,
        alignment = Alignment.TopCenter,
        onSuccess = { state ->
            PictureSizes[address] = state.painter.intrinsicSize
            pixels = PictureSizes[address]
        },
        modifier = Modifier
            .fillMaxWidth()
            .height(height)
            .background(MaterialTheme.colorScheme.surfaceContainerHighest)
            .clickable(onClickLabel = openPicture) { onOpen(address) },
    )
}

/** The opened fields: each name in one column as wide as the widest name, its value beside it. */
@Composable
private fun PickFields(entries: List<ElementPick.Entry>, modifier: Modifier = Modifier) {
    val names = entries.map { fieldName(it.field) }
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val fg = MaterialTheme.colorScheme.onSurface
    SubcomposeLayout(modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 14.dp)) { constraints ->
        val gap = 12.dp.roundToPx()
        val column = subcompose("names") { names.forEach { Text(it, fontSize = 14.sp, lineHeight = FieldLine) } }
            .maxOfOrNull { it.measure(Constraints()).width } ?: 0
        val valueWidth = (constraints.maxWidth - column - gap).coerceAtLeast(0)
        val rows = entries.mapIndexed { index, entry ->
            subcompose(index) {
                Row(Modifier.semantics(mergeDescendants = true) {}) {
                    Text(names[index], fontSize = 14.sp, lineHeight = FieldLine, color = sub, modifier = Modifier.width(column.toDp()))
                    Box(Modifier.width(gap.toDp()))
                    Text(entry.value, fontSize = 14.sp, lineHeight = FieldLine, color = fg, modifier = Modifier.width(valueWidth.toDp()))
                }
            }.first().measure(Constraints(maxWidth = constraints.maxWidth))
        }
        val spacing = 4.dp.roundToPx()
        val height = rows.sumOf { it.height } + spacing * (rows.size - 1).coerceAtLeast(0)
        layout(constraints.maxWidth, height) {
            var y = 0
            for (row in rows) {
                row.place(0, y)
                y += row.height + spacing
            }
        }
    }
}

@Composable
private fun titleOf(pick: ElementPick): String = when (val title = pick.title) {
    is ElementPick.Title.Words -> title.text
    is ElementPick.Title.Area -> stringResource(R.string.pick_area_named, title.size)
}

@Composable
private fun fieldName(field: ElementPick.Field): String = stringResource(
    when (field) {
        ElementPick.Field.App -> R.string.pick_app
        ElementPick.Field.Window -> R.string.pick_window
        ElementPick.Field.Page -> R.string.pick_page
        ElementPick.Field.Url -> R.string.pick_url
        ElementPick.Field.Element -> R.string.pick_element
        ElementPick.Field.Label -> R.string.pick_label
        ElementPick.Field.Value -> R.string.pick_value
        ElementPick.Field.Text -> R.string.pick_text
        ElementPick.Field.SelectedText -> R.string.pick_selected_text
        ElementPick.Field.Area -> R.string.pick_area
    },
)
