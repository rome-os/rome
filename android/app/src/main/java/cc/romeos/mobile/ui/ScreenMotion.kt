package cc.romeos.mobile.ui

import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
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
 * Every screen a level forward (a task chat, a chat's Settings, the app's Settings and each page
 * they open) is pushed in from the end edge over the one it leaves, which slides a quarter of the
 * way out under it, and back the same way: one page always covers the other, so nothing behind
 * them shows. A back gesture seeks that push back under the finger. Over the Agent page it seeks
 * the zoom back into the avatar instead.
 */
object ScreenMotion {
    /** The Concierge chat: another chat takes its place without moving. */
    val chat = metadata {
        put(NavDisplay.TransitionKey) { EnterTransition.None togetherWith ExitTransition.None }
    }

    /** The Agent page: its zoom moves it ([AgentZoom]); the screens only stay while it runs. */
    val agent = metadata {
        put(NavDisplay.TransitionKey) { zoom(opening = true) }
        put(NavDisplay.PopTransitionKey) { zoom(opening = false) }
        put(NavDisplay.PredictivePopTransitionKey) { zoom(opening = false) }
    }

    /** A screen a level forward: pushed in, and back, as [push] moves it. */
    val page = metadata {
        put(NavDisplay.TransitionKey) { push(forward = true) }
        put(NavDisplay.PopTransitionKey) { push(forward = false) }
        put(NavDisplay.PredictivePopTransitionKey) { push(forward = false, gesture = true) }
    }

    // Material 3's emphasized easing, and its medium duration for a page that crosses the screen.
    private val Emphasized = CubicBezierEasing(0.2f, 0f, 0f, 1f)

    private const val PUSH = 400

    /** How far the page underneath slides while the one over it comes or goes: a quarter of its width. */
    private const val UNDER_SHIFT = 4

    private fun zoom(opening: Boolean): ContentTransform =
        if (opening) {
            // The chat stays put under the page until the page covers it.
            EnterTransition.None togetherWith fadeOut(tween(AgentZoom.OPEN_HOLD), targetAlpha = 1f)
        } else {
            // The page stays on top while it shrinks into the avatar of the chat under it.
            (EnterTransition.None togetherWith fadeOut(tween(AgentZoom.CLOSE), targetAlpha = 1f))
                .apply { targetContentZIndex = -1f }
        }

    /**
     * Forward, the new page comes in from the end edge over the old one, which slides a quarter
     * of its width towards the start; back, the reverse. Both move together on one curve, opaque,
     * so the top page always covers what the page under it leaves bare. A gesture seeks it
     * linearly, so the page follows the finger.
     */
    fun push(forward: Boolean, gesture: Boolean = false): ContentTransform {
        val easing: Easing = if (gesture) LinearEasing else Emphasized
        val spec = tween<IntOffset>(PUSH, easing = easing)
        return if (forward) {
            slideInHorizontally(spec) { it } togetherWith slideOutHorizontally(spec) { -it / UNDER_SHIFT }
        } else {
            slideInHorizontally(spec) { -it / UNDER_SHIFT } togetherWith slideOutHorizontally(spec) { it }
        }
    }
}
