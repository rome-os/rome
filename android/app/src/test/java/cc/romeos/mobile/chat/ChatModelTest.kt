package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.ModelOptions
import cc.romeos.mobile.net.RomeJson
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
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
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** A chat's model (iOS `ChatModelChoiceTests`): what it names, what its menu lists and marks, and how picks reach the server. */
class ChatModelTest {
    private val options: ModelOptions = RomeJson.decodeFromString(
        """{"auto":{"id":"auto","model":null,"modelName":null},"models":[
          {"id":"anthropic/claude-opus-5-6[1m]","name":"Opus 5.6","provider":"anthropic","common":true,"available":true},
          {"id":"anthropic/claude-haiku-5-5","name":"Haiku 5.5","provider":"anthropic","common":false,"available":true},
          {"id":"openai/gpt-6.3-astra","name":"GPT-6.3 Astra","provider":"openai","common":true,"available":false},
          {"id":"next/some-model","name":"Some Model","provider":"next","common":false,"available":true}]}""",
    )

    private fun session(fields: String): ChatSession = RomeJson.decodeFromString("""{"id":"c1","name":"n",$fields}""")

    private val pinned = """"followsDefault":false,"pinnedModel":{"by":"owner","providerId":"openai","selection":"openai/gpt-6.3-astra","model":"gpt-6.3-astra","modelName":"GPT-6.3 Astra"},"nextModel":"gpt-6.3-astra","autoModel":"next-9","autoModelName":"Next 9""""

    private fun choice(fields: String, picking: String? = null, options: ModelOptions? = this.options) = ChatModelChoice.of(session(fields), picking, options)

    private fun text(name: String) = Words.Arg.Text(name)

    @Test fun aChatOnAutoNamesTheModelItsNextTurnRuns() {
        assertEquals(
            ChatModelChoice(name = null, autoName = "Next 9", autoProvider = null, selected = "auto"),
            choice(""""followsDefault":true,"nextModel":"next-9","nextModelName":"Next 9","autoModel":null"""),
        )
        // An older server sends no name: the app's own table has it.
        val older = choice(""""followsDefault":true,"nextModel":"claude-opus-5-6[1m]"""", options = null)
        assertEquals("Opus 5.6", older.autoName)
        assertEquals("anthropic", older.autoProvider)
        // One that names no model never borrows a new chat's.
        assertNull(choice(""""followsDefault":true""").autoName)
    }

    @Test fun aPinnedChatShowsItsModelAndWhatAutoWouldRun() {
        assertEquals(ChatModelChoice(text("GPT-6.3 Astra"), "Next 9", null, "openai/gpt-6.3-astra"), choice(pinned))
        // The model that runs is named, and the pick stays marked.
        val served = choice(pinned.replace(""""nextModel":"gpt-6.3-astra"""", """"nextModel":"gpt-6.2-sol","nextModelName":"GPT-6.2 Sol""""))
        assertEquals(text("GPT-6.2 Sol"), served.name)
        assertEquals("openai/gpt-6.3-astra", served.selected)
        // A kept chat has no pick of its own, and is off the default too.
        val kept = choice(""""followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai"}""", options = null)
        assertEquals(Words.Arg.Provider("openai"), kept.name)
        assertNull(kept.selected)
    }

    @Test fun autoKnowsTheProviderItRunsOn() {
        fun on(model: String, options: ModelOptions?) = choice(""""followsDefault":true,"nextModel":"$model"""", options = options).autoProvider
        assertEquals("openai", on("gpt-6.2-sol", null))
        assertEquals("anthropic", on("claude-sonnet-5-6", null))
        // A model with neither prefix goes by the instance's list, or has no logo.
        assertEquals("next", on("some-model", options))
        assertNull(on("some-model", null))
        // Going back to Auto shows Auto's provider at once, not the pick's.
        val back = choice(pinned.replace(""""autoModel":"next-9"""", """"autoModel":"claude-opus-5-6[1m]""""), picking = "auto")
        assertTrue(back.isAuto)
        assertEquals("anthropic", back.autoProvider)
    }

    @Test fun aPickShowsBeforeTheServerHasIt() {
        val toAuto = choice(pinned, picking = "auto")
        assertEquals("Next 9", toAuto.autoName)
        assertTrue(toAuto.isAuto)
        val toModel = choice(""""followsDefault":true,"nextModel":"x"""", picking = "anthropic/claude-haiku-5-5")
        assertEquals(text("Haiku 5.5"), toModel.name)
        assertEquals("anthropic/claude-haiku-5-5", toModel.selected)
    }

    @Test fun theMenuLeavesOutWhatNoAccountRunsUnlessTheChatIsOnIt() {
        fun rows(selected: String) = ChatModelChoice(null, null, null, selected).rows(options).let { (first, more) -> first.map { it.name } to more.map { it.name } }
        assertEquals(listOf("Opus 5.6") to listOf("Haiku 5.5", "Some Model"), rows("auto"))
        assertEquals(listOf("Opus 5.6", "GPT-6.3 Astra"), rows("openai/gpt-6.3-astra").first)
        // The chat's own model is never a level down.
        assertEquals(listOf("Opus 5.6", "Haiku 5.5"), rows("anthropic/claude-haiku-5-5").first)
    }

    @Test fun aTaskChatSaysTheModelItRunsOn() {
        assertEquals(text("Next 9"), session(""""followsDefault":true,"nextModel":"next-9","nextModelName":"Next 9"""").runsOn)
        assertEquals(text("Opus 5.6"), session(""""followsDefault":true,"nextModel":"claude-opus-5-6[1m]"""").runsOn)
        // A chat kept on another provider names that when Rome cannot name the model.
        assertEquals(Words.Arg.Provider("openai"), session(""""followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai"},"nextModel":null""").runsOn)
        assertNull(session(""""followsDefault":true,"savedReasoningEffort":"high"""").runsOn)
    }

    // How picks, messages and reads reach the server.

    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    /** What reached the server, in order: `pick a`, `send One`, `read`. */
    private val log = CopyOnWriteArrayList<String>()
    @Volatile private var chat = """{"id":"c1","followsDefault":true}"""
    @Volatile private var pickFails = false
    @Volatile private var holdPick: CountDownLatch? = null
    /** The next messages wait for it. */
    @Volatile private var holdSend: CountDownLatch? = null
    /** The start of a topic chat waits for it. */
    @Volatile private var holdStart: CountDownLatch? = null
    /** The reads of a message's file wait for it. */
    @Volatile private var holdFile: CountDownLatch? = null
    @Volatile private var fileCode = 200
    @Volatile private var page = """{"messages":[]}"""
    @Volatile private var defaultProvider = "anthropic"
    /** Off for a workspace, whose live socket would keep the server from closing. */
    @Volatile private var socketWorks = true
    @Volatile private var socket: WebSocket? = null
    private val dir: File = Files.createTempDirectory("chat-model").toFile()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val body = request.body?.utf8().orEmpty()
                return when {
                    path == "/ws/events" && !socketWorks -> json("{}", 404)
                    path == "/ws/events" -> MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            socket = webSocket
                        }
                    }).build()
                    path == "/api/chat/sessions/c1/model" -> {
                        val id = Regex(""""largeModelSelection":"([^"]+)"""").find(body)!!.groupValues[1]
                        log += "pick $id"
                        holdPick?.await(10, TimeUnit.SECONDS)
                        if (pickFails) return json("{}", 500)
                        chat = if (id == "auto") """{"id":"c1","followsDefault":true}""" else """{"id":"c1","followsDefault":false,"pinnedModel":{"by":"owner","providerId":"p","selection":"$id"}}"""
                        json(chat)
                    }
                    path == "/api/chat/sessions/c1/turns" && request.method == "POST" -> {
                        val gate = holdSend
                        log += "send " + listOf("One", "Two", "Three").first { it in body }
                        gate?.await(10, TimeUnit.SECONDS)
                        json("{}")
                    }
                    path == "/api/chat/sessions/c1" -> {
                        log += "read"
                        json(chat)
                    }
                    path == "/api/chat/sessions/c1/messages" -> json(page)
                    path == FILE -> {
                        log += "file"
                        holdFile?.await(10, TimeUnit.SECONDS)
                        json("PNG", fileCode)
                    }
                    path == "/api/concierge/chats" && request.method == "POST" -> {
                        log += "start"
                        holdStart?.await(10, TimeUnit.SECONDS)
                        json("""{"id":"c1"}""")
                    }
                    path == "/api/ai-tools/default" -> {
                        defaultProvider = "openai"
                        chat = """{"id":"c1","followsDefault":true,"nextModel":"gpt-6.3-astra"}"""
                        json("{}")
                    }
                    path == "/api/ai-tools/status" -> json("""{"defaultProvider":{"provider":"$defaultProvider"}}""")
                    path.endsWith("/messages") -> json("""{"messages":[]}""")
                    path.endsWith("/turns") -> json("[]")
                    else -> json("{}")
                }
            }
        }
        server.start()
    }

    @After fun stop() {
        listOfNotNull(holdPick, holdSend, holdStart, holdFile).forEach { it.countDown() }
        scope.cancel()
        server.close()
        dir.deleteRecursively()
    }

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    private fun drafts() = DraftStore(File(dir, "Drafts"), "rome", scope, File(dir, "shown"))

    private fun store(concierge: Boolean = true, drafts: DraftStore? = null): ChatStore {
        val api = api()
        return ChatStore("c1", api, LiveEvents(api, scope), scope, concierge = concierge, drafts = drafts)
    }

    private fun workspace(): Workspace {
        socketWorks = false
        return Workspace("Mine", api(), scope, drafts = drafts())
    }

    /** Opens `chat` and answers its store. */
    private fun Workspace.goTo(chat: String): ChatStore = on {
        open(chat)
        current.value!!
    }

    private fun ChatStore.bubbles() = state.value.rows.filterIsInstance<Row.UserText>().map { it.text to it.state }

    /** What left the app, in order, without the reads. */
    private fun sent() = log.filter { it.startsWith("send") || it.startsWith("pick") }

    /** On the store's own thread, as the app calls it. */
    private fun <T> on(act: () -> T): T = runBlocking { withContext(scope.coroutineContext) { act() } }

    private fun waitFor(check: () -> Boolean) = runBlocking { withTimeout(5_000) { while (!check()) delay(10) } }

    private fun ChatStore.settled() = state.value.pickingModel == null

    private fun picks() = log.filter { it.startsWith("pick") }

    @Test fun ofQuickPicksTheLastOneStands() {
        val store = store()
        holdPick = CountDownLatch(1)
        on { for (pick in listOf("a", "b", "c")) store.pickModel(pick) }
        assertEquals("c", store.state.value.pickingModel)
        waitFor { picks().isNotEmpty() }
        holdPick!!.countDown()
        waitFor { store.settled() }
        // "a" was on its way already; "b" was never sent.
        assertEquals(listOf("pick a", "pick c"), log)
        assertEquals("c", store.state.value.chat?.pinnedModel?.selection)
        on { store.pickModel("auto") }
        waitFor { store.settled() }
        assertEquals(true, store.state.value.chat?.followsDefault)
    }

    @Test fun aFailedPickGoesBackAndSaysSoAndItsMessagesWait() {
        val store = store()
        pickFails = true
        holdPick = CountDownLatch(1)
        on {
            store.pickModel("a")
            store.send("One")
        }
        waitFor { picks().isNotEmpty() }
        holdPick!!.countDown()
        waitFor { store.settled() && store.state.value.notice == ChatNotice.ModelFailed }
        waitFor { store.state.value.rows.filterIsInstance<Row.UserText>().singleOrNull()?.state == SendState.Failed }
        // The server may have the pick even so: the chat is read again.
        waitFor { "read" in log }
        assertTrue(log.none { it.startsWith("send") })
        // The next message goes, and Send again sends the one that waited.
        on { store.send("Two") }
        waitFor { "send Two" in log }
        on { store.retry(store.state.value.rows.filterIsInstance<Row.UserText>().first { it.text == "One" }.key) }
        waitFor { "send One" in log }
    }

    @Test fun messagesAndAReadGoAfterThePickAndALaterPickAfterThem() {
        val store = store()
        holdPick = CountDownLatch(1)
        on { store.pickModel("a") }
        waitFor { picks().isNotEmpty() }
        on {
            store.send("One")
            store.send("Two")
            store.readChat()
            store.pickModel("b")
            store.pickModel("c")
        }
        assertEquals("c", store.state.value.pickingModel)
        runBlocking { delay(80) }
        assertEquals(listOf("pick a"), log)
        holdPick!!.countDown()
        waitFor { store.settled() && "read" in log }
        assertEquals(setOf("send One", "send Two"), log.subList(1, 3).toSet())
        assertEquals(listOf("pick c", "read"), log.drop(3))
        assertEquals("c", store.state.value.chat?.pinnedModel?.selection)
    }

    @Test fun autoTakesAKeptChatBackToTheDefault() {
        chat = """{"id":"c1","followsDefault":false,"pinnedModel":{"by":"kept","providerId":"openai"}}"""
        val store = store()
        on { store.readChat() }
        waitFor { store.state.value.chat?.followsDefault == false }
        on { store.pickModel(ModelOptions.AUTO) }
        waitFor { store.settled() }
        assertEquals(listOf("pick auto"), picks())
        assertEquals(true, store.state.value.chat?.followsDefault)
    }

    /** The Concierge moves a task to another depth with the turn it is for, while the task's chat stays open. */
    @Test fun aTurnInATaskChatReadsItsModelAgain() {
        chat = """{"id":"c1","nextModel":"claude-opus-5-6[1m]","savedReasoningEffort":"medium"}"""
        val store = store(concierge = false)
        on { store.start() }
        waitFor { store.state.value.chat?.savedReasoningEffort == "medium" && socket != null }
        runBlocking { delay(150) }
        chat = """{"id":"c1","nextModel":"claude-opus-5-6[1m]","savedReasoningEffort":"high"}"""
        socket!!.send(RUNNING)
        waitFor { store.state.value.chat?.savedReasoningEffort == "high" }
        on { store.stop() }
    }

    @Test fun aChatLeftWithAPickOnItsWayKeepsItAndItsOrderWhenOpenedAgain() {
        val space = workspace()
        val first = space.goTo("c1")
        waitFor { first.state.value.chat != null }
        holdPick = CountDownLatch(1)
        on { first.pickModel("a") }
        waitFor { picks().isNotEmpty() }
        space.goTo("other")
        val again = space.goTo("c1")
        // The model picked still shows, and a message sent now waits for it.
        assertEquals("a", again.state.value.pickingModel)
        on { again.send("One") }
        runBlocking { delay(80) }
        assertEquals(listOf("pick a"), sent())
        holdPick!!.countDown()
        waitFor { sent().size == 2 && !again.sending.value }
        assertEquals(listOf("pick a", "send One"), sent())
        assertEquals("a", again.state.value.chat?.pinnedModel?.selection)
        // With nothing on its way, a chat left stops: it opens afresh.
        space.goTo("other")
        assertNotSame(again, space.goTo("c1"))
        on { space.close() }
    }

    @Test fun aChatLeftWithAMessageOnItsWaySendsALaterPickAfterIt() {
        val space = workspace()
        val first = space.goTo("c1")
        waitFor { first.state.value.loaded }
        holdSend = CountDownLatch(1)
        on { first.send("One") }
        waitFor { sent().size == 1 }
        space.goTo("other")
        val again = space.goTo("c1")
        assertEquals(listOf("One" to SendState.Sending), again.bubbles())
        on {
            again.pickModel("b")
            again.send("Two")
        }
        runBlocking { delay(80) }
        assertEquals(listOf("send One"), sent())
        // Left once more, it all still goes, in order, and then the chat stops.
        space.goTo("other")
        holdSend!!.countDown()
        waitFor { sent().size == 3 && !again.sending.value }
        assertEquals(listOf("send One", "pick b", "send Two"), sent())
        waitFor { space.goTo("c1") !== again }
        on { space.close() }
    }

    @Test fun aNewChatLeftBeforeItWasMadeKeepsTheOrderToo() {
        val space = workspace()
        on { space.newChat() }
        holdStart = CountDownLatch(1)
        holdSend = CountDownLatch(1)
        on { space.current.value!!.send("One") }
        waitFor { "start" in log }
        space.goTo("other")
        holdStart!!.countDown()
        waitFor { sent().size == 1 }
        val made = space.goTo("c1")
        assertEquals(listOf("One" to SendState.Sending), made.bubbles())
        on { made.pickModel("a") }
        runBlocking { delay(80) }
        assertEquals(listOf("send One"), sent())
        holdSend!!.countDown()
        waitFor { sent().size == 2 }
        on { space.close() }
    }

    @Test fun sendAgainOfAMessageWithFilesTakesItsPlaceBeforeALaterPick() {
        page = FAILED_WITH_FILE
        val store = store(drafts = drafts())
        on { store.refresh() }
        waitFor { store.bubbles().isNotEmpty() }
        holdFile = CountDownLatch(1)
        on { store.retry(store.state.value.rows.filterIsInstance<Row.UserText>().single().key) }
        waitFor { "file" in log }
        on {
            store.pickModel("a")
            store.send("Two")
        }
        runBlocking { delay(80) }
        assertTrue(sent().isEmpty())
        holdFile!!.countDown()
        waitFor { sent().size == 3 }
        assertEquals(listOf("send One", "pick a", "send Two"), sent())
    }

    @Test fun aFileThatCannotBeReadBackHoldsNothingUp() {
        page = FAILED_WITH_FILE
        fileCode = 503
        val store = store(drafts = drafts())
        on { store.refresh() }
        waitFor { store.bubbles().isNotEmpty() }
        on {
            store.retry(store.state.value.rows.filterIsInstance<Row.UserText>().single().key)
            store.pickModel("a")
        }
        waitFor { store.settled() && !store.sending.value }
        assertEquals(listOf("pick a"), sent())
        assertEquals(ChatNotice.ResendFailed, store.state.value.notice)
        assertEquals(listOf("One" to SendState.Failed), store.bubbles().map { (text, state) -> text.take(3) to state })
    }

    @Test fun aNewDefaultInSettingsIsReadIntoTheChatUnderThem() {
        chat = """{"id":"c1","followsDefault":true,"nextModel":"claude-opus-5-6[1m]"}"""
        val space = workspace()
        val store = space.goTo("c1")
        on { space.openSettings() }
        waitFor { space.aiModel.state.value.defaultProvider == "anthropic" && store.state.value.chat != null }
        runBlocking { delay(150) }
        on { space.aiModel.setDefault("openai", moveExisting = false) }
        waitFor { space.aiModel.state.value.let { it.defaultProvider == "openai" && it.settingDefault == null } }
        waitFor { store.state.value.chat?.nextModel == "gpt-6.3-astra" }
        on { space.close() }
    }

    private companion object {
        const val FILE = "/api/assets/0123456789abcdef0123456789abcdef.png"
        const val FAILED_WITH_FILE = """{"messages":[{"id":"u1","sessionId":"c1","turnId":"t1","role":"user","createdAt":"2026-12-15T10:00:00Z","inputState":"failed",
            "content":"[{\"type\":\"text\",\"content\":\"One\\n\\n- File 1: [map.png](<$FILE>)\"}]"}]}"""
        const val RUNNING = """{"type":"event","topic":"chat.session:c1","event":"session_running","data":{"sessionId":"c1","running":true}}"""
    }
}
