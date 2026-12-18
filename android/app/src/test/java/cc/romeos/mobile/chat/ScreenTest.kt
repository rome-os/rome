package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.settings.SettingsPage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class ScreenTest {
    // Stores that never start: the stack only holds them.
    private val scope = CoroutineScope(Job())
    private val api = InstanceApi(InstanceSession("http://127.0.0.1:1", "tok", renew = { null }))
    private val live = LiveEvents(api, scope)

    private fun store(id: String, concierge: Boolean = true) = ChatStore(id, api, live, scope, concierge = concierge)

    @Test fun noChatABlankPage() {
        assertEquals(listOf<Screen>(Screen.Empty), Screen.stack(null, agentPage = true, task = store("t1", concierge = false)))
    }

    @Test fun theChatThenTheAgentPageThenATaskChat() {
        val chat = store("c1")
        val task = store("t1", concierge = false)
        assertEquals(listOf(Screen.Chat(chat)), Screen.stack(chat, agentPage = false, task = null))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent), Screen.stack(chat, agentPage = true, task = null))
        assertEquals(listOf(Screen.Chat(chat), Screen.Task(task)), Screen.stack(chat, agentPage = false, task = task))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent, Screen.Task(task)), Screen.stack(chat, agentPage = true, task = task))
    }

    @Test fun settingsAreScreensOnTheSameStack() {
        val chat = store("c1")
        val task = store("t1", concierge = false)
        val session = ChatSettingsSession(ChatSettingsRequest("c1"), api, scope) {}
        assertEquals(
            listOf(Screen.Chat(chat), Screen.Task(task), Screen.ChatSettings(session), Screen.Settings(SettingsPage.Main), Screen.Settings(SettingsPage.Team)),
            Screen.stack(chat, agentPage = false, task = task, chatSettings = session, settings = listOf(SettingsPage.Main, SettingsPage.Team)),
        )
    }

    @Test fun settingsBeforeAChatOpensGoOverABlankPage() {
        val session = ChatSettingsSession(ChatSettingsRequest("c1"), api, scope) {}
        assertEquals(listOf(Screen.Empty, Screen.Settings(SettingsPage.Main)), Screen.stack(null, agentPage = false, task = null, settings = listOf(SettingsPage.Main)))
        assertEquals(listOf(Screen.Empty, Screen.ChatSettings(session)), Screen.stack(null, agentPage = false, task = null, chatSettings = session))
    }

    @Test fun backLeavesTheScreenOnTop() {
        val workspace = Workspace("Rome", api, scope)
        workspace.openTask("t1")
        workspace.openChatSettings(ChatSettingsRequest("c1"))
        workspace.openSettings()
        workspace.openSettingsPage(SettingsPage.Team)
        workspace.back()
        assertEquals(listOf<SettingsPage>(SettingsPage.Main), workspace.settings.value)
        workspace.back()
        assertEquals(emptyList<SettingsPage>(), workspace.settings.value)
        assertNotEquals(null, workspace.chatSettings.value)
        workspace.back()
        assertEquals(null, workspace.chatSettings.value)
        assertNotEquals(null, workspace.task.value)
        workspace.back()
        assertEquals(null, workspace.task.value)
        workspace.close()
    }

    @Test fun aScreenIsItsOwnStore() {
        // Opening the same chat again is a new screen: it starts with fresh state.
        assertNotEquals(Screen.Task(store("t1", concierge = false)), Screen.Task(store("t1", concierge = false)))
        val chat = store("c1")
        assertEquals(Screen.Chat(chat), Screen.Chat(chat))
    }
}
