package cc.romeos.mobile.ui

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.GraphicsContext
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalGraphicsContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Row as TranscriptRow
import coil3.compose.AsyncImage
import coil3.compose.AsyncImagePainter
import java.io.File
import java.io.IOException
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** The picked turns of a chat drawn as one picture, with its PNG for the share sheet (iOS `ChatImage`). */
class ChatImage(val picture: Bitmap, val file: File) {
    /** Puts a copy in the phone's photos. Android 10 and later need no permission for it. */
    suspend fun save(context: Context) = withContext(Dispatchers.IO) {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
            put(MediaStore.MediaColumns.MIME_TYPE, "image/png")
            put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/Rome")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val photos = context.contentResolver
        val uri = photos.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: throw IOException("no photo made")
        try {
            (photos.openOutputStream(uri) ?: throw IOException("unwritable")).use { out -> file.inputStream().use { it.copyTo(out) } }
            photos.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) {
            photos.delete(uri, null, null)
            throw e
        }
    }

    companion object {
        /** The width a chat takes on a phone, in dp, whatever device draws it. */
        const val WIDTH = 375

        /** Pixels to a dp. */
        const val DENSITY = 3f

        /** The tallest image made, in pixels: at [DENSITY] its bitmap takes about 135 MB. A taller chat is drawn at two thirds of it. */
        const val MAX_HEIGHT = 30_000

        val canSave = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

        /** How much a page `height` pixels tall at [DENSITY] shrinks; null when it is too tall even so. */
        fun shrink(height: Int): Float? = listOf(1f, 2f / 3f).firstOrNull { height * it <= MAX_HEIGHT }
    }
}

/**
 * The pictures an image's page waits for. The page is drawn once, so nothing on it may still
 * load; each picture on it says when it starts and how it ends.
 */
class ChatImageLoads {
    private val waiting = mutableSetOf<Any>()
    var failed = false
        private set
    val settled: Boolean get() = waiting.isEmpty()

    fun begin(): Any = Any().also(waiting::add)

    fun end(load: Any, worked: Boolean = true) {
        waiting -= load
        if (!worked) failed = true
    }
}

/** Set while a message is drawn into an image, which does not scroll; null on screen. */
val LocalChatImageLoads = staticCompositionLocalOf<ChatImageLoads?> { null }

/** Tells an image's page about one load, from its first composition until it ends or leaves. On screen it does nothing. */
@Composable
fun rememberChatImageLoad(vararg keys: Any?): (Boolean) -> Unit {
    val loads = LocalChatImageLoads.current ?: return {}
    val load = remember(loads, *keys) { loads.begin() }
    DisposableEffect(load) { onDispose { loads.end(load) } }
    return { worked -> loads.end(load, worked) }
}

/** A picture in a message: Coil's own, which an image of the chat waits for. */
@Composable
fun MessagePicture(
    model: String,
    contentDescription: String?,
    contentScale: ContentScale,
    modifier: Modifier,
    alignment: Alignment = Alignment.Center,
    onSuccess: (AsyncImagePainter.State.Success) -> Unit = {},
    onError: () -> Unit = {},
) {
    val ended = rememberChatImageLoad(model)
    AsyncImage(
        model = model,
        contentDescription = contentDescription,
        contentScale = contentScale,
        alignment = alignment,
        onSuccess = {
            onSuccess(it)
            ended(true)
        },
        onError = {
            onError()
            ended(false)
        },
        modifier = modifier,
    )
}

/**
 * Lays `rows` out as an image's page, off the screen, and draws it once every picture on it has
 * loaded. It ends in `onMade` or `onFailed`, or in neither when it leaves the composition.
 */
@Composable
fun ChatImageStage(rows: List<TranscriptRow>, onMade: (ChatImage) -> Unit, onFailed: (Int) -> Unit) {
    val context = LocalContext.current
    val graphics = LocalGraphicsContext.current
    val background = MaterialTheme.colorScheme.background
    val loads = remember { ChatImageLoads() }
    val page = rememberGraphicsLayer()
    val density = remember { Density(ChatImage.DENSITY, 1f) }
    CompositionLocalProvider(
        LocalDensity provides density,
        LocalChatImageLoads provides loads,
        LocalWide provides false,
        LocalTextSelection provides remember { TextSelection() },
    ) {
        Box(
            Modifier
                // Off the screen, taking no room, as tall as it needs.
                .layout { measurable, _ ->
                    val width = (ChatImage.WIDTH * ChatImage.DENSITY).roundToInt()
                    val placeable = measurable.measure(Constraints(minWidth = width, maxWidth = width))
                    layout(0, 0) { placeable.place(-2 * width, 0) }
                }
                .clearAndSetSemantics { }
                .drawWithContent { page.record { this@drawWithContent.drawContent() } }
                .background(background),
        ) { ChatImagePage(rows) }
    }
    LaunchedEffect(Unit) {
        // A picture that loads can bring another in, so the page is done once it stays quiet for some frames.
        val loaded = withTimeoutOrNull(LOAD_LIMIT_MS) {
            var quiet = 0
            while (quiet < 4 && !loads.failed) {
                withFrameNanos { }
                quiet = if (loads.settled) quiet + 1 else 0
            }
            !loads.failed
        }
        if (loaded != true) return@LaunchedEffect onFailed(R.string.image_picture_failed)
        val shrink = ChatImage.shrink(page.size.height) ?: return@LaunchedEffect onFailed(R.string.image_too_long)
        try {
            onMade(draw(context, graphics, page, shrink))
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            onFailed(R.string.image_failed)
        } catch (_: OutOfMemoryError) {
            onFailed(R.string.image_too_long)
        }
    }
}

private const val LOAD_LIMIT_MS = 60_000L

/** How tall a piece of an image is drawn or shown at once: well under the largest texture any GPU takes. */
internal const val IMAGE_STRIP = 2048

/** Draws `page` strip by strip into one bitmap, and writes its PNG. */
private suspend fun draw(context: Context, graphics: GraphicsContext, page: GraphicsLayer, shrink: Float): ChatImage {
    val width = (page.size.width * shrink).roundToInt()
    val height = (page.size.height * shrink).roundToInt()
    val picture = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(picture)
    val strip = graphics.createGraphicsLayer()
    try {
        for (top in 0 until height step IMAGE_STRIP) {
            strip.record(Density(1f), LayoutDirection.Ltr, IntSize(width, minOf(IMAGE_STRIP, height - top))) {
                translate(top = -top.toFloat()) { scale(shrink, Offset.Zero) { drawLayer(page) } }
            }
            val drawn = strip.toImageBitmap().asAndroidBitmap()
            // The strip is in the GPU's memory, which a plain canvas cannot read.
            val piece = if (drawn.config == Bitmap.Config.HARDWARE) drawn.copy(Bitmap.Config.ARGB_8888, false) else drawn
            canvas.drawBitmap(piece, 0f, top.toFloat(), null)
        }
    } finally {
        graphics.releaseGraphicsLayer(strip)
    }
    picture.setHasAlpha(false)
    return withContext(Dispatchers.IO) {
        // A file of its own: an app may read the one it was handed much later. `pruneOutputs` deletes it after a day.
        val time = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss", Locale.ROOT))
        val file = outputFile(context.cacheDir, "${context.getString(R.string.chat)}-$time.png")
        if (!file.parentFile!!.mkdirs()) throw IOException("no folder")
        file.outputStream().use { if (!picture.compress(Bitmap.CompressFormat.PNG, 100, it)) throw IOException("not written") }
        ChatImage(picture, file)
    }
}

/** The image's page: the messages as the chat shows them, over one line with Rome's mark and its site. */
@Composable
private fun ChatImagePage(rows: List<TranscriptRow>) {
    Column(Modifier.padding(horizontal = 16.dp, vertical = 24.dp)) {
        for ((index, row) in rows.withIndex()) {
            Box(Modifier.padding(top = if (index == 0) 0.dp else rowGap(row))) {
                when (row) {
                    is TranscriptRow.UserText -> UserBubble(row, canReply = false, onReply = {}, onJump = null, onSendAgain = {})
                    is TranscriptRow.AgentText -> AgentBubble(row, canReply = false, onReply = {}, onJump = null, onReport = {}, parseNow = true)
                    else -> Unit
                }
            }
        }
        val ink = MaterialTheme.colorScheme.onBackground
        // In line with the text of a full-width bubble.
        Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, top = 18.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            Row(Modifier.alignByBaseline(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                Mascot(Modifier.height(24.dp), ink = ink)
                Text("Rome", color = ink, fontSize = 18.sp, lineHeight = 24.sp, letterSpacing = 0.sp, fontWeight = FontWeight.SemiBold)
            }
            Text(
                "romeos.cc", Modifier.alignByBaseline(), color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 15.sp, lineHeight = 24.sp, letterSpacing = 0.sp, fontWeight = FontWeight.Medium,
            )
        }
    }
}
