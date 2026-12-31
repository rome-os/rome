package cc.romeos.mobile.ui

import android.content.Context
import android.media.MediaCodecInfo
import android.media.MediaMetadataRetriever
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.AudioEncoderSettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.InAppMp4Muxer
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.net.OutgoingFile
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A video from the library goes as at most this, as on iOS. */
internal const val VIDEO_BYTES = 20L * 1024 * 1024
private const val AUDIO_BITRATE = 128_000

/** What a video is compressed to: its picture's short side in pixels, and its bits a second. */
internal data class VideoQuality(val shortSide: Int, val bitrate: Int)

/** The quality at which a video this long fits [VIDEO_BYTES], with a tenth to spare; null when it is too long to look like anything. */
internal fun videoQuality(durationMs: Long): VideoQuality? {
    if (durationMs <= 0) return null
    val bitrate = (VIDEO_BYTES * 8 * 1000 * 9 / 10 / durationMs - AUDIO_BITRATE).coerceAtMost(5_000_000).toInt()
    return when {
        bitrate >= 1_500_000 -> VideoQuality(720, bitrate)
        bitrate >= 400_000 -> VideoQuality(480, bitrate)
        else -> null
    }
}

/**
 * Writes the video at `uri` into `target` as an MP4 without its location. One of up to
 * [VIDEO_BYTES] keeps its picture and sound as they are; a larger one is compressed. `size` is
 * negative when the library does not say it.
 */
internal suspend fun readVideo(context: Context, uri: Uri, name: String, size: Long, target: File): Picked {
    if (size <= VIDEO_BYTES) export(context, uri, target, null)
    if (size > VIDEO_BYTES || target.length() > VIDEO_BYTES) {
        val (durationMs, shortSide) = measure(context, uri)
        var quality = videoQuality(durationMs) ?: return Picked.Refused(R.string.too_large)
        if (shortSide > 0) quality = quality.copy(shortSide = minOf(quality.shortSide, shortSide))
        export(context, uri, target, quality)
        // An encoder may not keep to the bitrate it was asked for: ask once more for less, by as much as it went over.
        if (target.length() > VIDEO_BYTES) {
            export(context, uri, target, quality.copy(bitrate = (quality.bitrate * 9 / 10 * VIDEO_BYTES / target.length()).toInt()))
        }
        if (target.length() > VIDEO_BYTES) return Picked.Refused(R.string.too_large)
    }
    val file = OutgoingFile(name.substringBeforeLast('.') + ".mp4", MimeTypes.VIDEO_MP4, target)
    return Picked.Ok(PickedFile(file, "file://" + target.absolutePath))
}

/** How long a video is, and its picture's short side; 0 for what it does not say. */
private fun measure(context: Context, uri: Uri): Pair<Long, Int> {
    val video = MediaMetadataRetriever()
    try {
        video.setDataSource(context, uri)
        fun read(key: Int) = video.extractMetadata(key)?.toLongOrNull() ?: 0
        val sides = listOf(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH, MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
        return read(MediaMetadataRetriever.METADATA_KEY_DURATION) to sides.minOf(::read).toInt()
    } finally {
        video.release()
    }
}

/** Copies the video into a new MP4, or encodes it again at `quality`. It throws when the phone cannot. */
@OptIn(UnstableApi::class)
private suspend fun export(context: Context, uri: Uri, target: File, quality: VideoQuality?) = withContext(Dispatchers.Main) {
    val done = CompletableDeferred<Unit>()
    val builder = Transformer.Builder(context)
        // Where it was filmed, and whatever else the camera noted.
        .setMuxerFactory(InAppMp4Muxer.Factory { it.clear() })
        .addListener(object : Transformer.Listener {
            override fun onCompleted(composition: Composition, result: ExportResult) {
                done.complete(Unit)
            }

            override fun onError(composition: Composition, result: ExportResult, exception: ExportException) {
                done.completeExceptionally(exception)
            }
        })
    val item = EditedMediaItem.Builder(MediaItem.fromUri(uri))
    if (quality != null) {
        // At a constant bitrate: Android 12 and later raise a low variable one to a floor, and the video no longer fits.
        val video = VideoEncoderSettings.Builder().setBitrate(quality.bitrate).setBitrateMode(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
        builder.setVideoMimeType(MimeTypes.VIDEO_H264).setAudioMimeType(MimeTypes.AUDIO_AAC).setEncoderFactory(
            DefaultEncoderFactory.Builder(context)
                .setRequestedVideoEncoderSettings(video.build())
                .setRequestedAudioEncoderSettings(AudioEncoderSettings.Builder().setBitrate(AUDIO_BITRATE).build())
                .build(),
        )
        item.setEffects(Effects(emptyList(), listOf(Presentation.createForShortSide(quality.shortSide))))
    }
    val transformer = builder.build()
    try {
        transformer.start(item.build(), target.absolutePath)
        done.await()
    } finally {
        // Nothing once it has ended. It is only ever called on the thread that started it.
        transformer.cancel()
    }
}
