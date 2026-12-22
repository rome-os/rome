package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatConnection
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SendToPageTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val workspace = Workspace("Studio", InstanceApi(InstanceSession("http://127.0.0.1:1", "tok", renew = { null })), scope)

    @After fun stop() {
        workspace.close()
        scope.cancel()
    }

    @Test fun itListsTheChatsAMessageCanGoToAndSearchNarrowsThem() {
        val picked = mutableListOf<String?>()
        val chats = listOf(
            ConciergeChat("main", main = true, unread = 3),
            ConciergeChat("trip", name = "Trip", pinnedAt = "2026-12-16T00:00:00Z", unread = 7),
            ConciergeChat("old", name = "Garden", older = true),
            ConciergeChat("channel", name = "general", connection = ChatConnection("discord")),
            ConciergeChat("quiet", name = "random", channels = true),
        )
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { SendToList(workspace, chats, title = "Send to Studio", onClose = {}, onPick = { picked += it }) } }
            compose.onNodeWithText("Send to Studio").assertIsDisplayed()
            for (absent in listOf("general", "random", "3", "7")) compose.onNodeWithText(absent).assertDoesNotExist()
            for (row in listOf("New chat", "Chat", "Trip", "Garden")) compose.onNodeWithText(row).performClick()
            assertEquals(listOf(null, "main", "trip", "old"), picked)
            compose.onNodeWithContentDescription("Search").performTextInput("gard")
            compose.onNodeWithText("Garden").assertIsDisplayed()
            for (absent in listOf("New chat", "Chat", "Topic chats", "Trip")) compose.onNodeWithText(absent).assertDoesNotExist()
            compose.onNodeWithContentDescription("Search").performTextInput("x")
            compose.onNodeWithText("No matching chats").assertIsDisplayed()
        }
    }
}
