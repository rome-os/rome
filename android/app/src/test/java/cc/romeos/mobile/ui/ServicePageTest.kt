package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.ConnectBrowser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-w411dp-h2000dp")
class ServicePageTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val host = Robolectric.buildActivity(ComponentActivity::class.java)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile private var kind = ""
    private val opened = mutableListOf<String>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) =
                MockResponse.Builder().code(if (request.url.encodedPath == "/api/connections") 200 else 404).body("""{"kinds":[$kind]}""").build()
        }
        server.start()
        host.setup()
    }

    @After fun stop() {
        host.close()
        scope.cancel()
        server.close()
    }

    private val about = """"about":{"lines":["Read your things"]}"""
    private fun account(id: String, status: String, more: String = "") = """{"id":"$id","handle":"$id@example.com","status":$status$more}"""
    private val working = """{"state":"working"}"""
    private val broken = """{"state":"broken","reason":"access-refused"}"""
    private val start = """{"start":"/api/connections/x/start"}"""

    private fun show(id: String, vararg accounts: String, more: String = "", page: String = id, onGone: () -> Unit = {}): Workspace {
        kind = """{"kind":"$id","name":"Service","connect":$start,$about,"accounts":[${accounts.joinToString(",")}]$more}"""
        val space = Workspace("Mine", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope)
        space.connections.browser = object : ConnectBrowser {
            override fun open(url: String) {
                opened += url
            }

            override fun close() = Unit
        }
        host.get().setContent { RomeTheme { ServicePage(space, page, onGone) } }
        wait("Service")
        return space
    }

    private fun wait(text: String) = compose.waitUntil(15_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }

    private fun lacks(text: String) = compose.onNodeWithText(text).assertDoesNotExist()

    /** Each text sits below the one before it. */
    private fun inOrder(vararg texts: String) {
        val tops = texts.map { compose.onNodeWithText(it).fetchSemanticsNode().boundsInRoot.top }
        assertEquals(texts.toList(), texts.toList().zip(tops).sortedBy { it.second }.map { it.first })
        assertEquals(tops.size, tops.distinct().size)
    }

    @Test fun aConnectedPageKeepsTheOrder() {
        show(
            "github_app",
            account(
                "lin",
                """{"state":"needs-setup","settings":[{"id":"github-app.permissions.personal","params":{"login":"lin"},"text":"x","url":"https://github.com/approve"}]}""",
                ""","reach":{"of":"repositories","parts":[{"owner":null,"chosen":{"names":["rome","habits"],"more":2}}],"change":{"url":"https://github.com/repositories"}}""",
            ),
        )
        inOrder("Service", "Needs setup", "Approve the new permissions for lin", "Repositories", "Accounts", "lin@example.com", "Add account", "What your agent can do", "Where your data goes", "Disconnect")
        compose.onNodeWithText("rome, habits and 2 more", useUnmergedTree = true).assertExists()
        lacks("Connect")
        // Folded until asked for.
        lacks("Read your things")
        compose.onNodeWithText("What your agent can do").performScrollTo().performClick()
        wait("Read your things")
        compose.onNodeWithText("Repositories", substring = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("https://github.com/repositories"), opened)
    }

    @Test fun aBrokenAccountLeadsWithReconnect() {
        show("google", account("lin", broken, ""","reconnect":$start"""), account("work", working), page = "google#lin")
        inOrder("lin@example.com", "Sign-in expired", "Reconnect", "What your agent can do", "Disconnect")
        lacks("work@example.com")
        lacks("Add account")
    }

    /** What only the web or a computer finishes says so, with no button for it. */
    @Test fun aKindTheWebManagesOffersNoButton() {
        fun check(finishesOn: String, vararg accounts: String, says: String) {
            show("whatsapp", *accounts, more = ""","finishesOn":"$finishesOn"""")
            wait(says)
            listOf("Connect", "Reconnect", "Add account", "Disconnect").forEach(::lacks)
        }
        val browser = "on the web: open Settings → Connections in a browser"
        val reconnect = ""","reconnect":$start"""
        check("web", says = "Connect it $browser.")
        check("computer", says = "Connect it $browser on a computer.")
        check("web", account("a", broken, reconnect), says = "Reconnect it $browser.")
        check("computer", account("a", broken, reconnect), says = "Reconnect it $browser on a computer.")
        check("computer", account("a", working), says = "Manage it $browser.")
        check("web", account("a", working), account("b", working), says = "Manage it $browser.")
    }

    @Test fun slackSaysWhereItsChatsAreChosen() {
        show("slack_app", account("a", working))
        wait("Choose where Rome answers in Service on the web: open Settings → Connections in a browser.")
        compose.onNodeWithText("Disconnect").assertExists()
    }

    /** An account disconnected in a browser leaves nothing to show on its page. */
    @Test fun aPageWhoseAccountIsGoneCloses() {
        var gone = false
        val space = show("google", account("a", working), account("b", working), page = "google#a", onGone = { gone = true })
        wait("a@example.com")
        kind = kind.replace(account("a", working) + ",", "")
        space.connections.loadSoon()
        compose.waitUntil(15_000) { gone }
        assertTrue(gone)
    }
}
