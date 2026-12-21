package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.WorkingFolder
import java.util.concurrent.ConcurrentLinkedQueue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ChatSettingsSessionTest {
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val reads = ConcurrentLinkedQueue<String>()
    private val patches = ConcurrentLinkedQueue<MockResponse>()
    private val sent = ConcurrentLinkedQueue<String>()

    private val first = """{"name":"Trip","workingFolders":[{"kind":"project","path":"site"}],"notes":"Ask first","decisions":[{"id":"x1","text":"Book trains","source":"just book","at":"2026-12-03T10:00:00Z"}],"canChangeInstructions":true}"""

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.method == "PATCH" -> {
                    sent.add(request.body!!.utf8())
                    patches.poll() ?: MockResponse.Builder().code(200).body(first).build()
                }
                request.url.encodedPath == "/api/concierge/chats/c1/settings" ->
                    MockResponse.Builder().code(200).body(reads.poll() ?: first).build()
                else -> MockResponse.Builder().code(200).body("""{"chats":[]}""").build()
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private fun workspace() =
        Workspace("Rome", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope)

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(20) } }

    @Test fun theOpenSettingsAndTheirEditsLiveInTheWorkspace() {
        val workspace = workspace()
        val request = ChatSettingsRequest("c1")
        workspace.openChatSettings(request)
        val session = workspace.chatSettings.value!!
        waitFor { session.state.value.loaded != null }
        session.setNotes("Ask twice")
        session.addFolder(WorkingFolder.project("photos"))
        session.removeDecision("x1")
        session.setPicking(true)
        // A recreated Activity reads the same session back, edits and all; asking again keeps it.
        workspace.openChatSettings(request)
        val again = workspace.chatSettings.value!!
        assertSame(session, again)
        with(again.state.value) {
            assertEquals("Ask twice", notes)
            assertEquals(listOf("site", "photos"), folders.map { it.path })
            assertEquals(listOf("x1"), removed)
            assertTrue(picking)
            assertEquals("Ask first", loaded!!.notes)
        }
        workspace.closeChatSettings()
        assertNull(workspace.chatSettings.value)
    }

    @Test fun editsSaveCannotSendYetStillCountAsEdits() {
        val workspace = workspace()
        workspace.openChatSettings(ChatSettingsRequest("c1"))
        val session = workspace.chatSettings.value!!
        waitFor { session.state.value.loaded != null }
        assertFalse(session.edited())
        session.setNotes("Ask twice")
        // A name cleared to retype it: Save waits, but the sheet must not drop the notes on a drag.
        session.setName("")
        assertFalse(session.canSave())
        assertTrue(session.edited())
    }

    @Test fun aDoneSaveSendsTheChangesAndCloses() {
        val workspace = workspace()
        workspace.openChatSettings(ChatSettingsRequest("c1"))
        val session = workspace.chatSettings.value!!
        waitFor { session.canSave().not() && session.state.value.loaded != null }
        session.setName(" Trip 2 ")
        session.save()
        waitFor { workspace.chatSettings.value == null }
        assertEquals("""{"name":"Trip 2"}""", sent.single())
    }

    @Test fun aChatOnAConnectionKeepsItsPlatformsName() {
        reads.add("""{"name":"plans","workingFolders":[],"notes":"","canChangeInstructions":true,"fixedName":true}""")
        val workspace = workspace()
        workspace.openChatSettings(ChatSettingsRequest("c1"))
        val session = workspace.chatSettings.value!!
        waitFor { session.state.value.loaded != null }
        assertTrue(session.keepsName())
        session.setName("renamed")
        session.setNotes("Ask first")
        session.save()
        waitFor { workspace.chatSettings.value == null }
        assertFalse(sent.single().contains("name"))
    }

    @Test fun aConflictKeepsThePageWithWhatChangedElsewhere() {
        val workspace = workspace()
        val request = ChatSettingsRequest("c1", main = true)
        workspace.openChatSettings(request)
        val session = workspace.chatSettings.value!!
        waitFor { session.state.value.loaded != null }
        session.setNotes("Mine")
        session.addFolder(WorkingFolder.project("photos"))
        patches.add(MockResponse.Builder().code(409).body("""{"error":"conflict","code":"conflict"}""").build())
        reads.add(first.replace("Ask first", "Reply in Chinese"))
        session.save()
        waitFor { session.state.value.notice != null }
        assertSame(session, workspace.chatSettings.value)
        with(session.state.value) {
            assertEquals(ChatSettingsSession.Notice.ChangedMeanwhile, notice)
            assertEquals("Reply in Chinese", notes)
            assertEquals(listOf("site", "photos"), folders.map { it.path })
        }
    }
}
