package cc.romeos.mobile.ui

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.isUnspecified
import androidx.compose.ui.geometry.lerp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import cc.romeos.mobile.ImageAuth
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatLinks
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.Picture
import cc.romeos.mobile.chat.Pictures
import cc.romeos.mobile.chat.shareSheet
import cc.romeos.mobile.net.Http
import coil3.compose.AsyncImage
import coil3.compose.AsyncImagePainter
import coil3.request.ImageRequest
import com.mikepenz.markdown.coil3.Coil3ImageTransformerImpl
import com.mikepenz.markdown.model.ImageData
import com.mikepenz.markdown.model.ImageTransformer
import com.mikepenz.markdown.model.ImageWidth
import com.mikepenz.markdown.model.PlaceholderConfig
import java.io.File
import java.util.UUID
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request

/** Opens pictures full screen: a gallery, and the page to start at. `PictureViewerHost` provides it. */
val LocalPictureViewer = staticCompositionLocalOf<(List<Picture>, Int) -> Unit> { { _, _ -> } }

private class ViewerOpen(val pictures: List<Picture>, val start: Int) {
    val hold = DraftStore.holdPictures(pictures)
}

/** Holds the picture viewer for everything in `content`, which opens it through `LocalPictureViewer`. */
@Composable
fun PictureViewerHost(content: @Composable () -> Unit) {
    var open by remember { mutableStateOf<ViewerOpen?>(null) }
    val show = remember {
        { pictures: List<Picture>, start: Int ->
            if (pictures.isNotEmpty()) {
                val previous = open
                open = ViewerOpen(pictures, start.coerceIn(0, pictures.lastIndex))
                previous?.hold?.close()
            }
            Unit
        }
    }
    CompositionLocalProvider(LocalPictureViewer provides show, content = content)
    DisposableEffect(Unit) { onDispose { open?.hold?.close() } }
    open?.let { gallery ->
        PictureViewer(gallery.pictures, gallery.start, onClose = {
            gallery.hold.close()
            open = null
        })
    }
}

/**
 * A reply's pictures: what opens the viewer at a picture, for [ReplyPicture] and
 * [ReplyPictureSet]. A picture in a line of text is drawn by Coil, at the width the chat loads.
 * A video or audio file written as an image is a [MediaTile] and loads nothing.
 */
class ViewerImages(val onOpen: (String) -> Unit) : ImageTransformer {
    @Composable
    override fun transform(link: String): ImageData {
        if (ChatLinks.media(link) != null) return ImageData(MediaSpace)
        val image = Coil3ImageTransformerImpl.transform(Pictures.address(link, ImageAuth.session?.origin, Pictures.CHAT_WIDTH))
        (image.painter as? AsyncImagePainter)?.let { painter ->
            val ended = rememberChatImageLoad(link)
            val state by painter.state.collectAsState()
            LaunchedEffect(state) {
                if (state is AsyncImagePainter.State.Success) ended(true)
                if (state is AsyncImagePainter.State.Error) ended(false)
            }
        }
        return image.copy(modifier = Modifier.clickable { onOpen(link) })
    }

    @Composable
    override fun intrinsicSize(painter: Painter): Size =
        if (painter === MediaSpace) painter.intrinsicSize else Coil3ImageTransformerImpl.intrinsicSize(painter)

    override fun placeholderConfig(
        link: String,
        density: Density,
        containerSize: Size,
        imageWidth: ImageWidth,
        imageSize: Size,
        imageSizeChanged: ((link: String, Size) -> Unit)?,
    ): PlaceholderConfig =
        if (ChatLinks.media(link) != null) PlaceholderConfig(InlineMediaSize)
        else super.placeholderConfig(link, density, containerSize, imageWidth, imageSize, imageSizeChanged)

    /** Stands for a video or audio file: tall enough that the library lifts it out of a line of text, as it does a picture. */
    private object MediaSpace : Painter() {
        override val intrinsicSize = Size(2000f, 1200f)
        override fun DrawScope.onDraw() = Unit
    }
}

/** What a page tells the viewer: it drew its picture, and the size of an original it shows a copy of. */
private data class PageState(val drawn: Boolean, val largeSize: Long?)

/**
 * The pictures of one message, full screen on black: pinch or double-tap to zoom,
 * swipe sideways between them, swipe down or Back to close, share at the top. A file's
 * picture, such as an output's, shows its name between the two (`Picture.title`).
 * A diagram keeps the code block's fill it was drawn on instead of black, as on iOS.
 * A large still picture of the instance's shows at `Pictures.VIEWER_WIDTH` first,
 * with a button that loads its original; sharing always takes the original.
 * As ios/Rome/Features/Chat/Images.swift `PhotoViewer`.
 */
@Composable
internal fun PictureViewer(pictures: List<Picture>, start: Int, download: FilePreview? = null, onClose: () -> Unit) {
    Dialog(
        onDismissRequest = onClose,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val onFill = pictures.getOrNull(start)?.onFill == true
        val backdrop = if (onFill) surfaceColors().fill else Color.Black
        HideStatusBar(lightNavigation = onFill && backdrop.luminance() > 0.5f)
        val context = LocalContext.current
        val density = LocalDensity.current
        val scope = rememberCoroutineScope()
        val origin = ImageAuth.session?.origin
        val pager = rememberPagerState(initialPage = start) { pictures.size }
        var zoomed by remember { mutableStateOf(false) }
        var dragY by remember { mutableFloatStateOf(0f) }
        val pages = remember { mutableStateMapOf<Int, PageState>() }
        val wantsOriginal = remember { mutableStateListOf<Int>() }
        val originals = remember { mutableMapOf<Int, Pair<File, String>>() }
        var sharing by remember { mutableStateOf<Int?>(null) }
        val notices = remember { SnackbarHostState() }
        val resources = LocalResources.current
        val say: (Int) -> Unit = { text -> scope.launch { notices.showSnackbar(resources.getString(text)) } }
        val closeAt = with(density) { 120.dp.toPx() }
        val fadeOver = with(density) { 400.dp.toPx() }
        // Each page starts unzoomed; the one left behind zooms back out.
        LaunchedEffect(pager.currentPage) { zoomed = false }
        // The files earlier shares left; a share in progress elsewhere has had its time.
        LaunchedEffect(Unit) { withContext(Dispatchers.IO) { PictureFiles.folder(context).deleteRecursively() } }

        fun sendFile(item: FilePreview, share: Boolean) {
            openInApp(context, item.source, item.file, share)?.let(say)
        }
        val share: (Int) -> Unit = share@{ index ->
            if (download != null) {
                sendFile(download, share = true)
                return@share
            }
            if (sharing != null) return@share
            sharing = index
            scope.launch {
                try {
                    val original = originals[index] ?: PictureFiles.original(context, pictures[index], origin)?.also { originals[index] = it }
                    if (original == null) {
                        say(R.string.too_large_open)
                    } else {
                        PictureFiles.share(context, original.first, original.second)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    say(R.string.file_failed)
                } finally {
                    sharing = null
                }
            }
        }

        Box(
            Modifier
                .fillMaxSize()
                .background(backdrop.copy(alpha = 1f - min(0.7f, abs(dragY) / fadeOver)))
                .draggable(
                    orientation = Orientation.Vertical,
                    enabled = !zoomed,
                    state = rememberDraggableState { delta -> dragY += delta },
                    onDragStopped = {
                        if (abs(dragY) > closeAt) {
                            onClose()
                        } else {
                            animate(dragY, 0f, animationSpec = spring(dampingRatio = 0.85f, stiffness = 400f)) { value, _ -> dragY = value }
                        }
                    },
                ),
        ) {
            HorizontalPager(
                state = pager,
                userScrollEnabled = !zoomed,
                beyondViewportPageCount = 1,
                modifier = Modifier.fillMaxSize().offset { IntOffset(0, dragY.roundToInt()) },
            ) { index ->
                ViewerPage(
                    picture = pictures[index],
                    origin = origin,
                    current = index == pager.currentPage,
                    wantsOriginal = index in wantsOriginal,
                    onState = { pages[index] = it },
                    openOriginal = download?.let { item -> { sendFile(item, share = false) } },
                    onZoomed = { zoomed = it },
                )
            }
            if (dragY == 0f) {
                val current = pager.currentPage
                val page = pages[current]
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                ) {
                    ViewerButton(RomeIcons.Close, stringResource(R.string.close), onClose)
                    // A file's name, as its sheet shows it; it follows the page a swipe turns to.
                    val title = pictures.getOrNull(current)?.title
                    if (title != null) {
                        Box(Modifier.weight(1f).padding(horizontal = 12.dp)) { ViewerTitle(title) }
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                    if (sharing == current) {
                        Surface(shape = CircleShape, color = colorResource(R.color.viewerButton), modifier = Modifier.size(44.dp)) {
                            Box(contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(18.dp), color = Color.White, strokeWidth = 2.dp)
                            }
                        }
                    } else if (page?.drawn == true || download != null) {
                        ViewerButton(RomeIcons.Share, stringResource(R.string.share)) { share(current) }
                    } else {
                        // Share's place, so a long name does not shorten when it comes.
                        Spacer(Modifier.size(44.dp))
                    }
                }
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                    modifier = Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.safeDrawing).padding(bottom = 16.dp),
                ) {
                    SnackbarHost(notices)
                    val large = page?.largeSize
                    if (large != null && current !in wantsOriginal) {
                        Pill(stringResource(R.string.view_original, Pictures.megabytes(large))) { wantsOriginal += current }
                    }
                    if (pictures.size > 1) PageDots(current, pictures.size)
                }
            }
        }
    }
}

/** No status bar over a picture, as on iOS; a swipe from the top shows it for a moment. */
@Composable
private fun HideStatusBar(lightNavigation: Boolean) {
    val view = LocalView.current
    DisposableEffect(view) {
        val window = (view.parent as? DialogWindowProvider)?.window
        if (window != null) {
            WindowCompat.getInsetsController(window, view).apply {
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                isAppearanceLightNavigationBars = lightNavigation
                hide(WindowInsetsCompat.Type.statusBars())
            }
        }
        onDispose {}
    }
}

@Composable
private fun ViewerButton(icon: ImageVector, label: String, onClick: () -> Unit) {
    Surface(onClick = onClick, shape = CircleShape, color = colorResource(R.color.viewerButton), modifier = Modifier.size(44.dp)) {
        Box(contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = label, tint = Color.White, modifier = Modifier.size(22.dp))
        }
    }
}

/**
 * A file's name at the viewer's top: the type and one line a file's sheet titles it with,
 * on the buttons' fill so a light picture under it cannot wash it out.
 */
@Composable
private fun ViewerTitle(text: String) {
    Surface(shape = CircleShape, color = colorResource(R.color.viewerButton)) {
        Box(Modifier.heightIn(min = 44.dp).padding(horizontal = 16.dp), contentAlignment = Alignment.CenterStart) {
            Text(text, color = Color.White, style = MaterialTheme.typography.titleLarge, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        }
    }
}

@Composable
private fun Pill(text: String, onClick: () -> Unit) {
    Surface(onClick = onClick, shape = CircleShape, color = colorResource(R.color.viewerPill)) {
        Text(text, color = Color.White, modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp))
    }
}

/**
 * Which page shows: a dot each, or "3 / 12" past ten, on a capsule of the pills'
 * fill so a light picture under them cannot wash them out.
 */
@Composable
private fun PageDots(current: Int, count: Int) {
    val label = stringResource(R.string.page_of, current + 1, count)
    Surface(shape = CircleShape, color = colorResource(R.color.viewerPill), modifier = Modifier.semantics(mergeDescendants = true) { contentDescription = label }) {
        if (count > 10) {
            Text("${current + 1} / $count", color = Color.White.copy(alpha = 0.8f), modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)) {
                repeat(count) { index ->
                    Box(Modifier.size(7.dp).background(Color.White.copy(alpha = if (index == current) 1f else 0.35f), CircleShape))
                }
            }
        }
    }
}

/**
 * One page: the picture, fitted, at up to twice the screen. What the chat drew
 * shows while it loads. A picture on a route of the instance's that makes copies says
 * its size first (HEAD), so a large still one loads its `Pictures.VIEWER_WIDTH` copy
 * until `wantsOriginal`.
 */
@Composable
private fun ViewerPage(
    picture: Picture,
    origin: String?,
    current: Boolean,
    wantsOriginal: Boolean,
    onState: (PageState) -> Unit,
    openOriginal: (() -> Unit)?,
    onZoomed: (Boolean) -> Unit,
) {
    val context = LocalContext.current
    val address = remember(picture, origin) { Pictures.address(picture.link, origin, null) }
    // Only a route that makes a smaller copy can show one, so only it is asked the original's size first.
    val copies = Pictures.makesCopies(address, origin)
    var head by remember(address) { mutableStateOf<PictureFiles.Head?>(null) }
    var headRead by remember(address) { mutableStateOf(!copies) }
    LaunchedEffect(address) {
        if (copies) {
            head = PictureFiles.head(address)
            headRead = true
        }
    }
    val large = head?.let { Pictures.isLarge(it.size, it.type) } == true
    val src = when {
        !headRead -> null
        large && !wantsOriginal && origin != null -> Pictures.sized(address, origin, Pictures.VIEWER_WIDTH)
        else -> address
    }
    // The address that last drew: it stays under a load that replaces it.
    var shown by remember(address) { mutableStateOf<String?>(null) }
    var failed by remember(address) { mutableStateOf(false) }
    var attempt by remember(address) { mutableIntStateOf(0) }
    val zoom = remember { Zoom() }
    LaunchedEffect(shown, large, wantsOriginal) {
        onState(PageState(drawn = shown != null, largeSize = if (large && !wantsOriginal) head?.size else null))
    }
    LaunchedEffect(current) {
        if (current) snapshotFlow { zoom.zoomed }.collect(onZoomed) else zoom.reset()
    }
    val window = LocalWindowInfo.current.containerSize
    val maxPixels = (max(window.width, window.height) * 2).coerceIn(1200, 4096)

    Box(
        Modifier
            .fillMaxSize()
            // A diagram keeps 16 dp of its fill around it, as on iOS.
            .then(if (picture.onFill) Modifier.padding(16.dp) else Modifier)
            .zoomGestures(zoom),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.fillMaxSize().zoomLayer(zoom),
        ) {
            // A thumb that is the original itself would load it twice, and past the opening's own cache.
            val under = shown ?: picture.thumb.takeIf { it != src }
            if (shown != src && under != null) {
                AsyncImage(model = under, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize())
            }
            if (src != null) {
                key(src, attempt) {
                    AsyncImage(
                        model = remember(src, attempt) {
                            ImageRequest.Builder(context).data(src).size(maxPixels).apply {
                                // A file that can change at its address: never what an earlier opening kept,
                                // nor a 404 an earlier try cached, so Try again asks again. Keys, not a disabled
                                // disk cache, so Coil still streams a large original to disk.
                                picture.session?.let { session ->
                                    val key = "$src#$session#$attempt"
                                    memoryCacheKey(key)
                                    diskCacheKey(key)
                                }
                            }.build()
                        },
                        contentDescription = picture.name,
                        contentScale = ContentScale.Fit,
                        onSuccess = {
                            zoom.image = it.painter.intrinsicSize
                            shown = src
                            failed = false
                        },
                        onError = { failed = true },
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
        when {
            failed && openOriginal != null -> Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(stringResource(R.string.preview_unavailable), color = Color.White)
                Pill(stringResource(R.string.open_in_another_app), openOriginal)
            }
            failed -> Box(Modifier.align(Alignment.BottomCenter).padding(bottom = 96.dp)) {
                Pill(stringResource(R.string.try_again)) {
                    failed = false
                    attempt++
                }
            }
            shown != src -> CircularProgressIndicator(
                Modifier.align(Alignment.Center).size(22.dp),
                color = Color.White.copy(alpha = 0.7f),
                strokeWidth = 2.dp,
            )
        }
    }
}

@Composable
internal fun Modifier.zoomGestures(zoom: Zoom): Modifier {
    val scope = rememberCoroutineScope()
    return this
        .onSizeChanged { zoom.size = it }
        .pointerInput(Unit) { detectTapGestures(onDoubleTap = { point -> scope.launch { zoom.toggle(point) } }) }
        .pointerInput(Unit) {
            // Two fingers zoom; one moves a zoomed picture. A single finger on an
            // unzoomed picture is left to the pager and to swipe-down.
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false)
                do {
                    val event = awaitPointerEvent()
                    if (event.changes.count { it.pressed } >= 2 || zoom.zoomed) {
                        val change = event.calculateZoom()
                        val pan = event.calculatePan()
                        if (change != 1f || pan != Offset.Zero) {
                            zoom.transform(event.calculateCentroid(useCurrent = false), pan, change)
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                    }
                } while (event.changes.any { it.pressed })
            }
        }
}

internal fun Modifier.zoomLayer(zoom: Zoom): Modifier = graphicsLayer {
    scaleX = zoom.scale
    scaleY = zoom.scale
    translationX = zoom.offset.x
    translationY = zoom.offset.y
}

/** A page's zoom: 1× to 4× about where the fingers are, held so the picture never leaves its edges. */
@Stable
internal class Zoom {
    var scale by mutableFloatStateOf(1f)
        private set
    var offset by mutableStateOf(Offset.Zero)
        private set

    /** The page's size, and the picture's own, which it fits inside. */
    var size = IntSize.Zero
    var image = Size.Unspecified

    val zoomed: Boolean get() = scale > 1.01f

    fun transform(centroid: Offset, pan: Offset, change: Float) {
        val to = (scale * change).coerceIn(1f, MAX)
        offset = bounded(to, about(centroid, scale, to, offset) + pan)
        scale = to
    }

    fun reset() {
        scale = 1f
        offset = Offset.Zero
    }

    /** Double tap: in to `DOUBLE_TAP`× at the tap, or back out. */
    suspend fun toggle(point: Offset) {
        val fromScale = scale
        val fromOffset = offset
        val toScale = if (zoomed) 1f else DOUBLE_TAP
        val toOffset = if (zoomed) Offset.Zero else bounded(toScale, about(point, 1f, toScale, Offset.Zero))
        animate(0f, 1f, animationSpec = tween(250)) { t, _ ->
            scale = lerp(fromScale, toScale, t)
            offset = lerp(fromOffset, toOffset, t)
        }
    }

    /** The offset that keeps the picture's point under `point` there as the scale goes `from` → `to`. */
    private fun about(point: Offset, from: Float, to: Float, offset: Offset): Offset {
        val center = Offset(size.width / 2f, size.height / 2f)
        val spot = (point - center - offset) / from
        return point - center - spot * to
    }

    private fun bounded(scale: Float, offset: Offset): Offset {
        val fitted = fitted()
        val x = max(0f, (fitted.width * scale - size.width) / 2)
        val y = max(0f, (fitted.height * scale - size.height) / 2)
        return Offset(offset.x.coerceIn(-x, x), offset.y.coerceIn(-y, y))
    }

    private fun fitted(): Size {
        val page = Size(size.width.toFloat(), size.height.toFloat())
        if (image.isUnspecified || image.width <= 0f || image.height <= 0f || page.width <= 0f) return page
        val factor = min(page.width / image.width, page.height / image.height)
        return Size(image.width * factor, image.height * factor)
    }

    companion object {
        const val MAX = 4f
        const val DOUBLE_TAP = 2.5f
    }
}

/**
 * The viewer's files: a picture's size before it loads, and its original in the app's
 * cache for a share, named for what it is. Requests to the open Rome carry its session
 * (`ImageAuth`), as the chat's pictures do.
 */
internal object PictureFiles {
    private val http get() = Http.pictures

    data class Head(val size: Long?, val type: String?)

    fun folder(context: Context) = File(context.cacheDir, "pictures")

    /** What the instance says of a picture's original; null when it does not say. */
    suspend fun head(url: String): Head? = withContext(Dispatchers.IO) {
        runCatching {
            http.newCall(Request.Builder().url(url).head().build()).execute().use { response ->
                if (!response.isSuccessful) return@use null
                Head(response.header("Content-Length")?.toLongOrNull(), response.header("Content-Type")?.substringBefore(';')?.trim())
            }
        }.getOrNull()
    }

    /** The picture's original in a folder of its own, with its type; null past `Pictures.SHARE_LIMIT`. */
    suspend fun original(context: Context, picture: Picture, origin: String?): Pair<File, String>? = withContext(Dispatchers.IO) {
        val dir = File(folder(context), UUID.randomUUID().toString()).apply { mkdirs() }
        val download = File(dir, "download")
        val address = Pictures.address(picture.link, origin, null)
        val declared: String?
        val picked = picture.picked
        if (picked != null) {
            declared = picked.mimeType
            if (!copy(picked.content.inputStream(), download)) return@withContext null
        } else if (address.startsWith("content:") || address.startsWith("file:")) {
            val uri = android.net.Uri.parse(address)
            if (address.startsWith("file:") && uri.path?.let { DiagramRenderer.owns(context, File(it)) } != true) {
                throw java.io.IOException("not a diagram")
            }
            declared = context.contentResolver.getType(uri)
            val input = context.contentResolver.openInputStream(uri) ?: throw java.io.IOException("unreadable")
            if (!copy(input, download)) return@withContext null
        } else {
            val response = http.newCall(Request.Builder().url(address).build()).execute()
            declared = response.use {
                if (!it.isSuccessful) throw java.io.IOException("HTTP ${it.code}")
                if (it.body.contentLength() > Pictures.SHARE_LIMIT) return@withContext null
                if (!copy(it.body.byteStream(), download)) return@withContext null
                it.header("Content-Type")?.substringBefore(';')?.trim()
            }
        }
        // What the bytes are, not what their link says.
        val sniffed = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            .also { BitmapFactory.decodeFile(download.path, it) }.outMimeType
        val type = sniffed ?: declared?.takeIf { it.startsWith("image/") } ?: "image/jpeg"
        val file = File(dir, Pictures.fileName(picture.name, type))
        if (!download.renameTo(file)) throw java.io.IOException("rename failed")
        file to type
    }

    /** Copies `input` into `file`; false past `Pictures.SHARE_LIMIT`. */
    private fun copy(input: java.io.InputStream, file: File): Boolean = input.use { source ->
        file.outputStream().use { out ->
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = source.read(buffer)
                if (n < 0) break
                total += n
                if (total > Pictures.SHARE_LIMIT) return false
                out.write(buffer, 0, n)
            }
        }
        true
    }

    /** The system share sheet, with the file itself: save it, send it, and so on. */
    fun share(context: Context, file: File, type: String) {
        val uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)
        val send = Intent(Intent.ACTION_SEND)
            .setType(type)
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(file.name, uri)
        context.startActivity(shareSheet(context, send))
    }
}
