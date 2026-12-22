package cc.romeos.mobile.ui

import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.ui.unit.IntOffset
import androidx.navigation3.runtime.metadata
import androidx.navigation3.ui.NavDisplay

/**
 * How the shell's screens move. Each screen says how it comes in and goes out: the back stack
 * takes the incoming screen's word going forward and the leaving screen's going back. The Agent
 * page grows out of the header's avatar and back into it, as the iOS app zooms it ([AgentZoom]).
 * Task chats and Settings details slide over the page below. A back gesture reverses the
 * slide under the finger. Over the Agent page it reverses the zoom into the avatar.
 *
 * The drawer's pages (Chat, the topic chats, Search, Apps) are peers, not levels: one takes
 * another's place without moving, and the drawer's slide is the only motion, as on iOS.
 * Every screen names all three of its transitions, and the shell sets [none] as the default, so
 * no change of screens, one that cuts into a running transition included, falls back to
 * Navigation 3's own 700 ms cross-fade, through which the drawer under the page would show.
 */
object ScreenMotion {
    /** No motion: the new screen is simply there. */
    val none: ContentTransform get() = EnterTransition.None togetherWith ExitTransition.None

    /** The Concierge chat: another chat, or a page of the drawer, takes its place without moving. */
    val chat = metadata {
        put(NavDisplay.TransitionKey) { none }
        put(NavDisplay.PopTransitionKey) { none }
        put(NavDisplay.PredictivePopTransitionKey) { none }
    }

    /** A page of the drawer over the chat (Search, Apps): in place, as a chat from the drawer is. Back returns to the chat. */
    val drawerPage = chat

    /** The Agent page: its zoom moves it ([AgentZoom]); the screens only stay while it runs. */
    val agent = metadata {
        put(NavDisplay.TransitionKey) { zoom(opening = true) }
        put(NavDisplay.PopTransitionKey) { zoom(opening = false) }
        put(NavDisplay.PredictivePopTransitionKey) { zoom(opening = false) }
    }

    /** A task chat moves the chat below it by a quarter of the pane width. */
    val page = metadata {
        put(NavDisplay.TransitionKey) { push(forward = true) }
        put(NavDisplay.PopTransitionKey) { push(forward = false) }
        put(NavDisplay.PredictivePopTransitionKey) { push(forward = false, gesture = true) }
    }

    // Material 3 standard easing for screens moving together along the horizontal axis.
    private val Standard = CubicBezierEasing(0.2f, 0f, 0f, 1f)

    private fun zoom(opening: Boolean): ContentTransform =
        if (opening) {
            // The chat stays put under the page until the page covers it.
            EnterTransition.None togetherWith fadeOut(tween(AgentZoom.OPEN_HOLD), targetAlpha = 1f)
        } else {
            // The page stays on top while it shrinks into the avatar of the chat under it.
            (EnterTransition.None togetherWith fadeOut(tween(AgentZoom.CLOSE), targetAlpha = 1f))
                .apply { targetContentZIndex = -1f }
        }

    /** [direction] points toward the end edge, or away from the edge where Back began. */
    internal fun settings(forward: Boolean, direction: Int, gesture: Boolean = false): ContentTransform =
        push(
            forward = forward,
            gesture = gesture,
            direction = direction,
            durationMillis = if (forward || gesture) 300 else 260,
            underShift = 6,
        )

    // Both pages stay opaque so text never overlaps. The page underneath travels only a
    // fraction of its width. A gesture supplies its own progress, so it needs linear easing.
    private fun push(
        forward: Boolean,
        gesture: Boolean = false,
        direction: Int = 1,
        durationMillis: Int = 400,
        underShift: Int = 4,
    ): ContentTransform {
        val spec = tween<IntOffset>(durationMillis, easing = if (gesture) LinearEasing else Standard)
        val over = { width: Int -> direction * width }
        val under = { width: Int -> -direction * width / underShift }
        return if (forward) {
            slideInHorizontally(spec, over) togetherWith slideOutHorizontally(spec, under)
        } else {
            slideInHorizontally(spec, under) togetherWith slideOutHorizontally(spec, over)
        }
    }
}
