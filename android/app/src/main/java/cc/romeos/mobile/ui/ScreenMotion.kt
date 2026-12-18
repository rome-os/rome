package cc.romeos.mobile.ui

import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.navigation3.runtime.metadata
import androidx.navigation3.ui.NavDisplay

/**
 * How the shell's screens move, as Material 3 moves them. Each screen says how it comes in and
 * goes out: the back stack takes the incoming screen's word going forward and the leaving
 * screen's going back. The Agent page grows out of the header's avatar and back into it, as the
 * iOS app zooms it ([AgentZoom]); a task chat comes in on the shared x axis, forward and back.
 * A back gesture previews the screen below as Android draws it for full-screen surfaces: the top
 * screen shrinks to 90% and fades out by 35% of the gesture while the one below grows in from
 * 110%. Over the Agent page it seeks the zoom back into the avatar instead.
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

    /**
     * The drawer's Search page: a fade through, as Material moves between a drawer's destinations
     * (the old page fades out, the new one fades in from 92%); a back gesture previews the chat under it.
     */
    val search = metadata {
        put(NavDisplay.TransitionKey) { fadeThrough() }
        put(NavDisplay.PopTransitionKey) { fadeThrough() }
        put(NavDisplay.PredictivePopTransitionKey) { backPreview() }
    }

    /** A task chat: forward and back on the shared x axis. */
    fun task(density: Density) = with(density) { SHARED_AXIS_SHIFT.roundToPx() }.let { shift ->
        metadata {
            put(NavDisplay.TransitionKey) { sharedAxisX(forward = true, shift) }
            put(NavDisplay.PopTransitionKey) { sharedAxisX(forward = false, shift) }
            put(NavDisplay.PredictivePopTransitionKey) { backPreview() }
        }
    }

    // Material 3 easing and duration tokens, and the Android predictive-back spec for full-screen surfaces.
    private val Emphasized = CubicBezierEasing(0.2f, 0f, 0f, 1f)

    private const val SHARED_AXIS = 350
    private const val BACK_PREVIEW = 300
    private const val FADE_THROUGH = 300
    private const val FADE_OUT = 90
    private val SHARED_AXIS_SHIFT = 30.dp

    private fun zoom(opening: Boolean): ContentTransform =
        if (opening) {
            // The chat stays put under the page until the page covers it.
            EnterTransition.None togetherWith fadeOut(tween(AgentZoom.OPEN_HOLD), targetAlpha = 1f)
        } else {
            // The page stays on top while it shrinks into the avatar of the chat under it.
            (EnterTransition.None togetherWith fadeOut(tween(AgentZoom.CLOSE), targetAlpha = 1f))
                .apply { targetContentZIndex = -1f }
        }

    /** Forward and back between a list and the chat it opens: a 30 dp shift with a fade through. */
    private fun sharedAxisX(forward: Boolean, shift: Int): ContentTransform {
        val sign = if (forward) 1 else -1
        val fadeOut = (SHARED_AXIS * 0.35f).toInt()
        return (
            slideInHorizontally(tween(SHARED_AXIS, easing = Emphasized)) { sign * shift } +
                fadeIn(tween(SHARED_AXIS - fadeOut, delayMillis = fadeOut, easing = LinearEasing))
            ) togetherWith (
            slideOutHorizontally(tween(SHARED_AXIS, easing = Emphasized)) { -sign * shift } +
                fadeOut(tween(fadeOut, easing = LinearEasing))
            )
    }

    private fun fadeThrough(): ContentTransform =
        (
            fadeIn(tween(FADE_THROUGH - FADE_OUT, delayMillis = FADE_OUT, easing = Emphasized)) +
                scaleIn(tween(FADE_THROUGH - FADE_OUT, delayMillis = FADE_OUT, easing = Emphasized), initialScale = 0.92f)
            ) togetherWith fadeOut(tween(FADE_OUT, easing = LinearEasing))

    /** Seeked by the gesture: the top screen to 90% and gone by 35%, the one below from 110% after it. */
    private fun backPreview(): ContentTransform {
        val threshold = (BACK_PREVIEW * 0.35f).toInt()
        return (
            scaleIn(tween(BACK_PREVIEW, easing = LinearEasing), initialScale = 1.1f) +
                fadeIn(tween(BACK_PREVIEW - threshold, delayMillis = threshold, easing = LinearEasing))
            ) togetherWith (
            scaleOut(tween(BACK_PREVIEW, easing = LinearEasing), targetScale = 0.9f) +
                fadeOut(tween(threshold, easing = LinearEasing))
            )
    }
}
