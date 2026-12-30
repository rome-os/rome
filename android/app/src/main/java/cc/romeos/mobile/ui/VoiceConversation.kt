package cc.romeos.mobile.ui

import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import cc.romeos.mobile.voice.ConversationStop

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
