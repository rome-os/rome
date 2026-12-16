package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MascotTest {
    @Test
    fun tapsCycleThroughTheReactionsAsOnIos() {
        val taps = (1..5).map { MascotReaction.forTap(it, reduceMotion = false) }
        assertEquals(
            listOf(MascotReaction.Blink, MascotReaction.Wink, MascotReaction.Glance, MascotReaction.Nod, MascotReaction.Blink),
            taps,
        )
    }

    @Test
    fun withoutMotionEveryTapBlinks() {
        assertTrue((1..4).all { MascotReaction.forTap(it, reduceMotion = true) == MascotReaction.Blink })
        assertEquals(MascotReaction.Blink, MascotReaction.forTap(0, reduceMotion = false))
    }

    @Test
    fun reactionsEndAtRestInAboutAThirdOfASecond() {
        for (reaction in MascotReaction.entries) {
            assertEquals(MascotPose.REST, reaction.steps.last().first)
            assertTrue(reaction.steps.sumOf { it.second } in 180..340)
        }
    }

    @Test
    fun aliveBlinksEveryThreeAndAHalfSeconds() {
        // Mid-blink: eyes nearly shut; between blinks: open.
        assertEquals(0.08f, MascotPose.at(0.09).eyeScale, 0.001f)
        assertEquals(1f, MascotPose.at(1.0).eyeScale, 0f)
        assertEquals(0.08f, MascotPose.at(3.6 + 0.09).eyeScale, 0.001f)
    }

    @Test
    fun aliveSwaysWithinSmallBounds() {
        for (step in 0..200) {
            val pose = MascotPose.at(step * 0.05)
            assertTrue(kotlin.math.abs(pose.glance) <= 1.6f)
            assertTrue(kotlin.math.abs(pose.nod) <= 0.9f)
            assertTrue(kotlin.math.abs(pose.tilt) <= 1.4f)
        }
    }

    @Test
    fun theIdleBlinkMixesTowardsShutEyes() {
        val half = MascotPose.REST.lerp(MascotPose.BLINK, 0.5f)
        assertEquals(0.54f, half.eyeScale, 0.001f)
        assertEquals(MascotPose.REST, MascotPose.REST.lerp(MascotPose.BLINK, 0f))
    }
}
