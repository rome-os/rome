package cc.romeos.mobile.ui

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import cc.romeos.mobile.chat.Quote
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.voice.AudioInterruptions
import cc.romeos.mobile.voice.ConversationConnection
import cc.romeos.mobile.voice.ConversationControl
import cc.romeos.mobile.voice.ConversationPhone
import cc.romeos.mobile.voice.FakeAudio
import cc.romeos.mobile.voice.VoiceWire
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.util.ReflectionHelpers

/** The phone in a chat's header, which the message field answers, and the card it opens. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CallButtonTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val server = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    /** What voice input hears. */
    @Volatile private var heard = "last words"
    /** What each socket was told, by its path. */
    private val told = CopyOnWriteArrayList<Pair<String, String>>()

    @Volatile private var conversation: WebSocket? = null
    @Volatile private var answers = true

    /** Rome goes away, and does not answer again. */
    private fun lose() {
        answers = false
        conversation!!.close(1011, null)
    }

    private fun socket(path: String, onText: (WebSocket, String) -> Unit) = MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, text: String) {
            told += path to text
            onText(webSocket, text)
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, null) }
    }).build()

    @Before fun start() {
        shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = when (val path = request.url.encodedPath) {
                    VOICE_INPUT -> return socket(path) { rome, text ->
                        if (text == VoiceWire.STOP) {
                            rome.send("""{"type":"text","settled":"$heard"}""")
                            rome.send("""{"type":"ended"}""")
                        }
                    }
                    CONVERSATION -> return socket(path) { rome, text ->
                        conversation = rome
                        if ("start" in text && answers) rome.send("""{"type":"ready","sampleRate":24000}""")
                    }
                    "/api/voice-conversation", "/api/voice-input" -> """{"available":true}"""
                    "/api/concierge/chats" -> """{"chats":[{"id":"main","main":true}]}"""
                    "/api/chat/sessions" -> "[]"
                    else -> when {
                        path.startsWith("/ws/") -> return MockResponse.Builder().code(404).build()
                        path.endsWith("/messages") -> """{"messages":[]}"""
                        path.endsWith("/turns") -> "[]"
                        else -> "{}"
                    }
                }
                return MockResponse.Builder().code(200).body(body).build()
            }
        }
        server.start()
    }

    @After fun stop() {
        scope.cancel()
        server.close()
    }

    private val phone = object : ConversationPhone {
        override fun audio(interruptions: AudioInterruptions) = FakeAudio()
        override fun watchNetwork(onChange: (Boolean) -> Unit): () -> Unit = {}
        override fun show(control: ConversationControl) = Unit
        override fun setMuted(muted: Boolean) = Unit
        override fun hide() = Unit
    }

    /** Moves the clock by hand: the waveform never rests. */
    private fun frames(ms: Long = 500) {
        Snapshot.sendApplyNotifications()
        shadowOf(Looper.getMainLooper()).idle()
        compose.mainClock.advanceTimeBy(ms)
    }

    private fun waitFor(check: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!check()) {
            assertTrue("timed out", System.currentTimeMillis() < until)
            Thread.sleep(10)
            frames(20)
        }
        frames()
    }

    private fun tap(label: String) {
        item(label).performSemanticsAction(SemanticsActions.OnClick)
        frames()
    }

    /** Past what counts as the second tap of a double tap. */
    private fun later() = ShadowSystemClock.advanceBy(Duration.ofMillis(SendPlace.DOUBLE_TAP_MS))

    /** A tap on the name in the open card. */
    private fun fold() {
        later()
        compose.onNodeWithTag("voice-conversation-fold").performSemanticsAction(SemanticsActions.OnClick)
        frames()
    }

    private lateinit var view: View
    private lateinit var activity: ComponentActivity
    private var shown by mutableStateOf(true)

    private fun keyboard(up: Boolean) {
        val insets = WindowInsetsCompat.Builder()
            .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, if (up) 300 else 0))
            .setVisible(WindowInsetsCompat.Type.ime(), up)
            .build()
        ViewCompat.dispatchApplyWindowInsets(view.rootView, insets)
        frames()
    }

    private fun item(label: String) = compose.onNodeWithContentDescription(label)
    private fun sent(path: String) = told.filter { it.first == path }.map { it.second }

    private fun inChat(test: (Workspace) -> Unit) {
        compose.mainClock.autoAdvance = false
        val api = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))
        val space = Workspace("Mine", api, scope, phone = phone)
        scope.launch { space.load() }
        Robolectric.buildActivity(ComponentActivity::class.java).setup().use { host ->
            waitFor { space.current.value?.state?.value?.loaded == true && space.voiceConversation.value && space.voiceInput.value }
            val store = space.current.value!!
            activity = host.get()
            activity.setContent {
                view = LocalView.current
                if (shown) RomeTheme {
                    ChatScreen(store, space, header = { modifier, onCloseThread, onShare, onCall ->
                        FloatingChatHeader("Rome", null, null, onMenu = {}, onAgent = {}, modifier = modifier, onCloseThread = onCloseThread, onShare = onShare, onCall = onCall, call = space.headerCall(store))
                    })
                }
            }
            frames()
            test(space)
        }
        space.close()
    }

    @Test fun itStartsWithADraftWhichStaysAndHidesWhileOneRuns() = inChat { space ->
        compose.onNode(hasSetTextAction()).performTextInput("Milk")
        tap("Voice conversation")
        waitFor { sent(CONVERSATION).isNotEmpty() }
        item("Voice conversation").assertDoesNotExist()
        assertEquals("Milk", space.current.value!!.composer.text)
        space.calls!!.end()
        frames()
        item("Voice conversation").assertExists()
        // Spoken turns go to the chat itself, not to a reply.
        space.current.value!!.composer.replyTo = Quote("m1", null, "Rome", "Hi")
        frames()
        item("Voice conversation").assertDoesNotExist()
    }

    @Test fun duringVoiceInputItWaitsForTheLastWords() = inChat { space ->
        tap("Start voice input")
        waitFor { sent(VOICE_INPUT).isNotEmpty() }
        tap("Voice conversation")
        waitFor { sent(CONVERSATION).isNotEmpty() }
        assertTrue(VoiceWire.STOP in sent(VOICE_INPUT))
        assertEquals("last words", space.current.value!!.composer.text)
        assertTrue(space.calls!!.call.value.active)
    }

    @Test fun photosAndFilesCanBeAddedWhileItRunsButNotDuringVoiceInput() = inChat { space ->
        tap("Start voice input")
        waitFor { sent(VOICE_INPUT).isNotEmpty() }
        item("Attachment").assertIsNotEnabled()
        tap("Voice conversation")
        waitFor { sent(CONVERSATION).isNotEmpty() }
        assertTrue(space.calls!!.call.value.active)
        item("Attachment").assertIsEnabled()
        tap("Attachment")
        item("Files").assertExists()
    }

    /** Starts a voice conversation that Rome answered. */
    private fun call(space: Workspace) {
        tap("Voice conversation")
        waitFor { space.calls!!.call.value.startedAt != null }
    }

    @Test fun theHeaderHoldsTheCallAndTheFieldNone() = inChat { space ->
        call(space)
        item("End the voice conversation").assertIsDisplayed()
        compose.onNodeWithText("0:00", useUnmergedTree = true).assertIsDisplayed()
        // The header's buttons stay in use beside the card.
        item("Open menu").assertIsDisplayed()
        item("More options").assertIsDisplayed()
        tap("Mute")
        assertTrue(space.calls!!.call.value.muted)
        item("Unmute").assertIsDisplayed()
        compose.onNodeWithText("Muted · 0:00", useUnmergedTree = true).assertIsDisplayed()
        fold()
        compose.onNodeWithText("Muted", useUnmergedTree = true).assertIsDisplayed()
        item("Unmute").assertDoesNotExist()
        later()
        tap("Show the call")
        assertFalse(space.calls.call.value.folded)
        tap("Unmute")
        tap("End the voice conversation")
        assertFalse(space.calls.call.value.active)
        item("Voice conversation").assertExists()
        item("Show the call").assertDoesNotExist()
        item("Rome").assertIsDisplayed()
    }

    /** The guardian's answer to the system's question about [permission]. */
    private fun answer(permission: String, granted: Boolean) {
        val asked = shadowOf(activity).lastRequestedPermission
        assertEquals(listOf(permission), asked.requestedPermissions.toList())
        val app = shadowOf(RuntimeEnvironment.getApplication())
        if (granted) app.grantPermissions(permission)
        val result = if (granted) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
        // As the system does before it hands the answer over; otherwise the next question is refused.
        ReflectionHelpers.setField(Activity::class.java, activity, "mHasCurrentPermissionsRequest", false)
        @Suppress("DEPRECATION")
        activity.onRequestPermissionsResult(asked.requestCode, asked.requestedPermissions, intArrayOf(result))
        frames()
    }

    /** The first call: the system asks for the microphone, then for the notification. */
    @Test fun theCardShowsWhileTheSystemAsksForTheMicrophone() = inChat { space ->
        shadowOf(RuntimeEnvironment.getApplication()).denyPermissions(Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS)
        tap("Voice conversation")
        compose.onNodeWithText("Allow microphone", useUnmergedTree = true).assertIsDisplayed()
        item("Mute").assertIsNotEnabled()
        assertTrue(sent(CONVERSATION).isEmpty())
        answer(Manifest.permission.RECORD_AUDIO, granted = false)
        assertFalse(space.calls!!.call.value.active)
        compose.onNodeWithText("Microphone blocked", substring = true).assertIsDisplayed()
        tap("Voice conversation")
        compose.onNodeWithText("Microphone blocked", substring = true).assertDoesNotExist()
        answer(Manifest.permission.RECORD_AUDIO, granted = true)
        compose.onNodeWithText("Connecting", useUnmergedTree = true).assertIsDisplayed()
        item("Mute").assertIsNotEnabled()
        answer(Manifest.permission.POST_NOTIFICATIONS, granted = false)
        waitFor { space.calls.call.value.startedAt != null }
        item("Mute").assertIsEnabled()
    }

    @Test fun aCallEndedBeforeTheSystemsQuestionDoesNotStart() = inChat { space ->
        shadowOf(RuntimeEnvironment.getApplication()).denyPermissions(Manifest.permission.RECORD_AUDIO)
        tap("Voice conversation")
        tap("End the voice conversation")
        answer(Manifest.permission.RECORD_AUDIO, granted = true)
        assertFalse(space.calls!!.call.value.active)
        assertTrue(sent(CONVERSATION).isEmpty())
    }

    @Test fun aLostConnectionSaysSoOpenAndFolded() = inChat { space ->
        call(space)
        lose()
        waitFor { space.calls!!.call.value.connection == ConversationConnection.Reconnecting }
        compose.onNodeWithText("Reconnecting", useUnmergedTree = true).assertIsDisplayed()
        fold()
        compose.onNodeWithText("Reconnecting", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun typingFoldsTheCardAndOpeningItLeavesTheField() = inChat { space ->
        call(space)
        val field = compose.onNode(hasSetTextAction())
        field.performClick()
        frames()
        assertTrue(space.calls!!.call.value.folded)
        field.assertIsFocused()
        later()
        item("Show the call").performTouchInput { click() }
        frames()
        assertFalse(space.calls.call.value.folded)
        field.assertIsNotFocused()
    }

    /** Back from another chat, whose keyboard is still closing. */
    @Test fun onlyAKeyboardThatComesUpFoldsTheCard() = inChat { space ->
        call(space)
        keyboard(up = true)
        assertTrue(space.calls!!.call.value.folded)
        space.calls.setFolded(false)
        shown = false
        frames()
        shown = true
        frames()
        item("Mute").assertIsDisplayed()
        assertFalse(space.calls.call.value.folded)
        keyboard(up = false)
        keyboard(up = true)
        assertTrue(space.calls.call.value.folded)
    }

    @Test fun aDoubleTapOnTheFoldButtonDoesNotHangUp() = inChat { space ->
        call(space)
        fold()
        tap("End the voice conversation")
        assertTrue(space.calls!!.call.value.active)
        ShadowSystemClock.advanceBy(Duration.ofSeconds(1))
        tap("End the voice conversation")
        assertFalse(space.calls.call.value.active)
        // Nor does one on End start another.
        tap("Voice conversation")
        assertFalse(space.calls.call.value.active)
    }

    /** During a hold the finger decides what happens to the words. */
    @Test fun itWorksAgainAfterAHold() = inChat { space ->
        // Nothing to send: a send would hide whether the hold itself is over.
        heard = " "
        item("Start voice input").performTouchInput { down(center) }
        frames(HoldPress.DELAY_MS + 100)
        waitFor { sent(VOICE_INPUT).isNotEmpty() }
        tap("Voice conversation")
        assertFalse(space.calls!!.call.value.active)
        assertFalse(VoiceWire.STOP in sent(VOICE_INPUT))
        item("Stop voice input").performTouchInput { up() }
        waitFor { VoiceWire.STOP in sent(VOICE_INPUT) }
        waitFor { compose.onAllNodesWithContentDescription("Start voice input").fetchSemanticsNodes().isNotEmpty() }
        tap("Voice conversation")
        waitFor { sent(CONVERSATION).isNotEmpty() }
        assertTrue(space.calls.call.value.active)
    }

    private companion object {
        const val VOICE_INPUT = "/ws/voice-input"
        const val CONVERSATION = "/ws/voice-conversation"
    }
}
