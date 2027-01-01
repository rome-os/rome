package cc.romeos.mobile.ui

import cc.romeos.mobile.ui.SendPlace.Control
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SendPlaceTest {
    @Test fun holdsSendWithADraftElseStopWhileATurnRuns() {
        assertEquals(Control.Send, SendPlace.holds(hasDraft = true, running = false, listening = false))
        assertEquals(Control.Send, SendPlace.holds(hasDraft = true, running = true, listening = true))
        assertEquals(Control.Stop, SendPlace.holds(hasDraft = false, running = true, listening = false))
        assertNull(SendPlace.holds(hasDraft = false, running = false, listening = false))
        // While listening, the field's stop is voice input's.
        assertNull(SendPlace.holds(hasDraft = false, running = true, listening = true))
    }

    /** A suggestion's button takes the place only while nothing else has it, and a double tap on it never sends. */
    @Test fun holdsASuggestionsButtonWhileEmpty() {
        assertEquals(Control.Suggestion, SendPlace.holds(hasDraft = false, running = false, listening = false, suggests = true))
        assertEquals(Control.Send, SendPlace.holds(hasDraft = true, running = false, listening = false, suggests = true))
        assertEquals(Control.Stop, SendPlace.holds(hasDraft = false, running = true, listening = false, suggests = true))
        assertTrue(SendPlace.dropsTap(Control.Send, 1_200, SendPlace.Tap(Control.Suggestion, atMs = 1_000)))
    }

    @Test fun holdsNoStopDuringAVoiceConversation() {
        // Talking over Rome stops its turn. Typed words still send.
        assertNull(SendPlace.holds(hasDraft = false, running = true, listening = false, inConversation = true))
        assertEquals(Control.Send, SendPlace.holds(hasDraft = true, running = true, listening = false, inConversation = true))
    }

    /** An empty place folds away, so voice input sits at the edge, as on the web and iOS. */
    @Test fun takesRoomOnlyWhenItHoldsSomething() {
        assertFalse(SendPlace.takesRoom(null, listening = false, roomAtStart = false))
        assertTrue(SendPlace.takesRoom(Control.Send, listening = false, roomAtStart = false))
        assertTrue(SendPlace.takesRoom(Control.Stop, listening = false, roomAtStart = false))
    }

    /** Listening keeps the room the place had when it began, so voice input holds still. */
    @Test fun listeningKeepsTheRoomItBeganWith() {
        // Began with the place folded: words heard bring no Send.
        assertFalse(SendPlace.takesRoom(Control.Send, listening = true, roomAtStart = false))
        // Began beside Stop or Send: the place keeps its room, empty or not.
        assertTrue(SendPlace.takesRoom(null, listening = true, roomAtStart = true))
        assertTrue(SendPlace.takesRoom(Control.Send, listening = true, roomAtStart = true))
    }

    /** A task chat's turn runs only once the server has the message: until its Stop shows, the place keeps its room. */
    @Test fun aSendKeepsThePlaceUntilItsStopShows() {
        assertTrue(SendPlace.takesRoom(null, listening = false, roomAtStart = false, awaitingStop = true))
        assertFalse(SendPlace.takesRoom(null, listening = false, roomAtStart = false, awaitingStop = false))
        assertTrue(SendPlace.STOP_WAIT_MS > SendPlace.DOUBLE_TAP_MS)
    }

    @Test fun dropsTheSecondTapOfADoubleTap() {
        val sent = SendPlace.Tap(Control.Send, atMs = 1_000)
        // Send brought Stop under the finger.
        assertTrue(SendPlace.dropsTap(Control.Stop, 1_200, sent))
        // Stop ended a task chat's turn, the place folded, and voice input moved under the finger.
        assertTrue(SendPlace.dropsTap(Control.Listen, 1_200, SendPlace.Tap(Control.Stop, atMs = 1_000)))
        // A later tap, another tap on the same control, or a first tap is the guardian's.
        assertFalse(SendPlace.dropsTap(Control.Stop, 1_000 + SendPlace.DOUBLE_TAP_MS, sent))
        assertFalse(SendPlace.dropsTap(Control.Send, 1_200, sent))
        assertFalse(SendPlace.dropsTap(Control.Stop, 1_200, null))
    }
}
