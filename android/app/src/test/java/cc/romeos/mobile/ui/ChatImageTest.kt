package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatImageTest {
    @Test
    fun `a tall image is drawn smaller, then refused`() {
        assertEquals(1f, ChatImage.shrink(ChatImage.MAX_HEIGHT))
        assertEquals(2f / 3f, ChatImage.shrink(ChatImage.MAX_HEIGHT + 1))
        assertNull(ChatImage.shrink(ChatImage.MAX_HEIGHT * 3 / 2 + 2))
    }

    @Test
    fun `the page waits for every picture, and one that fails stops it`() {
        val loads = ChatImageLoads()
        val one = loads.begin()
        val two = loads.begin()
        loads.end(one)
        assertFalse(loads.settled)
        loads.end(two)
        assertTrue(loads.settled && !loads.failed)
        loads.end(loads.begin(), worked = false)
        assertTrue(loads.failed)
    }

    @Test
    fun `a table's columns share the width`() {
        fun widths(ideal: List<Int>, least: List<Int>, room: Int) = tableWidths(ideal.toIntArray(), least.toIntArray(), room).toList()
        assertEquals("all fit", listOf(40, 60), widths(listOf(40, 60), listOf(40, 60), 300))
        assertEquals("a narrow one keeps its own", listOf(40, 100, 100), widths(listOf(40, 500, 500), listOf(20, 20, 20), 240))
        assertEquals("a long word gets its room", listOf(150, 50), widths(listOf(500, 500), listOf(150, 20), 200))
        assertEquals("not even the words fit", listOf(150, 50), widths(listOf(500, 500), listOf(300, 100), 200))
    }
}
