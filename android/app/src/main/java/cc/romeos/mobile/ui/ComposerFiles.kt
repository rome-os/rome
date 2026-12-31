package cc.romeos.mobile.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.net.OutgoingFile
import java.io.File
import java.io.InputStream
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** A picked file, or why it cannot go. */
internal sealed interface Picked {
    class Ok(val file: PickedFile) : Picked
    class Refused(val why: Int) : Picked
}

/**
 * The composer's picked files and the reads still adding to them, as iOS's ComposerAttachments
 * (reserve / preparing). A read holds its photo slots, which videos take too, from the moment it
 * starts, so two at once (a paste and a keyboard GIF, a camera shot while a paste loads) never
 * pass [limit], and Send waits while one is going ([preparing]), so a picture never misses the message it was
 * added to.
 */
internal class ComposerFiles(
    private val limit: Int = DraftStore.PHOTO_LIMIT,
    private val discard: (List<PickedFile>) -> Unit = {},
) {
    var picked by mutableStateOf<List<PickedFile>>(emptyList())

    var outcome by mutableStateOf<Outcome?>(null)
    val tooLarge: Boolean get() = picked.sumOf { it.file.size } > OutgoingFile.MESSAGE_LIMIT

    fun remove(file: PickedFile) {
        picked = picked - file
        discard(listOf(file))
    }

    /** Photo slots held by reads still going. */
    var preparingPhotos by mutableIntStateOf(0)
        private set

    /** Other files still being read. */
    var preparingFiles by mutableIntStateOf(0)
        private set

    /** A read is still going: Send waits for it. */
    val preparing: Boolean get() = preparingPhotos > 0 || preparingFiles > 0

    /** How many more photos and videos fit, counting the slots reads hold. */
    val photoRoom: Int get() = (limit - photos(picked) - preparingPhotos).coerceAtLeast(0)

    /** How a read ended: the first reason a file could not go, and how many photos and videos did not fit. */
    class Outcome(val refused: Int?, val dropped: Int)

    /**
     * Reads [items] into [picked] on [scope]. Photos go only as many as fit: their slots are held
     * before this returns and given back when the read ends, however it ends. Null when nothing
     * was left to read.
     */
    fun <S> add(
        scope: CoroutineScope,
        items: List<S>,
        photos: Boolean,
        read: suspend (S) -> Picked,
        onDone: (Outcome) -> Unit = {},
    ): Job? {
        val taken = if (photos) items.take(photoRoom) else items
        val cut = items.size - taken.size
        if (taken.isEmpty()) {
            onDone(Outcome(null, cut))
            return null
        }
        hold(photos, taken.size)
        var remaining = taken.size
        val job = scope.launch {
            var refused: Int? = null
            var dropped = cut
            for (item in taken) {
                val result = read(item)
                hold(photos, -1)
                remaining--
                when (result) {
                    is Picked.Refused -> if (refused == null) refused = result.why
                    is Picked.Ok -> {
                        // A draft restored during the read may have filled the remaining slots.
                        if (!isActive || (photos && photos(picked) >= limit)) {
                            discard(listOf(result.file))
                            dropped++
                        } else {
                            picked = picked + result.file
                        }
                    }
                }
                if (!isActive) return@launch
            }
            onDone(Outcome(refused, dropped))
        }
        // However it ends, cancelled before it started too, the slots come back.
        job.invokeOnCompletion { hold(photos, -remaining) }
        return job
    }

    private fun hold(photos: Boolean, count: Int) {
        if (photos) preparingPhotos += count else preparingFiles += count
    }

    private fun photos(files: List<PickedFile>) = files.count { it.file.mimeType.startsWith("image/") || it.file.mimeType.startsWith("video/") }
}

/** A provider can omit or understate the size. Read at most one byte past the limit. */
internal suspend fun copyAttachment(input: InputStream, target: File, limit: Long): Long {
    var count = 0L
    var complete = false
    try {
        target.outputStream().use { out ->
            val buffer = ByteArray(64 * 1024)
            while (count <= limit) {
                currentCoroutineContext().ensureActive()
                val n = input.read(buffer, 0, minOf(buffer.size.toLong(), limit + 1 - count).toInt())
                if (n < 0) break
                count += n
                if (count <= limit) out.write(buffer, 0, n)
            }
        }
        complete = count in 1..limit
        return count
    } finally {
        if (!complete) target.delete()
    }
}
