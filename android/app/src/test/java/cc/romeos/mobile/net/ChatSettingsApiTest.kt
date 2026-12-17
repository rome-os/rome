package cc.romeos.mobile.net

import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class ChatSettingsApiTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    private fun ok(body: String) = MockResponse.Builder().code(200).body(body).build()

    @Test fun settingsReadTheirFoldersNotesAndDecisions() = runTest {
        server.enqueue(
            ok(
                """{"name":"Trip","workingFolders":[{"kind":"device","path":"/Users/r/trip","deviceId":"d1","deviceName":"Mac mini"}],
                "notes":"Ask first","decisions":[{"id":"x1","text":"Book trains","source":"just book them","at":"2026-12-03T10:00:00Z"}],
                "canChangeInstructions":true,"extra":1}""",
            ),
        )
        val settings = api().chatSettings("c 1")
        assertEquals("/api/concierge/chats/c%201/settings", server.takeRequest().url.encodedPath)
        val folder = settings.workingFolders.single()
        assertEquals("trip", folder.name)
        assertEquals("d:d1:/Users/r/trip", folder.id)
        assertEquals("Book trains", settings.decisions!!.single().text)
        assertEquals(true, settings.canChangeInstructions)
    }

    @Test fun aSaveSendsOnlyWhatItHolds() = runTest {
        server.enqueue(ok("""{"name":"New","workingFolders":[]}"""))
        val update = ChatSettingsUpdate(
            name = "New",
            workingFolders = listOf(WorkingFolder.project("site")),
            expectedWorkingFolders = listOf(WorkingFolder.device("d1", "Mac", "/a\\b")),
        )
        api().updateChatSettings("c1", update)
        val request = server.takeRequest()
        assertEquals("PATCH", request.method)
        assertEquals(
            """{"name":"New","workingFolders":[{"kind":"project","path":"site"}],"expectedWorkingFolders":[{"kind":"device","deviceId":"d1","path":"/a\\b"}]}""",
            request.body!!.utf8(),
        )
    }

    @Test fun aComputersFolderAsksForHiddenEntriesWithItsPathEncoded() = runTest {
        server.enqueue(ok("""{"path":"/Users/r","parent":"/Users","entries":[{"name":"b+c","type":"dir","hidden":false},{"name":".git","type":"dir","hidden":true},{"name":"A","type":"dir"},{"name":"f.txt","type":"file"}]}"""))
        val listing = api().deviceFolder("d1", "/Users/r")
        val url = server.takeRequest().url
        assertEquals("/Users/r", url.queryParameter("path"))
        assertEquals("1", url.queryParameter("includeHidden"))
        assertEquals(listOf("A", "b+c"), listing.folders())
        assertEquals(listOf(".git"), listing.folders("gi"))
    }

    @Test fun aRefusalReadsTheInstancesError() = runTest {
        server.enqueue(MockResponse.Builder().code(409).body("""{"error":"Chat is archived","code":"archived"}""").build())
        val error = runCatching { api().updateChatSettings("c1", ChatSettingsUpdate(name = "x")) }.exceptionOrNull() as ApiException
        assertEquals(409, error.status)
        assertEquals("Chat is archived", error.serverError)
        assertNull(ApiException(500, "oops").serverError)
    }
}
