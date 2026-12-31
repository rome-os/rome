package cc.romeos.mobile.ui

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.ActivityLine
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatConnection
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.voice.Call
import java.time.Duration
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowSystemClock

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

    /**
     * The avatar opens an app chat's app, but a folded call's card while there is one, by a real
     * touch at every step: before, folded, as the card leaves it, and after the call.
     */
    @Test fun anAppChatsAvatarTakesTapsAroundACall() {
        val done = mutableListOf<String>()
        var now by mutableStateOf<Call?>(null)
        compose.mainClock.autoAdvance = false
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    FloatingChatHeader(
                        name = "Habits",
                        line = null,
                        topic = "Habits",
                        onMenu = { done += "back" },
                        onAgent = { done += "agent" },
                        tile = { size -> Box(Modifier.size(size).testTag("icon")) },
                        onOpenApp = { done += "app" },
                        backs = true,
                        call = now?.let { call -> HeaderCall(call, { now = call.copy(folded = it) }, { done += "mute" }, { now = null }) },
                    )
                }
            }
            val avatar = compose.onAllNodesWithTag("icon", useUnmergedTree = true)[0]
            fun frames(ms: Long) {
                Snapshot.sendApplyNotifications()
                shadowOf(Looper.getMainLooper()).idle()
                compose.mainClock.advanceTimeBy(ms)
            }
            // The avatar's place, whatever is over it.
            fun tapAvatar() {
                compose.onRoot().performTouchInput { click(at) }
                frames(32)
            }
            frames(32)
            at = avatar.fetchSemanticsNode().boundsInRoot.center
            tapAvatar()
            assertEquals(listOf("app"), done)
            now = Call(chatId = "habits", active = true)
            frames(1_000)
            // The app's icon on the open card folds it, and is no way to the app. It takes the first tap at once: none opened the card.
            tapAvatar()
            assertEquals(listOf("app"), done)
            assertEquals(true, now?.folded)
            // Still shrinking.
            frames(48)
            tapAvatar()
            assertEquals(true, now?.folded)
            ShadowSystemClock.advanceBy(Duration.ofSeconds(1))
            tapAvatar()
            assertEquals(false, now?.folded)
            now = null
            frames(48)
            tapAvatar()
            frames(1_000)
            tapAvatar()
            compose.onNodeWithContentDescription("Back").performTouchInput { click() }
            assertEquals(listOf("app", "app", "app", "back"), done)
        }
    }

    /** The card's bar runs under the header's buttons, which stay in use beside the agent. */
    @Config(qualifiers = "w320dp-h640dp")
    @Test fun theHeadersButtonsTakeTapsBesideTheOpenCard() {
        val done = mutableListOf<String>()
        val call = Call(chatId = "a", active = true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    FloatingChatHeader("A name far too long for the card of a small phone", null, null, onMenu = { done += "menu" }, onAgent = {}, call = HeaderCall(call, { done += "fold" }, { done += "mute" }, { done += "end" }))
                }
            }
            for (label in listOf("Open menu", "Mute", "End the voice conversation", "More options")) compose.onNodeWithContentDescription(label).performTouchInput { click() }
            compose.onNodeWithContentDescription("Tasks").assertExists()
            assertEquals(listOf("menu", "mute", "end"), done)
            val fold = compose.onNodeWithTag("voice-conversation-fold").fetchSemanticsNode().boundsInRoot
            assertTrue(fold.left >= compose.onNodeWithContentDescription("Mute").fetchSemanticsNode().boundsInRoot.right)
            assertTrue(fold.right <= compose.onNodeWithContentDescription("End the voice conversation").fetchSemanticsNode().boundsInRoot.left)
        }
    }

    /** The folded header's status line is wider than the avatar, and the buttons cross its place as the card opens. */
    @Config(qualifiers = "w320dp-h640dp")
    @Test fun aDoubleTapOnTheFoldedStatusLineOnlyOpensTheCard() {
        val done = mutableListOf<String>()
        val folded = Call(chatId = "a", active = true, folded = true)
        var now by mutableStateOf(folded)
        compose.mainClock.autoAdvance = false
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    FloatingChatHeader("Rome", ActivityLine.Tasks("A task with a long name that fills the line", 0), null, onMenu = {}, onAgent = {}, call = HeaderCall(now, { now = now.copy(folded = it) }, { done += "mute" }, { done += "end" }))
                }
            }
            fun frames(ms: Long) {
                Snapshot.sendApplyNotifications()
                shadowOf(Looper.getMainLooper()).idle()
                compose.mainClock.advanceTimeBy(ms)
            }
            frames(1_000)
            val line = compose.onNodeWithContentDescription("Show the call").fetchSemanticsNode().boundsInRoot
            for (gap in 48L..592L step 32) for (x in listOf(line.left + 2, line.right - 2)) {
                now = folded
                frames(1_000)
                ShadowSystemClock.advanceBy(Duration.ofSeconds(1))
                val at = Offset(x, line.bottom - 6)
                compose.onRoot().performTouchInput { click(at) }
                frames(gap)
                compose.onRoot().performTouchInput { click(at) }
                frames(32)
                assertFalse("folded after $gap ms", now.folded)
            }
            assertEquals(emptyList<String>(), done)
        }
    }

    /** A row hidden beside the open card, such as an approval, is never tapped unseen. */
    @Test fun whatTheOpenCardHidesTakesNoTaps() {
        var taps = 0
        var now by mutableStateOf<Call?>(Call(chatId = "a", active = true))
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme {
                    Box(Modifier.fillMaxSize()) {
                        Box(Modifier.fillMaxSize().clickable { taps += 1 })
                        FloatingChatHeader("Rome", null, null, onMenu = {}, onAgent = {}, call = now?.let { HeaderCall(it, {}, {}, { now = null }) })
                    }
                }
            }
            val hidden = Offset(4f, compose.onNodeWithContentDescription("Mute").fetchSemanticsNode().boundsInRoot.center.y)
            compose.onRoot().performTouchInput { click(hidden) }
            compose.runOnIdle { assertEquals(0, taps) }
            // Nor to the second tap of a double tap on End, as the card shrinks.
            val end = compose.onNodeWithContentDescription("End the voice conversation").fetchSemanticsNode().boundsInRoot.center
            compose.mainClock.autoAdvance = false
            for (tap in 1..2) {
                compose.onRoot().performTouchInput { click(end) }
                Snapshot.sendApplyNotifications()
                shadowOf(Looper.getMainLooper()).idle()
                compose.mainClock.advanceTimeBy(100)
            }
            assertEquals(null, now)
            assertEquals(0, taps)
            compose.mainClock.autoAdvance = true
            compose.waitForIdle()
            compose.onRoot().performTouchInput { click(hidden) }
            compose.runOnIdle { assertEquals(1, taps) }
        }
    }

    private var at = Offset.Zero

    @Test fun theRightHoldsThePhoneAndAMenuThatStartsWithTasks() {
        val taps = mutableListOf<Any>()
        var offered by mutableStateOf(true)
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            host.get().setContent {
                RomeTheme { ChatHeaderActions("Trip", onAgent = { taps += it }, phone = if (offered) HeaderPhone(hangsUp = false) { taps += "call" } else null) }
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
