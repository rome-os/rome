package cc.romeos.mobile.game

import cc.romeos.mobile.romeupdate.RomeUpdateFailure
import cc.romeos.mobile.romeupdate.RomeUpdateState
import kotlin.math.PI
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

/** What the screen animates after each drop, each from the time it began (seconds on the game's clock). */
class StackEffects(level: Int = 0, ended: Double? = null) {
    data class Falling(val block: StackGame.Block, val level: Int, /** -1 falls left, 1 right. */ val drift: Float, val start: Double)

    /** A line rising from the tower: "Perfect" in Rome's color, or a merge in a glass pill. */
    sealed interface FloatText {
        data class Perfect(val combo: Int) : FloatText
        data class Merged(val merge: StackGame.Merge) : FloatText
    }

    data class Rising(val text: FloatText, val level: Int, /** Stacked lines: 0 nearest the tower. */ val row: Int, val start: Double) {
        val emphasis: Boolean get() = text is FloatText.Perfect
    }

    enum class MascotKind { Hop, Shake }

    data class MascotEvent(val kind: MascotKind, val start: Double)

    data class Ring(val level: Int, val start: Double)

    data class Flash(val levels: IntRange, val start: Double)

    var falling: List<Falling> = emptyList()
        private set
    var floats: List<Rising> = emptyList()
        private set
    var mascot: MascotEvent? = null
        private set
    /** A perfect drop's ring, around the block at this level. */
    var ring: Ring? = null
        private set
    /** A merge: its blocks flash white. */
    var flash: Flash? = null
        private set
    /** When the last drop missed. */
    var ended: Double? = ended
        private set
    /** The tower's height the camera and mascot ease from and to, in levels. */
    private var riseFrom = level.toFloat()
    private var riseTo = level.toFloat()
    private var riseStart = 0.0

    fun record(drop: StackGame.Drop, level: Int, game: StackGame, at: Double) {
        falling = falling.filter { at - it.start <= FALL_LIFE }
        floats = floats.filter { at - it.start <= FLOAT_LIFE }
        when (drop) {
            is StackGame.Drop.Perfect -> {
                floats = floats + Rising(FloatText.Perfect(drop.combo), level, 0, at)
                mascot = MascotEvent(MascotKind.Hop, at)
                ring = Ring(level, at)
                noteMerge(drop.merge, level, row = 1, at)
            }
            is StackGame.Drop.Cut -> {
                val below = game.tower[level - 1]
                falling = falling + Falling(drop.piece, level, if (drop.piece.x < below.x) -1f else 1f, at)
                mascot = MascotEvent(MascotKind.Shake, at)
                noteMerge(drop.merge, level, row = 0, at)
            }
            is StackGame.Drop.Miss -> {
                val below = game.top
                falling = falling + Falling(drop.block, level, if (drop.block.x < below.x) -1f else 1f, at)
                mascot = null
                ended = at
                return
            }
        }
        riseFrom = (level - 1).toFloat()
        riseTo = level.toFloat()
        riseStart = at
    }

    private fun noteMerge(merge: StackGame.Merge?, level: Int, row: Int, at: Double) {
        merge ?: return
        val count = if (merge == StackGame.Merge.Skill) StackGame.SKILL_EVERY else StackGame.APP_EVERY
        flash = Flash(max(level - count + 1, 1)..level, at + LAND_TIME)
        floats = floats + Rising(FloatText.Merged(merge), level, row, at + 0.12)
    }

    /**
     * When the last effect still running ends: never while playing (the block slides), minus infinity
     * when nothing ran. `endLife` is how long the end keeps moving after a miss.
     */
    fun busyUntil(playing: Boolean, endLife: Double): Double {
        if (playing) return Double.POSITIVE_INFINITY
        val ends = buildList {
            falling.forEach { add(it.start + FALL_LIFE) }
            floats.forEach { add(it.start + FLOAT_LIFE) }
            ring?.let { add(it.start + RING_LIFE) }
            flash?.let { add(it.start + FLASH_LIFE) }
            ended?.let { add(it + endLife) }
            if (riseTo != riseFrom) add(riseStart + RISE_TIME)
        }
        return ends.maxOrNull() ?: Double.NEGATIVE_INFINITY
    }

    /** How far the last placed block still is above its slot, 1 to 0. */
    fun landing(time: Double, reduceMotion: Boolean): Float {
        if (reduceMotion || riseTo <= riseFrom) return 0f
        val progress = ((time - riseStart) / LAND_TIME).coerceIn(0.0, 1.0)
        return (1 - progress * progress).toFloat()
    }

    /** The top level the camera and the mascot show at `time`, easing up after each drop. */
    fun shownLevel(time: Double, reduceMotion: Boolean): Float {
        val progress = if (reduceMotion) 1.0 else ((time - riseStart) / RISE_TIME).coerceIn(0.0, 1.0)
        val eased = 1 - (1 - progress).pow(3)
        return riseFrom + (riseTo - riseFrom) * eased.toFloat()
    }

    companion object {
        const val FALL_LIFE = 1.2
        const val FLOAT_LIFE = 1.1
        const val RISE_TIME = 0.25
        const val RING_LIFE = 0.5
        const val FLASH_LIFE = 0.35
        /** A dropped block eases down into its slot in this long. */
        const val LAND_TIME = 0.1
    }
}

/** The mascot's face while it waits: a blink every few seconds and a glance that steps left and right. */
object StackFace {
    const val BLINK_EVERY = 3.6
    const val BLINK_LENGTH = 0.15
    const val GLANCE_EVERY = 1.8
    private val glances = floatArrayOf(0f, -1.6f, 0f, 1.6f)

    fun eyes(time: Double): Float = if (time % BLINK_EVERY < BLINK_LENGTH) 0.08f else 1f

    fun glance(time: Double): Float {
        val step = floor(time / GLANCE_EVERY).toInt()
        return glances[((step % glances.size) + glances.size) % glances.size]
    }
}

/**
 * The end line, "Rome wasn't built in a day.", whose words drop in one after another and land with a
 * small bounce, like blocks.
 */
object EndLine {
    /** One word's fall, and how high above its place it starts (dp). */
    const val FALL = 0.42
    const val HEIGHT = 26f
    /** The share of the fall spent dropping; the rest is the bounce. */
    const val LANDS_AT = 0.6
    /** From the miss: when the line starts, and the time all its words take. */
    const val FROM = 0.25
    const val TIME = 1.2
    /** After the line, the mascot offers another game. */
    const val AGAIN_AFTER = FROM + TIME

    /** When the `index`th of `count` words starts to fall: all of them land within [TIME]. */
    fun start(index: Int, count: Int): Double {
        if (count <= 1) return 0.0
        val gap = min(0.14, (TIME - FALL) / (count - 1))
        return index * gap
    }

    /** How many words have landed by `age`. */
    fun landed(age: Double, count: Int): Int = (0 until count).count { age >= start(it, count) + FALL * LANDS_AT }

    /** A word's height above its place and its opacity, `time` into its fall. */
    fun pose(time: Double): Pair<Float, Float> {
        val progress = (time / FALL).coerceIn(0.0, 1.0)
        val opacity = min(progress / 0.2, 1.0).toFloat()
        if (progress < LANDS_AT) {
            val drop = progress / LANDS_AT
            return (HEIGHT * (1 - drop * drop)).toFloat() to opacity
        }
        val bounce = (progress - LANDS_AT) / (1 - LANDS_AT)
        return (4 * sin(bounce * PI)).toFloat() to opacity
    }
}

/**
 * What the game's update strip says. Success is said only for an upgrade this strip saw under way and
 * the updater then confirmed (`updatedTo`, set as it finishes), never for the release it asked for.
 */
class UpdateStripTracker {
    sealed interface Line {
        data object Progress : Line
        data object TookTooLong : Line
        data object CouldNotStart : Line
        data object DidNotFinish : Line
        data class Reached(val version: String) : Line
        data object None : Line
    }

    /** An upgrade is under way, or failed in a way it may still finish from. */
    private var watching = false
    var reached: String? = null
        private set

    fun observe(state: RomeUpdateState, updatedTo: String?) {
        when {
            state is RomeUpdateState.Starting || state is RomeUpdateState.Updating -> {
                watching = true
                reached = null
            }
            // A late arrival still finishes it.
            state is RomeUpdateState.Failed && state.failure is RomeUpdateFailure.TimedOut -> Unit
            state == RomeUpdateState.UpToDate && watching -> {
                reached = updatedTo
                watching = false
            }
            else -> watching = false
        }
    }

    fun line(state: RomeUpdateState): Line = when {
        state is RomeUpdateState.Starting || state is RomeUpdateState.Updating -> Line.Progress
        state is RomeUpdateState.Failed -> when (state.failure) {
            is RomeUpdateFailure.TimedOut -> Line.TookTooLong
            is RomeUpdateFailure.Start -> Line.CouldNotStart
            is RomeUpdateFailure.RolledBack -> Line.DidNotFinish
        }
        else -> reached?.let { Line.Reached(it) } ?: Line.None
    }
}
