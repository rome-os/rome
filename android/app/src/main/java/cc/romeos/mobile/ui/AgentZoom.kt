package cc.romeos.mobile.ui

import androidx.compose.animation.BoundsTransform
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.SharedTransitionScope
import androidx.compose.animation.SharedTransitionScope.ResizeMode.Companion.scaleToBounds
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.navigation3.ui.LocalNavAnimatedContentScope
import cc.romeos.mobile.chat.ChatStore

/**
 * The Agent page grows out of the chat header's avatar and shrinks back into it, as the iOS app
 * zooms it: the page's bounds move from the avatar's disc to the whole screen as a rounded card,
 * its top drawn to the card's width, while the avatar grows with it and fades into the page. The
 * chat stays where it is under a light dim. A back gesture seeks the same motion, so the page
 * shrinks towards the avatar under the finger, as it follows a drag down on iOS.
 */
object AgentZoom {
    /** The avatar and the page it opens share this key: one per chat, as on iOS. */
    data class Key(val chat: ChatStore)

    /** How long the chat stays under the opening page: past the spring's end. */
    const val OPEN_HOLD = 600

    /** How long the page takes back into the avatar; a back gesture seeks along it. */
    const val CLOSE = 400

    /** How dark the chat gets under the open page, as iOS dims the screen under its zoom. */
    internal const val DIM = 0.14f

    /** Slower out of its start than Material's standard curve: a gesture's first part shrinks the page only a little. */
    private val Closing = CubicBezierEasing(0.6f, 0f, 0.2f, 1f)

    /**
     * Opening, a soft spring with no visible overshoot, close to the iOS zoom's. Closing, a
     * fixed curve that starts gently: a back gesture seeks along it, so the page gives a little
     * under the finger first and lands in the avatar softly once let go.
     */
    internal fun <T> spec(opening: Boolean, visibilityThreshold: T? = null): FiniteAnimationSpec<T> =
        if (opening) {
            spring(dampingRatio = 0.9f, stiffness = Spring.StiffnessMediumLow, visibilityThreshold = visibilityThreshold)
        } else {
            tween(CLOSE, easing = Closing)
        }

    // The avatar and the page cross-fade near the avatar's end of the motion: the page shows
    // as soon as it leaves the avatar and stays whole until it is nearly back in it.
    private const val FADE = 120
    internal val avatarIn = fadeIn(tween(FADE, delayMillis = CLOSE - FADE - 60))
    internal val avatarOut = fadeOut(tween(FADE))
    internal val pageIn = fadeIn(tween(FADE))
    internal val pageOut = fadeOut(tween(FADE, delayMillis = CLOSE - FADE - 60))

    /** The page's bounds grow when it opens and shrink when it closes. */
    internal val bounds = BoundsTransform { from, to -> spec(opening = to.width > from.width, Rect.VisibilityThreshold) }

    /** A disc while the card is the avatar's size, its corners easing to square as it opens. */
    internal class Card(private val open: State<Float>) : Shape {
        override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
            val radius = size.minDimension / 2f * (1f - open.value).coerceIn(0f, 1f)
            return Outline.Rounded(RoundRect(size.toRect(), CornerRadius(radius)))
        }
    }
}

/** Marks the header's avatar that [chat]'s [AgentZoomPage] grows out of; nothing for no chat or outside a [LocalAgentZoom]. */
@Composable
fun Modifier.agentZoomSource(chat: ChatStore?): Modifier {
    val shared = LocalAgentZoom.current
    if (chat == null || shared == null) return this
    val scope = LocalNavAnimatedContentScope.current
    return with(shared) {
        this@agentZoomSource.sharedBounds(
            rememberSharedContentState(AgentZoom.Key(chat)),
            scope,
            enter = AgentZoom.avatarIn,
            exit = AgentZoom.avatarOut,
            boundsTransform = AgentZoom.bounds,
            resizeMode = scaleToBounds(ContentScale.Fit, Alignment.Center),
        )
    }
}

/** The Agent page over [chat], drawn into its zoom. */
@Composable
fun AgentZoomPage(chat: ChatStore, content: @Composable () -> Unit) {
    val shared = LocalAgentZoom.current
    if (shared == null) {
        content()
        return
    }
    val scope = LocalNavAnimatedContentScope.current
    // 0 at the avatar, 1 open: the dim under the page and the card's corners follow it.
    val open = scope.transition.animateFloat(transitionSpec = { AgentZoom.spec(opening = targetState == EnterExitState.Visible) }, label = "agent zoom") {
        if (it == EnterExitState.Visible) 1f else 0f
    }
    Box(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize().graphicsLayer { alpha = open.value }.background(Color.Black.copy(alpha = AgentZoom.DIM)))
        Box(
            with(shared) {
                Modifier.sharedBounds(
                    rememberSharedContentState(AgentZoom.Key(chat)),
                    scope,
                    enter = AgentZoom.pageIn,
                    exit = AgentZoom.pageOut,
                    boundsTransform = AgentZoom.bounds,
                    resizeMode = scaleToBounds(ContentScale.FillWidth, Alignment.TopCenter),
                    zIndexInOverlay = 1f,
                    clipInOverlayDuringTransition = OverlayClip(AgentZoom.Card(open)),
                )
            },
        ) { content() }
    }
}

/** The shell's shared transition scope, for the Agent page's zoom; null where screens don't animate. */
val LocalAgentZoom = compositionLocalOf<SharedTransitionScope?> { null }
