package cc.romeos.mobile.ui

import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.chat.LinkedFile
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.delay

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
internal fun MediaPreview(api: InstanceApi, source: LinkedFile, onFailure: () -> Unit, onOpen: () -> Unit, downloading: Boolean) {
    val context = LocalContext.current
    var currentPlayer by remember { mutableStateOf<ExoPlayer?>(null) }
    var position by remember(source) { mutableLongStateOf(0L) }
    var play by remember(source) { mutableStateOf(true) }
    var warning by remember(source) { mutableStateOf<Int?>(null) }
    LifecycleStartEffect(api, source) {
        val url = api.fileUrl(source.link)
        val factory = OkHttpDataSource.Factory(api.mediaClient(url))
        val media = ProgressiveMediaSource.Factory(factory).createMediaSource(MediaItem.fromUri(url.toString()))
        val active = ExoPlayer.Builder(context).build().apply {
            setAudioAttributes(AudioAttributes.DEFAULT, true)
            setHandleAudioBecomingNoisy(true)
            addListener(object : Player.Listener {
                override fun onPlayerError(error: PlaybackException) = onFailure()

                override fun onTracksChanged(tracks: Tracks) {
                    warning = unsupportedTrack(tracks)
                }
            })
            setMediaSource(media, position)
            playWhenReady = play
            prepare()
        }
        currentPlayer = active
        onStopOrDispose {
            position = active.currentPosition
            play = active.playWhenReady
            currentPlayer = null
            active.release()
        }
    }
    val active = currentPlayer ?: return
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
            if (source.opening == FileOpening.Audio) {
                AudioControls(active)
            } else {
                AndroidView(
                    factory = {
                        PlayerView(it).apply {
                            setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                            setShowNextButton(false)
                            setShowPreviousButton(false)
                            player = active
                            showController()
                        }
                    },
                    update = { it.player = active },
                    onRelease = { it.player = null },
                    modifier = Modifier.fillMaxSize().background(Color.Black),
                )
            }
        }
        warning?.let {
            Text(stringResource(it), modifier = Modifier.padding(top = 8.dp))
            TextButton(onClick = onOpen, enabled = !downloading) { Text(stringResource(R.string.open_in_another_app)) }
        }
    }
}

/** A playable track can keep the player running even when another track type cannot play. */
@androidx.annotation.OptIn(UnstableApi::class)
internal fun unsupportedTrack(tracks: Tracks): Int? {
    fun unsupported(type: Int) = tracks.containsType(type) && !tracks.isTypeSupported(type, true)
    val video = unsupported(C.TRACK_TYPE_VIDEO)
    val audio = unsupported(C.TRACK_TYPE_AUDIO)
    return when {
        video && audio -> R.string.preview_unavailable
        video -> R.string.video_unsupported
        audio -> R.string.audio_unsupported
        else -> null
    }
}

@Composable
private fun AudioControls(player: Player) {
    var duration by remember(player) { mutableLongStateOf(0) }
    var position by remember(player) { mutableLongStateOf(0) }
    var playing by remember(player) { mutableStateOf(false) }
    var buffering by remember(player) { mutableStateOf(true) }
    var seek by remember(player) { mutableStateOf<Float?>(null) }
    LaunchedEffect(player) {
        while (true) {
            duration = player.duration.coerceAtLeast(0)
            position = player.currentPosition
            playing = player.playWhenReady && player.playbackState != Player.STATE_ENDED
            buffering = player.playbackState == Player.STATE_BUFFERING
            delay(200)
        }
    }
    Column(Modifier.padding(horizontal = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(
            RomeIcons.Audio, contentDescription = null, tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.padding(bottom = 24.dp).size(72.dp),
        )
        val slider = remember(duration) { SliderState(trackRange = 0f..duration.coerceAtLeast(1).toFloat()) }
        slider.value = seek ?: position.toFloat()
        Slider(
            state = slider,
            onValueChange = { seek = it },
            onValueChangeFinished = {
                seek?.let {
                    position = it.toLong()
                    player.seekTo(position)
                }
                seek = null
            },
            enabled = duration > 0 && player.isCurrentMediaItemSeekable,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(DateUtils.formatElapsedTime((seek?.toLong() ?: position) / 1000), style = MaterialTheme.typography.labelMedium)
            Text(DateUtils.formatElapsedTime(duration / 1000), style = MaterialTheme.typography.labelMedium)
        }
        FilledIconButton(
            onClick = {
                if (playing) player.pause() else {
                    if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
                    player.play()
                }
            },
            modifier = Modifier.size(56.dp),
        ) {
            when {
                buffering -> CircularProgressIndicator(Modifier.size(24.dp), color = MaterialTheme.colorScheme.onPrimary)
                playing -> Icon(RomeIcons.PauseCircle, stringResource(R.string.action_pause))
                else -> Icon(RomeIcons.Play, stringResource(R.string.play_media))
            }
        }
    }
}
