package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackToBottomTest {
    private val height = 600f

    @Test fun showsPastOneScreen() {
        assertFalse(BackToBottom.shows(false, distance = 550f, height = height))
        assertTrue(BackToBottom.shows(false, distance = 601f, height = height))
    }

    @Test fun hidesOnlyWellInsideTheLine() {
        // Between 0.6 and 1 screen it keeps what it was: no flicker.
        assertTrue(BackToBottom.shows(true, distance = 450f, height = height))
        assertFalse(BackToBottom.shows(false, distance = 450f, height = height))
        assertFalse(BackToBottom.shows(true, distance = 350f, height = height))
    }

    @Test fun nothingBeforeTheListIsMeasured() {
        assertFalse(BackToBottom.shows(false, distance = 5000f, height = 0f))
    }

    /** Something new while reading just above the bottom: the button shows at once. */
    @Test fun showsWithUnseenAtAShortDistance() {
        val far = BackToBottom.shows(false, distance = 200f, height = height)
        assertFalse(BackToBottom.visible(far, unseen = 0, following = false))
        assertTrue(BackToBottom.visible(far, unseen = 1, following = false))
        // At the bottom, new rows just show; no button.
        assertFalse(BackToBottom.visible(far, unseen = 1, following = true))
        assertTrue(BackToBottom.visible(true, unseen = 0, following = false))
    }

    @Test fun theDistanceCountsTheRowsBelowAtTheirAverageHeight() {
        assertEquals(0f, BackToBottom.distance(firstIndex = 0, firstOffset = 0, visibleSizes = listOf(100, 300)))
        assertEquals(40f, BackToBottom.distance(firstIndex = 0, firstOffset = 40, visibleSizes = listOf(100, 300)))
        assertEquals(640f, BackToBottom.distance(firstIndex = 3, firstOffset = 40, visibleSizes = listOf(100, 300)))
    }

    @Test fun onlyWhatArrivesWhileReadingAboveCountsAndComingBackClearsIt() {
        val scroll = TranscriptScroll()
        // The first count only says where counting starts.
        scroll.arrivals(4)
        scroll.follow(false)
        assertEquals(0, scroll.unseen)
        scroll.arrivals(5)
        scroll.arrivals(6)
        assertEquals(2, scroll.unseen)
        scroll.follow(true)
        assertEquals(0, scroll.unseen)
        scroll.arrivals(7)
        assertEquals(0, scroll.unseen)
    }

    /** Read again when the Chat comes back from a task chat: what came meanwhile puts the dot on. */
    @Test fun whatArrivedWhileTheTranscriptWasOffScreenCounts() {
        val scroll = TranscriptScroll()
        scroll.arrivals(0)
        scroll.follow(false)
        scroll.arrivals(0)
        assertEquals(0, scroll.unseen)
        scroll.arrivals(2)
        assertEquals(2, scroll.unseen)
    }
}
