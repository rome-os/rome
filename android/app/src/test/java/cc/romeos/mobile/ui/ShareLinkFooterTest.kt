package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import cc.romeos.mobile.chat.ShareLink
import cc.romeos.mobile.chat.ShareTurns
import cc.romeos.mobile.chat.Transcript
import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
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
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** What share mode offers over the composer, and the header's way in. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ShareLinkFooterTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse.Builder().code(200).body(
                """{"files":[{"id":"f1","name":"plan.md","size":10},{"id":"f2","name":"notes.md","reason":"memory"}]}""",
            ).build()
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    @Test fun theFilesRowSaysWhatGoesAlongAndItsSheetTakesAFileOff() {
        val messages = listOf(ChatMessage(id = "u1", sessionId = "c", turnId = "t1", role = "user", content = """[{"type":"text","content":"Hi"}]""", createdAt = "2026-12-28T06:00:00Z"))
        val turns = ShareTurns.of(messages, Transcript.rows(messages, emptyList()))
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val share = ShareMode(ShareLink("c", api, scope)) { turns }
        share.begin(null)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    ShareFooter(share, drawable = true, agentName = null)
                    if (share.link.showingFiles) ShareFilesSheet(share.link)
                }
            }
            // Nothing picked: nothing to link, and no files.
            compose.onNodeWithTag("share-link").assertIsNotEnabled()
            compose.onNodeWithTag("share-files").assertDoesNotExist()
            share.toggle("t1")
            compose.waitUntil(5_000) { !share.link.listing }
            compose.onNodeWithTag("share-link").assertIsEnabled()
            compose.onNodeWithText("1 file goes with the link").assertExists()
            compose.onNodeWithText("1 can't be shared").assertExists()
            compose.onNodeWithTag("share-files").performClick()
            compose.onNodeWithText("In Rome's memory, which is never shared").assertExists()
            compose.onNodeWithText("plan.md").performClick()
            compose.onNodeWithText("plan.md").assertIsOff()
            compose.onNodeWithText("0 files go with the link").assertExists()
        }
    }

    @Test fun theHeadersMenuOpensShareMode() {
        val chosen = mutableListOf<String>()
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { ChatHeaderActions("Trip", needsYou = false, onAgent = {}, onSettings = {}, onShare = { chosen += "share" }) } }
            compose.onNodeWithContentDescription("More options").performClick()
            compose.onNodeWithText("Share", useUnmergedTree = true).performClick()
            compose.waitForIdle()
            assertEquals(listOf("share"), chosen)
        }
    }
}
