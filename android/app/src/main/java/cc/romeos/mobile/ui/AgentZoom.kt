package cc.romeos.mobile.ui

import androidx.compose.animation.BoundsTransform
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.SharedTransitionScope.ResizeMode.Companion.scaleToBounds
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.toRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.navigation3.ui.LocalNavAnimatedContentScope
import cc.romeos.mobile.chat.ChatStore

/** The card and the mascot travel separately so the mascot stays between its two header sizes. */
object AgentZoom {
    internal data class CardKey(val chat: ChatStore)
    internal data class AvatarKey(val chat: ChatStore)
    val avatarSize = 50.dp

    /** How long the chat stays under the opening page: past the spring's end. */
    const val OPEN_HOLD = 600

    /** How long the page takes back into the avatar; a back gesture seeks along it. */
    const val CLOSE = 400

    /** How dark the chat gets under the open page, as iOS dims the screen under its zoom. */
    internal const val DIM = 0.14f

    /** Slower out of its start than Material's standard curve: a gesture's first part shrinks the page only a little. */
    internal val Closing = CubicBezierEasing(0.6f, 0f, 0.2f, 1f)

    internal val bounds = BoundsTransform { from, to -> motion(opening = to.width > from.width) }

    internal fun motion(opening: Boolean) =
        if (opening) {
            spring(dampingRatio = 0.9f, stiffness = Spring.StiffnessMediumLow, visibilityThreshold = Rect.VisibilityThreshold)
        } else {
            tween<Rect>(CLOSE, easing = Closing)
        }

    internal fun progress(width: Float, avatar: Float, page: Float): Float =
        if (page <= avatar) 1f else ((width - avatar) / (page - avatar)).coerceIn(0f, 1f)

    internal class Card(private val pageWidth: () -> Int) : Shape {
        override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
            val open = progress(size.width, with(density) { avatarSize.roundToPx().toFloat() }, pageWidth().toFloat())
            val radius = size.minDimension / 2f * (1f - open)
            return Outline.Rounded(RoundRect(size.toRect(), CornerRadius(radius)))
        }
    }
}

@Composable
fun Modifier.agentZoomSource(chat: ChatStore?): Modifier {
    val shared = LocalAgentZoom.current
    if (chat == null || shared == null) return this
    val scope = LocalNavAnimatedContentScope.current
    return with(shared) {
        this@agentZoomSource.sharedBounds(
            rememberSharedContentState(AgentZoom.CardKey(chat)),
            scope,
            enter = EnterTransition.None,
            exit = ExitTransition.None,
            boundsTransform = AgentZoom.bounds,
        )
    }
}

@Composable
fun Modifier.agentAvatar(chat: ChatStore?): Modifier {
    val shared = LocalAgentZoom.current
    if (chat == null || shared == null) return this
    val scope = LocalNavAnimatedContentScope.current
    // A folded header grows into the chat avatar on close, while an expanded one shrinks.
    val target = with(LocalDensity.current) { AgentZoom.avatarSize.roundToPx().toFloat() }
    val bounds = remember(target) { BoundsTransform { _, to -> AgentZoom.motion(opening = to.width != target) } }
    return with(shared) {
        this@agentAvatar.sharedElement(
            rememberSharedContentState(AgentZoom.AvatarKey(chat)),
            scope,
            boundsTransform = bounds,
            zIndexInOverlay = 2f,
        )
    }
}

@Composable
fun AgentZoomPage(chat: ChatStore, content: @Composable () -> Unit) {
    val shared = LocalAgentZoom.current
    if (shared == null) {
        content()
        return
    }
    val scope = LocalNavAnimatedContentScope.current
    // Keep the outgoing screen alive while the chat lays out its avatar for the shared transition.
    val dim = scope.transition.animateFloat(transitionSpec = { tween(AgentZoom.CLOSE, easing = AgentZoom.Closing) }, label = "agent dim") {
        if (it == EnterExitState.Visible) AgentZoom.DIM else 0f
    }
    // The navigation clock can advance before the card moves. Fade only over the
    // last third of the distance to the avatar, even on a slow frame.
    var pageWidth by remember { mutableIntStateOf(0) }
    var cardWidth by remember { mutableIntStateOf(0) }
    fun Density.open() = AgentZoom.progress(cardWidth.toFloat(), AgentZoom.avatarSize.roundToPx().toFloat(), pageWidth.toFloat())
    Box(Modifier.fillMaxSize().onSizeChanged { pageWidth = it.width }.drawBehind {
        drawRect(Color.Black, alpha = dim.value)
    }) {
        Box(
            with(shared) {
                Modifier.onSizeChanged { cardWidth = it.width }.sharedBounds(
                    rememberSharedContentState(AgentZoom.CardKey(chat)),
                    scope,
                    enter = EnterTransition.None,
                    exit = ExitTransition.None,
                    boundsTransform = AgentZoom.bounds,
                    placeholderSize = SharedTransitionScope.PlaceholderSize.AnimatedSize,
                    resizeMode = scaleToBounds(ContentScale.FillWidth, Alignment.TopCenter),
                    zIndexInOverlay = 1f,
                    clipInOverlayDuringTransition = OverlayClip(AgentZoom.Card { pageWidth }),
                ).graphicsLayer { alpha = (open() / 0.35f).coerceIn(0f, 1f) }
            },
        ) { content() }
    }
}

/** The shell's shared transition scope, for the Agent page's zoom; null where screens don't animate. */
val LocalAgentZoom = compositionLocalOf<SharedTransitionScope?> { null }
