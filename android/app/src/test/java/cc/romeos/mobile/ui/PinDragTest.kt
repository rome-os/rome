package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.TouchInjectionScope
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTouchInput
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.RomeJson
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** A long press on a drawer row opens its menu; a pinned row's goes on as a move when the finger does. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PinDragTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val moves = CopyOnWriteArrayList<String>()
    /** Every move asked for, refused ones too. */
    private val attempts = CopyOnWriteArrayList<String>()
    @Volatile private var pinned = listOf("One", "Two", "Three")
    /** When set, pin moves wait for it and are refused. */
    @Volatile private var refused: CountDownLatch? = null
    private lateinit var workspace: Workspace
    private lateinit var host: ActivityController<ComponentActivity>

    @Before fun open() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                if (path.endsWith("/move-pin")) attempts += path
                val gate = refused
                if (path.endsWith("/move-pin") && gate != null) {
                    gate.await()
                    return MockResponse.Builder().code(503).build()
                }
                if (path.endsWith("/move-pin")) {
                    val body = request.body?.utf8().orEmpty()
                    val after = RomeJson.parseToJsonElement(body).jsonObject.getValue("after").jsonPrimitive.contentOrNull
                    val id = request.url.pathSegments[3]
                    pinned = (pinned - id).toMutableList().apply { add(if (after == null) 0 else indexOf(after) + 1, id) }
                    moves += "$path $body"
                }
                val pins = pinned.joinToString(",") { """{"id":"$it","name":"$it","pinnedAt":"2026-12-16T00:00:00Z"}""" }
                return MockResponse.Builder().code(200)
                    .body(if (path == "/api/concierge/chats") """{"chats":[{"id":"main","main":true},$pins,{"id":"Loose","name":"Loose"},{"id":"Last","name":"Last"}]}""" else "{}")
                    .build()
            }
        }
        server.start()
        workspace = Workspace("Studio", InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })), scope)
        runBlocking { workspace.refreshChats().join() }
        host = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        host.get().setContent {
            RomeTheme {
                val actions = TopicActions(workspace, rememberCoroutineScope()) {}
                ChatDrawer(workspace, actions, currentId = null, onOpen = { error("A press opened $it") }, onNewChat = {}, onSearch = {}, onAppSettings = {})
            }
        }
        compose.waitForIdle()
    }

    @After fun close() {
        host.close()
        workspace.close()
        scope.cancel()
        server.close()
    }

    private fun top(name: String) = compose.onNodeWithText(name).fetchSemanticsNode().positionInRoot.y

    /** The rows' names, top to bottom. */
    private fun rows() = listOf("One", "Two", "Three", "Loose", "Last").sortedBy(::top)

    private val step get() = top("Two") - top("One")

    private fun TouchInjectionScope.hold() {
        down(center)
        advanceEventTime(viewConfiguration.longPressTimeoutMillis + 100)
        move()
    }

    private fun touch(name: String, gesture: TouchInjectionScope.() -> Unit) {
        compose.onNodeWithText(name).performTouchInput(gesture)
        compose.waitForIdle()
    }

    @Test fun aPressThatLiftsInPlaceLeavesTheMenuOpen() {
        touch("One") {
            hold()
            moveBy(Offset(2f, 2f))
            up()
        }
        compose.onNodeWithContentDescription("Unpin").assertExists()
        for (absent in listOf("Move up", "Move down")) compose.onNodeWithContentDescription(absent).assertDoesNotExist()
        assertTrue(moves.isEmpty())
    }

    @Test fun aPressThatGoesOnMovesThePinnedChatAndClosesTheMenu() {
        val step = step
        touch("One") { hold() }
        compose.onNodeWithContentDescription("Unpin").assertExists()
        touch("One") { moveBy(Offset(0f, step)) }
        compose.onNodeWithContentDescription("Unpin").assertDoesNotExist()
        assertTrue(moves.isEmpty())
        touch("One") { up() }
        assertEquals(listOf("Two", "One", "Three", "Loose", "Last"), rows())
        compose.waitUntil { moves.isNotEmpty() }
        assertEquals(listOf("""/api/concierge/chats/One/move-pin {"after":"Two"}"""), moves)
    }

    @Test fun aRowLetGoBeforeTheNextFrameLandsWhereTheFingerWas() {
        val step = step
        touch("One") { hold() }
        touch("One") {
            moveBy(Offset(0f, step))
            moveBy(Offset(0f, step))
            up()
        }
        assertEquals(listOf("Two", "Three", "One", "Loose", "Last"), rows())
        compose.waitUntil { moves.isNotEmpty() }
        assertEquals("""/api/concierge/chats/One/move-pin {"after":"Three"}""", moves.single())
    }

    @Test fun aRowLetGoBetweenTwoPlacesTakesTheNearest() {
        val step = step
        touch("One") { hold() }
        touch("One") {
            moveBy(Offset(0f, step * 1.5f))
            up()
        }
        assertEquals("Two", rows().first())
        compose.waitUntil { moves.isNotEmpty() }
    }

    @Test fun aRowLetGoWhereItWasPickedUpSendsNothingThoughAnEarlierMoveWasRefused() {
        refused = CountDownLatch(1)
        val refusal = scope.async { workspace.movePin("Three", after = null) }
        compose.waitUntil { workspace.chats.value[1].id == "Three" }
        compose.waitForIdle()
        touch("One") { hold() }
        touch("One") { moveBy(Offset(40f, 0f)) }
        refused!!.countDown()
        runBlocking { refusal.await() }
        compose.waitForIdle()
        touch("One") { up() }
        assertEquals(listOf("One", "Two", "Three", "Loose", "Last"), rows())
        // Moves go one at a time, so this one is asked for after any the drop sent.
        runBlocking { workspace.movePin("Two", after = null) }
        assertEquals(listOf("Three", "Two").map { "/api/concierge/chats/$it/move-pin" }, attempts)
    }

    @Test fun aPinnedChatStaysAmongThePinnedOnes() {
        val step = step
        val last = top("Three")
        touch("One") { hold() }
        touch("One") { moveBy(Offset(0f, step * 6)) }
        assertEquals(last, top("One"), 1f)
        touch("One") { up() }
        assertEquals(listOf("Two", "Three", "One", "Loose", "Last"), rows())
        touch("Three") { hold() }
        touch("Three") { moveBy(Offset(0f, -step * 6)) }
        touch("Three") { up() }
        compose.waitUntil { moves.size == 2 }
        assertEquals("""/api/concierge/chats/Three/move-pin {"after":null}""", moves.last())
    }

    @Test fun aChatNotPinnedDoesNotMove() {
        val step = step
        touch("Loose") { hold() }
        touch("Loose") { moveBy(Offset(0f, -step * 2)) }
        touch("Loose") { up() }
        compose.onNodeWithContentDescription("Pin").assertExists()
        assertEquals(listOf("One", "Two", "Three", "Loose", "Last"), rows())
        assertTrue(moves.isEmpty())
    }

    @Test fun aTouchTheSystemCancelsPutsTheChatBack() {
        val step = step
        touch("One") { hold() }
        touch("One") { moveBy(Offset(0f, step)) }
        touch("One") { cancel() }
        assertEquals(listOf("One", "Two", "Three", "Loose", "Last"), rows())
        assertTrue(moves.isEmpty())
    }

    @Test fun aCancelledMoveKeepsALongListWhereItWas() {
        pinned = (1..40).map { "Pin $it" }
        runBlocking { workspace.refreshChats().join() }
        compose.waitForIdle()
        val first = top("Pin 1")
        val step = top("Pin 2") - first
        touch("Pin 1") { hold() }
        touch("Pin 1") { moveBy(Offset(0f, step)) }
        assertEquals(first, top("Pin 2"), 1f)
        touch("Pin 1") { cancel() }
        assertEquals(first, top("Pin 1"), 1f)
        assertTrue(moves.isEmpty())
    }

    @Test fun aRowHalfScrolledAwayStaysWhenTheFingerMovesOnlySideways() {
        pinned = (1..40).map { "Pin $it" }
        runBlocking { workspace.refreshChats().join() }
        compose.waitForIdle()
        val at = top("Pin 1")
        val step = top("Pin 2") - at
        touch("Pin 3") {
            down(center)
            repeat(20) { moveBy(Offset(0f, -step / 20)) }
            advanceEventTime(1_000)
            move()
            up()
        }
        val hidden = at - top("Pin 1")
        assertTrue("The list scrolled $hidden of $step", hidden > step / 2 && hidden < step)
        touch("Pin 1") {
            down(Offset(centerX, bottom - 4f))
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 100)
            move()
            moveBy(Offset(60f, 0f))
            up()
        }
        runBlocking { workspace.movePin("Pin 9", after = null) }
        assertEquals(listOf("/api/concierge/chats/Pin%209/move-pin"), attempts)
    }

    @Test fun aScreenReaderMovesAPinnedChatOnePlaceAtATime() {
        fun config(name: String) = compose.onNodeWithText(name).fetchSemanticsNode().config
        fun offered(name: String) = config(name).getOrNull(SemanticsActions.CustomActions).orEmpty()
        assertEquals(listOf("Move down"), offered("One").map { it.label })
        assertEquals(listOf("Move up", "Move down"), offered("Two").map { it.label })
        assertEquals(listOf("Move up"), offered("Three").map { it.label })
        assertTrue(offered("Loose").isEmpty())
        compose.runOnIdle { offered("Three").single().action() }
        compose.waitForIdle()
        assertEquals("Pinned, 2 of 3", config("Three")[SemanticsProperties.StateDescription])
        compose.waitUntil { moves.isNotEmpty() }
        assertEquals("""/api/concierge/chats/Three/move-pin {"after":"One"}""", moves.single())
    }
}
