package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatDecision
import cc.romeos.mobile.net.ChatSettings
import cc.romeos.mobile.net.ChatSettingsUpdate
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.net.adding
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatSettingsChangesTest {
    private val site = WorkingFolder.project("site")
    private val mac = WorkingFolder.device("d1", "Mac", "/Users/r/app")
    private val loaded = ChatSettings(name = "Trip", workingFolders = listOf(site), notes = "Ask first", canChangeInstructions = true)

    @Test fun nothingChangedSavesNothing() {
        assertTrue(ChatSettingsChanges.update(loaded, keepsName = false, name = "Trip", folders = listOf(site), notes = " Ask first \n", removed = emptyList()).isEmpty)
    }

    @Test fun aChangeGoesWithWhatWasRead() {
        val update = ChatSettingsChanges.update(loaded, keepsName = false, name = "Trip 2", folders = listOf(site, mac), notes = "Ask", removed = listOf("x1"))
        assertEquals(
            ChatSettingsUpdate(
                name = "Trip 2",
                workingFolders = listOf(site, mac),
                expectedWorkingFolders = listOf(site),
                notes = "Ask",
                expectedNotes = "Ask first",
                removeDecisions = listOf("x1"),
            ),
            update,
        )
    }

    @Test fun theMainChatKeepsItsName() {
        assertNull(ChatSettingsChanges.update(loaded, keepsName = true, name = "Main", folders = listOf(site), notes = "Ask first", removed = emptyList()).name)
    }

    @Test fun anotherMembersSaveLeavesTheInstructions() {
        val theirs = loaded.copy(canChangeInstructions = false)
        val update = ChatSettingsChanges.update(theirs, keepsName = false, name = "Trip", folders = emptyList(), notes = "Mine", removed = listOf("x1"))
        assertEquals(ChatSettingsUpdate(workingFolders = emptyList(), expectedWorkingFolders = listOf(site)), update)
    }

    @Test fun aConflictReadsAgainOnlyWhatChangedElsewhere() {
        val fresh = loaded.copy(name = "Renamed", notes = "Ask twice")
        val merged = ChatSettingsChanges.afterConflict(loaded, fresh, folders = listOf(site, mac), notes = "Mine")!!
        assertEquals("Trip", merged.loaded.name)
        assertEquals(listOf(site, mac), merged.folders)
        assertEquals("Ask twice", merged.notes)
        assertNull(ChatSettingsChanges.afterConflict(loaded, loaded.copy(name = "Renamed"), listOf(site), "Mine"))
    }

    @Test fun decisionsShowNewestFirstWithoutTheRemoved() {
        val old = ChatDecision("a", "Old", at = "2026-01-01T00:00:00Z")
        val new = ChatDecision("b", "New", at = "2026-12-01T00:00:00Z")
        val gone = ChatDecision("c", "Gone", at = "2026-12-02T00:00:00Z")
        assertEquals(listOf("b", "a"), ChatSettingsChanges.shown(listOf(old, new, gone), removed = listOf("c")).map { it.id })
    }

    @Test fun notesCountAsTheServerDoes() {
        assertEquals(3, ChatSettingsChanges.length("  a😀b \n"))
    }

    @Test fun aFolderIsAddedOnce() {
        val renamed = WorkingFolder.device("d1", "Mac mini", "/Users/r/app")
        assertEquals(listOf(site, mac), listOf(site, mac).adding(renamed))
    }

    @Test fun aChildPathTakesTheParentsSeparator() {
        assertEquals("/Users/r/app", ChatSettingsChanges.join("/Users/r", "app"))
        assertEquals("/app", ChatSettingsChanges.join("/", "app"))
        assertEquals("C:\\Users\\app", ChatSettingsChanges.join("C:\\Users", "app"))
        assertEquals("C:\\app", ChatSettingsChanges.join("C:\\", "app"))
    }
}
