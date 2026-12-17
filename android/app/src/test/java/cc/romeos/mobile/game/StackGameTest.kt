package cc.romeos.mobile.game

import cc.romeos.mobile.romeupdate.RomeUpdateFailure
import cc.romeos.mobile.romeupdate.UpdateGate
import cc.romeos.mobile.romeupdate.RomeUpdateState
import kotlin.math.abs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StackGameTest {
    /** A 400 dp field: the base is 224 dp wide, at x 88. */
    private fun playing(best: Int = 0) = StackGame(400f, best).apply { start(0.0) }

    @Test fun theBaseIsAShareOfTheFieldCappedOnAWideScreen() {
        val phone = StackGame(400f)
        assertEquals(224f, phone.baseWidth)
        assertEquals(88f, phone.top.x)
        assertEquals(StackGame.MAX_BASE_WIDTH, StackGame(1000f).baseWidth)
    }

    @Test fun theBlockSlidesAndTurnsAtTheEdges() {
        val game = StackGame(400f)
        game.start(10.0)
        assertEquals(100f, game.movingX(11.0), 0.001f)
        // 176 dp of travel: at the right edge after 1.76 s, then back.
        assertEquals(176f, game.movingX(11.76), 0.01f)
        assertEquals(76f, game.movingX(12.76), 0.01f)
    }

    @Test fun anOverhangIsCutOffAndFalls() {
        val game = playing()
        val drop = game.drop(108f, 1.0)
        assertEquals(StackGame.Block(108f, 204f), game.top)
        assertEquals(StackGame.Drop.Cut(StackGame.Block(312f, 20f), 1, null), drop)
        val left = game.drop(100f, 2.0)
        assertEquals(StackGame.Block(108f, 196f), game.top)
        assertEquals(StackGame.Drop.Cut(StackGame.Block(100f, 8f), 1, null), left)
        assertEquals(2, game.score)
    }

    @Test fun aDropWithinFivePointsSnapsExactly() {
        val game = playing()
        assertEquals(StackGame.Drop.Perfect(1, 2, null), game.drop(93f, 1.0))
        assertEquals(StackGame.Block(88f, 224f), game.top)
        assertEquals(StackGame.Drop.Cut(StackGame.Block(82.5f, 5.5f), 1, null), game.drop(82.5f, 2.0))
    }

    @Test fun perfectsInARowRaiseTheMultiplierUpToFive() {
        val game = playing()
        val points = (0 until 6).mapNotNull { (game.drop(game.top.x, it + 1.0) as? StackGame.Drop.Perfect)?.points }
        // The fifth block also merges into a skill.
        assertEquals(listOf(2, 3, 4, 5, 5, 5), points)
        assertEquals(5, game.multiplier)
        game.drop(game.top.x + 20, 10.0)
        assertEquals(0, game.combo)
        assertEquals(1, game.multiplier)
    }

    @Test fun fromTheThirdPerfectTheBlockGrowsBack() {
        val game = playing()
        game.drop(128f, 1.0)
        assertEquals(184f, game.top.width)
        game.drop(game.top.x, 2.0)
        game.drop(game.top.x, 3.0)
        assertEquals(184f, game.top.width)
        game.drop(game.top.x, 4.0)
        assertEquals(StackGame.Block(124f, 192f), game.top)
        repeat(10) { game.drop(game.top.x, 5.0 + it) }
        assertEquals(224f, game.top.width)
    }

    @Test fun everyFifthBlockMergesIntoASkillAndEveryTwentyFifthIntoAnApp() {
        val game = playing()
        val merges = mutableListOf<StackGame.Merge>()
        for (index in 0 until 25) {
            // Off by 6 every time: no combo, a point a block.
            when (val drop = game.drop(game.top.x + if (index % 2 == 0) 6 else -6, index + 1.0)) {
                is StackGame.Drop.Cut -> drop.merge?.let(merges::add)
                is StackGame.Drop.Perfect -> drop.merge?.let(merges::add)
                else -> Unit
            }
            if (index == 4) {
                assertTrue(game.tower.subList(1, 6).all { it.tier == StackGame.Tier.Skill })
                assertEquals(10, game.score)
            }
            if (index == 5) assertEquals(StackGame.Tier.Action, game.top.tier)
        }
        assertEquals(List(4) { StackGame.Merge.Skill } + StackGame.Merge.App, merges)
        assertTrue(game.tower.subList(1, 26).all { it.tier == StackGame.Tier.App })
        assertEquals(StackGame.Tier.Action, game.tower[0].tier)
        assertEquals(25 + 4 * 5 + 25, game.score)
    }

    @Test fun noOverlapEndsTheGame() {
        val game = playing()
        assertEquals(StackGame.Drop.Miss(StackGame.Block(312f, 224f)), game.drop(312f, 1.0))
        assertEquals(StackGame.Phase.Over, game.phase)
        assertEquals(0, game.placed)
        assertNull(game.drop(2.0))
    }

    @Test fun aScoreAboveTheBestIsANewBest() {
        val game = playing(best = 1)
        game.drop(88f, 1.0)
        game.drop(400f, 2.0)
        assertEquals(2, game.best)
        assertTrue(game.newBest)
        val lower = playing(best = 9)
        lower.drop(88f, 1.0)
        lower.drop(400f, 2.0)
        assertEquals(9, lower.best)
        assertFalse(lower.newBest)
        val again = lower.restarted()
        assertEquals(StackGame.Phase.Ready, again.phase)
        assertEquals(0, again.score)
        assertEquals(9, again.best)
    }

    @Test fun speedRisesWithHeightUpToTheCap() {
        val game = playing()
        assertEquals(100f, game.speed)
        repeat(10) { game.drop(game.top.x, it + 1.0) }
        assertEquals(140f, game.speed)
        assertEquals(140f, game.slide.speed)
        repeat(60) { game.drop(game.top.x, it + 20.0) }
        assertEquals(StackGame.MAX_SPEED, game.speed)
    }

    @Test fun onlyATapOnTheMascotStartsOrPlaysAgain() {
        val game = StackGame(400f)
        val area = StackGame.startArea(200f, 600f, null)
        assertTrue(game.tapCounts(240f, 560f, area))
        assertFalse(game.tapCounts(250f, 600f, area))
        game.start(0.0)
        assertTrue(game.tapCounts(10f, 10f, area))
        game.drop(400f, 1.0)
        val lying = StackGame.startArea(340f, 660f, null)
        assertTrue(game.tapCounts(360f, 640f, lying))
        assertFalse(game.tapCounts(200f, 400f, lying))
    }

    @Test fun theBubbleCountsAsTheMascot() {
        val game = StackGame(400f)
        val area = StackGame.startArea(200f, 600f, StackGame.Area(150f, 500f, 250f, 540f))
        assertTrue(game.tapCounts(160f, 495f, area))
        assertFalse(game.tapCounts(100f, 495f, area))
    }

    @Test fun aNarrowerWindowScalesTheTowerAroundTheMiddle() {
        val game = playing()
        game.drop(108f, 1.0)
        val resized = game.resize(200f)
        assertTrue(resized === game)
        assertEquals(112f, game.baseWidth)
        // The base stays centred.
        assertEquals(100f, game.tower[0].x + game.tower[0].width / 2, 0.01f)
        assertTrue(abs(game.top.width - 204f * 112 / 224) < 0.01f)
        // Before the first tap it starts over at the new width.
        val fresh = StackGame(400f, best = 3).resize(200f)
        assertEquals(112f, fresh.baseWidth)
        assertEquals(3, fresh.best)
    }

    @Test fun tenQuickTapsOpenTheGame() {
        val streak = TapStreak()
        val opened = (0 until 10).map { streak.tap(it * 0.3) }
        assertEquals(List(9) { false } + true, opened)
        assertEquals(0, streak.count)
    }

    @Test fun aSlowTapStartsTheCountOver() {
        val streak = TapStreak()
        repeat(5) { streak.tap(it * 0.3) }
        assertFalse(streak.tap(5.0))
        assertEquals(1, streak.count)
    }

    @Test fun nothingMovesOnceTheEffectsEnd() {
        val game = playing()
        val effects = StackEffects()
        assertEquals(Double.POSITIVE_INFINITY, effects.busyUntil(playing = true, endLife = 2.0), 0.0)
        val level = game.tower.size
        effects.record(game.drop(game.top.x, 1.0)!!, level, game, 1.0)
        assertEquals(1.0 + StackEffects.FLOAT_LIFE, effects.busyUntil(playing = false, endLife = 2.0), 1e-9)
        assertEquals(Double.NEGATIVE_INFINITY, StackEffects().busyUntil(playing = false, endLife = 2.0), 0.0)
        // The camera eases up a level after a drop.
        assertEquals(0f, effects.shownLevel(1.0, reduceMotion = false), 0.001f)
        assertEquals(1f, effects.shownLevel(2.0, reduceMotion = false), 0.001f)
    }

    @Test fun theIdleFaceChangesOnlyAtItsSteps() {
        assertEquals(0.08f, StackFace.eyes(0.1))
        assertEquals(1f, StackFace.eyes(0.2))
        assertEquals(0f, StackFace.glance(0.5))
        assertEquals(-1.6f, StackFace.glance(2.0))
        assertEquals(1.6f, StackFace.glance(6.0))
    }

    @Test fun theEndLineLandsWordByWordInTime() {
        val count = 6
        assertEquals(0, EndLine.landed(0.0, count))
        assertEquals(count, EndLine.landed(EndLine.TIME, count))
        assertTrue(EndLine.start(count - 1, count) + EndLine.FALL <= EndLine.TIME + 1e-9)
        assertEquals(EndLine.HEIGHT, EndLine.pose(0.0).first, 0.001f)
        assertEquals(0f, EndLine.pose(EndLine.FALL).first, 0.001f)
    }

    @Test fun theStripSaysReachedOnlyForAnUpgradeItSaw() {
        val tracker = UpdateStripTracker()
        tracker.observe(RomeUpdateState.Updating("1.1.300", 0), null)
        assertEquals(UpdateStripTracker.Line.Progress, tracker.line(RomeUpdateState.Updating("1.1.300", 0)))
        tracker.observe(RomeUpdateState.UpToDate, "1.1.300")
        assertEquals(UpdateStripTracker.Line.Reached("1.1.300"), tracker.line(RomeUpdateState.UpToDate))

        // A dismissed failure is not a success.
        val dismissed = UpdateStripTracker()
        dismissed.observe(RomeUpdateState.Updating("1.1.300", 0), null)
        val failed = RomeUpdateState.Failed(RomeUpdateFailure.Start(null, "1.1.300", UpdateGate.StartFailure.Other))
        dismissed.observe(failed, null)
        assertEquals(UpdateStripTracker.Line.CouldNotStart, dismissed.line(failed))
        dismissed.observe(RomeUpdateState.Required(null, "1.1.300"), null)
        dismissed.observe(RomeUpdateState.UpToDate, null)
        assertEquals(UpdateStripTracker.Line.None, dismissed.line(RomeUpdateState.UpToDate))

        // A timed-out upgrade says so and can still finish.
        val late = UpdateStripTracker()
        late.observe(RomeUpdateState.Updating("1.1.300", 0), null)
        val timedOut = RomeUpdateState.Failed(RomeUpdateFailure.TimedOut("1.1.300"))
        late.observe(timedOut, null)
        assertEquals(UpdateStripTracker.Line.TookTooLong, late.line(timedOut))
        late.observe(RomeUpdateState.UpToDate, "1.1.300")
        assertEquals(UpdateStripTracker.Line.Reached("1.1.300"), late.line(RomeUpdateState.UpToDate))
    }
}
