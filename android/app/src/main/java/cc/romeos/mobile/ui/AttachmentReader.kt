package cc.romeos.mobile.ui

import android.content.Context
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.net.OutgoingFile
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

/** A photo larger than this does not go. */
private const val IMAGE_BYTES = 20 * 1024 * 1024
/** A file larger than this does not go: the instance takes about 90 MB in one message. */
private const val FILE_BYTES = 80 * 1024 * 1024

/** Copies what the guardian picked, or another app shared, into a file of the app's for the composer to hold. */
internal class AttachmentReader(context: Context, private val drafts: DraftStore?) {
    private val app = context.applicationContext

    suspend fun read(uri: Uri, photo: Boolean): Picked {
        val target = drafts?.workingFile() ?: return Picked.Refused(R.string.file_unreadable)
        return try {
            withContext(Dispatchers.IO) {
                read(app, uri, photo, target).also { if (it is Picked.Refused) target.delete() }
            }
        } catch (e: CancellationException) {
            // Cancellation can arrive after the last byte, before the file reaches the editor.
            withContext(NonCancellable + Dispatchers.IO) { target.delete() }
            throw e
        }
    }
}

/**
 * A picked file's bytes, with its name and type. A file over its limit is refused before
 * it is read, as is one the phone cannot read. A JPEG photo loses its location before it
 * goes, as on iOS, and so does a video from the library ([readVideo]).
 */
private suspend fun read(context: Context, uri: Uri, photo: Boolean, target: File): Picked = try {
    val resolver = context.contentResolver
    val type = resolver.getType(uri) ?: "application/octet-stream"
    val image = photo || type.startsWith("image/")
    val limit = if (image) IMAGE_BYTES else FILE_BYTES
    var name = when {
        type.startsWith("video/") -> "video"
        image -> "image"
        else -> "file"
    }
    var size = -1L
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            cursor.getString(0)?.let { name = it }
            if (!cursor.isNull(1)) size = cursor.getLong(1)
        }
    }
    if (photo && type.startsWith("video/")) {
        readVideo(context, uri, name, size, target)
    } else if (photo && !type.startsWith("image/")) {
        // A pasted clip can hold other files beside its pictures.
        Picked.Refused(R.string.file_unreadable)
    } else if (size > limit) {
        Picked.Refused(R.string.too_large)
    } else {
        val copied = resolver.openInputStream(uri)?.use { copyAttachment(it, target, limit.toLong()) }
        when {
            copied == null || copied == 0L -> Picked.Refused(R.string.file_unreadable)
            copied > limit -> Picked.Refused(R.string.too_large)
            else -> {
                if (image && type == "image/jpeg") removeLocation(target)
                if (image && '.' !in name) name += "." + type.substringAfter('/')
                Picked.Ok(PickedFile(OutgoingFile(name, type, target), "file://" + target.absolutePath))
            }
        }
    }
} catch (e: CancellationException) {
    throw e
} catch (_: Exception) {
    target.delete()
    Picked.Refused(R.string.file_unreadable)
}

private fun removeLocation(file: File) {
    val exif = ExifInterface(file.absolutePath)
    for (tag in GPS_TAGS) exif.setAttribute(tag, null)
    exif.saveAttributes()
}

private val GPS_TAGS = listOf(
    ExifInterface.TAG_GPS_LATITUDE, ExifInterface.TAG_GPS_LATITUDE_REF, ExifInterface.TAG_GPS_LONGITUDE,
    ExifInterface.TAG_GPS_LONGITUDE_REF, ExifInterface.TAG_GPS_ALTITUDE, ExifInterface.TAG_GPS_ALTITUDE_REF,
    ExifInterface.TAG_GPS_TIMESTAMP, ExifInterface.TAG_GPS_DATESTAMP, ExifInterface.TAG_GPS_PROCESSING_METHOD,
)
