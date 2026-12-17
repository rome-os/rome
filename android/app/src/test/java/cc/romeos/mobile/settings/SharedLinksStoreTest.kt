package cc.romeos.mobile.settings

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class SharedLinksStoreTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun store() = SharedLinksStore(InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })))

    private val list = """[
        {"id":"a","url":"/share/a","title":"Old","createdAt":"2026-12-01T00:00:00Z","chatName":"Chat"},
        {"id":"b","url":"/share/b","title":"New","createdAt":"2026-12-16T00:00:00Z","chatName":"Trip"},
        {"id":"c","url":"https://elsewhere.example/share/c"}]"""

    @Test fun linksAreNewestFirstAndAbsolute() = runTest {
        server.enqueue(MockResponse.Builder().code(200).body(list).build())
        val store = store()
        store.load()
        val links = store.state.value.links!!
        assertEquals(listOf("b", "a", "c"), links.map { it.id })
        assertEquals("http://127.0.0.1:${server.port}/share/b", store.url(links[0]))
        assertEquals("https://elsewhere.example/share/c", store.url(links[2]))
    }

    @Test fun aRefusedRevokePutsTheLinkBack() = runTest {
        server.enqueue(MockResponse.Builder().code(200).body(list).build())
        server.enqueue(MockResponse.Builder().code(500).body("{}").build())
        val store = store()
        store.load()
        store.revoke(store.state.value.links!!.first())
        assertEquals(listOf("b", "a", "c"), store.state.value.links!!.map { it.id })
        assertTrue(store.state.value.revokeFailed)
    }

    @Test fun aLinkTheServerNoLongerKnowsIsGone() = runTest {
        server.enqueue(MockResponse.Builder().code(200).body(list).build())
        server.enqueue(MockResponse.Builder().code(404).body("""{"error":"Share not found"}""").build())
        val store = store()
        store.load()
        store.revoke(store.state.value.links!!.first())
        assertEquals(listOf("a", "c"), store.state.value.links!!.map { it.id })
        assertFalse(store.state.value.revokeFailed)
        server.takeRequest()
        assertEquals("DELETE", server.takeRequest().method)
    }
}
