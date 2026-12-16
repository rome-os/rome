package cc.romeos.mobile.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UserBubbleMarkTest {
    @Test fun aMessageWithTextKeepsItsMarkOnTheBubble() {
        assertTrue(hasUserBubble("厨房这样改可以吗？", quoted = false, files = false))
        assertTrue("a quote draws a bubble too", hasUserBubble("", quoted = true, files = false))
        assertTrue("files go in the bubble", hasUserBubble("", quoted = false, files = true))
        assertFalse("photos alone carry it", hasUserBubble("", quoted = false, files = false))
        assertFalse("blank words draw no bubble", hasUserBubble("  ", quoted = false, files = false))
    }
}
