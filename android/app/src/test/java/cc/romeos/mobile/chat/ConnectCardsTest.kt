package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConnectReply
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.ConnectBrowser
import cc.romeos.mobile.settings.OtherAccount
import cc.romeos.mobile.settings.SetupRunner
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
    /** Answers by path, before the fixed ones: each once, the last one again and again. */
    private val replies = java.util.concurrent.ConcurrentHashMap<String, MutableList<String>>()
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
                val listed = replies[path]?.let { if (it.size > 1) it.removeAt(0) else it.single() }
                val body = listed ?: when (path) {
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

    @Test fun comingBackStopsWaitingAfterALastLook() = runOn { cards ->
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

    /** The list's entry for a kind whose setup the card starts; `state` null for one not connected. */
    private fun entry(kind: String, state: String? = null, id: String? = null) =
        """{"service":"$kind","origin":"connection","state":${state?.let { "\"$it\"" }},"account":${id?.let { "\"$it-name\"" }},"connectionId":${id?.let { "\"$it\"" }},
        "connect":${if (state == "working") "null" else """{"kind":"rome_oauth","url":"/api/oauth/$kind/start","available":true,"start":"/api/connections/${id ?: kind}/start"}"""}}"""

    /** Accounts of Rome's GitHub App, each with whether repositories are picked. */
    private fun gitHub(vararg accounts: Pair<String, Boolean>): String {
        val list = accounts.joinToString { (id, picked) ->
            val status = if (picked) """{"state":"working"}""" else """{"state":"needs-setup","settings":[{"id":"github-app.install","text":"Install","url":"$INSTALL"}]}"""
            """{"id":"$id","handle":"$id-name","status":$status}"""
        }
        return """{"kinds":[{"kind":"github_app","name":"GitHub","accounts":[$list]}]}"""
    }

    private fun connectors(vararg entries: String) = """{"connectors":[${entries.joinToString()}]}"""

    /** A setup that opens a sign-in; its reads answer `steps`, the last one again and again. */
    private fun setup(idOrKind: String, vararg steps: String) {
        replies["/api/connections/$idOrKind/start"] = mutableListOf("""{"cid":"s1","state":{"status":"awaiting-redirect","url":"$SIGN_IN"}}""")
        replies["/api/setups/s1"] = steps.map { """{"state":$it}""" }.toMutableList()
        replies["/api/setups/s1/cancel"] = mutableListOf("{}")
    }

    private fun called(prefix: String) = calls.toList().count { it.startsWith(prefix) }

    @Test fun anEntryWithASetupRunsItAndLeavesTheTellingToTheRome() = runOn { cards ->
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("google")), connectors(entry("google", "working", "g1")))
        setup("google", """{"status":"done","grant":{"connectionId":"g1"}}""")
        cards.connect(card("google"), "k", "c1")
        assertEquals(CardConnect.Connected("g1-name"), cards.settled("k"))
        assertEquals(listOf(SIGN_IN), opened)
        val body = Json.parseToJsonElement(calls.single { it.startsWith("POST /api/connections/google/start") }.substringAfter("/start ")) as JsonObject
        assertEquals(JsonPrimitive("c1"), body["chatId"])
        // A setup started elsewhere would tell another chat.
        assertEquals(JsonPrimitive(true), body["force"])
        assertEquals(JsonPrimitive(origin), body["returnOrigin"])
        assertEquals(0, called("POST /api/oauth") + called("POST /api/concierge"))
        // Only GitHub has repositories to wait for.
        assertEquals(0, called("GET /api/connections"))
    }

    @Test fun gitHubConnectsOnceRepositoriesArePicked() = runOn { cards ->
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app")), connectors(entry("github_app", "working", "g1")))
        replies["/api/connections"] = mutableListOf(gitHub("g1" to false), gitHub("g1" to false), gitHub("g1" to true))
        setup("github_app", """{"status":"done","grant":{"connectionId":"g1"}}""")
        cards.connect(card("github_app"), "k", "c1")
        assertEquals(CardConnect.Connected("g1-name"), cards.settled("k"))
        assertEquals(3, called("GET /api/connections"))
        // The sign-in's page goes on to GitHub's by itself.
        assertEquals(listOf(SIGN_IN), opened)
        assertEquals(1, closed)
        assertEquals(0, called("POST /api/concierge"))
    }

    /** Left with no repository picked, the next tap opens GitHub's page for that account, with no second sign-in, whichever account the list names first. */
    @Test fun gitHubLeftHalfwayGoesOnFromItsPage() = runOn { cards ->
        pauseMs = 5
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app", "broken", "g1"), entry("github_app", "working", "g2")))
        replies["/api/connections"] = mutableListOf(gitHub("g1" to false, "g2" to true))
        setup("g1", """{"status":"done","grant":{"connectionId":"g1"}}""")
        cards.connect(card("github_app"), "k", "c1")
        withTimeout(5_000) { while (called("GET /api/connections") == 0) delay(5) }
        cards.returned()
        assertEquals(CardConnect.PickRepositories("g1"), cards.settled("k"))
        assertEquals(0, called("POST /api/concierge"))

        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app", "working", "g2"), entry("github_app", "working", "g1")))
        // Drawn again, the card stays on its account. The check ends with its read of the accounts.
        val reads = called("GET /api/connections")
        cards.checkConnected(card("github_app"), "k")
        withTimeout(5_000) { while (called("GET /api/connections") == reads && cards.state.value.connects["k"] == CardConnect.PickRepositories("g1")) delay(5) }
        delay(100)
        assertEquals(CardConnect.PickRepositories("g1"), cards.state.value.connects["k"])

        replies["/api/connections"] = mutableListOf(gitHub("g1" to false, "g2" to true), gitHub("g1" to true, "g2" to true))
        cards.connect(card("github_app"), "k", "c1")
        assertEquals(CardConnect.Connected("g1-name"), cards.settled("k"))
        assertEquals(listOf(SIGN_IN, INSTALL), opened)
        assertEquals(1, called("POST /api/connections"))
        assertEquals(1, called("POST /api/concierge/chats/c1/service-connected"))
    }

    /** The instance may still answer the count from before the guardian picked repositories and came back. */
    @Test fun gitHubPickedJustBeforeComingBackStillConnects() = runOn { cards ->
        pauseMs = 5
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app", "working", "g1")))
        replies["/api/connections"] = mutableListOf(gitHub("g1" to false))
        cards.connect(card("github_app"), "k", "c1")
        withTimeout(5_000) { while (opened.isEmpty()) delay(5) }
        replies["/api/connections"] = mutableListOf(gitHub("g1" to false), gitHub("g1" to true))
        cards.returned()
        assertEquals(CardConnect.Connected("g1-name"), cards.settled("k"))
    }

    @Test fun anOpenedGitHubCardAsksForRepositoriesUntilSomeArePicked() = runOn { cards ->
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app", "working", "g1")))
        replies["/api/connections"] = mutableListOf(gitHub("g1" to false), gitHub("g1" to true))
        cards.checkConnected(card("github_app"), "k")
        assertEquals(CardConnect.PickRepositories("g1"), cards.settled("k"))
        cards.checkConnected(card("github_app"), "k")
        withTimeout(5_000) { while (cards.state.value.connects["k"] != CardConnect.Connected("g1-name")) delay(5) }
        assertTrue(opened.isEmpty())
        assertEquals(0, called("POST"))
    }

    @Test fun gitHubDisconnectedMeanwhileIsNotConnected() = runOn { cards ->
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app")))
        replies["/api/connections"] = mutableListOf(gitHub("g1" to false), gitHub())
        setup("github_app", """{"status":"done","grant":{"connectionId":"g1"}}""")
        cards.connect(card("github_app"), "k", "c1")
        assertEquals(CardConnect.Failed(), cards.settled("k"))
    }

    /** Said before that account's repositories are picked, and with the page gone. */
    @Test fun aReconnectToAnotherAccountNamesBoth() = runOn { cards ->
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("github_app", "broken", "g1")))
        replies["/api/connections"] = mutableListOf(gitHub("g1" to true, "g2" to false))
        setup("g1", """{"status":"done","grant":{"connectionId":"g2","insteadOf":"g1"}}""")
        cards.connect(card("github_app"), "k", "c1")
        assertEquals(CardConnect.ReachedOther(OtherAccount("g2-name", "g1-name")), cards.settled("k"))
        assertEquals(1, called("GET /api/connections"))
        assertEquals(1, closed)
    }

    /** Coming back before signing in stops the card for the next tap, and ends the setup, which would tell this chat later. */
    @Test fun comingBackFromTheSignInStopsTheCard() = runOn { cards ->
        pauseMs = 50
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("google")))
        setup("google", """{"status":"awaiting-redirect","url":"$SIGN_IN"}""")
        cards.connect(card("google"), "k", "c1")
        withTimeout(5_000) { while (opened.isEmpty()) delay(5) }
        cards.returned()
        withTimeout(5_000) { while ("k" in cards.state.value.connects) delay(5) }
        assertEquals(1, called("GET /api/setups/s1"))
        assertEquals(1, called("POST /api/setups/s1/cancel"))
    }

    /** Back right after signing in, while the instance still finishes. */
    @Test fun comingBackWhileTheInstanceFinishesStillConnects() = runOn { cards ->
        pauseMs = 5
        replies["/api/concierge/connectors"] = mutableListOf(connectors(entry("google")), connectors(entry("google", "working", "g1")))
        val finishing = """{"status":"presenting","view":{"progress":true}}"""
        setup("google", finishing, finishing, finishing, """{"status":"done","grant":{"connectionId":"g1"}}""")
        cards.connect(card("google"), "k", "c1")
        withTimeout(5_000) { while (opened.isEmpty()) delay(1) }
        cards.returned()
        assertEquals(CardConnect.Connected("g1-name"), cards.settled("k"))
    }

    private companion object {
        const val SIGN_IN = "https://accounts.example.com/authorize?state=s"
        const val INSTALL = "https://github.com/apps/rome/installations/new"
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
        assertEquals("https://rome.example/api/oauth/x/start", SetupRunner.webUrl("/api/oauth/x/start", home))
        assertEquals("https://other.example/a", SetupRunner.webUrl("https://other.example/a", home))
        assertNull(SetupRunner.webUrl("javascript:alert(1)", home))
        assertNull(SetupRunner.webUrl("//evil.example/a", home))
        assertNull(SetupRunner.webUrl("", home))
        assertEquals("github" to true, ChatCards.oauthStart("https://rome.example/api/oauth/github/start?reconnect=1", home))
        assertNull(ChatCards.oauthStart("https://shop.example/api/oauth/github/start", home))
        assertNull(ChatCards.oauthStart("https://rome.example/api/oauth/github/callback", home))
        assertEquals("/api/x/start", SetupRunner.apiPath("/api/x/start"))
        assertNull(SetupRunner.apiPath("/api/../secrets"))
        assertNull(SetupRunner.apiPath("https://rome.example/api/x"))
        val reply = ConnectReply(true, JsonObject(mapOf("redirectUrl" to JsonPrimitive("/connect"))))
        assertEquals("https://rome.example/connect", ChatCards.linkOf(reply, home))
    }
}
