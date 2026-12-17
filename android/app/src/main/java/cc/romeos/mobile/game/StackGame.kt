package cc.romeos.mobile.game

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * "Build Rome", as the iOS app has it (`ios/Rome/Features/Game/StackGame.swift`): a block slides
 * above the tower and a tap drops it. What overlaps the block below stays, the overhang falls away,
 * and a drop that misses ends the game. Pure logic: the sliding block's place is a function of time,
 * so the screen only reads it and nothing ticks. Lengths are in dp, times in seconds.
 */
class StackGame(fieldWidth: Float, best: Int = 0) {
    /** Five actions merge into a skill, five skills into an app. */
    enum class Tier { Action, Skill, App }

    data class Block(val x: Float, val width: Float, val tier: Tier = Tier.Action) {
        val right: Float get() = x + width
    }

    enum class Phase { Ready, Playing, Over }

    enum class Merge { Skill, App }

    /** What a drop did. */
    sealed interface Drop {
        /** Within the tolerance: snapped onto the block below. */
        data class Perfect(val combo: Int, val points: Int, val merge: Merge?) : Drop
        /** Overlapped: the overhang (`piece`) falls away. */
        data class Cut(val piece: Block, val points: Int, val merge: Merge?) : Drop
        /** No overlap: the whole block falls and the game is over. */
        data class Miss(val block: Block) : Drop
    }

    /** The sliding block's width, and where and when its slide started. */
    data class Slide(val width: Float, val fromLeft: Boolean, val speed: Float, val startedAt: Double)

    /** The width the blocks travel; it follows the window ([resize]). */
    var fieldWidth = fieldWidth
        private set
    var baseWidth = baseWidth(fieldWidth)
        private set
    private val blocks = mutableListOf(Block(((fieldWidth - baseWidth) / 2).roundToInt().toFloat(), baseWidth))
    /** The base first; every placed block after it. */
    val tower: List<Block> get() = blocks
    var phase = Phase.Ready
        private set
    var score = 0
        private set
    /** Perfect drops in a row. */
    var combo = 0
        private set
    var best = best
        private set
    /** The game just ended above the best it started with. */
    var newBest = false
        private set
    var slide = Slide(baseWidth, fromLeft = true, speed = START_SPEED, startedAt = 0.0)
        internal set

    /** Blocks placed on the base. */
    val placed: Int get() = blocks.size - 1
    val top: Block get() = blocks.last()
    /** Points the next drop earns: 1, plus the combo up to four. */
    val multiplier: Int get() = 1 + min(combo, 4)
    val speed: Float get() = min(START_SPEED + SPEED_STEP * placed, MAX_SPEED)

    /**
     * The window changed width (split screen, rotation). Before the first tap the game starts over at
     * the new width. A game under way or just ended keeps its tower: every block scales by how the
     * base's width changed, around the field's middle.
     */
    fun resize(width: Float): StackGame {
        if (width <= 0 || width == fieldWidth) return this
        if (phase == Phase.Ready) return StackGame(width, best)
        val newBase = baseWidth(width)
        val scale = newBase / baseWidth
        val oldMiddle = fieldWidth / 2
        val newMiddle = width / 2
        for (index in blocks.indices) {
            val block = blocks[index]
            val middle = newMiddle + (block.x + block.width / 2 - oldMiddle) * scale
            val grown = block.width * scale
            blocks[index] = block.copy(x = middle - grown / 2, width = grown)
        }
        slide = slide.copy(width = min(slide.width * scale, width))
        fieldWidth = width
        baseWidth = newBase
        return this
    }

    /** Before the start and after the end, only a tap on the mascot or its bubble counts; while playing, any. */
    fun tapCounts(x: Float, y: Float, area: Area): Boolean = when (phase) {
        Phase.Ready, Phase.Over -> area.contains(x, y)
        Phase.Playing -> true
    }

    /** The first tap: the block starts to slide. */
    fun start(at: Double) {
        if (phase != Phase.Ready) return
        phase = Phase.Playing
        slide = slide.copy(startedAt = at)
    }

    /** The sliding block's left edge at `time`: back and forth across the field, turning at each edge. */
    fun movingX(time: Double): Float {
        val span = max(fieldWidth - slide.width, 0f)
        if (span <= 0f) return 0f
        val travelled = slide.speed * max(time - slide.startedAt, 0.0).toFloat() + if (slide.fromLeft) 0f else span
        val lap = travelled % (2 * span)
        return if (lap <= span) lap else 2 * span - lap
    }

    fun drop(at: Double): Drop? {
        if (phase != Phase.Playing) return null
        return drop(movingX(at), at)
    }

    /** Drops the sliding block with its left edge at `x`. */
    fun drop(x: Float, at: Double): Drop {
        val below = top
        val width = slide.width
        val result: Drop
        if (abs(x - below.x) <= PERFECT_TOLERANCE) {
            combo += 1
            var block = Block(below.x, below.width)
            if (combo >= REGROW_FROM_COMBO && block.width < baseWidth) {
                val grown = min(block.width + REGROW, baseWidth)
                // Grows on both sides, kept on the field.
                block = Block(min(max(block.x - (grown - block.width) / 2, 0f), fieldWidth - grown), grown)
            }
            val points = multiplier
            blocks += block
            result = Drop.Perfect(combo, points, place(points))
        } else {
            val left = max(x, below.x)
            val right = min(x + width, below.right)
            if (right <= left) {
                end()
                return Drop.Miss(Block(x, width))
            }
            combo = 0
            val points = multiplier
            blocks += Block(left, right - left)
            // The overhang: on whichever side the drop went past.
            val piece = if (x < below.x) Block(x, left - x) else Block(right, x + width - right)
            result = Drop.Cut(piece, points, place(points))
        }
        slide = Slide(top.width, fromLeft = placed % 2 == 0, speed = speed, startedAt = at)
        return result
    }

    /** Back to a fresh tower, keeping the best. */
    fun restarted(): StackGame = StackGame(fieldWidth, best)

    /** Scores a placed block, and every fifth and twenty-fifth merges. */
    private fun place(points: Int): Merge? {
        score += points
        if (placed % APP_EVERY == 0) {
            recolor(APP_EVERY, Tier.App)
            score += APP_EVERY
            return Merge.App
        }
        if (placed % SKILL_EVERY == 0) {
            recolor(SKILL_EVERY, Tier.Skill)
            score += SKILL_EVERY
            return Merge.Skill
        }
        return null
    }

    private fun recolor(count: Int, tier: Tier) {
        for (index in max(blocks.size - count, 1) until blocks.size) blocks[index] = blocks[index].copy(tier = tier)
    }

    private fun end() {
        phase = Phase.Over
        if (score > best) {
            best = score
            newBest = true
        }
    }

    /** A rectangle on screen, in dp. */
    data class Area(val left: Float, val top: Float, val right: Float, val bottom: Float) {
        fun contains(x: Float, y: Float) = x in left..right && y in top..bottom
        fun union(other: Area) = Area(min(left, other.left), min(top, other.top), max(right, other.right), max(bottom, other.bottom))
    }

    companion object {
        const val BLOCK_HEIGHT = 22f
        /** A drop this close to the block below snaps onto it. */
        const val PERFECT_TOLERANCE = 5f
        /** From the third perfect in a row, the block grows back this much. */
        const val REGROW = 8f
        const val REGROW_FROM_COMBO = 3
        /** dp per second: the start, the rise per block, the cap. */
        const val START_SPEED = 100f
        const val SPEED_STEP = 4f
        const val MAX_SPEED = 310f
        /** The base is this share of the field, up to [MAX_BASE_WIDTH] on a tablet. */
        const val BASE_SHARE = 0.56f
        const val MAX_BASE_WIDTH = 240f
        const val SKILL_EVERY = 5
        const val APP_EVERY = 25
        /** The square around the mascot where a tap starts a game. */
        const val START_TARGET = 88f
        /** Around the mascot's bubble, which counts as the mascot. */
        const val BUBBLE_PADDING = 12f

        fun baseWidth(fieldWidth: Float): Float = min((fieldWidth * BASE_SHARE).roundToInt().toFloat(), MAX_BASE_WIDTH)

        /** What a tap must hit to start a game: the square around the mascot and its bubble, padded. */
        fun startArea(mascotX: Float, mascotY: Float, bubble: Area?): Area {
            val square = Area(mascotX - START_TARGET / 2, mascotY - START_TARGET / 2, mascotX + START_TARGET / 2, mascotY + START_TARGET / 2)
            bubble ?: return square
            return square.union(Area(bubble.left - BUBBLE_PADDING, bubble.top - BUBBLE_PADDING, bubble.right + BUBBLE_PADDING, bubble.bottom + BUBBLE_PADDING))
        }
    }
}

/** Ten taps in a row, each within [GAP] of the last, open the game. */
class TapStreak {
    var count = 0
        private set
    private var last: Double? = null

    /** True on the tap that completes the streak; the count starts over. */
    fun tap(at: Double): Boolean {
        val previous = last
        count = if (previous != null && at - previous <= GAP) count + 1 else 1
        last = at
        if (count < NEEDED) return false
        count = 0
        last = null
        return true
    }

    companion object {
        const val GAP = 0.6
        const val NEEDED = 10
    }
}
