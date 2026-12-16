package cc.romeos.mobile.ui

import cc.romeos.mobile.chat.ChatState
import cc.romeos.mobile.chat.Row
import org.junit.Assert.assertEquals
import org.junit.Test

class UnreadLineTest {
    @Test fun theLineIsCountedFromTheNewestRow() {
        val rows = listOf(Row.WebOnly("a"), Row.UnreadDivider, Row.WebOnly("b"), Row.WebOnly("c"))
        assertEquals(2, UnreadLine.index(ChatState(rows = rows)))
        // A running turn draws no row of its own: the header shows it.
        assertEquals(2, UnreadLine.index(ChatState(rows = rows, running = true)))
        assertEquals(-1, UnreadLine.index(ChatState(rows = rows - Row.UnreadDivider)))
    }
}
