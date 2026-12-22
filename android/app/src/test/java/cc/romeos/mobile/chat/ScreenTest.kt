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
        assertEquals(emptyList<Screen>(), Screen.stack(null, agentPage = true, pages = listOf(Screen.Task(store("t1", concierge = false)))))
    }

    @Test fun theChatThenTheAgentPageThenThePagesOverIt() {
        val chat = store("c1")
        val task = Screen.Task(store("t1", concierge = false))
        assertEquals(listOf(Screen.Chat(chat)), Screen.stack(chat, agentPage = false))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent), Screen.stack(chat, agentPage = true))
        assertEquals(listOf(Screen.Chat(chat), task), Screen.stack(chat, agentPage = false, pages = listOf(task)))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent, task), Screen.stack(chat, agentPage = true, pages = listOf(task)))
    }

    @Test fun theSearchPageOverTheChatAndATaskChatOverIt() {
        val chat = store("c1")
        val task = Screen.Task(store("t1", concierge = false))
        val search = MessageSearch(scope) { emptyList() }
        assertEquals(listOf(Screen.Chat(chat), Screen.Search(search)), Screen.stack(chat, agentPage = false, search = search))
        assertEquals(listOf(Screen.Chat(chat), Screen.Search(search), task), Screen.stack(chat, agentPage = false, search = search, pages = listOf(task)))
    }

    @Test fun aScreenIsItsOwnStore() {
        // Opening the same chat again is a new screen: it starts with fresh state.
        assertNotEquals(Screen.Task(store("t1", concierge = false)), Screen.Task(store("t1", concierge = false)))
        val chat = store("c1")
        assertEquals(Screen.Chat(chat), Screen.Chat(chat))
        // The same chat opened on top again is another entry, with its own key on the back stack.
        val task = store("t1", concierge = false)
        assertNotEquals(Screen.Task(task), Screen.Task(task))
        assertNotEquals(Screen.Task(task).toString(), Screen.Task(task).toString())
    }
}
