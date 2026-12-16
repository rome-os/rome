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
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.navigation3.runtime.metadata
import androidx.navigation3.ui.NavDisplay

/**
 * How the shell's screens move, as Material 3 moves them. Each screen says how it comes in and
 * goes out: the back stack takes the incoming screen's word going forward and the leaving
 * screen's going back. The Agent page slides up over the chat and back down, as the iOS app's
 * cover does; a task chat comes in on the shared x axis, forward and back. A back gesture
 * previews the screen below as Android draws it for full-screen surfaces: the top screen shrinks
 * to 90% and fades out by 35% of the gesture while the one below grows in from 110%.
 */
object ScreenMotion {
    /** The Concierge chat: another chat takes its place without moving. */
    val chat = metadata {
        put(NavDisplay.TransitionKey) { EnterTransition.None togetherWith ExitTransition.None }
    }

    /** The Agent page: in from the bottom edge, out the same way. */
    val agent = metadata {
        put(NavDisplay.TransitionKey) { cover(opening = true) }
        put(NavDisplay.PopTransitionKey) { cover(opening = false) }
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
    private val EmphasizedDecelerate = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1f)
    private val EmphasizedAccelerate = CubicBezierEasing(0.3f, 0f, 0.8f, 0.15f)
    private val Emphasized = CubicBezierEasing(0.2f, 0f, 0f, 1f)

    private const val COVER_ENTER = 400
    private const val COVER_EXIT = 250
    private const val SHARED_AXIS = 350
    private const val BACK_PREVIEW = 300
    private val SHARED_AXIS_SHIFT = 30.dp

    private fun cover(opening: Boolean): ContentTransform =
        if (opening) {
            // The chat stays put under the page until the page covers it.
            slideInVertically(tween(COVER_ENTER, easing = EmphasizedDecelerate)) { it } togetherWith
                fadeOut(tween(COVER_ENTER), targetAlpha = 1f)
        } else {
            (EnterTransition.None togetherWith slideOutVertically(tween(COVER_EXIT, easing = EmphasizedAccelerate)) { it })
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
