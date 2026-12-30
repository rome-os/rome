package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.upload
import cc.romeos.mobile.settings.SettingsPage
import cc.romeos.mobile.ui.Picked
import cc.romeos.mobile.voice.AudioInterruptions
import cc.romeos.mobile.voice.ConversationControl
import cc.romeos.mobile.voice.ConversationPhone
import cc.romeos.mobile.voice.ConversationStop
import cc.romeos.mobile.voice.FakeAudio
import cc.romeos.mobile.voice.SamplePlayer
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** A voice conversation as the open Rome runs it: its words in the chat, and what ends it. */
class VoiceConversationTest {
    private val server = MockWebServer()
    // One thread, as the app's main thread runs the workspace.
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val dir: File = Files.createTempDirectory("voice").toFile()
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    @Volatile private var available = true
    @Volatile private var startFails = false
    /** Holds the answer to making a topic chat until it opens. */
    @Volatile private var making = CountDownLatch(0)
    /** The guardian's messages the server holds. */
    @Volatile private var stored = listOf<Pair<String, String>>()
    /** Rome's side of the open conversation, and what it was told. */
    @Volatile private var rome: WebSocket? = null
    private val told = CopyOnWriteArrayList<String>()

    private val conversation = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) { rome = webSocket }
        override fun onMessage(webSocket: WebSocket, text: String) {
            told += text
            if ("start" in text) webSocket.send("""{"type":"ready","sampleRate":24000}""")
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, null) }
    }

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val path = request.url.encodedPath
                return when {
                    path == "/ws/voice-conversation" -> MockResponse.Builder().webSocketUpgrade(conversation).build()
                    path == "/ws/events" -> json("{}", 404)
                    path == "/api/voice-conversation" -> json("""{"available":$available}""")
                    path == "/api/voice-conversation/settings" -> json("""{"voice":"Iris","speed":1.1}""")
                    path == "/api/voice-input" -> json("""{"available":true,"placeUnknown":"rome-cloud-signed-out"}""")
                    path == "/api/concierge/chats" && request.method == "POST" -> making.await().let { if (startFails) json("""{"error":"No room"}""", 400) else json("""{"id":"topic-1","name":""}""") }
                    path == "/api/concierge/chats" -> json("""{"chats":[{"id":"main","main":true},{"id":"t2","name":"Trip"}]}""")
                    path == "/api/chat/sessions/main/messages" -> json("""{"messages":[${stored.joinToString(",") { (id, text) -> """{"id":"$id","sessionId":"main","turnId":"t","role":"user","content":"$text","createdAt":"2026-12-22T10:00:00Z"}""" }}]}""")
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/turns") && request.method == "GET" -> json("[]")
                    path == "/api/chat/sessions" -> json("[]")
                    else -> json("{}")
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
        dir.deleteRecursively()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(10) } }

    /** Runs on the workspace's thread, as a tap does. */
    private fun <T> tap(act: () -> T): T = runBlocking { withContext(scope.coroutineContext) { act() } }

    private val phone = object : ConversationPhone {
        val log = CopyOnWriteArrayList<String>()
        override fun audio(interruptions: AudioInterruptions) = FakeAudio()
        override fun watchNetwork(onChange: (Boolean) -> Unit): () -> Unit = {}
        override fun show(control: ConversationControl) { log += "show" }
        override fun setMuted(muted: Boolean) = Unit
        override fun hide() { log += "hide" }
    }

    private object NoSamples : SamplePlayer {
        override fun play(wav: ByteArray, onEnd: (Boolean) -> Unit) = Unit
        override fun stop() = Unit
    }

    private fun workspace(): Workspace {
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val drafts = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))
        val space = Workspace("Test", api, scope, drafts = drafts, phone = phone, samples = NoSamples)
        runBlocking { scope.launch { space.load() }.join() }
        waitFor { space.voiceConversation.value && space.current.value?.state?.value?.loaded == true }
        return space
    }

    private fun Workspace.talk(): ChatStore {
        val chat = current.value!!
        tap { startConversation(chat) }
        waitFor { rome != null && told.isNotEmpty() }
        return chat
    }

    private fun bubbles(store: ChatStore) = store.state.value.rows.filterIsInstance<Row.UserText>().map { it.text to it.state }

    @Test fun wordsGrowInTheChatThenBecomeTheMessageRomeSent() {
        val space = workspace()
        val chat = space.talk()
        assertTrue(told.first().contains("\"chatId\":\"main\""))
        assertEquals("phone", requests.first { it.url.encodedPath == "/ws/voice-conversation" }.headers["x-rome-client"])
        rome!!.send("""{"type":"heard","settled":"What is ","pending":""}""")
        waitFor { bubbles(chat) == listOf("What is" to SendState.Heard) }
        rome!!.send("""{"type":"heard","settled":"What is ","pending":"next?"}""")
        waitFor { bubbles(chat) == listOf("What is next?" to SendState.Heard) }
        rome!!.send("""{"type":"turn","text":"What is next?","inputId":"i1"}""")
        waitFor { bubbles(chat) == listOf("What is next?" to SendState.Sent) }
        // The server has it a moment later, and nothing announces it: the chat reads again, and shows it once.
        stored = listOf("i1" to "What is next?")
        waitFor { chat.state.value.rows.any { it is Row.UserText && it.messageId == "i1" } }
        assertEquals(1, bubbles(chat).size)
        tap { space.close() }
    }

    /** What the sends to the main Chat do to a running turn, in order. */
    private fun priorities() = requests.filter { it.method == "POST" && it.url.encodedPath == "/api/chat/sessions/main/turns" }
        .map { Regex("priority\"[\\s\\S]*?(now|next)").find(it.body!!.utf8())!!.groupValues[1] }

    @Test fun aSendDuringItDoesNotCutRomeOff() {
        val space = workspace()
        val chat = space.current.value!!
        tap { chat.send("before") }
        waitFor { priorities().size == 1 }
        space.talk()
        tap { chat.send("", listOf(PickedFile(dir.upload("photo-1.jpg", "image/jpeg", byteArrayOf(1, 2, 3)), "content://media/1"))) }
        waitFor { priorities().size == 2 }
        // Another chat's running turn is not the conversation's.
        tap { space.open("t2") }
        val other = space.current.value!!
        tap { other.send("elsewhere") }
        waitFor { requests.any { it.method == "POST" && it.url.encodedPath == "/api/chat/sessions/t2/turns" && "\"now\"" in it.body!!.utf8() } }
        // Its chat opened again has a store of its own.
        tap { space.open("main") }
        val again = space.current.value!!
        tap { again.send("typed") }
        waitFor { priorities().size == 3 }
        tap { space.calls!!.end() }
        tap { again.send("after") }
        waitFor { priorities().size == 4 }
        assertEquals(listOf("now", "next", "next", "now"), priorities())
        tap { space.close() }
    }

    @Test fun aRefusedTurnLeavesNothingBehind() {
        val space = workspace()
        val chat = space.talk()
        rome!!.send("""{"type":"turn","text":"Hello","inputId":"i1"}""")
        waitFor { bubbles(chat).isNotEmpty() }
        rome!!.send("""{"type":"error","reason":"chat-refused"}""")
        waitFor { space.calls!!.call.value.notice == ConversationStop.ChatRefused }
        waitFor { bubbles(chat).isEmpty() }
        tap { space.close() }
    }

    @Test fun itGoesOnInAnotherChatAndItsLineComesBack() {
        val space = workspace()
        space.talk()
        tap { space.open("t2") }
        assertTrue(space.calls!!.call.value.runsElsewhere("t2"))
        rome!!.send("""{"type":"heard","settled":"Still here","pending":""}""")
        tap { space.openApps() }
        tap { space.returnToConversation() }
        assertEquals("main", space.current.value!!.sessionId)
        assertTrue(space.pages.value.isEmpty())
        // The chat's new store shows what was heard meanwhile.
        waitFor { bubbles(space.current.value!!) == listOf("Still here" to SendState.Heard) }
        tap { space.close() }
        waitFor { told.last().contains("stop") }
        assertEquals(listOf("show", "hide"), phone.log)
    }

    @Test fun aBlankPagesConversationMakesItsChat() {
        val space = workspace()
        tap { space.newChat() }
        space.talk()
        waitFor { space.current.value!!.sessionId == "topic-1" }
        assertTrue(told.first().contains("\"chatId\":\"topic-1\""))
        assertTrue(space.calls!!.call.value.runsIn("topic-1"))
        tap { space.close() }
    }

    @Test fun theBlankPagesFieldWaitsForItsChatSoNothingTypedIsLost() {
        making = CountDownLatch(1)
        val space = workspace()
        tap { space.newChat() }
        val page = space.current.value!!
        tap { page.composer.open() }
        waitFor { page.composer.ready }
        tap { space.startConversation(page) }
        waitFor { requests.any { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" } }
        tap { page.composer.text = "typed too early" }
        assertFalse(page.composer.canEdit)
        assertEquals("", page.composer.text)
        // What another app shares to the page meanwhile goes to the chat it becomes.
        tap { page.prefill("shared") }
        making.countDown()
        waitFor { space.current.value!!.sessionId == "topic-1" }
        // The made chat's field takes a draft while the conversation runs.
        val chat = space.current.value!!
        tap { chat.composer.open() }
        waitFor { chat.composer.text == "shared" }
        tap { chat.composer.text = "typed now" }
        assertEquals("typed now", chat.composer.text)
        tap { space.close() }
    }

    @Test fun aBlankPagesDraftGoesToTheChatItsConversationMakes() {
        making = CountDownLatch(1)
        val space = workspace()
        tap { space.newChat() }
        val page = space.current.value!!
        tap { page.composer.open() }
        waitFor { page.composer.ready }
        tap { page.composer.text = "typed before the call" }
        tap { space.startConversation(page) }
        waitFor { !page.composer.canEdit }
        making.countDown()
        waitFor { space.current.value!!.sessionId == "topic-1" }
        val chat = space.current.value!!
        tap { chat.composer.open() }
        waitFor { chat.composer.text == "typed before the call" }
        // The next blank page starts empty.
        tap { space.newChat() }
        val next = space.current.value!!
        tap { next.composer.open() }
        waitFor { next.composer.ready }
        assertEquals("", next.composer.text)
        tap { space.close() }
    }

    /** The header offers no phone until all of the page's draft can go along. */
    @Test fun aBlankPagesDraftMovesOnlyOnceItIsAllThere() {
        val space = workspace()
        tap { space.newChat() }
        val page = space.current.value!!
        assertFalse(page.composer.movable)
        tap { page.composer.open() }
        waitFor { page.composer.movable }
        val read = CompletableDeferred<Unit>()
        tap { page.composer.pick(listOf("photo"), photos = true) { read.await(); Picked.Refused(0) } }
        assertFalse(page.composer.movable)
        read.complete(Unit)
        waitFor { page.composer.movable }
        tap { space.close() }
    }

    @Test fun aBlankPageLeftDuringItsCallStillGivesItsDraftToTheChat() {
        making = CountDownLatch(1)
        val space = workspace()
        tap { space.newChat() }
        val page = space.current.value!!
        tap { page.composer.open() }
        waitFor { page.composer.ready }
        tap { page.composer.text = "typed before the call" }
        tap { space.startConversation(page) }
        waitFor { !page.composer.canEdit }
        tap { space.open("t2") }
        making.countDown()
        waitFor { space.chats.value.any { it.id == "topic-1" } && page.composer.canEdit }
        assertEquals("t2", space.current.value!!.sessionId)
        tap { space.open("topic-1") }
        val chat = space.current.value!!
        tap { chat.composer.open() }
        waitFor { chat.composer.text == "typed before the call" }
        tap { space.close() }
    }

    @Test fun hangingUpWhileTheChatIsMadeAndCallingAgainMakesOneChat() {
        making = CountDownLatch(1)
        val space = workspace()
        tap { space.newChat() }
        val page = space.current.value!!
        tap { page.composer.open() }
        waitFor { page.composer.movable }
        val made = { requests.count { it.method == "POST" && it.url.encodedPath == "/api/concierge/chats" } }
        tap { space.startConversation(page) }
        waitFor { made() == 1 }
        tap { space.calls!!.end() }
        assertFalse(space.calls!!.call.value.active)
        // The header offers no phone until the chat is made; a tap already on its way joins it.
        assertFalse(page.composer.movable)
        tap { space.startConversation(page) }
        making.countDown()
        waitFor { space.current.value!!.sessionId == "topic-1" && told.isNotEmpty() }
        assertTrue(space.calls.call.value.runsIn("topic-1"))
        assertEquals(1, made())
        tap { space.close() }
    }

    @Test fun aBlankPageWhoseChatCannotBeMadeSaysWhyAndCanTryAgain() {
        startFails = true
        making = CountDownLatch(1)
        val space = workspace()
        tap { space.newChat() }
        val page = space.current.value!!
        tap { page.composer.open() }
        waitFor { page.composer.ready }
        tap { space.startConversation(page) }
        waitFor { !page.composer.canEdit }
        tap { page.prefill("shared") }
        making.countDown()
        waitFor { !space.calls!!.call.value.active }
        assertEquals("No room", page.state.value.startFailure)
        assertNull(space.calls!!.call.value.notice)
        // The field takes edits again, and what was shared meanwhile.
        waitFor { page.composer.canEdit && page.composer.text == "shared" }
        startFails = false
        space.talk()
        waitFor { space.current.value!!.sessionId == "topic-1" }
        tap { space.close() }
    }

    @Test fun settingsReadTheVoiceAndWhyVoiceInputIsOff() {
        val space = workspace()
        tap { space.openSettings() }
        waitFor { space.conversationVoice!!.state.value.speaking?.summary == "Iris · 1.1×" }
        waitFor { space.voiceProblem.value == "rome-cloud-signed-out" }
        tap { space.openSettingsPage(SettingsPage.Voice) }
        available = false
        tap { space.closeSettings() }
        tap { space.openSettings() }
        waitFor { !space.voiceConversation.value }
        assertFalse(space.calls!!.call.value.active)
        tap { space.close() }
    }
}
