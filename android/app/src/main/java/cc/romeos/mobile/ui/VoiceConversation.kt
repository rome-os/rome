package cc.romeos.mobile.ui

import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.voice.Call
import cc.romeos.mobile.voice.ConversationState
import cc.romeos.mobile.voice.ConversationStop
import kotlin.math.sin
import kotlin.math.sqrt

/** The Rome's voice conversation as it is now; one that never ran where the phone offers none. */
@Composable
internal fun Workspace.voiceCall(): Call = calls?.call?.collectAsStateWithLifecycle()?.value ?: Call()

/**
 * Whether `store`'s header offers a voice conversation (ios `VoiceConversationOffer`): Chat and
 * topic chats do, a new one's blank page too, but not while the field replies, for the turns go
 * to the chat itself. One at a time: none while one runs anywhere. A blank page waits until its
 * draft can move to the chat the conversation makes, so also while that chat is being made.
 */
@Composable
internal fun Workspace.offersConversation(store: ChatStore): Boolean {
    val available by voiceConversation.collectAsStateWithLifecycle()
    return calls != null && available && store.concierge && store.composer.replyTo == null && (!store.blank || store.composer.movable) && !voiceCall().active
}

/** The bars of a voice conversation's capsule (ios `VoiceConversationCapsule`). */
internal object VoiceBars {
    enum class Shown { Listening, Thinking, Speaking, Muted }

    fun shown(state: ConversationState, muted: Boolean): Shown = when {
        muted -> Shown.Muted
        state == ConversationState.Thinking -> Shown.Thinking
        state == ConversationState.Speaking -> Shown.Speaking
        else -> Shown.Listening
    }

    /** Each bar's share of the loudness, so the row reads as a voice rather than a meter. */
    private val SHAPE = floatArrayOf(0.5f, 0.75f, 1f, 0.82f, 0.95f, 0.7f, 0.55f, 0.85f, 0.62f, 0.72f, 0.48f, 0.58f, 0.36f, 0.3f)
    val COUNT = SHAPE.size

    /**
     * Bar `index`'s height, 0 to 1, at `seconds`, for a loudness already eased from frame to
     * frame. `still`, with animations removed in the system settings, only the color tells.
     */
    fun height(shown: Shown, index: Int, seconds: Float, loudness: Float, still: Boolean): Float = when {
        shown == Shown.Muted -> 0f
        still -> SHAPE[index] * 0.5f
        shown == Shown.Thinking -> {
            val wave = 0.5f + 0.5f * sin(seconds * 2.4f - index * 0.5f)
            0.12f + 0.3f * wave * wave
        }
        else -> sqrt(loudness) * SHAPE[index] * (0.7f + 0.3f * sin(seconds * (8f + index * 0.7f) + index * 1.9f))
    }
}

/**
 * Above the message field during a voice conversation: the mascot and a row of bars on the
 * composer's glass. Listening, the bars follow the guardian's microphone in the text's color;
 * speaking, they follow Rome's voice in the accent's; thinking, a slow wave runs over low dots;
 * muted, they rest, grey. [level] is read once a frame.
 */
@Composable
internal fun VoiceCapsule(call: Call, level: () -> Float, modifier: Modifier = Modifier) {
    val shown = VoiceBars.shown(call.state, call.muted)
    val label = stringResource(
        when (shown) {
            VoiceBars.Shown.Listening -> R.string.voice_conversation_listening
            VoiceBars.Shown.Thinking -> R.string.voice_conversation_thinking
            VoiceBars.Shown.Speaking -> R.string.voice_conversation_speaking
            VoiceBars.Shown.Muted -> R.string.voice_conversation_muted
        },
    )
    val colors = MaterialTheme.colorScheme
    val effects = MaterialTheme.motionScheme.defaultEffectsSpec<Float>()
    val color by animateColorAsState(
        when (shown) {
            VoiceBars.Shown.Speaking -> colors.primary
            VoiceBars.Shown.Muted -> colors.outline
            VoiceBars.Shown.Thinking -> colors.onSurface.copy(alpha = 0.6f)
            VoiceBars.Shown.Listening -> colors.onSurface
        },
        MaterialTheme.motionScheme.defaultEffectsSpec(),
        label = "bars",
    )
    val mascot by animateFloatAsState(if (shown == VoiceBars.Shown.Muted) 0.4f else 1f, effects, label = "mascot")
    val still = !ValueAnimator.areAnimatorsEnabled()
    // Only the drawing reads the time, so a frame redraws the bars and nothing recomposes.
    var time by remember { mutableLongStateOf(0L) }
    val eased = remember { FloatArray(1) }
    if (!still) LaunchedEffect(Unit) { while (true) withFrameMillis { time = it } }
    GlassSurface(
        shape = CircleShape,
        modifier = modifier.testTag("voice-conversation-capsule").clearAndSetSemantics {
            contentDescription = label
            liveRegion = LiveRegionMode.Polite
        },
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.height(48.dp).padding(horizontal = 16.dp),
        ) {
            Mascot(Modifier.width(22.dp).alpha(mascot))
            Canvas(Modifier.size(108.dp, 28.dp)) {
                val seconds = time % 1_000_000 / 1000f
                val reading = if (shown == VoiceBars.Shown.Listening || shown == VoiceBars.Shown.Speaking) level() else 0f
                eased[0] += (reading.coerceIn(0f, 1f) - eased[0]) * 0.35f
                val bar = 4.dp.toPx()
                val step = (size.width - bar) / (VoiceBars.COUNT - 1)
                for (index in 0 until VoiceBars.COUNT) {
                    val tall = bar + (size.height - bar) * VoiceBars.height(shown, index, seconds, eased[0], still).coerceIn(0f, 1f)
                    drawRoundRect(color, Offset(index * step, (size.height - tall) / 2), Size(bar, tall), CornerRadius(bar / 2))
                }
            }
        }
    }
}

/**
 * On a page other than its chat's while a voice conversation runs: it goes on there. The line
 * goes back to that chat, and × ends it, the only end outside that chat but the notification's.
 * While a new topic chat's conversation is still making its chat there is none to go back to.
 * [chat] is the page's own chat, null for a page with none.
 */
@Composable
internal fun VoiceReturnBanner(workspace: Workspace, chat: String?, modifier: Modifier = Modifier) {
    val call = workspace.voiceCall()
    // As it last was, while it slides away.
    var kept by remember { mutableStateOf(call) }
    if (call.runsElsewhere(chat)) kept = call
    val slide = MaterialTheme.motionScheme.defaultSpatialSpec<IntOffset>()
    val fade = MaterialTheme.motionScheme.defaultEffectsSpec<Float>()
    AnimatedVisibility(
        visible = call.runsElsewhere(chat),
        enter = slideInVertically(slide) { -it } + fadeIn(fade),
        exit = slideOutVertically(slide) { -it } + fadeOut(fade),
        modifier = modifier,
    ) {
        val back = stringResource(R.string.voice_conversation_return)
        val end = stringResource(R.string.voice_conversation_end)
        Surface(shape = CircleShape, color = surfaceColors().elevated, shadowElevation = 2.dp) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .clickable(enabled = !kept.makingChat, role = Role.Button, onClick = workspace::returnToConversation)
                        .clearAndSetSemantics { contentDescription = back }
                        .heightIn(min = 48.dp)
                        .padding(start = 14.dp)
                        .testTag("voice-conversation-return"),
                ) {
                    Icon(if (kept.muted) RomeIcons.MicOff else RomeIcons.Voice, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                    Text(
                        stringResource(R.string.voice_conversation_in_progress),
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (!kept.makingChat) {
                        Text(
                            stringResource(R.string.back),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onPrimary,
                            maxLines = 1,
                            modifier = Modifier.background(MaterialTheme.colorScheme.primary, CircleShape).padding(horizontal = 12.dp, vertical = 5.dp),
                        )
                    }
                }
                IconButton(onClick = { workspace.calls?.end() }, modifier = Modifier.testTag("voice-conversation-return-end")) {
                    Icon(RomeIcons.Close, contentDescription = end, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

/** Why the last voice conversation ended on its own, in its chat's field. A blocked microphone's line opens the app's page in the system's Settings. */
@Composable
internal fun VoiceConversationNotice(stop: ConversationStop, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    Text(
        stringResource(conversationNotice(stop)),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = modifier
            .fillMaxWidth()
            .let { if (stop == ConversationStop.MicrophoneBlocked) it.clickable(role = Role.Button) { openAppSettings(context) } else it }
            .semantics { liveRegion = LiveRegionMode.Polite }
            .testTag("voice-conversation-notice"),
    )
}

@StringRes
private fun conversationNotice(stop: ConversationStop): Int = when (stop) {
    ConversationStop.Unavailable -> R.string.voice_conversation_unavailable
    ConversationStop.ListeningFailed -> R.string.voice_conversation_listening_failed
    ConversationStop.SpeakingFailed -> R.string.voice_conversation_speaking_failed
    ConversationStop.ChatRefused -> R.string.voice_conversation_chat_refused
    ConversationStop.TimeLimit -> R.string.voice_conversation_time_limit
    ConversationStop.BadRequest -> R.string.voice_conversation_error
    ConversationStop.Idle -> R.string.voice_conversation_idle
    ConversationStop.MicrophoneBlocked -> R.string.voice_mic_blocked
    ConversationStop.MicrophoneFailed -> R.string.voice_conversation_mic_failed
    ConversationStop.ConnectionLost -> R.string.voice_conversation_connection_lost
    ConversationStop.Interrupted -> R.string.voice_conversation_interrupted
}

private fun openAppSettings(context: Context) {
    runCatching { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:${context.packageName}".toUri())) }
}

/** The screen stays on while a voice conversation runs and the app is in front, as on a call. */
@Composable
internal fun KeepScreenOn(on: Boolean) {
    val view = LocalView.current
    DisposableEffect(view, on) {
        view.keepScreenOn = on
        onDispose { view.keepScreenOn = false }
    }
}
