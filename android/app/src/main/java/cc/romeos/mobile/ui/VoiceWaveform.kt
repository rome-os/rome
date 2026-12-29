package cc.romeos.mobile.ui

import android.animation.ValueAnimator
import androidx.compose.foundation.Canvas
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.voice.SoundSteps
import kotlin.math.max
import kotlin.math.sin

/** The newest [keep] steps of [sound], taken on their own 50 ms beat whatever the frame rate. */
internal class Wave(private val sound: SoundSteps, private val keep: Int) {
    /** Newest first, each 0 to 1. */
    var steps by mutableStateOf(emptyList<Float>())
        private set

    /** How much of a step the newest still has to travel in, 1 to 0. Silence holds still: a row of dots moved by a step looks the same. */
    var slide by mutableFloatStateOf(0f)
        private set

    private var steppedAt = 0L
    private var waiting = true

    fun advance(now: Long) {
        while (waiting || now - steppedAt >= SoundSteps.STEP_MS) {
            val step = sound.next()
            if (step == null) {
                // The beat starts over when audio comes, and owes no steps.
                waiting = true
                break
            }
            steppedAt = if (waiting) now else steppedAt + SoundSteps.STEP_MS
            waiting = false
            steps = (listOf(step) + steps).take(keep)
        }
        slide = if (steps.all { it == 0f }) 0f else (1 - (now - steppedAt) / SoundSteps.STEP_MS.toFloat()).coerceIn(0f, 1f)
    }
}

/**
 * The microphone's recent sound while one tap listens: bars that come in at the right and scroll
 * left, so the guardian sees that Rome hears them. A quiet step is a dot, so a bar that rises
 * means sound. With animations removed in the system settings the row is a still picture.
 */
@Composable
internal fun VoiceWaveform(sound: SoundSteps, modifier: Modifier = Modifier) {
    val wave = remember(sound) { Wave(sound, keep = MAX_BARS) }
    val still = !ValueAnimator.areAnimatorsEnabled()
    if (!still) LaunchedEffect(wave) { while (true) withFrameMillis(wave::advance) }
    val color = MaterialTheme.colorScheme.primary
    Canvas(modifier) {
        val bar = 3.dp.toPx()
        for (index in 0 until MAX_BARS) {
            val x = size.width - bar - (index - wave.slide) * 2 * bar
            if (x + bar <= 0) break
            val level = if (still) 0.35f + 0.2f * sin(index * 1.9f) * sin(index * 0.7f) else wave.steps.getOrElse(index) { 0f }
            // The newest comes in, and the oldest goes out, faint.
            val edge = minOf(1f, (size.width - x) / bar, (x + bar) / (size.width * 0.12f)).coerceAtLeast(0f)
            val height = max(bar, level * size.height)
            drawRoundRect(
                color,
                topLeft = Offset(x, (size.height - height) / 2),
                size = Size(bar, height),
                cornerRadius = CornerRadius(bar / 2),
                alpha = edge * if (level > 0) 1f else 0.35f,
            )
        }
    }
}

/** More than the widest message field holds ([Layout.ReadableWidth]). */
private const val MAX_BARS = 121
