package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.net.ConnectionStatus
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.TaskLinkInfo
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en")
class ChatAccessibilityTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val host = Robolectric.buildActivity(ComponentActivity::class.java)

    @Before fun start() { host.setup() }
    @After fun stop() { host.close() }

    private fun show(content: @Composable () -> Unit) {
        host.get().setContent { RomeTheme { content() } }
    }

    @Test fun taskChipsReadOnlyTheirNamesAndOpenTheRightTask() {
        val tasks = listOf("needs_you", "active", "later").map { TaskLinkInfo(it, "task-$it", it) } +
            listOf("done", "failed", "stopped", "no_response").map { TaskLinkInfo(it, "task-$it", "ended", it) }
        val opened = mutableListOf<String>()
        val message = buildAnnotatedString {
            for (task in tasks) appendTaskChip(task, "fallback", "#rome-task=" + task.id, TextLinkStyles()) { opened.add(it) }
        }
        show { BasicText(message, inlineContent = taskMarks(tasks)) }
        val node = compose.onNodeWithText("active", substring = true).fetchSemanticsNode()
        val annotated = node.config[SemanticsProperties.Text].single()
        for (link in annotated.getLinkAnnotations(0, annotated.length)) {
            link.item.linkInteractionListener?.onClick(link.item)
        }
        assertEquals(tasks.map { "#rome-task=" + it.id }, opened)
        val text = annotated.text
        assertEquals(tasks.map { it.name }, text.split('\u00a0', ' ').filter { it.isNotEmpty() })
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)).assertDoesNotExist()
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.ContentDescription)).assertDoesNotExist()
    }

    @Test fun drawerReadsTheUnreadCountOnceWithTheChat() {
        show { DrawerItem("Chat", selected = false, unread = 3, onClick = {}) {} }
        compose.onNodeWithText("Chat").assertTextEquals("Chat")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "3 unread"))
            .assertHasClickAction()
    }

    @Test fun menuActionsAreButtonsAndOnlyChoicesHaveSelection() {
        val events = mutableListOf<String>()
        show {
            RomeMenu(true, { events.add("dismiss") }, listOf(
                MenuAction("Reply") { events.add("reply") },
                MenuAction("Camera", enabled = false) {},
                MenuAction("System", checked = true) {},
                MenuAction("Light", checked = false) {},
            ))
        }
        compose.onNodeWithContentDescription("Camera").assertIsNotEnabled()
        compose.onNodeWithContentDescription("System").assertIsSelected()
        compose.onNodeWithContentDescription("Light").assertIsNotSelected()
        compose.onNodeWithContentDescription("Reply")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.ToggleableState))
            .performClick()
        assertEquals(listOf("dismiss", "reply"), events)
    }

    @Test fun eachRemoveButtonNamesAndRemovesItsOwnPhoto() {
        val files = listOf("one.jpg", "two.jpg").map { PickedFile(OutgoingFile(it, "image/jpeg", File(it)), "file:///$it") }
        val removed = mutableListOf<PickedFile>()
        show { Thumbnails(files, 0) { removed.add(it) } }
        for (file in files) compose.onNodeWithContentDescription("Remove " + file.file.name).performClick()
        assertEquals(files, removed)
    }

    @Test fun eachConnectionReadsItsStatusWithItsName() {
        val states = listOf(
            null to "Not connected",
            ConnectionStatus.Working to "Connected",
            ConnectionStatus.NeedsSetup(emptyList()) to "Needs setup",
            ConnectionStatus.Broken() to "Needs reconnecting",
            ConnectionStatus.Broken(ConnectionStatus.BrokenReason.AccessRefused) to "Sign-in expired",
            ConnectionStatus.Broken(ConnectionStatus.BrokenReason.AccountUnknown) to "Rome can't tell which account this is",
            ConnectionStatus.Broken(ConnectionStatus.BrokenReason.PermissionMissing) to "Some permissions weren't allowed",
            ConnectionStatus.Unknown to "Needs attention",
        )
        show {
            Column {
                states.forEachIndexed { i, (status, _) -> ConnectionRow("Service $i", status, onClick = {}) {} }
            }
        }
        states.forEachIndexed { i, (_, label) ->
            compose.onNodeWithText("Service $i").assertHasClickAction()
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, label))
        }
    }
}
