package cc.romeos.mobile.ui

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.ui.HoldPress.Release
import cc.romeos.mobile.ui.ReleaseTarget.Cancel
import cc.romeos.mobile.ui.ReleaseTarget.Edit
import cc.romeos.mobile.ui.ReleaseTarget.Send
import kotlin.math.cos
import kotlin.math.sin
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** The arc and the touch, checked as on iOS (ios/RomeTests/HoldToTalkTests.swift). */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-w411dp-h891dp")
class HoldToTalkTest {
    @get:Rule val compose = createEmptyComposeRule()

    /** The microphone, and points all over the field, alone and with an attachment's row under its text. */
    private val starts = listOf(0f, 44f).flatMap { rows ->
        val top = -42 - 50 - rows
        val field = (-169..169 step 26).flatMap { x -> listOf(4f, 18f, 32f, 46f).map { Offset(x.toFloat(), top + it) } }
        field + Offset(154f, -67f)
    }

    @Test fun aFingerThatTremblesSends() {
        for (start in starts) {
            val arc = HoldArc(390f, start)
            for (step in 0 until 24) {
                val angle = step / 24f * 2 * Math.PI.toFloat()
                assertEquals("from $start", Send, arc.target(Offset(20 * cos(angle), 20 * sin(angle)), Send))
            }
            assertEquals(0f, arc.left(Offset.Zero))
        }
    }

    @Test fun theHalfUnderTheFingerWins() {
        for (start in starts) for (across in 25..165 step 20) for (side in listOf(-1, 1)) {
            val arc = HoldArc(390f, start)
            val end = Offset(side * across.toFloat(), -157 + HoldArc.SAG * across * across / 195 / 195)
            val slide = end - start
            // Closer, the finger went down on it over an attachment, and means to talk.
            if (slide.getDistance() <= 45) continue
            val target = (0..30).fold(Send) { target, step -> arc.target(slide * (step / 30f), target) }
            assertEquals("from $start to $end", if (side < 0) Cancel else Edit, target)
            assertEquals(Send, arc.target(Offset.Zero, target))
        }
    }

    @Test fun aFingerRestingOnAnEdgeKeepsItsTarget() {
        val arc = HoldArc()
        val edge = Offset(-110f, -61f)
        assertEquals(Send, arc.target(edge, Send))
        assertEquals(Cancel, arc.target(edge, Cancel))
        val between = Offset(-110f, -108f)
        assertEquals(Edit, arc.target(between, Edit))
        assertEquals(Cancel, arc.target(between, Cancel))
    }

    @Test fun aTouchIsATapUntilItHasStayed() = runTest {
        val press = HoldPress(backgroundScope)
        press.begin(0) { true }
        press.move(Offset(5f, -8f))
        assertEquals(Release.Tap, press.end(399))
        // A swipe that starts on the microphone takes the words back.
        press.begin(0) { true }
        press.move(Offset(0f, -90f))
        assertEquals(Release.Hold(Cancel), press.end(100))
        press.begin(0) { true }
        advanceTimeBy(401)
        assertEquals(Send, press.target)
        press.move(Offset(-200f, -110f))
        assertEquals(Cancel, press.target)
        press.move(Offset(0f, -110f))
        assertEquals(Release.Hold(Edit), press.end(900))
        assertNull(press.target)
    }

    /** A stalled main thread runs the timer and the lift in either order. */
    @Test fun theTouchsOwnTimesDecide() = runTest {
        val press = HoldPress(backgroundScope)
        press.begin(0) { true }
        assertEquals(Release.Hold(Send), press.end(500))
        press.begin(0) { true }
        advanceTimeBy(401)
        assertEquals(Release.Tap, press.end(100))
    }

    /** Listening that stops by itself, or never started, leaves nothing to send. */
    @Test fun aDroppedHoldEndsInNothing() = runTest {
        val press = HoldPress(backgroundScope)
        press.begin(0, stayed = true) { true }
        assertEquals(Send, press.target)
        press.drop()
        press.move(Offset(0f, -110f))
        assertNull(press.target)
        assertNull(press.end(900))
        press.begin(0, stayed = true) { false }
        assertNull(press.end(900))
        press.begin(0, stayed = true) { true }
        assertEquals(Release.Hold(Send), press.end(900))
    }

    @Test fun theHintShowsThreeTimesUntilLearned() {
        val prefs = RuntimeEnvironment.getApplication().getSharedPreferences("hint", Context.MODE_PRIVATE)
        assertEquals(listOf(true, true, true, false), List(4) { HoldHint(prefs).take() })
        prefs.edit().clear().commit()
        HoldHint(prefs).learned()
        assertFalse(HoldHint(prefs).take())
    }

    private var takes = true
    private val events = mutableListOf<Any>()
    private lateinit var press: HoldPress

    private fun show(test: () -> Unit) {
        val host = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        host.get().setContent {
            RomeTheme {
                press = rememberHoldPress()
                val start = { at: Offset, atMs: Long, stayed: Boolean -> press.begin(atMs, at, 1f, stayed) { true } }
                Box(Modifier.fillMaxSize()) {
                    HoldArcView(press, Modifier.matchParentSize())
                    HoldField(press, { takes }, { events += "keyboard" }, { at, atMs -> start(at, atMs, true) }, { events += it }, { events += "taken" }, {}, Modifier.align(Alignment.BottomStart).size(200.dp, 50.dp))
                    val interactions = remember { MutableInteractionSource() }
                    Box(
                        Modifier.align(Alignment.BottomEnd).size(50.dp).testTag("microphone")
                            .clickable { events += "click" }
                            .holdsMicrophone(press, interactions, { takes }, { at, atMs -> start(at, atMs, false) }, { events += it }, { events += "taken" }),
                    )
                }
            }
        }
        test()
        host.close()
    }

    @Test fun theFieldTellsATapFromAHoldFromASwipe() = show {
        val field = compose.onNodeWithTag("hold-field")
        field.performTouchInput { down(center); advanceEventTime(100); up() }
        field.performTouchInput { down(center); moveBy(Offset(0f, -100f)); advanceEventTime(100); up() }
        assertEquals(listOf<Any>("keyboard"), events)
        field.performTouchInput { down(center) }
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithContentDescription("Release to send").assertExists()
        field.performTouchInput { up() }
        assertEquals(listOf("keyboard", Release.Hold(Send)), events)
        // A draft that came back under the finger.
        field.performTouchInput { down(center) }
        takes = false
        compose.mainClock.advanceTimeBy(600)
        field.performTouchInput { up() }
        assertEquals(2, events.size)
    }

    @Test fun theMicrophoneKeepsItsClickForWhatAHoldDoesNotTake() = show {
        val microphone = compose.onNodeWithTag("microphone")
        microphone.performTouchInput { down(center); advanceEventTime(100); up() }
        assertEquals(listOf<Any>(Release.Tap), events)
        // The system takes the touch.
        microphone.performTouchInput { down(center); advanceEventTime(100); cancel() }
        assertEquals("taken", events.last())
        takes = false
        microphone.performTouchInput { down(center); advanceEventTime(100); up() }
        assertEquals("click", events.last())
        assertTrue(events.size == 3)
    }
}
