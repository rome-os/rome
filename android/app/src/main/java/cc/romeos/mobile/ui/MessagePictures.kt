package cc.romeos.mobile.ui

import android.util.LruCache
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.ImageAuth
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatLinks
import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.chat.PictureItem
import cc.romeos.mobile.chat.PictureLayout
import cc.romeos.mobile.chat.PictureSet
import cc.romeos.mobile.chat.Pictures
import coil3.compose.AsyncImage
import com.mikepenz.markdown.compose.LocalImageTransformer
import com.mikepenz.markdown.compose.LocalMarkdownTypography
import kotlin.math.roundToInt

/**
 * The pixel size of each picture a message drew, by address: a message scrolled back in, or
 * composed again, takes its height in the first frame instead of the loading box's.
 */
internal object PictureSizes {
    private val sizes = LruCache<String, Size>(500)
    operator fun get(address: String): Size? = sizes.get(address)
    operator fun set(address: String, size: Size) {
        if (size.isSpecified && size.width > 0f && size.height > 0f) sizes.put(address, size)
    }
}

private val PictureCorner = RoundedCornerShape(12.dp)

/** What opens a reply's picture in the viewer: the reply's [ViewerImages], which the Markdown carries. */
@Composable
private fun openPicture(): ((String) -> Unit)? = (LocalImageTransformer.current as? ViewerImages)?.onOpen

/**
 * A picture in a reply, as on iOS: as wide as the bubble (a smaller one at its own size, as on
 * the web), at its own shape up to [Pictures.REPLY_MAX_HEIGHT] tall, a taller one cropped to its
 * middle, with 12 dp corners.
 * A 180 dp box with a spinner while it loads; one that does not load leaves a 120 dp tile,
 * and a tap tries again. The instance's own load at [Pictures.CHAT_WIDTH]; a tap opens the
 * viewer among the reply's pictures. A video or audio file written as an image is a [MediaTile].
 */
@Composable
fun ReplyPicture(link: String, alt: String?, modifier: Modifier = Modifier) {
    ChatLinks.media(link)?.let {
        MediaTile(link, it, alt, modifier.replySize(null, fallback = 120f))
        return
    }
    val open = openPicture()
    val address = remember(link) { Pictures.address(link, ImageAuth.session?.origin, Pictures.CHAT_WIDTH) }
    var pixels by remember(address) { mutableStateOf(PictureSizes[address]) }
    var failed by remember(address) { mutableStateOf(false) }
    var attempt by remember(address) { mutableIntStateOf(0) }
    if (failed) {
        PictureFailed(alt, modifier.replySize(null, fallback = 120f)) {
            failed = false
            attempt++
        }
        return
    }
    Box(
        modifier.replySize(pixels, fallback = 180f).clip(PictureCorner).background(surfaceColors().fill),
        contentAlignment = Alignment.Center,
    ) {
        if (pixels == null) Spinner()
        key(attempt) {
            AsyncImage(
                model = address,
                contentDescription = alt ?: stringResource(R.string.image),
                contentScale = ContentScale.Crop,
                onSuccess = { state ->
                    val size = state.painter.intrinsicSize
                    PictureSizes[address] = size
                    pixels = PictureSizes[address]
                },
                onError = { failed = true },
                modifier = Modifier.fillMaxSize().then(if (open == null) Modifier else Modifier.clickable { open(link) }),
            )
        }
    }
}

/**
 * The size [Pictures.replySize] gives a picture of `pixels` in the width offered, a pixel to a
 * dp; as wide as offered and `fallback` dp tall while its size is unknown. Offered no width (an
 * intrinsic measure), it takes 240 dp.
 */
private fun Modifier.replySize(pixels: Size?, fallback: Float) = layout { measurable, constraints ->
    val offered = if (constraints.hasBoundedWidth) constraints.maxWidth else 240.dp.roundToPx()
    val size = pixels?.let { Pictures.replySize(offered.toFloat(), it.width.dp.toPx(), it.height.dp.toPx(), Pictures.REPLY_MAX_HEIGHT.dp.toPx()) }
    val width = (size?.first?.roundToInt() ?: offered).coerceIn(1, offered.coerceAtLeast(1))
    val height = (size?.second ?: fallback.dp.toPx()).roundToInt()
        .coerceIn(constraints.minHeight, constraints.maxHeight.coerceAtLeast(constraints.minHeight))
    val placeable = measurable.measure(Constraints.fixed(width, height))
    layout(width, height) { placeable.place(0, 0) }
}

/** A picture that did not load: the photo mark and "Image" on the fill, in its frame. A tap tries again. */
@Composable
private fun PictureFailed(alt: String?, modifier: Modifier, retry: () -> Unit) {
    val label = alt?.takeIf { it.isNotBlank() } ?: stringResource(R.string.image)
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier
            .clip(PictureCorner)
            .background(surfaceColors().fill)
            .clickable(onClick = retry)
            .semantics(mergeDescendants = true) { contentDescription = label },
        verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(RomeIcons.Photo, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp))
        Text(stringResource(R.string.image), fontSize = 12.sp, fontWeight = FontWeight.Medium, color = sub)
    }
}

/** The size of a [MediaTile] in a line of text or a table cell, in dp. */
internal val InlineMediaSize = Size(200f, 120f)

/**
 * A video or audio file written as an image, as on iOS: a play button over the file's kind and
 * name, on the fill. A tap opens it as a text link to it does. Under a set's tile the caption
 * names it, so a `captioned` tile shows its kind alone.
 */
@Composable
internal fun MediaTile(link: String, opening: FileOpening, name: String?, modifier: Modifier, captioned: Boolean = false) {
    val links = LocalUriHandler.current
    val kind = stringResource(if (opening == FileOpening.Video) R.string.type_video else R.string.type_audio)
    val named = name?.takeIf { it.isNotBlank() }
    val label = named?.takeUnless { captioned } ?: kind
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val touch = remember { MutableInteractionSource() }
    val pressed by touch.collectIsPressedAsState()
    // The button tightens its corners under a press, as Expressive's own buttons do.
    val corner by animateDpAsState(if (pressed) 14.dp else 24.dp, MaterialTheme.motionScheme.fastSpatialSpec(), label = "play")
    Column(
        modifier
            .clip(PictureCorner)
            .background(surfaceColors().fill)
            .clickable(touch, LocalIndication.current, onClickLabel = stringResource(R.string.play_media), role = Role.Button) { links.openUri(link) }
            .semantics { if (captioned && named != null) contentDescription = named }
            .padding(horizontal = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.size(48.dp).background(sub, RoundedCornerShape(corner)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(RomeIcons.PlayFilled, contentDescription = null, tint = surfaceColors().fill)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(
                if (opening == FileOpening.Video) RomeIcons.Video else RomeIcons.Audio,
                contentDescription = kind.takeIf { it != label },
                tint = sub,
                modifier = Modifier.size(16.dp),
            )
            Text(label, style = MaterialTheme.typography.labelMedium, color = sub, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun Spinner() {
    CircularProgressIndicator(
        modifier = Modifier.size(16.dp),
        strokeWidth = 2.dp,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/**
 * A `pictures` fence in a reply, as on iOS and the web. A grid is two columns of 4:3 tiles,
 * each with its title and note under it in up to two lines each, and one picture alone takes
 * the full width. A list is rows with a 140 dp wide 3:4 picture (180 dp on a wide window) on the left and the whole
 * title and note beside it.
 */
@Composable
fun ReplyPictureSet(set: PictureSet) {
    when (set.layout) {
        PictureLayout.Grid -> {
            val columns = if (set.items.size == 1) 1 else 2
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                for (row in set.items.chunked(columns)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        for (item in row) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                PictureTile(item, aspect = 4f / 3f, modifier = Modifier.fillMaxWidth())
                                Caption(item, lines = 2)
                            }
                        }
                        if (row.size < columns) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }
        PictureLayout.List -> Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
            // A wide window's column has room for bigger pictures, as on an iPad.
            val width = if (LocalWide.current) 180.dp else 140.dp
            for (item in set.items) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    PictureTile(item, aspect = 3f / 4f, modifier = Modifier.width(width))
                    Caption(item, lines = null, modifier = Modifier.weight(1f))
                }
            }
        }
    }
}

/**
 * One picture of a set in a frame of a fixed shape, `aspect` wide for each unit of height,
 * filled and cropped, with 12 dp corners and the host of an outside picture on its corner.
 * One that does not load leaves the frame holding the failed tile, so the set keeps its shape,
 * and a video or audio file is a [MediaTile] in it.
 */
@Composable
private fun PictureTile(item: PictureItem, aspect: Float, modifier: Modifier) {
    ChatLinks.media(item.link)?.let {
        MediaTile(item.link, it, item.title, modifier.aspectRatio(aspect), captioned = true)
        return
    }
    val open = openPicture()
    val origin = ImageAuth.session?.origin
    val address = remember(item.link, origin) { Pictures.address(item.link, origin, Pictures.CHAT_WIDTH) }
    val host = remember(item.link, origin) { Pictures.hostLabel(item.link, origin) }
    var state by remember(address) { mutableIntStateOf(if (PictureSizes[address] != null) LOADED else LOADING) }
    var attempt by remember(address) { mutableIntStateOf(0) }
    val frame = modifier.aspectRatio(aspect)
    if (state == FAILED) {
        PictureFailed(item.title, frame) {
            state = LOADING
            attempt++
        }
        return
    }
    Box(frame.clip(PictureCorner).background(surfaceColors().fill), contentAlignment = Alignment.Center) {
        if (state == LOADING) Spinner()
        key(attempt) {
            AsyncImage(
                model = address,
                contentDescription = item.title.ifEmpty { stringResource(R.string.image) },
                contentScale = ContentScale.Crop,
                onSuccess = {
                    PictureSizes[address] = it.painter.intrinsicSize
                    state = LOADED
                },
                onError = { state = FAILED },
                modifier = Modifier.fillMaxSize().then(if (open == null) Modifier else Modifier.clickable { open(item.link) }),
            )
        }
        if (host != null && state == LOADED) {
            Text(
                host,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(8.dp)
                    .clip(CircleShape)
                    .background(MaterialTheme.colorScheme.surface.copy(alpha = 0.9f))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            )
        }
    }
}

private const val LOADING = 0
private const val LOADED = 1
private const val FAILED = 2

/** A set picture's title, a size under the text and semibold, and its note, smaller in the secondary color. `lines`: at most this many of each, or all. */
@Composable
private fun Caption(item: PictureItem, lines: Int?, modifier: Modifier = Modifier) {
    if (item.title.isEmpty() && item.note.isEmpty()) return
    val size = LocalMarkdownTypography.current.paragraph.fontSize
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (item.title.isNotEmpty()) {
            Text(
                item.title,
                fontSize = (size.value - 1).sp,
                lineHeight = (size.value + 5).sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = lines ?: Int.MAX_VALUE,
                overflow = TextOverflow.Ellipsis,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
        if (item.note.isNotEmpty()) {
            Text(
                item.note,
                fontSize = (size.value - 3).sp,
                lineHeight = (size.value + 2).sp,
                maxLines = lines ?: Int.MAX_VALUE,
                overflow = TextOverflow.Ellipsis,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/**
 * A photo the guardian sent, as on iOS. One alone shows at its own shape inside 320 by 240 dp
 * (a smaller one at its size, a pixel to a dp), 240 by 180 while it loads; one of several is a
 * 132 dp square, cropped. 16 dp corners alone, 12 in a set.
 */
@Composable
fun SentPhoto(address: String, name: String, single: Boolean, onOpen: () -> Unit) {
    if (!single) {
        AsyncImage(
            model = address,
            contentDescription = name,
            contentScale = ContentScale.Crop,
            modifier = Modifier.size(132.dp).clip(PictureCorner).background(surfaceColors().fill).clickable(onClick = onOpen),
        )
        return
    }
    var pixels by remember(address) { mutableStateOf(PictureSizes[address]) }
    val (width, height) = pixels?.let { Pictures.fitted(it.width, it.height, 320f, 240f) } ?: (240f to 180f)
    AsyncImage(
        model = address,
        contentDescription = name,
        contentScale = ContentScale.Crop,
        onSuccess = { state ->
            PictureSizes[address] = state.painter.intrinsicSize
            pixels = PictureSizes[address]
        },
        modifier = Modifier
            .widthIn(max = width.dp)
            .aspectRatio(width / height)
            .clip(RoundedCornerShape(16.dp))
            .background(surfaceColors().fill)
            .clickable(onClick = onOpen),
    )
}
