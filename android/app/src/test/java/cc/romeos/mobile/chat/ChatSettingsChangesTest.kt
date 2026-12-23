package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatDecision
import cc.romeos.mobile.net.ChatMemory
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
    private val loaded = ChatSettings(name = "Trip", workingFolders = listOf(site))

    @Test fun nothingChangedSavesNothing() {
        assertTrue(ChatSettingsChanges.update(loaded, keepsName = false, name = "Trip", folders = listOf(site)).isEmpty)
    }

    @Test fun aChangeGoesWithWhatWasRead() {
        val update = ChatSettingsChanges.update(loaded, keepsName = false, name = "Trip 2", folders = listOf(site, mac))
        assertEquals(
            ChatSettingsUpdate(
                name = "Trip 2",
                workingFolders = listOf(site, mac),
                expectedWorkingFolders = listOf(site),
            ),
            update,
        )
    }

    @Test fun theMainChatKeepsItsName() {
        assertNull(ChatSettingsChanges.update(loaded, keepsName = true, name = "Main", folders = listOf(site)).name)
    }

    @Test fun aConflictReadsTheFoldersAgainAndKeepsTheNameRead() {
        val fresh = loaded.copy(name = "Renamed", workingFolders = listOf(site, mac))
        val merged = ChatSettingsChanges.afterConflict(loaded, fresh)!!
        assertEquals("Trip", merged.name)
        assertEquals(listOf(site, mac), merged.workingFolders)
        assertNull(ChatSettingsChanges.afterConflict(loaded, loaded.copy(name = "Renamed")))
    }

    @Test fun theMemoryReadsTheFileOrAnOlderInstancesInstructions() {
        val old = loaded.copy(notes = "Ask first", decisions = listOf(ChatDecision("Metric")))
        assertEquals("Ask first\n\n- Metric", old.memoryText)
        assertEquals("- Discuss first.", old.copy(memory = ChatMemory("memory/chats/t.md", "- Discuss first.")).memoryText)
        assertEquals("", loaded.memoryText)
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
