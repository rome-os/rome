package cc.romeos.mobile.apps

import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** An app menu's writes go to the web's routes, and the list read after each says what the server now has (AppActionsTests on iOS). */
class AppActionsStoreTest {
    private val server = MockWebServer()
    private val requests = CopyOnWriteArrayList<String>()
    @Volatile private var pins = """{"pins":[{"type":"app","id":"notes"},{"type":"builtin","id":"memory"}]}"""
    @Volatile private var sidebarCode = 200
    @Volatile private var stored = """[{"type":"builtin","id":"memory"}]"""
    @Volatile private var writeCode = 200
    @Volatile private var list = """{"apps":[{"id":"habits","displayName":"Habits","version":"1.0.0"}]}"""
    private var reloads = 0

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                requests += "${request.method} $path ${request.body?.utf8().orEmpty()}".trim()
                return when {
                    path == "/api/sidebar" -> json(pins, sidebarCode)
                    path == "/api/sidebar/pins/app/habits" && request.method == "PUT" ->
                        json("""{"pins":[{"type":"app","id":"notes"},{"type":"app","id":"habits"}]}""")
                    path == "/api/sidebar/pins/app/habits" -> json("""{"pins":[{"type":"app","id":"notes"}]}""")
                    path == "/api/settings" && request.method == "GET" -> json("""{"sidebarPins":$stored}""")
                    path == "/api/settings" -> {
                        stored = request.body!!.utf8().substringAfter(":").removeSuffix("}")
                        json("{}")
                    }
                    path == "/api/apps/updates" -> json(
                        """{"upgradable":[{"appId":"habits","currentVersion":"1.0.0","availableVersion":"1.1.0","targetSource":{"mode":"appstore","id":"habits"}}]}""",
                    )
                    path == "/api/apps" && request.method == "GET" -> json(list)
                    else -> json("""{"error":"no"}""", writeCode)
                }
            }
        }
        server.start()
    }

    @After fun stop() = server.close()

    private fun json(body: String, code: Int = 200) = MockResponse.Builder().code(code).body(body).build()

    private val api by lazy { InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })) }

    private fun store(scope: kotlinx.coroutines.CoroutineScope) = AppActionsStore(api, scope, reloadApps = {
        reloads += 1
        runCatching { api.apps() }.getOrNull()
    })

    private val habits = InstalledApp("habits", displayName = "Habits", version = "1.0.0", hasFrontend = true, href = "/apps/habits")

    @Test fun aPinIsOneWriteAndTheServerAnswersTheList() = runTest {
        val store = store(backgroundScope)
        store.refresh()
        assertEquals(setOf("notes"), store.pinned.value)
        assertTrue(store.perform(AppAction.Pin, habits).await())
        assertEquals(setOf("notes", "habits"), store.pinned.value)
        assertTrue(store.perform(AppAction.Unpin, habits).await())
        assertEquals(setOf("notes"), store.pinned.value)
        assertTrue(requests.none { it.startsWith("PUT /api/settings") })
    }

    @Test fun anOlderServerGetsTheWholeListReadAgainFirst() = runTest {
        sidebarCode = 404
        val store = store(backgroundScope)
        store.refresh()
        assertEquals(emptySet<String>(), store.pinned.value)
        assertTrue(store.perform(AppAction.Pin, habits).await())
        assertEquals("""[{"type":"builtin","id":"memory"},{"type":"app","id":"habits"}]""", stored)
        assertEquals(setOf("habits"), store.pinned.value)
        assertTrue(store.perform(AppAction.Unpin, habits).await())
        assertEquals("""[{"type":"builtin","id":"memory"}]""", stored)
    }

    @Test fun theUpgradesAreReadOnceInAWhile() = runTest {
        val store = store(backgroundScope)
        store.refresh()
        store.refresh()
        assertEquals(1, requests.count { it.startsWith("GET /api/apps/updates") })
        assertEquals(listOf(AppAction.Upgrade("1.1.0")), store.menu(habits).first())
    }

    @Test fun anUpgradeSendsItsSourceAndIsNoLongerOffered() = runTest {
        val store = store(backgroundScope)
        store.refresh()
        assertTrue(store.perform(AppAction.Upgrade("1.1.0"), habits).await())
        assertTrue(requests.any { it == """POST /api/apps {"source":{"mode":"appstore","id":"habits"}}""" })
        assertNull(store.upgrades.value["habits"])
        assertNull(store.acting.value)
        assertNull(store.failure.value)
    }

    @Test fun aFailedWriteSaysSoAndKeepsTheUpgrade() = runTest {
        writeCode = 500
        val store = store(backgroundScope)
        store.refresh()
        assertFalse(store.perform(AppAction.Upgrade("1.1.0"), habits).await())
        assertEquals(AppActionsStore.Failure(AppAction.Upgrade("1.1.0"), "Habits"), store.failure.value)
        assertNotNull(store.upgrades.value["habits"])
    }

    @Test fun aWriteTheListShowsDoneIsNoFailure() = runTest {
        writeCode = 504
        list = """{"apps":[{"id":"habits","displayName":"Habits","version":"1.1.0","isEnabled":false}]}"""
        val store = store(backgroundScope)
        store.refresh()
        assertTrue(store.perform(AppAction.Upgrade("1.1.0"), habits).await())
        assertTrue(store.perform(AppAction.Disable, habits).await())
        list = """{"apps":[]}"""
        assertTrue(store.perform(AppAction.Uninstall, habits).await())
        // An erase is done only when the server says so: the app goes before its data.
        assertFalse(store.perform(AppAction.UninstallAndErase, habits).await())
        assertEquals(AppActionsStore.Failure(AppAction.UninstallAndErase, "Habits"), store.failure.value)
    }

    @Test fun aWriteAndTheReadAfterItOutliveTheScreenThatAsked() = runTest {
        val store = store(backgroundScope)
        val screen = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Job())
        val write = store.perform(AppAction.Disable, habits)
        screen.launch { write.await() }
        screen.cancel()
        assertTrue(write.await())
        assertTrue(requests.any { it == """PATCH /api/apps/habits {"enabled":false}""" })
        assertEquals(1, reloads)
    }

    @Test fun theWritesGoToTheirRoutes() = runTest {
        val store = store(backgroundScope)
        assertTrue(store.perform(AppAction.Disable, habits).await())
        assertTrue(store.perform(AppAction.Enable, habits).await())
        assertTrue(store.perform(AppAction.UninstallAndErase, habits).await())
        assertFalse(store.perform(AppAction.Details, habits).await())
        assertEquals(
            listOf(
                """PATCH /api/apps/habits {"enabled":false}""",
                """PATCH /api/apps/habits {"enabled":true}""",
                """DELETE /api/apps/habits {"purge":true}""",
            ),
            requests.filter { it.startsWith("PATCH") || it.startsWith("DELETE") },
        )
        assertEquals(3, reloads)
    }
}
