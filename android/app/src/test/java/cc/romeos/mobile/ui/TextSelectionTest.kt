package cc.romeos.mobile.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TextSelectionTest {
    @Test fun selectTextPutsOneMessageInSelectMode() {
        val selection = TextSelection()
        assertFalse(selection.isActive)
        selection.begin("m1:0", "Hello")
        assertTrue(selection.isActive)
        assertTrue(selection.isSelecting("m1:0", "Hello"))
        assertFalse(selection.isSelecting("m2:0", "Hello"))
    }

    @Test fun selectTextOnAnotherMessageMovesIt() {
        val selection = TextSelection()
        selection.begin("m1:0", "Hello")
        selection.begin("m2:0", "World")
        assertFalse(selection.isSelecting("m1:0", "Hello"))
        assertTrue(selection.isSelecting("m2:0", "World"))
    }

    /** A reply that streams on is no longer the text that was picked. */
    @Test fun aChangedTextIsNotSelecting() {
        val selection = TextSelection()
        selection.begin("m1:0", "Hello")
        assertFalse(selection.isSelecting("m1:0", "Hello, world"))
    }

    /** A message leaving select mode ends only its own: the one picked after it stays. */
    @Test fun endingAMessageLeavesAnotherInSelectMode() {
        val selection = TextSelection()
        selection.begin("m2:0", "World")
        selection.end("m1:0")
        assertTrue(selection.isSelecting("m2:0", "World"))
        selection.end("m2:0")
        assertFalse(selection.isActive)
    }

    @Test fun endEndsAny() {
        val selection = TextSelection()
        selection.begin("m1:0", "Hello")
        selection.end()
        assertFalse(selection.isActive)
    }
}
