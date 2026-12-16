package cc.romeos.mobile.ui

import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.SeekableTransitionState
import androidx.compose.animation.core.rememberTransition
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import kotlin.coroutines.cancellation.CancellationException

/** What the shell shows, bottom to top: the chat, the Agent page over it, a task chat over either. */
enum class Layer { Chat, Agent, Task }

/**
 * The shell's screens, moved as Material 3 moves them: the Agent page slides up over the chat and back
 * down, as the iOS app's cover does; a task chat comes in on the shared x axis, forward and back.
 * A back gesture previews the screen below as Android draws it for full-screen surfaces: the top screen
 * shrinks to 90% and fades out by 35% of the gesture while the one below grows in from 110%.
 */
@Composable
fun ScreenStack(
    layer: Layer,
    below: Layer,
    backEnabled: Boolean,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable (Layer) -> Unit,
) {
    val stack = remember { SeekableTransitionState(layer) }
    // The gesture's progress while a back preview is on screen; null otherwise.
    var backProgress by remember { mutableStateOf<Float?>(null) }
    // The last transition started as a back preview, so it ends (or returns) on the preview's curve.
    var previewing by remember { mutableStateOf(false) }
    // Where a finished back gesture goes, until the shell's own state says the same.
    var committed by remember { mutableStateOf<Layer?>(null) }
    val back by rememberUpdatedState(onBack)
    val target by rememberUpdatedState(below)

    PredictiveBackHandler(enabled = backEnabled && layer != Layer.Chat) { events ->
        try {
            events.collect {
                previewing = true
                backProgress = it.progress
            }
            committed = target
            backProgress = null
            back()
        } catch (cancelled: CancellationException) {
            backProgress = null
            throw cancelled
        }
    }
    LaunchedEffect(layer, backProgress, committed) {
        val progress = backProgress
        if (progress != null) {
            stack.seekTo(progress, target)
            return@LaunchedEffect
        }
        val goal = committed ?: layer
        stack.animateTo(goal, if (previewing) tween(Motion.BACK_FINISH, easing = Motion.BackCommit) else null)
        previewing = false
        if (goal == layer) committed = null
    }

    val axis = with(LocalDensity.current) { Motion.SHARED_AXIS_SHIFT.roundToPx() }
    rememberTransition(stack, label = "screens").AnimatedContent(
        modifier = modifier,
        transitionSpec = { transitionFor(previewing && backProgress != null, axis) },
        contentKey = { it },
    ) { shown -> content(shown) }
}

private fun AnimatedContentTransitionScope<Layer>.transitionFor(preview: Boolean, axis: Int): ContentTransform {
    val forward = targetState.ordinal > initialState.ordinal
    return when {
        preview -> Motion.backPreview()
        targetState == Layer.Task || initialState == Layer.Task -> Motion.sharedAxisX(forward, axis)
        else -> Motion.cover(forward)
    }
}

/** Material 3 easing and duration tokens, and the Android predictive-back spec for full-screen surfaces. */
private object Motion {
    val EmphasizedDecelerate = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1f)
    val EmphasizedAccelerate = CubicBezierEasing(0.3f, 0f, 0.8f, 0.15f)
    val Emphasized = CubicBezierEasing(0.2f, 0f, 0f, 1f)
    // SystemUI's curve for the end of a back gesture.
    val BackCommit = CubicBezierEasing(0.1f, 0.1f, 0f, 1f)

    const val COVER_ENTER = 400
    const val COVER_EXIT = 250
    const val SHARED_AXIS = 350
    const val BACK_PREVIEW = 300
    const val BACK_FINISH = 200
    val SHARED_AXIS_SHIFT = 30.dp

    /** The Agent page over the chat: in from the bottom edge, out the same way. */
    fun cover(opening: Boolean): ContentTransform =
        if (opening) {
            // The chat stays put under the page until the page covers it.
            slideInVertically(tween(COVER_ENTER, easing = EmphasizedDecelerate)) { it } togetherWith
                fadeOut(tween(COVER_ENTER), targetAlpha = 1f)
        } else {
            (EnterTransition.None togetherWith slideOutVertically(tween(COVER_EXIT, easing = EmphasizedAccelerate)) { it })
                .apply { targetContentZIndex = -1f }
        }

    /** Forward and back between a list and the chat it opens: a 30 dp shift with a fade through. */
    fun sharedAxisX(forward: Boolean, shift: Int): ContentTransform {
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
    fun backPreview(): ContentTransform {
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
