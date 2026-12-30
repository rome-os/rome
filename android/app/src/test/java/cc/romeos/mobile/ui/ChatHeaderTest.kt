package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.ActivityLine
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
import org.junit.Assert.assertTrue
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
class ChatHeaderTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    @After fun stop() = scope.cancel()

    @Test fun aLongTaskTitleKeepsTheCountVisibleAndTheFullAccessibilityLabel() {
        val title = "安卓测试：顶部状态栏长标题截断检查乙"
        compose.mainClock.autoAdvance = false
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    Box(Modifier.width(140.dp)) {
                        ChatIdentity("Rome", ActivityLine.Tasks(title, 12), onOpen = {})
                    }
                }
            }
            compose.onNodeWithContentDescription("Rome, $title +12").assertIsDisplayed()
            assertTrue(layout(title).isLineEllipsized(0))
            val count = layout(" +12")
            assertTrue(count.getLineRight(0) <= count.size.width)
        }
    }

    @Test fun anAppChatShowsItsAppAndATapOpensTheAppNotTheAgentPage() {
        val opened = mutableListOf<String>()
        var opens by mutableStateOf(true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    FloatingChatHeader(
                        name = "Habits",
                        line = null,
                        topic = "Habits",
                        onMenu = { opened += "back" },
                        onAgent = { opened += "agent" },
                        tile = { size -> Box(Modifier.size(size).testTag("icon")) },
                        onOpenApp = if (opens) { { opened += "app" } } else null,
                        backs = true,
                    )
                }
            }
            compose.onNodeWithTag("icon", useUnmergedTree = true).assertExists()
            compose.onNodeWithContentDescription("Habits").performClick()
            // A stopped app has no page: the Agent page.
            opens = false
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Habits").performClick()
            compose.onNodeWithContentDescription("Back").performClick()
            assertEquals(listOf("app", "agent", "back"), opened)
        }
    }

    @Test fun theRightHoldsThePhoneAndAMenuThatStartsWithTasks() {
        val taps = mutableListOf<Any>()
        var offered by mutableStateOf(true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme { ChatHeaderActions("Trip", onAgent = { taps += it }, onCall = if (offered) { { taps += "call" } } else null) }
            }
            compose.onNodeWithContentDescription("Tasks").assertDoesNotExist()
            compose.onNodeWithContentDescription("Voice conversation").performClick()
            val more = compose.onNodeWithContentDescription("More options")
            more.performClick()
            val tasks = compose.onNodeWithText("Tasks", useUnmergedTree = true)
            val outputs = compose.onNodeWithText("Outputs", useUnmergedTree = true)
            assertTrue(tasks.fetchSemanticsNode().positionInRoot.y < outputs.fetchSemanticsNode().positionInRoot.y)
            tasks.performClick()
            assertEquals(listOf("call", AgentTab.Tasks), taps)
            offered = false
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Voice conversation").assertDoesNotExist()
            more.assertExists()
        }
    }

    @Test fun aBlankPageHoldsThePhoneAlone() {
        var calls = 0
        var offered by mutableStateOf(true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme { FloatingChatHeader("Rome", null, null, onMenu = {}, onAgent = {}, blank = true, onCall = if (offered) { { calls += 1 } } else null) }
            }
            compose.onNodeWithContentDescription("More options").assertDoesNotExist()
            compose.onNodeWithContentDescription("Voice conversation").performClick()
            assertEquals(1, calls)
            offered = false
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Voice conversation").assertDoesNotExist()
            compose.onNodeWithContentDescription("More options").assertDoesNotExist()
        }
    }

    @Test fun theMenuOffersWhatTheChatsRowDoes() {
        val space = Workspace("Mine", InstanceApi(InstanceSession("http://127.0.0.1:1", "tok", renew = { null })), scope)
        val actions = TopicActions(space, scope) { error("Nothing is written") }
        val trip = ConciergeChat("trip", "Trip")
        val app = ConciergeChat("habits", "Habits", appId = "habits", appMain = true)
        // Settings and Share are null where the chat's screen offers none.
        val cases = listOf(
            Triple(trip, true to true, listOf("Settings", "Pin", "Rename", "Share", "Archive", "Delete")),
            Triple(trip.copy(pinnedAt = "2026-12-29T00:00:00Z"), true to true, listOf("Settings", "Unpin", "Rename", "Share", "Archive", "Delete")),
            Triple(app, true to true, listOf("Settings", "Pin", "Share", "Archive")),
            Triple(trip.copy(connection = ChatConnection("discord")), true to false, listOf("Settings", "Pin")),
            Triple(trip.copy(archived = true), false to true, listOf("Share", "Unarchive", "Delete")),
            Triple(app.copy(archived = true), false to true, listOf("Share", "Unarchive")),
            Triple(ConciergeChat("main", main = true), true to true, listOf("Settings", "Share")),
        )
        var shown by mutableStateOf(cases.first())
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                val (chat, offers) = shown
                RomeTheme { ChatHeaderActions(null, {}, chat, actions, onSettings = {}.takeIf { offers.first }, onShare = {}.takeIf { offers.second }) }
            }
            compose.onNodeWithContentDescription("More options").performClick()
            for (case in cases) {
                shown = case
                compose.waitForIdle()
                val labels = MENU.mapNotNull { label -> compose.onAllNodesWithContentDescription(label).fetchSemanticsNodes().singleOrNull()?.let { label to it.positionInRoot.y } }
                assertEquals(listOf("Tasks", "Outputs") + case.third, labels.sortedBy { it.second }.map { it.first })
            }
            shown = cases.first()
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Rename").performClick()
            compose.runOnIdle { assertEquals(trip, (actions.asking as? TopicActions.Ask.Rename)?.chat) }
        }
        space.close()
    }

    /** Material's grouped menu does not scroll on its own. */
    @Config(qualifiers = "w800dp-h360dp-land")
    @Test fun onAPhoneHeldSidewaysTheMenuScrollsToItsEnd() {
        val space = Workspace("Mine", InstanceApi(InstanceSession("http://127.0.0.1:1", "tok", renew = { null })), scope)
        val actions = TopicActions(space, scope) { error("Nothing is written") }
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent { RomeTheme { ChatHeaderActions("Trip", {}, ConciergeChat("trip", "Trip"), actions, onSettings = {}, onShare = {}) } }
            compose.onNodeWithContentDescription("More options").performClick()
            compose.onNodeWithContentDescription("Delete").assertIsNotDisplayed()
            compose.onNodeWithContentDescription("Delete").performScrollTo().assertIsDisplayed()
        }
        space.close()
    }

    private fun layout(text: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        return layouts.single()
    }

    private companion object {
        val MENU = listOf("Tasks", "Outputs", "Settings", "Pin", "Unpin", "Rename", "Share", "Archive", "Unarchive", "Delete")
    }
}
