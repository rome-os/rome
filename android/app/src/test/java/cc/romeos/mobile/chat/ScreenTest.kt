package cc.romeos.mobile.chat

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.LiveEvents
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

    @Test fun noChatNoScreens() {
        assertEquals(emptyList<Screen>(), Screen.stack(null, agentPage = true, task = store("t1", concierge = false)))
    }

    @Test fun theChatThenTheAgentPageThenATaskChat() {
        val chat = store("c1")
        val task = store("t1", concierge = false)
        assertEquals(listOf(Screen.Chat(chat)), Screen.stack(chat, agentPage = false, task = null))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent), Screen.stack(chat, agentPage = true, task = null))
        assertEquals(listOf(Screen.Chat(chat), Screen.Task(task)), Screen.stack(chat, agentPage = false, task = task))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent, Screen.Task(task)), Screen.stack(chat, agentPage = true, task = task))
    }

    @Test fun theSearchPageOverTheChatAndATaskChatOverIt() {
        val chat = store("c1")
        val task = store("t1", concierge = false)
        assertEquals(listOf(Screen.Chat(chat), Screen.Search), Screen.stack(chat, agentPage = false, task = null, search = true))
        assertEquals(listOf(Screen.Chat(chat), Screen.Search, Screen.Task(task)), Screen.stack(chat, agentPage = false, task = task, search = true))
    }

    @Test fun aScreenIsItsOwnStore() {
        // Opening the same chat again is a new screen: it starts with fresh state.
        assertNotEquals(Screen.Task(store("t1", concierge = false)), Screen.Task(store("t1", concierge = false)))
        val chat = store("c1")
        assertEquals(Screen.Chat(chat), Screen.Chat(chat))
    }
}
