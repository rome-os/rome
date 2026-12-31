package cc.romeos.mobile.ui

import android.os.SystemClock
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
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
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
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
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.roundToIntRect
import androidx.compose.ui.unit.sp
import androidx.compose.ui.util.lerp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Part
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

/** The card's measures, the same as iOS's. */
internal object CallCard {
    /** The card's bar is as long as the message field on a phone. On a wider screen the field runs on, and the bar keeps Mute and End close. */
    val WIDTH = 440.dp
    val SIDE = 16.dp
    /** The bar's top under the avatar's: the figure stands on it, between the header's buttons. */
    val BAR_TOP = 62.dp
    /** The bar's height; larger text makes it taller. */
    val BAR = 68.dp
    /** Between the bar and the first message, at rest. */
    val GAP = 20.dp
    /** From the bar's end to its button, the same as above and below it. */
    val INSET = 10.dp
}

/**
 * A voice conversation as a card in its chat's header, as on iOS: the avatar's disc drawn out into
 * a bar as long as the message field, with the agent standing on it, its name and how long the call
 * has run in the middle, Mute at one end and End at the other. A tap on the middle or the agent
 * folds it back. The header's buttons, beside the agent, stay in use. While it folds (not [open])
 * it is only drawn, so the avatar under it takes taps at once.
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
    // The buttons ride the bar's ends out of the folded header's place, status line and all: until
    // they are clear of it, the second tap of a double tap there could end the call.
    val apart by remember(motion) { derivedStateOf { motion.growth > 0.95f } }
    Box(
        modifier
            .widthIn(max = CallCard.WIDTH)
            .fillMaxWidth()
            .testTag("voice-conversation-card")
            .then(if (open) Modifier else Modifier.clearAndSetSemantics { }),
    ) {
        CallBar(motion, open, Modifier.matchParentSize())
        val touch = remember { MutableInteractionSource() }
        val pressed by touch.collectIsPressedAsState()
        val folds = if (open) {
            Modifier.clickable(touch, indication = null, onClickLabel = stringResource(R.string.voice_conversation_fold), role = Role.Button, onClick = onFold)
        } else {
            Modifier
        }
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.align(Alignment.Center).padding(horizontal = CallCard.INSET + BUTTON).fillMaxWidth().testTag("voice-conversation-fold").then(folds),
        ) {
            CallFigure(motion, tile, Modifier.height(CallCard.BAR_TOP))
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
                modifier = Modifier
                    .graphicsLayer {
                        alpha = rest(motion.growth)
                        translationY = lerp((AgentZoom.avatarSize - CallCard.BAR) / 2 - CallCard.BAR_TOP, 0.dp, motion.growth).toPx()
                    }
                    .heightIn(min = CallCard.BAR).padding(horizontal = 6.dp, vertical = 8.dp).alpha(if (pressed) 0.55f else 1f),
            ) {
                val style = MaterialTheme.typography.bodyMedium
                val quiet = MaterialTheme.colorScheme.onSurfaceVariant
                Row(verticalAlignment = Alignment.CenterVertically) {
                    // As wide as the arrow, so the name itself stands in the middle.
                    Spacer(Modifier.width(ARROW))
                    Text(
                        name,
                        style = style.copy(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Icon(RomeIcons.ChevronUp, contentDescription = null, tint = quiet, modifier = Modifier.size(ARROW))
                }
                CallLine(call.now, inCard = true, style.copy(fontSize = 15.sp, lineHeight = 20.sp, color = quiet))
            }
        }
        Row(
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .matchParentSize()
                .layout { measurable, constraints ->
                    val bar = callBar(Size(constraints.maxWidth.toFloat(), constraints.maxHeight.toFloat()), motion.growth).roundToIntRect()
                    val ends = measurable.measure(Constraints.fixed(bar.width, bar.height))
                    layout(constraints.maxWidth, constraints.maxHeight) { ends.place(bar.topLeft) }
                }
                .graphicsLayer { alpha = rest(motion.growth) }
                .padding(horizontal = CallCard.INSET),
        ) {
            val muted = call.now.muted
            val ink = MaterialTheme.colorScheme.onSurface
            CallButton(
                label = stringResource(if (muted) R.string.unmute else R.string.mute),
                fill = when {
                    muted -> ink
                    // The dark bar is lighter than the page, and its button a step above it.
                    isSystemInDarkTheme() -> settingsColors().fill
                    else -> MaterialTheme.colorScheme.secondaryContainer
                },
                shown = open && apart,
                // Nothing runs yet that could be muted.
                enabled = !call.now.waiting,
                onClick = call.toggleMute,
            ) { Icon(if (muted) RomeIcons.MicOff else RomeIcons.Mic, contentDescription = null, tint = if (muted) MaterialTheme.colorScheme.surface else ink, modifier = Modifier.size(24.dp)) }
            CallButton(
                label = stringResource(R.string.voice_conversation_end),
                fill = MaterialTheme.colorScheme.error,
                shown = open && apart,
                onClick = call.end,
            ) { Icon(RomeIcons.CallEnd, contentDescription = null, tint = Color.White, modifier = Modifier.size(24.dp)) }
        }
    }
}

private val BUTTON = 48.dp
private val ARROW = 20.dp

/** All but the figure shows once the card has room for it. */
private fun rest(growth: Float) = ((growth - 0.5f) * 2f).coerceIn(0f, 1f)

/** The card's surface: the avatar's disc at the top, drawn out into the bar at the foot. Open, it keeps its taps from what is under it. */
@Composable
private fun CallBar(motion: CallCardMotion, open: Boolean, modifier: Modifier) {
    val disc = surfaceColors().elevated
    val panel = holdColors().panel
    val hair = surfaceColors().hair
    Spacer(
        modifier
            .graphicsLayer {
                shape = CallBarShape(motion.growth)
                clip = true
                shadowElevation = lerp(3.dp, 8.dp, motion.growth).toPx()
            }
            .drawBehind {
                val outline = CallBarShape(motion.growth).createOutline(size, layoutDirection, this)
                drawOutline(outline, lerp(disc, panel, motion.growth))
                drawOutline(outline, hair, style = Stroke(0.5.dp.toPx()))
            }
            .then(if (open) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier),
    )
}

/** Where the bar is in a card of [size]: the avatar's disc at the top at 0, the whole bar at 1. */
private fun Density.callBar(size: Size, growth: Float): Rect {
    val avatar = AgentZoom.avatarSize.toPx()
    val width = lerp(avatar, size.width, growth)
    val left = (size.width - width) / 2
    return Rect(left, CallCard.BAR_TOP.toPx() * growth, left + width, lerp(avatar, size.height, growth))
}

private class CallBarShape(private val growth: Float) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline = with(density) {
        val radius = lerp(AgentZoom.avatarSize / 2, CallCard.BAR / 2, growth).toPx()
        Outline.Rounded(RoundRect(callBar(size, growth), CornerRadius(radius)))
    }
}

/** The agent on the bar, grown from its size and place in the avatar. The mascot's feet reach just into the bar, so no line shows between them. */
@Composable
private fun CallFigure(motion: CallCardMotion, tile: (@Composable (Dp) -> Unit)?, modifier: Modifier) {
    val figure = if (tile == null) 58.3.dp else 54.dp
    val sinks = if (tile == null) 0.5.dp else 0.dp
    // Its height inside the avatar.
    val small = AgentZoom.avatarSize * (if (tile == null) 28f / 50f else 39f / 50f)
    // The mascot's head leans right of its body: this centers the two.
    val leans = if (tile == null) (-1.25).dp else 0.dp
    // Its name is said beside it; an app without an icon draws a letter.
    Box(modifier.clearAndSetSemantics { }, contentAlignment = Alignment.BottomCenter) {
        Box(
            Modifier.offset(y = sinks).height(figure).graphicsLayer {
                transformOrigin = TransformOrigin(0.5f, 0f)
                val scale = lerp(small / figure, 1f, motion.growth)
                scaleX = scale
                scaleY = scale
                translationX = leans.toPx() * motion.growth
                translationY = lerp((AgentZoom.avatarSize - small) / 2 - (CallCard.BAR_TOP + sinks - figure), 0.dp, motion.growth).toPx()
                if (tile != null) {
                    // Round in the avatar, an app's square on the bar.
                    shape = RoundedCornerShape(lerp(figure / 2, 13.dp, motion.growth))
                    clip = true
                }
            },
        ) {
            if (tile != null) tile(figure) else Mascot(Modifier.fillMaxHeight(), blinks = true)
        }
    }
}

/** A round button at an end of the bar. Not [shown] while the card folds, it leaves its taps to the avatar. */
@Composable
private fun CallButton(label: String, fill: Color, shown: Boolean, onClick: () -> Unit, enabled: Boolean = true, icon: @Composable () -> Unit) {
    val touch = remember { MutableInteractionSource() }
    val pressed by touch.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed) 0.9f else 1f, label = "press")
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(BUTTON)
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
            }
            .alpha(if (enabled) 1f else 0.4f)
            .clip(CircleShape)
            .background(fill)
            .then(if (shown) Modifier.clickable(touch, indication = null, enabled = enabled, role = Role.Button, onClick = onClick) else Modifier)
            .semantics { contentDescription = label },
    ) { icon() }
}

/**
 * What a voice conversation waits on, in place of its time; null once the time shows. The card also
 * says that the microphone waits for the guardian, and that it is muted beside the time ([CallLine]).
 */
@Composable
internal fun callWords(call: Call, inCard: Boolean): String? = when (call.connection) {
    ConversationConnection.Asking -> stringResource(if (inCard) R.string.voice_conversation_allow_microphone else R.string.voice_conversation_connecting)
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
    val time = Part.callTime((now - (startedAt ?: now)) / 1_000)
    Text(
        words ?: if (call.muted) stringResource(R.string.voice_conversation_muted_at, time) else time,
        // Figures of one width, so the time holds still as it counts.
        style = style.copy(fontFeatureSettings = "tnum"),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = if (words == null) modifier else modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}
