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
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.ActivityLine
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

    private fun layout(text: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        return layouts.single()
    }
}
