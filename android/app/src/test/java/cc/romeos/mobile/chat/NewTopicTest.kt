package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatLocations
import cc.romeos.mobile.net.DeviceFolderListing
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.net.adding
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A chat's blank page and what a new topic chat picks on it (BlankChatTests, NewTopicApp on iOS). */
class NewTopicTest {
    @Test fun itGreetsByFirstNameOrWelcomes() {
        assertEquals("Ada", BlankChat.firstName("Ada Lovelace"))
        assertEquals("Ada", BlankChat.firstName("  Ada\tLovelace "))
        assertNull(BlankChat.firstName("  "))
        assertNull(BlankChat.firstName(null))
        assertNull(BlankChat.firstName("ada@example.com"))
    }

    @Test fun showsOnlyWhileAConciergeChatIsEmpty() {
        assertTrue(BlankChat.shows(ChatState(loaded = true), concierge = true))
        // Still loading: the chat may not be empty.
        assertFalse(BlankChat.shows(ChatState(loaded = false), concierge = true))
        assertFalse(BlankChat.shows(ChatState(loaded = true, rows = listOf(Row.WebOnly("w"))), concierge = true))
        // A task chat has none.
        assertFalse(BlankChat.shows(ChatState(loaded = true), concierge = false))
    }

    @Test fun aFolderIsNamedAndSentAsTheServerChecksIt() {
        assertEquals("rome", WorkingFolder.device("m", "Mac", "/Users/ada/code/rome").name)
        assertEquals("notes", WorkingFolder.device("w", "PC", "C:\\Users\\ada\\notes").name)
        assertEquals("""{"kind":"project","path":"website"}""", WorkingFolder.project("website").input.toString())
        assertEquals("""{"kind":"device","deviceId":"m","path":"/a"}""", WorkingFolder.device("m", "Mac", "/a").input.toString())
        // Picked twice, kept once.
        val folders = listOf(WorkingFolder.project("website")).adding(WorkingFolder.project("website")).adding(WorkingFolder.device("m", "Mac", "/a"))
        assertEquals(listOf("p:website", "d:m:/a"), folders.map { it.id })
    }

    @Test fun theDefaultProjectIsNoFolderToPick() {
        val locations = RomeJson.decodeFromString<ChatLocations>(
            """{"projects":{"rootPath":"/p","projects":[{"name":"default","path":"/p/default"},{"name":"website","displayName":"Website"}]},"devices":null}""",
        )
        assertEquals(listOf("Website"), locations.pickableProjects.map { it.label })
        assertTrue(locations.hasPlaces)
        val none = RomeJson.decodeFromString<ChatLocations>("""{"projects":{"projects":[{"name":"default"}]},"devices":[]}""")
        assertFalse(none.hasPlaces)
    }

    @Test fun hiddenFoldersShowOnlyToASearch() {
        val listing = RomeJson.decodeFromString<DeviceFolderListing>(
            """{"path":"/Users/ada","parent":"/Users","entries":[
                {"name":"code","type":"dir"},{"name":".config","type":"dir","hidden":true},
                {"name":"Apps","type":"dir"},{"name":"notes.txt","type":"file"},{"name":".old","type":"dir"}]}""",
        )
        assertEquals(listOf("Apps", "code"), listing.folders())
        assertEquals(listOf(".config"), listing.folders("conf"))
    }

    @Test fun aChildPathTakesItsParentsSeparator() {
        assertEquals("/Users/ada/code", FolderPicking.join("/Users/ada", "code"))
        assertEquals("/code", FolderPicking.join("/", "code"))
        assertEquals("C:\\Users\\code", FolderPicking.join("C:\\Users", "code"))
        assertEquals("ada", FolderPicking.title("/Users/ada"))
        assertEquals("/", FolderPicking.title("/"))
    }

    @Test fun aRefusalIsReadByItsCode() {
        assertEquals("offline", FolderPicking.code(ApiException(409, """{"error":"offline"}""")))
        assertNull(FolderPicking.code(ApiException(500, "boom")))
        assertNull(FolderPicking.code(IllegalStateException()))
    }

    @Test fun chooseAppOffersRunningLauncherAppsWithAPageByName() {
        val apps = listOf(
            InstalledApp("zeta", "Zeta", fullHref = "/full/apps/zeta"),
            InstalledApp("alpha", "alpha", fullHref = "/full/apps/alpha"),
            InstalledApp("stopped", "Stopped"),
            InstalledApp("hidden", "Hidden", fullHref = "/full/apps/hidden", isInLauncher = false),
            InstalledApp("user-skills", "Skills", fullHref = "/full/apps/user-skills"),
            InstalledApp("old", "Old", fullHref = "/full/apps/old", hideInLauncher = true),
        )
        assertEquals(listOf("alpha", "zeta"), AppChoice.offered(apps).map { it.id })
        assertEquals(listOf("zeta"), AppChoice.offered(apps, " ZE ").map { it.id })
        assertEquals(AppChoice.offered(apps), AppChoice.offered(apps, "   "))
        assertTrue(AppChoice.offered(apps, "zzzz").isEmpty())
        // The ones opened last on this phone first, newest first.
        assertEquals(listOf("zeta", "alpha"), AppChoice.offered(apps, recent = listOf("gone", "zeta")).map { it.id })
    }
}
