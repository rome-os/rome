package cc.romeos.mobile.settings

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.TeamMembers
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class TeamStoreTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun ok(body: String) = MockResponse.Builder().code(200).body(body).build()

    @Test fun membersSayWhoHasSignedIn() {
        assertEquals(
            listOf(TeamMember("a@x.example", true), TeamMember("b@x.example", false)),
            TeamMember.list(TeamMembers(listOf("a@x.example", "b@x.example"), joined = listOf("a@x.example"))),
        )
    }

    @Test fun aRemovalAsksTheServerThenReadsTheTeamAgain() = runTest {
        server.enqueue(ok("""{"cloudEmailAccess":["a@x.example","b+c@x.example"],"joined":[]}"""))
        server.enqueue(ok("{}"))
        server.enqueue(ok("""{"cloudEmailAccess":["a@x.example"],"joined":[]}"""))
        val store = TeamStore(InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })))
        store.load()
        store.remove(TeamMember("b+c@x.example", false))
        server.takeRequest()
        val delete = server.takeRequest()
        assertEquals("DELETE", delete.method)
        assertEquals("/api/team/members/b+c@x.example", delete.url.encodedPath)
        assertEquals(listOf("a@x.example"), store.state.value.members?.map { it.email })
        assertNull(store.state.value.removing)
    }

    @Test fun aRefusedRemovalIsSaid() = runTest {
        server.enqueue(ok("""{"cloudEmailAccess":["a@x.example"]}"""))
        server.enqueue(MockResponse.Builder().code(500).body("{}").build())
        server.enqueue(ok("""{"cloudEmailAccess":["a@x.example"]}"""))
        val store = TeamStore(InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })))
        store.load()
        store.remove(TeamMember("a@x.example", true))
        assertEquals("a@x.example", store.state.value.removeFailed)
        assertEquals(1, store.state.value.members?.size)
    }
}
