package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class NamedPlaceholderTest {
    private fun fitted(name: String, width: Int) = fittedName(name, { "在「$it」中发消息" }) { it.length <= width }

    @Test fun aNameThatFitsShowsWhole() {
        assertEquals("在「Kyoto trip」中发消息", fitted("Kyoto trip", 17))
    }

    @Test fun aLongNameIsShortenedInsideTheSentence() {
        assertEquals("在「Plann…」中发消息", fitted("Planning the Kyoto trip", 13))
    }

    @Test fun aCutAtASpaceLeavesNoGapBeforeTheDots() {
        assertEquals("在「Kyoto…」中发消息", fitted("Kyoto trip", 14))
    }

    @Test fun anEmojiIsNeverSplit() {
        assertEquals("在「ab…」中发消息", fitted("ab\uD83D\uDE80\uD83D\uDE80", 11))
    }

    @Test fun noRoomForTheNameLeavesTheDots() {
        assertEquals("在「…」中发消息", fitted("Kyoto trip", 3))
    }
}
