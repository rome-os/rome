package cc.romeos.mobile.ui

import android.os.SystemClock
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.util.lerp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.voice.Call
import cc.romeos.mobile.voice.ConversationConnection
import kotlinx.coroutines.delay

/** The voice conversation in the chat whose header this is: how it stands, and what the header does to it. */
@Stable
internal class HeaderCall(val now: Call, val setFolded: (Boolean) -> Unit, val toggleMute: () -> Unit, val end: () -> Unit)

/** The voice conversation while it talks in `store`'s chat, whose header shows it. */
@Composable
internal fun Workspace.headerCall(store: ChatStore): HeaderCall? {
    val call = voiceCall()
    val calls = calls?.takeIf { call.runsIn(store.sessionId) } ?: return null
    return HeaderCall(call, calls::setFolded, calls::toggleMute, calls::end)
}

/**
 * How far [VoiceCallCard] has grown out of the header's avatar: 0 is the avatar, 1 the card. A
 * new topic chat's page takes the blank page's place as its call starts, so both pages' headers
 * share one, and the card grows on across the change.
 */
@Stable
internal class CallCardMotion {
    var growth by mutableFloatStateOf(0f)
        private set
    private var velocity = 0f

    /** A header came on screen with its card open or not: as it is, unless the card is on its way. */
    fun shown(open: Boolean) {
        if (open && growth > 0f && growth < 1f) return
        growth = if (open) 1f else 0f
        velocity = 0f
    }

    suspend fun move(open: Boolean) = animate(growth, if (open) 1f else 0f, velocity, spec()) { value, speed ->
        growth = value.coerceIn(0f, 1f)
        velocity = speed
    }

    companion object {
        /** The header's motion as a call opens and folds: about 0.4 s, with no bounce, as on iOS. */
        fun <T> spec(threshold: T? = null): FiniteAnimationSpec<T> = spring(dampingRatio = 1f, stiffness = 224f, visibilityThreshold = threshold)
    }
}

/** The card's measures, from iOS's `VoiceConversationCard`. */
internal object CallCard {
    /** Its width where there is room: a narrow phone's is what is left between the header's buttons. */
    val WIDTH = 264.dp
    /** What it leaves free on each side: the header's edge, a 44 dp button and a gap. */
    val SIDE_ROOM = 12.dp + 44.dp + 8.dp
    /** Between the card and the first message, which fades out there. */
    val GAP = 20.dp
    val RADIUS = 16.dp
}

/**
 * A voice conversation as a card in its chat's header, as on the dashboard and iOS: the avatar
 * grown in place, with the agent, its name, how long the call has run, Mute and End. It stands
 * between the header's buttons, which stay in use. Solid, like the avatar it grows out of. While
 * it folds (not [open]) it is only drawn, so the avatar under it takes taps at once.
 */
@Composable
internal fun VoiceCallCard(
    call: HeaderCall,
    name: String,
    open: Boolean,
    motion: CallCardMotion,
    onFold: () -> Unit,
    modifier: Modifier = Modifier,
    /** An app chat's app icon, drawn at the size given, in place of the mascot. */
    tile: (@Composable (Dp) -> Unit)? = null,
) {
    // A phone on its side has no height for the whole card and the message field.
    val low = compactHeight()
    val figure = if (low) 44.dp else 76.dp
    val top = if (low) 10.dp else 24.dp
    // The figure's height inside the avatar.
    val small = AgentZoom.avatarSize * (if (tile == null) 28f / 50f else 39f / 50f)
    val fill = surfaceColors().elevated
    val hair = surfaceColors().hair
    val taps = if (open) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier.clearAndSetSemantics { }
    Box(
        modifier
            .widthIn(max = CallCard.WIDTH)
            .fillMaxWidth()
            .testTag("voice-conversation-card")
            .graphicsLayer {
                shape = CallCardShape(motion.growth)
                clip = true
                shadowElevation = lerp(3.dp, 12.dp, motion.growth).toPx()
            }
            .drawBehind {
                val outline = CallCardShape(motion.growth).createOutline(size, layoutDirection, this)
                drawOutline(outline, fill)
                drawOutline(outline, hair, style = Stroke(0.5.dp.toPx()))
            }
            .then(taps),
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth().padding(top = top)) {
            Box(
                Modifier.height(figure).graphicsLayer {
                    // As the card grows, from its size and place in the avatar.
                    transformOrigin = TransformOrigin(0.5f, 0f)
                    val scale = lerp(small / figure, 1f, motion.growth)
                    scaleX = scale
                    scaleY = scale
                    translationY = lerp((AgentZoom.avatarSize - small) / 2 - top, 0.dp, motion.growth).toPx()
                },
            ) {
                if (tile != null) Box(Modifier.clip(CircleShape)) { tile(figure) } else Mascot(Modifier.fillMaxHeight(), blinks = true)
            }
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier.graphicsLayer { alpha = rest(motion.growth) }.padding(horizontal = 16.dp),
            ) {
                val style = MaterialTheme.typography.bodyMedium
                Text(
                    name,
                    style = style.copy(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = if (low) 6.dp else 16.dp),
                )
                CallLine(call.now, inCard = true, style.copy(fontSize = 15.sp, lineHeight = 20.sp, color = MaterialTheme.colorScheme.onSurfaceVariant), Modifier.padding(top = if (low) 0.dp else 4.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(28.dp),
                    modifier = Modifier.padding(top = if (low) 6.dp else 20.dp, bottom = if (low) 10.dp else 18.dp),
                ) {
                    val muted = call.now.muted
                    val ink = MaterialTheme.colorScheme.onSurface
                    CallButton(
                        label = stringResource(if (muted) R.string.unmute else R.string.mute),
                        caption = stringResource(R.string.mute).takeUnless { low },
                        fill = if (muted) ink else MaterialTheme.colorScheme.secondaryContainer,
                        onClick = call.toggleMute.takeIf { open },
                    ) { Icon(if (muted) RomeIcons.MicOff else RomeIcons.Mic, contentDescription = null, tint = if (muted) MaterialTheme.colorScheme.surface else ink, modifier = Modifier.size(24.dp)) }
                    CallButton(
                        label = stringResource(R.string.voice_conversation_end),
                        caption = stringResource(R.string.voice_conversation_hang_up).takeUnless { low },
                        fill = MaterialTheme.colorScheme.error,
                        onClick = call.end.takeIf { open },
                    ) { Icon(RomeIcons.CallEnd, contentDescription = null, tint = Color.White, modifier = Modifier.size(24.dp)) }
                }
            }
        }
        if (open) {
            val fold = stringResource(R.string.voice_conversation_fold)
            IconButton(
                onClick = onFold,
                modifier = Modifier.align(Alignment.TopEnd).size(44.dp).graphicsLayer { alpha = rest(motion.growth) }.semantics { contentDescription = fold },
            ) {
                Icon(RomeIcons.Collapse, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
            }
        }
    }
}

/** All but the figure shows once the card has room for it. */
private fun rest(growth: Float) = ((growth - 0.5f) * 2f).coerceIn(0f, 1f)

/** The avatar's disc at the top of the card's place, grown into the card. */
private class CallCardShape(private val growth: Float) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline = with(density) {
        val avatar = AgentZoom.avatarSize.toPx()
        val width = lerp(avatar, size.width, growth)
        val left = (size.width - width) / 2
        val radius = lerp(AgentZoom.avatarSize / 2, CallCard.RADIUS, growth).toPx()
        Outline.Rounded(RoundRect(Rect(left, 0f, left + width, lerp(avatar, size.height, growth)), CornerRadius(radius)))
    }
}

/** A round 48 dp button with its name under it. */
@Composable
private fun CallButton(label: String, caption: String?, fill: Color, onClick: (() -> Unit)?, icon: @Composable () -> Unit) {
    // Off while the card folds, it leaves its taps to the avatar.
    val taps = if (onClick != null) Modifier.clickable(role = Role.Button, interactionSource = null, indication = null, onClick = onClick) else Modifier
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
        modifier = taps.semantics(mergeDescendants = true) { contentDescription = label },
    ) {
        Box(Modifier.size(48.dp).clip(CircleShape).background(fill), contentAlignment = Alignment.Center) { icon() }
        if (caption != null) {
            Text(caption, style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 18.sp), color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, modifier = Modifier.clearAndSetSemantics { })
        }
    }
}

/** What a voice conversation waits on, in place of its time; null once the time shows. The card's own button says it is muted. */
@Composable
internal fun callWords(call: Call, inCard: Boolean): String? = when (call.connection) {
    ConversationConnection.Connecting -> stringResource(R.string.voice_conversation_connecting)
    ConversationConnection.Reconnecting -> stringResource(R.string.voice_conversation_reconnecting)
    ConversationConnection.Connected -> if (call.muted && !inCard) stringResource(R.string.voice_conversation_muted) else null
}

/** What a voice conversation waits on, or how long it has run: in its card, and in the name's place under the avatar while the card is folded. */
@Composable
internal fun CallLine(call: Call, inCard: Boolean, style: TextStyle, modifier: Modifier = Modifier) {
    val words = callWords(call, inCard)
    val startedAt = call.startedAt
    var now by remember { mutableLongStateOf(SystemClock.elapsedRealtime()) }
    if (startedAt != null) LaunchedEffect(startedAt) {
        while (true) {
            now = SystemClock.elapsedRealtime()
            delay(1_000 - (now - startedAt).mod(1_000L))
        }
    }
    Text(
        words ?: callTime(now - (startedAt ?: now)),
        // Figures of one width, so the time holds still as it counts.
        style = style.copy(fontFeatureSettings = "tnum"),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = if (words == null) modifier else modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** "03:42". Rome ends a conversation at 30 minutes. */
internal fun callTime(ms: Long): String {
    val seconds = (ms / 1_000).coerceAtLeast(0)
    return "%02d:%02d".format(java.util.Locale.ROOT, seconds / 60, seconds % 60)
}
