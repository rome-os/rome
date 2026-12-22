package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConnectReply
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.ConnectBrowser
import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ConnectCardsTest {
    private val server = MockWebServer()
    /** The services that work now. */
    private val working = Collections.synchronizedSet(mutableSetOf<String>())
    /** How many reads of the list each service needs before it works, once its page opened. */
    private var readsUntilWorking = 2
    private var reads = 0
    private val calls = Collections.synchronizedList(mutableListOf<String>())
    private val opened = Collections.synchronizedList(mutableListOf<String>())
    private var closed = 0
    /** How long a run waits between its reads. */
    private var pauseMs = 0L
    /** How long the server takes to answer that the chat was told. */
    @Volatile private var tellMs = 0L
    private val single = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private val origin get() = "http://127.0.0.1:${server.port}"

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                val query = request.url.encodedQuery?.let { "?$it" }.orEmpty()
                calls += "${request.method} $path$query ${request.body?.utf8().orEmpty()}".trim()
                if (path.endsWith("/service-connected")) Thread.sleep(tellMs)
                val body = when (path) {
                    "/api/concierge/connectors" -> {
                        if (opened.isNotEmpty() && ++reads >= readsUntilWorking) working += listOf("github", "notion")
                        fun entry(service: String, connect: String) =
                            """{"service":"$service","origin":"connection","state":${if (service in working) "\"working\",\"account\":\"ray\"" else "null"},"connect":$connect}"""
                        """{"connectors":[
                        ${entry("github", """{"kind":"rome_oauth","url":"/api/oauth/github/start","available":true}""")},
                        ${entry("notion", """{"kind":"composio","path":"/api/apps/connector/connect","body":{"toolkit":"notion"}}""")},
                        ${entry("shopify", """{"kind":"rome_oauth","url":null,"available":false,"unavailableReason":"Rome Cloud is not linked."}""")}]}"""
                    }
                    "/api/oauth/github/start" -> """{"redirectUrl":"https://cloud.example/oauth/github?state=s"}"""
                    "/api/apps/connector/connect" -> """{"authorizationUrl":"https://notion.example/authorize"}"""
                    "/api/chat/sessions/c1/turns", "/api/chat/sessions/c2/turns", "/api/concierge/chats/c1/service-connected" -> "{}"
                    else -> return MockResponse.Builder().code(404).body("{}").build()
                }
                return MockResponse.Builder().code(200).body(body).build()
            }
        }
        server.start()
    }

    @After fun stop() {
        server.close()
        single.close()
    }

    private fun cards(scope: CoroutineScope) =
        ChatCards(InstanceApi(InstanceSession(origin, "tok", renew = { null })), scope, origin, pause = { delay(pauseMs) }).also {
            it.browser = object : ConnectBrowser {
                override fun open(url: String) {
                    opened += url
                }

                override fun close() {
                    closed++
                }
            }
        }

    private fun card(service: String) = ConnectCardPart(service, service, connect = ConnectEntry.Dashboard)

    private fun runOn(block: suspend CoroutineScope.(ChatCards) -> Unit) = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + single)
        try {
            withContext(single) { block(cards(scope)) }
        } finally {
            scope.cancel()
        }
    }

    private suspend fun ChatCards.settled(key: String): CardConnect = withTimeout(5_000) {
        while (state.value.connects[key].let { it == null || it == CardConnect.Connecting }) delay(10)
        state.value.connects.getValue(key)
    }

    @Test fun aRomeSignInStartsWithTheChatSoTheRomeTellsIt() = runOn { cards ->
        cards.connect(card("github"), "a1:0", "c1")
        assertEquals(CardConnect.Connected("ray"), cards.settled("a1:0"))
        assertEquals(listOf("https://cloud.example/oauth/github?state=s"), opened)
        assertEquals(1, closed)
        assertTrue(calls.any { it.startsWith("POST /api/oauth/github/start?chatId=c1") })
        // The start named the chat: the Rome tells it, not the app.
        assertFalse(calls.any { "service-connected" in it })
    }

    @Test fun aComposioConnectOpensItsLinkAndTellsTheChatOnceItWorks() = runOn { cards ->
        cards.connect(card("notion"), "a1:1", "c1")
        assertEquals(CardConnect.Connected("ray"), cards.settled("a1:1"))
        assertEquals(listOf("https://notion.example/authorize"), opened)
        assertTrue(calls.any { it == """POST /api/apps/connector/connect {"toolkit":"notion"}""" })
        assertTrue(calls.any { it == """POST /api/concierge/chats/c1/service-connected {"service":"notion"}""" })
    }

    @Test fun aServiceThatWorksAlreadyConnectsAtOnceAndAnOpenCardOnlyShowsIt() = runOn { cards ->
        working += "github"
        cards.checkConnected(card("github"), "old")
        assertEquals(CardConnect.Connected("ray"), cards.settled("old"))
        assertFalse(calls.any { "service-connected" in it })
        cards.connect(card("github"), "new", "c1")
        assertEquals(CardConnect.Connected("ray"), cards.settled("new"))
        assertTrue(opened.isEmpty())
        assertTrue(calls.any { "service-connected" in it })
    }

    @Test fun aServiceRomeCloudCannotConnectSaysWhy() = runOn { cards ->
        cards.connect(card("shopify"), "k", "c1")
        assertEquals(CardConnect.Failed("Rome Cloud is not linked.", CardConnect.Why.Unavailable), cards.settled("k"))
        assertTrue(opened.isEmpty())
    }

    @Test fun comingBackStopsWaitingAndReadsTheListOnce() = runOn { cards ->
        readsUntilWorking = Int.MAX_VALUE
        pauseMs = 100
        cards.connect(card("notion"), "k", "c1")
        withTimeout(5_000) { while (opened.isEmpty()) delay(10) }
        // Not connected when the guardian comes back: the card offers Connect again.
        cards.returned()
        withTimeout(5_000) { while (cards.state.value.connects["k"] != null) delay(10) }
        delay(100)
        assertNull(cards.state.value.connects["k"])
        // Connected just before they came back: the card says so, and tells the chat.
        cards.connect(card("notion"), "k", "c1")
        withTimeout(5_000) { while (opened.size < 2) delay(10) }
        working += "notion"
        cards.returned()
        assertEquals(CardConnect.Connected("ray"), cards.settled("k"))
        // The chat is told right after the card shows Connected.
        withTimeout(5_000) { while (calls.none { it == """POST /api/concierge/chats/c1/service-connected {"service":"notion"}""" }) delay(10) }
    }

    @Test fun comingBackWhileTheChatIsBeingToldTellsItOnce() = runOn { cards ->
        readsUntilWorking = 1
        pauseMs = 50
        tellMs = 500
        val told = """POST /api/concierge/chats/c1/service-connected {"service":"notion"}"""
        cards.connect(card("notion"), "k", "c1")
        // The run saw the service work and is telling the chat when the guardian comes back.
        withTimeout(5_000) { while (calls.none { it == told }) delay(10) }
        cards.returned()
        assertEquals(CardConnect.Connected("ray"), cards.settled("k"))
        delay(tellMs + 300)
        assertEquals(1, calls.count { it == told })
    }

    @Test fun theAiCardAnswersWithAnInteractionResult() = runOn { cards ->
        var refreshed = 0
        cards.answer("a1:0", "tu1", "c1", credits = true) { refreshed++ }
        withTimeout(5_000) { while (refreshed == 0) delay(10) }
        val sent = calls.single { it.startsWith("POST /api/chat/sessions/c1/turns") }.substringAfter(' ').substringAfter(' ')
        val parts = (Json.parseToJsonElement(sent) as JsonObject)["parts"].toString()
        assertEquals("""[{"type":"interaction_result","toolUseId":"tu1","output":{"connected":true,"credits":true}}]""", parts)
        assertTrue("a1:0" in cards.state.value.answering)
        assertFalse("a1:0" in cards.state.value.failed)
    }

    @Test fun aiCardsInTwoChatsWithTheSameToolUseAnswerApart() = runOn { cards ->
        var refreshed = 0
        cards.answer("a1:0", "tu1", "c1", credits = false) { refreshed++ }
        withTimeout(5_000) { while (refreshed < 1) delay(10) }
        // The other chat's card has not answered: it neither shows Connected nor skips its own answer.
        assertFalse("b1:0" in cards.state.value.answering)
        cards.answer("b1:0", "tu1", "c2", credits = false) { refreshed++ }
        withTimeout(5_000) { while (refreshed < 2) delay(10) }
        assertEquals(1, calls.count { it.startsWith("POST /api/chat/sessions/c1/turns") })
        assertEquals(1, calls.count { it.startsWith("POST /api/chat/sessions/c2/turns") })
        assertEquals(setOf("a1:0", "b1:0"), cards.state.value.answering)
    }

    @Test fun cardLinksStayOnTheWeb() {
        val home = "https://rome.example"
        assertEquals("https://rome.example/api/oauth/x/start", ChatCards.webUrl("/api/oauth/x/start", home))
        assertEquals("https://other.example/a", ChatCards.webUrl("https://other.example/a", home))
        assertNull(ChatCards.webUrl("javascript:alert(1)", home))
        assertNull(ChatCards.webUrl("//evil.example/a", home))
        assertNull(ChatCards.webUrl("", home))
        assertEquals("github" to true, ChatCards.oauthStart("https://rome.example/api/oauth/github/start?reconnect=1", home))
        assertNull(ChatCards.oauthStart("https://shop.example/api/oauth/github/start", home))
        assertNull(ChatCards.oauthStart("https://rome.example/api/oauth/github/callback", home))
        assertEquals("/api/x/start", ChatCards.apiPath("/api/x/start"))
        assertNull(ChatCards.apiPath("/api/../secrets"))
        assertNull(ChatCards.apiPath("https://rome.example/api/x"))
        val reply = ConnectReply(true, JsonObject(mapOf("redirectUrl" to JsonPrimitive("/connect"))))
        assertEquals("https://rome.example/connect", ChatCards.linkOf(reply, home))
    }
}
