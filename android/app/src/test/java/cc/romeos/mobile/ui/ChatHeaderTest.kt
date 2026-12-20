package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.agent.ActivityLine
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

    private fun layout(text: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        return layouts.single()
    }
}
