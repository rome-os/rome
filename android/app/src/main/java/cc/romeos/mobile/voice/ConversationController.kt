package cc.romeos.mobile.voice

import android.os.SystemClock
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** Where a voice conversation's words show: the chat it talks in. */
interface ConversationWords {
    /** The guardian's words not sent yet, as they grow; empty shows none. */
    fun voiceHeard(words: String)
    /** Rome sent the guardian's turn to the chat as the message `inputId`. */
    fun voiceTurnSent(text: String, inputId: String)
    /** The chat refused a turn, so nothing sent in this conversation was stored. */
    fun voiceTurnsRefused()
}

/** The parts of the phone a voice conversation uses. Tests stand in for it. */
interface ConversationPhone {
    fun audio(interruptions: AudioInterruptions): ConversationAudio
    /** Tells whether the phone has a network as it changes, on the main thread, until the answer is called. */
    fun watchNetwork(onChange: (Boolean) -> Unit): () -> Unit
    /** The conversation started: `control` shows outside the app until [hide]. */
    fun show(control: ConversationControl)
    fun setMuted(muted: Boolean)
    fun hide()
}

/** What the notification's buttons do. */
interface ConversationControl {
    fun setMuted(muted: Boolean)
    fun end()
}

/** The open Rome's voice conversation, as every page draws it. */
data class Call(
    /**
     * The chat it talks in, or the last one did: its header shows the card, and its field how it
     * ended. A new topic chat's blank page (`Workspace.NEW_CHAT`) until its chat is made.
     */
    val chatId: String? = null,
    val active: Boolean = false,
    /** Its chat is still being made: there is none to return to yet. */
    val makingChat: Boolean = false,
    val state: ConversationState = ConversationState.Listening,
    val muted: Boolean = false,
    val connection: ConversationConnection = ConversationConnection.Connecting,
    /** The system still asks the guardian for a permission: nothing runs yet. */
    val waiting: Boolean = false,
    /** When Rome first answered, in milliseconds since the phone started; null while the call is still being made. */
    val startedAt: Long? = null,
    /** The card in its chat's header is folded into the avatar. A new conversation starts with it open. */
    val folded: Boolean = false,
    /** Why the last one ended on its own; it goes on the next edit, send or start. */
    val notice: ConversationStop? = null,
) {
    /** Whether it runs in `chat`, whose header then holds its controls. */
    fun runsIn(chat: String): Boolean = active && chatId == chat

    /** Whether a page of `chat` (null for a page with none) shows the way back to it. */
    fun runsElsewhere(chat: String?): Boolean = active && chatId != chat
}

/**
 * The open Rome's one voice conversation (ios/Rome/Features/VoiceConversation/VoiceConversationController.swift).
 * As in a call, it goes on wherever the guardian goes: another chat, Settings, an app, the lock
 * screen or another app in front. Only End, the notification's end, an error or closing the Rome
 * ends it. A phone call pauses it.
 */
class ConversationController internal constructor(
    private val scope: CoroutineScope,
    private val phone: ConversationPhone,
    private val front: StateFlow<Boolean>,
    /** The chat on this phone's screens with this id, where the words show; null while none shows it. */
    private val words: (String) -> ConversationWords?,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
    private val connect: (WebSocketListener) -> WebSocket,
) : ConversationControl {
    constructor(api: InstanceApi, scope: CoroutineScope, phone: ConversationPhone, front: StateFlow<Boolean>, words: (String) -> ConversationWords?) :
        this(scope, phone, front, words, connect = { listener ->
            val url = api.url("").newBuilder().encodedPath(ConversationWire.PATH).build()
            // Told it is a phone, Rome does not also push the replies it speaks here to the guardian's other phones.
            api.http.newWebSocket(api.signed(Request.Builder().url(url)).header("x-rome-client", "phone").build(), listener)
        })

    private val _call = MutableStateFlow(Call())
    val call: StateFlow<Call> = _call.asStateFlow()

    private var conversation: Conversation? = null
    /** What Rome has heard of the guardian's turn, not sent yet. */
    private var heard = ""
    private var noticeJob: Job? = null

    /**
     * Starts a voice conversation in `chat`; does nothing while one runs. The microphone is
     * allowed by now. `makeChat` makes the chat of a new topic chat's blank page, `chat` then
     * being the page: the conversation talks in what it answers, and ends on null, without a
     * notice, as the page says why.
     */
    fun start(chat: String, makeChat: (suspend () -> String?)? = null) {
        if (conversation != null) return
        noticeJob?.cancel()
        heard = ""
        _call.value = Call(chatId = chat, active = true, makingChat = makeChat != null)
        lateinit var started: Conversation
        val sound = phone.audio(object : AudioInterruptions {
            override fun began() = started.interrupted()
            override fun ended() = started.resumeAudio()
            override fun kept() = started.end(ConversationStop.Interrupted)
        })
        started = Conversation(
            scope = scope,
            audio = sound,
            connect = connect,
            chatId = chat,
            makeChat = makeChat?.let { make ->
                {
                    make().also { made ->
                        if (made != null && conversation === started) _call.value = _call.value.copy(chatId = made, makingChat = false)
                    }
                }
            },
            watchNetwork = phone::watchNetwork,
            onState = { state ->
                _call.value = _call.value.copy(state = state)
                showHeard()
            },
            onConnection = { connection ->
                val now = _call.value
                val answered = clock().takeIf { connection == ConversationConnection.Connected }
                _call.value = now.copy(connection = connection, startedAt = now.startedAt ?: answered)
            },
            onHeard = {
                heard = it
                showHeard()
            },
            onTurn = { text, inputId -> shown()?.voiceTurnSent(text, inputId) },
            onEnded = ::ended,
        )
        conversation = started
        phone.show(this)
        started.start()
    }

    /**
     * The call is on its way in `chat` while the system asks the guardian for something first: its
     * card shows, with nothing running yet. [start], [blocked] or [left] follows, or the guardian's End.
     */
    fun waits(chat: String, connection: ConversationConnection) {
        if (conversation != null) return
        noticeJob?.cancel()
        _call.value = Call(chatId = chat, active = true, waiting = true, connection = connection)
    }

    /** The guardian refused the microphone: `chat`'s field says so. */
    fun blocked(chat: String) {
        if (conversation == null) say(Call(chatId = chat), ConversationStop.MicrophoneBlocked)
    }

    /** The guardian's End, here or on the notification. */
    override fun end() {
        conversation?.end() ?: stopWaiting()
    }

    private fun stopWaiting() {
        if (conversation == null && _call.value.active) _call.value = Call(chatId = _call.value.chatId)
    }

    /** Folds the card into the header's avatar, or opens it again. */
    fun setFolded(folded: Boolean) {
        if (_call.value.active) _call.value = _call.value.copy(folded = folded)
    }

    fun toggleMute() = setMuted(!_call.value.muted)

    /** Nothing changes when it already is so: the notification's button may be tapped twice. */
    override fun setMuted(muted: Boolean) {
        val running = conversation ?: return
        if (muted == _call.value.muted) return
        _call.value = _call.value.copy(muted = muted)
        running.setMuted(muted)
        phone.setMuted(muted)
    }

    /** A chat came on screen with a store of its own: the words heard show in it again. */
    fun chatShown() {
        if (conversation != null) showHeard()
    }

    fun cameToFront() {
        conversation?.cameToFront()
    }

    /** The guardian's own edit in `chat`'s field, or a send: its notice goes. */
    fun edited(chat: String) {
        val now = _call.value
        if (!now.active && now.chatId == chat) dismissNotice()
    }

    /** `chat`'s field left the screen: a notice there that goes by itself goes now, and so does a call that still waits. */
    fun left(chat: String) {
        if (_call.value.runsIn(chat)) stopWaiting()
        if (_call.value.notice?.withoutFault == true) edited(chat)
    }

    /** The words heard. None while Rome speaks: what is heard then may be Rome's own voice. */
    private fun showHeard() {
        shown()?.voiceHeard(if (_call.value.state == ConversationState.Speaking) "" else heard)
    }

    private fun shown(): ConversationWords? = _call.value.chatId?.let(words)

    private fun ended(reason: ConversationStop?) {
        heard = ""
        shown()?.voiceHeard("")
        // A refused turn stored nothing: the chat drops what showed it as sent.
        if (reason == ConversationStop.ChatRefused) shown()?.voiceTurnsRefused()
        conversation = null
        phone.hide()
        val over = Call(chatId = _call.value.chatId)
        if (reason == null) _call.value = over else say(over, reason)
    }

    private fun say(call: Call, reason: ConversationStop) {
        noticeJob?.cancel()
        _call.value = call.copy(notice = reason)
        if (!reason.withoutFault) return
        // The clock runs only while the app is in front, and starts over on each return, so a
        // conversation that ended behind another app still says why.
        noticeJob = scope.launch {
            front.collectLatest { inFront ->
                if (!inFront) return@collectLatest
                delay(NOTICE_MS)
                dismissNotice()
            }
        }
    }

    private fun dismissNotice() {
        _call.value = _call.value.copy(notice = null)
        noticeJob?.cancel()
    }

    internal companion object {
        const val NOTICE_MS = 7_000L
    }
}
