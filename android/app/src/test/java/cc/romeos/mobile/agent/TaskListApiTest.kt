package cc.romeos.mobile.agent

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.TaskRow
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class TaskListApiTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    @Test fun readsEveryRowKindAndDropsWhatItCannotRead() = runTest {
        server.enqueue(
            MockResponse.Builder().code(200).body(
                """{"chatId":"c1","groups":[
                {"key":"needs_you","items":[{"kind":"task","task":{"id":"t1","title":"Book","status":"needs_you","openWait":{"kind":"approval"},"waitingSince":1797349063000,"createdAt":1797349059000,"completedAt":null,"chat":{"id":"tc1","name":"Book"}}}]},
                {"key":"scheduled","items":[
                  {"kind":"follow","source":"github","label":"rome-os/rome","target":"rome-os/rome","state":"active","digestTimes":["09:00"],"nextAt":1765790000000,"createdAt":"2026-12-01T00:00:00Z"},
                  {"kind":"routine","id":"r1","name":"Digest","trigger":{"type":"schedule","localTime":"09:00","rrule":"FREQ=DAILY"},"enabled":true,"nextRunAt":null,"lastRun":{"status":"error"}},
                  {"kind":"check","check":{"id":"k1","name":"Look again","at":1765790000000}},
                  {"kind":"task","task":"not an object"},
                  {"kind":"new-kind"}]},
                {"key":"ended","items":[],"total":0,"nextCursor":null}]}""",
            ).build(),
        )
        val groups = api().taskList("c1")
        assertEquals("/api/chats/c1/tasks", server.takeRequest().url.encodedPath)
        val task = groups[0].items.single() as TaskRow.Task
        assertEquals("tc1", task.task.chat?.id)
        // The server writes times as epoch milliseconds.
        assertEquals(1797349059000L, task.createdAt)
        assertEquals(1797349063000L, cc.romeos.mobile.net.millisOf(task.task.waitingSince))
        assertEquals(1796083200000L, groups[1].items[0].createdAt)
        assertEquals(listOf("Follow", "Routine", "Check"), groups[1].items.map { it::class.simpleName })
        assertEquals("error", (groups[1].items[1] as TaskRow.Routine).lastRun?.status)
    }

    @Test fun leavesOutAGroupOfRowsItCannotReadButKeepsEnded() = runTest {
        server.enqueue(
            MockResponse.Builder().code(200).body(
                """{"chatId":"c1","groups":[
                {"key":"scheduled","items":[{"kind":"brief","times":["09:00"],"enabled":true,"nextAt":null}]},
                {"key":"ended","items":[],"total":3,"nextCursor":null}]}""",
            ).build(),
        )
        assertEquals(listOf("ended"), api().taskList("c1").map { it.key })
    }

    @Test fun rowActionsUseTheListsRoutes() = runTest {
        repeat(3) { server.enqueue(MockResponse.Builder().code(200).body("""{"ok":true}""").build()) }
        val api = api()
        api.taskAction("c1", "tasks/t1/stop")
        api.taskAction("c1", "tasks/routines/r1", method = "DELETE")
        api.taskAction("c1", "tasks/follows/unfollow", body = kotlinx.serialization.json.Json.parseToJsonElement("""{"source":"github","target":"x"}""") as kotlinx.serialization.json.JsonObject)
        assertEquals("POST /api/chats/c1/tasks/t1/stop", server.takeRequest().let { "${it.method} ${it.url.encodedPath}" })
        assertEquals("DELETE /api/chats/c1/tasks/routines/r1", server.takeRequest().let { "${it.method} ${it.url.encodedPath}" })
        assertTrue(server.takeRequest().body!!.utf8().contains("\"source\":\"github\""))
    }

    @Test fun outputsAndTheAgentsName() = runTest {
        server.enqueue(MockResponse.Builder().code(200).body("""{"outputs":[{"id":"o1","kind":"shown","name":"map.png","fileKind":"image","at":"2026-12-15T10:00:00Z","missing":false,"from":{"chatId":"x","name":"Trip"},"contentUrl":"/api/chat/sessions/c1/outputs/o1/content","extra":1},{"bad":true}],"indexing":false}""").build())
        server.enqueue(MockResponse.Builder().code(200).body("""{"agentName":"  Milo  ","other":1}""").build())
        server.enqueue(MockResponse.Builder().code(200).body("""{"agentName":" "}""").build())
        val api = api()
        val outputs = api.outputs("c1").outputs
        assertEquals("map.png", outputs.single().name)
        assertEquals("x", outputs.single().from?.chatId)
        assertEquals("Milo", api.agentName())
        assertEquals(null, api.agentName())
    }
}
