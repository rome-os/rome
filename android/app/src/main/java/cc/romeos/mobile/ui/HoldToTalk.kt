package cc.romeos.mobile.ui

import android.content.SharedPreferences
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.spring
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.core.content.edit
import kotlin.math.PI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

// Hold to talk, as on iOS (ios/Rome/Features/VoiceInput/HoldToTalk.swift).

/** What letting go of a held microphone does with the words. */
internal enum class ReleaseTarget { Send, Cancel, Edit }

/**
 * Where the parts of a hold lie. The hold area is the bottom of the chat under a wide arc, and
 * Cancel and Edit are the two halves of a ring around it. Both share one center, far below the
 * screen. Points are in dp from the middle of the hold area's bottom edge, so up is negative y.
 */
internal class HoldArc(
    val width: Float = 390f,
    /** Where the finger went down. */
    finger: Offset = Offset(110f, -49f),
    /** The message field's bottom edge above the hold area's, without a hold. */
    rest: Float = 42f,
) {
    val radius = (width * width / 4 + SAG * SAG) / (2 * SAG)

    /** How far the field moves up for a hold. */
    val room = max(0f, LIFT - rest)

    /**
     * How much higher the finger went down than where it counts, [MARGIN] inside the hold area.
     * The arc comes up under a finger that means to talk, so only a slide may pick anything else.
     */
    private val raised = max(0f, above(finger) + MARGIN)
    private val start = finger + Offset(0f, raised)

    /** How far [point] is above the hold area's edge; negative inside it. */
    private fun above(point: Offset): Float = -point.y - (HEIGHT - radius + sqrt(max(0f, radius * radius - point.x * point.x)))

    /** Where a finger that moved [travel] counts. Once it has slid, what it is really on does. */
    private fun fingerAt(travel: Offset): Offset = start + travel - Offset(0f, raised * ramp(20f, 44f, travel.getDistance()))

    /**
     * How far right of the line between Cancel and Edit a finger that moved [travel] is. The line
     * runs from where it went down to the middle of the ring, so a short slide to the left is
     * Cancel though the microphone is on the right. On the ring itself it is the middle of the
     * screen, so the half under the finger always wins.
     */
    fun rightOfLine(travel: Offset): Float {
        val point = fingerAt(travel)
        val ring = -(HEIGHT + GAP + BAND / 2)
        val along = min(1f, (start.y - point.y) / (start.y - ring))
        val onRing = ramp(4f, GAP + 4, above(point))
        return point.x - start.x * (1 - along) * (1 - onRing)
    }

    /** Each edge has some slack, so a finger resting on one does not flicker between two targets. */
    fun target(travel: Offset, from: ReleaseTarget): ReleaseTarget {
        if (above(fingerAt(travel)) < (if (from == ReleaseTarget.Send) 2f else -6f)) return ReleaseTarget.Send
        val slack = when (from) {
            ReleaseTarget.Send -> 0f
            ReleaseTarget.Cancel -> 8f
            ReleaseTarget.Edit -> -8f
        }
        return if (rightOfLine(travel) < slack) ReleaseTarget.Cancel else ReleaseTarget.Edit
    }

    /** How far the finger has left the hold area, 0 to 1. It starts before the edge, so Cancel or Edit brightens as the finger comes near. */
    fun left(travel: Offset): Float = ramp(-MARGIN, 16f, above(fingerAt(travel)))

    companion object {
        /** The hold area's height in the middle, and how much lower it is at the sides. */
        const val HEIGHT = 112f
        const val SAG = 32f
        /** Between the hold area and the ring. */
        const val GAP = 14f
        /** The ring's thickness, and the cut between Cancel and Edit. */
        const val BAND = 62f
        const val SPLIT = 20f
        private const val MARGIN = 24f
        /** The message field's bottom edge above the hold area's, during a hold. */
        const val LIFT = HEIGHT + GAP + BAND + 16
        /** The least height of a chat a hold fits in: the arc under a field with one line and its controls. */
        const val FITS = LIFT + 94

        /** 0 at [from], 1 at [to], and an even S-curve between them. */
        fun ramp(from: Float, to: Float, value: Float): Float {
            val part = ((value - from) / (to - from)).coerceIn(0f, 1f)
            return part * part * (3 - 2 * part)
        }
    }
}

/** A spring that never passes its target, which it reaches in about [seconds] (SwiftUI's `response`). */
internal fun settle(seconds: Float): SpringSpec<Float> {
    val rate = 2 * PI.toFloat() / seconds
    return spring(Spring.DampingRatioNoBouncy, rate * rate, visibilityThreshold = 0.001f)
}

/**
 * One touch on the microphone, from the finger going down to it lifting: a tap, or a hold once it
 * has stayed for [DELAY_MS]. A touch on the empty message field comes here only once it has
 * stayed, so it is always a hold. The chat draws the arc from it, and the field makes room.
 */
@Stable
internal class HoldPress(private val scope: CoroutineScope) {
    sealed interface Release {
        data object Tap : Release
        data class Hold(val target: ReleaseTarget) : Release
    }

    /** Where letting go now would take the words; null unless a hold is on. */
    var target by mutableStateOf<ReleaseTarget?>(null)
        private set
    /** The last target, which the arc keeps showing on its way down. */
    var shown by mutableStateOf(ReleaseTarget.Send)
        private set
    var arc by mutableStateOf(HoldArc())
        private set
    /** How far the finger is from where it went down, in dp. */
    var travel by mutableStateOf(Offset.Zero)
        private set

    /** The hold area coming up from below the screen, 0 to 1. The field moves with it. */
    val area = Animatable(0f)
    /** Something of the hold is still on screen. */
    val visible by derivedStateOf { target != null || area.value > 0.002f }
    /** The field is up, or has not come down far yet: it keeps its open shape that long. */
    val aloft by derivedStateOf { target != null || area.value > 0.5f }

    /** The chat the arc stands in, and the composer, whose bottom edge is the field's without a hold. */
    var pane: LayoutCoordinates? = null
    var base: LayoutCoordinates? = null

    private enum class Phase {
        Up, Down, Held,
        /** Over before the finger lifted: the rest of the touch does nothing. */
        Dropped,
    }

    private var phase = Phase.Up
    private var downAt = 0L
    private var hold: (() -> Boolean)? = null
    private var timer: Job? = null

    /**
     * The finger went down at [finger], in the window, at [atMs] of the uptime clock. [hold] runs
     * once it has stayed for the delay, at once when it already has ([stayed]), and answers
     * whether a hold may start.
     */
    fun begin(atMs: Long, finger: Offset? = null, density: Float = 1f, stayed: Boolean = false, hold: () -> Boolean) {
        if (phase != Phase.Up) return
        phase = Phase.Down
        downAt = if (stayed) LONG_AGO else atMs
        arc = finger?.let { arcUnder(it, density) } ?: HoldArc()
        travel = Offset.Zero
        this.hold = hold
        if (stayed) return startHold()
        timer = scope.launch {
            delay(DELAY_MS)
            startHold()
        }
    }

    private fun arcUnder(finger: Offset, density: Float): HoldArc? {
        val pane = pane?.takeIf { it.isAttached } ?: return null
        val base = base?.takeIf { it.isAttached } ?: return null
        val at = pane.windowToLocal(finger)
        val bottom = pane.localPositionOf(base, Offset(0f, base.size.height.toFloat())).y
        return HoldArc(
            width = pane.size.width / density,
            finger = Offset(at.x - pane.size.width / 2f, at.y - pane.size.height) / density,
            rest = (pane.size.height - bottom) / density,
        )
    }

    private fun startHold() {
        if (phase != Phase.Down) return
        if (hold?.invoke() != true) return drop()
        phase = Phase.Held
        aim(ReleaseTarget.Send)
    }

    fun move(to: Offset) {
        if (phase == Phase.Dropped) return
        travel = to
        if (phase == Phase.Held) aim(target ?: ReleaseTarget.Send)
    }

    private fun aim(from: ReleaseTarget) {
        shown = arc.target(travel, from)
        target = shown
    }

    /**
     * The finger lifted, or the system took the touch: what it came to, null when it was dropped.
     * Starting the microphone can hold up the main thread for longer than the delay, and then the
     * timer and the lift arrive in either order, so the touch's own times decide. A finger that
     * slides off before the delay takes the touch back, which drops the words.
     */
    fun end(atMs: Long): Release? {
        val stayed = atMs - downAt >= DELAY_MS
        if (stayed) startHold()
        val release = when (phase) {
            Phase.Up, Phase.Dropped -> null
            Phase.Down, Phase.Held -> when {
                stayed -> Release.Hold(target ?: ReleaseTarget.Send)
                travel.getDistance() > SLID_OFF -> Release.Hold(ReleaseTarget.Cancel)
                else -> Release.Tap
            }
        }
        finish(Phase.Up)
        return release
    }

    /** Ends the hold with the finger still down, as when listening stops by itself. */
    fun drop() {
        if (phase != Phase.Up) finish(Phase.Dropped)
    }

    private fun finish(next: Phase) {
        timer?.cancel()
        timer = null
        hold = null
        phase = next
        target = null
    }

    companion object {
        const val DELAY_MS = 250L
        private const val LONG_AGO = Long.MIN_VALUE / 2
        /** In dp. */
        private const val SLID_OFF = 52f
    }
}

@Composable
internal fun rememberHoldPress(): HoldPress {
    val scope = rememberCoroutineScope()
    val press = remember { HoldPress(scope) }
    LaunchedEffect(press) {
        snapshotFlow { press.target != null }.collectLatest { held ->
            press.area.animateTo(if (held) 1f else 0f, settle(if (held) 0.48f else 0.42f))
        }
    }
    return press
}

/**
 * The hint that a hold sends by itself, shown after a tap's dictation was sent. It shows three
 * times at most, and never again after a hold or its ×.
 */
internal class HoldHint(private val prefs: SharedPreferences) {
    /** Whether to show it now, which counts as one showing. */
    fun take(): Boolean {
        val shown = prefs.getInt(KEY, 0)
        if (shown >= LIMIT) return false
        prefs.edit { putInt(KEY, shown + 1) }
        return true
    }

    fun learned() = prefs.edit { putInt(KEY, LIMIT) }

    private companion object {
        const val KEY = "holdHints"
        const val LIMIT = 3
    }
}
