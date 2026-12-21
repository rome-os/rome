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
        val task = store("t1", concierge = false)
        assertEquals(listOf(Screen.Chat(chat)), Screen.stack(chat, agentPage = false))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent), Screen.stack(chat, agentPage = true))
        assertEquals(listOf(Screen.Chat(chat), Screen.Task(task)), Screen.stack(chat, agentPage = false, pages = listOf(Screen.Task(task))))
        assertEquals(listOf(Screen.Chat(chat), Screen.Agent, Screen.Task(task)), Screen.stack(chat, agentPage = true, pages = listOf(Screen.Task(task))))
    }

    @Test fun theSearchPageOverTheChatAndATaskChatOverIt() {
        val chat = store("c1")
        val task = store("t1", concierge = false)
        val search = MessageSearch(scope) { emptyList() }
        assertEquals(listOf(Screen.Chat(chat), Screen.Search(search)), Screen.stack(chat, agentPage = false, search = search))
        assertEquals(listOf(Screen.Chat(chat), Screen.Search(search), Screen.Task(task)), Screen.stack(chat, agentPage = false, search = search, pages = listOf(Screen.Task(task))))
    }

    @Test fun aScreenIsItsOwnStore() {
        // Opening the same chat again is a new screen: it starts with fresh state.
        assertNotEquals(Screen.Task(store("t1", concierge = false)), Screen.Task(store("t1", concierge = false)))
        val chat = store("c1")
        assertEquals(Screen.Chat(chat), Screen.Chat(chat))
    }
}
