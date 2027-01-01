package cc.romeos.mobile.chat

import cc.romeos.mobile.BuildConfig
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.Connectivity
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.net.VaultGrant
import cc.romeos.mobile.net.RoutineRef
import cc.romeos.mobile.voice.ConversationWords
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.min
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** What the chat on screen shows. */
data class ChatState(
    val rows: List<Row> = emptyList(),
    val loaded: Boolean = false,
    /**
     * A read of the server's newest page worked (or the chat is known to be empty): only then are
     * the unsent messages kept as drafts checked against what got through. Rows kept on the phone
     * show the chat (`loaded`) but say nothing of sends since.
     */
    val readOnce: Boolean = false,
    /** The newest page could not be read, twice in a row (or once, for a lost session or a gone chat): the bar above the chat says why. */
    val loadError: LoadError? = null,
    /** The bar's Retry runs: its button shows a spinner. */
    val retrying: Boolean = false,
    /** Goes up each time a Retry ends in failure: the bar shakes once. */
    val retryFailures: Int = 0,
    val hasOlder: Boolean = false,
    val loadingOlder: Boolean = false,
    /** A discarded page frees the list to check again whether it is still near the top. */
    val olderPageResets: Int = 0,
    /** A turn runs: the composer offers Stop. */
    val running: Boolean = false,
    /** Stop was pressed and the turn has not ended yet: Stop waits. */
    val stopping: Boolean = false,
    /** What the guardian may well write next, while no question or approval waits on them. */
    val suggestion: String? = null,
    /** A short notice over the chat for a few seconds, about an action that failed. */
    val notice: ChatNotice? = null,
    /** Goes up when a reply or card arrives, live or by a read, so the list can count what came below. */
    val arrivals: Int = 0,
    /** What was unread when the chat opened; the rows put "New messages" above its first. Null when nothing was. */
    val unread: UnreadSummary? = null,
    /** The reply chain in focus over the chat, while one is open. */
    val thread: ThreadView? = null,
    /** A blank page's chat could not be started: the server's reason, or "" when it gave none. */
    val startFailure: String? = null,
    /** The chat as the server shows it, for the model it runs. Null until read. */
    val chat: ChatSession? = null,
    /** The model picked for the chat, shown at once, until the server has it. */
    val pickingModel: String? = null,
    /** Failure cards whose button the server is acting on, by message id: they show "Continuing…". */
    val failurePending: Set<String> = emptySet(),
    /** The button that failed on each card, by message id, until the next press. */
    val failureErrors: Map<String, FailureAction> = emptyMap(),
)

/** What the notice over a chat says. */
enum class ChatNotice { StopFailed, ModelFailed, ResendFailed }

/**
 * A file picked for the next message, with its local address for the bubble while it uploads.
 * `id` names it in the chat's draft, which writes each file once.
 */
class PickedFile(val file: OutgoingFile, val localUri: String, val id: String = UUID.randomUUID().toString())

/**
 * What core said to a card's press: `answered` when it answered the agent waiting on the
 * card (the card locks), a link to open, or the refusal in words a guardian reads.
 */
data class CardReply(val ok: Boolean, val answered: Boolean = false, val open: String? = null, val error: String? = null) {
    companion object {
        /** Core's reply to a press that went through. */
        fun of(reply: JsonObject): CardReply = CardReply(
            ok = true,
            answered = reply.bool("answered"),
            open = reply.str("open")?.takeIf { it.startsWith("https://") || it.startsWith("http://") },
        )

        /** A refusal: core and the app say why under `error` or `message`. */
        fun refused(body: String?): CardReply {
            val said = runCatching { RomeJson.parseToJsonElement(body.orEmpty()) as? JsonObject }.getOrNull()
            return CardReply(ok = false, error = said?.str("message")?.takeIf(String::isNotBlank) ?: said?.str("error")?.takeIf(String::isNotBlank))
        }
    }
}

/** Cards that show within this long of a read share it; later ones read the routines again (iOS: 5 s). */
private const val ROUTINES_FRESH_MILLIS = 5_000L

/** The longest wait between two automatic tries of a failed read (iOS `autoRetryMost`). */
private const val AUTO_RETRY_MOST = 30_000L

/**
 * One chat's transcript: its pages, its sends, and its live events. The server sends
 * every list in its final order, and the store never sorts (TranscriptStore on iOS). The
 * server never announces the guardian's own message on the socket, so a send reloads the
 * newest page when its POST returns.
 *
 * `concierge`: a Concierge chat (the main Chat or a topic chat), whose sends take the turn
 * now and whose guardian messages carry the Concierge's marks. A task chat's sends join
 * its running turn.
 *
 * `make`: a new topic chat's blank page, as on iOS. Nothing exists on the server until the
 * first send: it makes the chat and hands what was sent to the chat's own store, which it
 * answers. Until then the page reads nothing and its sends wait as pending bubbles.
 *
 * `cache`: where the chat's newest messages are kept across launches (the main Chat and topic
 * chats). They show at once when the store starts, and its first read replaces them.
 *
 * `voiceTalks`: whether a voice conversation talks in the chat now. A message sent meanwhile joins
 * the turn Rome is answering or waits for it, rather than cutting off what Rome says.
 */
class ChatStore(
    val sessionId: String,
    private val api: InstanceApi,
    private val live: LiveEvents,
    private val scope: CoroutineScope,
    val concierge: Boolean = true,
    /** Where the chat's draft is kept: a send stays there until the server takes it. */
    private val drafts: DraftStore? = null,
    private val make: (suspend (ChatStore) -> ChatStore)? = null,
    private val cache: TranscriptCache? = null,
    private val onRead: (String) -> Unit = {},
    private val voiceTalks: () -> Boolean = { false },
) : ConversationWords {
    /** A new topic chat's blank page: no chat on the server yet. */
    val blank: Boolean get() = make != null

    private val _state = MutableStateFlow(ChatState())
    val state: StateFlow<ChatState> = _state.asStateFlow()

    internal val composer = ComposerState(this, drafts, scope)

    /** Puts `text` in the composer, unsent, after what it holds (`ComposerState.prefill`). */
    fun prefill(text: String) = composer.prefill(text)

    private var messages: List<ChatMessage> = emptyList()
    /** What the guardian may well write next, as the server last said. */
    private var promptSuggestion: String? = null
    /**
     * The newest page was read since the chat opened or its socket came back. Until then a card that
     * waits may be missing from `messages`.
     */
    private var caughtUp = false
    private var pending: List<PendingSend> = emptyList()
    /** The files of each pending send, by its id, so a failed send goes again whole. */
    private val pendingFiles = mutableMapOf<String, List<PickedFile>>()
    /** Stored messages the guardian sent again: their copy takes their place, so they draw nothing. */
    private val resent = mutableSetOf<String>()
    private val resending = mutableSetOf<String>()
    private var cursor: String? = null
    private var subscription: Any? = null
    /** [start] was called: a store the chat is opened in again goes on as it is. */
    var started = false
        private set
    /** Only one read of the newest page is in flight; a request during it runs once after it. */
    private var refreshing: Job? = null
    private var refreshAgain = false
    private var stopped = false
    /** The reply chain in focus. A read for a chain closed since is dropped. */
    private var thread: ThreadFocus? = null
    /** The blank page's chat being made; the sends meanwhile go to it too. */
    private var making: Job? = null
    /** The turns a voice conversation sent here, until it ends. */
    private val voiceSent = mutableSetOf<String>()
    /** The read of the kept messages [showCached] started; one per store. */
    private var cacheRead: Job? = null
    /**
     * The ids of the messages the kept copy showed, until a read replaced it: the first read sets the
     * paging and drops those it no longer lists. Live messages that came meanwhile stay.
     */
    private var cachedIds: Set<String>? = null
    /** The server said the chat does not exist: nothing kept of it shows. */
    private var gone = false
    /** The messages last handed to [cache], so only a change is kept again. */
    private var kept: List<ChatMessage> = messages

    // A failed read of the newest page (iOS `readFailed`). One failure is often a blip, such as the
    // network waking after the screen was locked, so only the second in a row shows its bar. While
    // the chat is open, the read is tried again by itself after 1, 2, 4… seconds, at most 30.
    /** Failed reads of the newest page in a row; a read that fails while a retry waits is not counted. */
    private var failedLoads = 0
    /** The next automatic try; null while none waits. */
    private var autoRetry: Job? = null
    /**
     * The guardian sees the chat (the workspace says so: [start]'s `visibility`). Only then is it
     * open: what it shows is marked read, and a failed read is tried again by itself.
     */
    private var shown = false
    /** Follows the chat's visibility from [start] to [stop]. */
    private var watching: Job? = null
    /** How long the first automatic try waits; each next one waits twice as long, at most [AUTO_RETRY_MOST]. */
    var autoRetryFirst = 1_000L
    /** The least time Retry's spinner shows, so an attempt that fails at once is still seen. */
    var retryHold = 1_000L

    /** The ids of the guardian's messages held now: a kept send among them got through. */
    val sentIds: Set<String> get() = messages.filter { it.isUser }.map { it.id }.toSet()

    // The open: what was unread when the chat came on screen (`beginOpen` on iOS). The read
    // mark is read before the open marks the chat read, and stays fixed while the chat shows.
    /** Reads the read mark; a read of the chat waits for it. Null between opens. */
    private var openRead: Job? = null
    private var openMark: Long? = null
    /** The newest page came in since the open. */
    private var openFetched = false
    private var openedThrough = Long.MIN_VALUE
    private var openUnread: UnreadAtOpen.Snapshot? = null
    private var unread: UnreadSummary? = null
    /** Whether the "N new messages" pill shows; one per open. */
    val unreadPill = UnreadPill(scope)
    /** How long an open waits for the read mark before it reads the chat anyway. */
    var readMarkWait = 2_000L

    /**
     * `empty`: a chat just made, known to hold nothing yet, shows at once instead of waiting for its first read.
     * `visibility`: whether the guardian sees the chat, as it changes. The chat reads its newest page
     * at once, seen or not; each time it comes into view it opens: it reads again, marks what it
     * shows read, and tries a failed read again by itself. Out of view, it does none of that.
     */
    fun start(empty: Boolean = false, visibility: Flow<Boolean> = flowOf(true)) {
        started = true
        if (blank || empty) publish { it.copy(loaded = true, readOnce = true) }
        if (blank) return
        showCached()
        subscription = live.subscribe(LiveTopic.chat(sessionId), ::handle)
        refresh()
        watching = scope.launch {
            var first = true
            visibility.distinctUntilChanged().collect {
                if (it) cameIntoView(first) else leftView()
                first = false
            }
        }
    }

    /**
     * Only the first appearance can share the opening read. On return, a page already
     * fetched can still be waiting for its turns and miss a reply sent while away.
     */
    private fun cameIntoView(first: Boolean) {
        shown = true
        // Older instances can leave a settled approval pending in the message itself.
        if (!first) reconnects.value++
        beginOpen()
        // A Concierge chat's open reads the chat with its read mark; a task chat reads it here.
        if (!concierge && !blank) readChat()
        when {
            _state.value.loadError == LoadError.Failed && !_state.value.retrying -> retryLoad()
            first && refreshing?.isActive == true -> Unit
            else -> refresh()
        }
    }

    /** The chat left view (another page on top, the app in the background, a cover): no retry waits, and the unread line goes. */
    private fun leftView() {
        shown = false
        endOpen()
    }

    /**
     * Shows the messages kept from last time, before anything is read. They are read off the main
     * thread and land a moment later, unless a read or a live message landed first. The first read
     * merges into them by id, so nothing moves that is still there.
     */
    private fun showCached() {
        val cache = cache ?: return
        if (_state.value.loaded || messages.isNotEmpty() || cacheRead != null) return
        cacheRead = scope.launch {
            val found = cache.messages(sessionId)
            if (found == null || stopped || gone || _state.value.loaded) return@launch
            // Live messages that came before the kept copy join it by id; only then is anything kept again.
            val live = messages
            messages = live.fold(found) { held, message -> Transcript.mergeLive(held, message) }
            if (live.isEmpty()) kept = messages
            cursor = null
            cachedIds = found.map { it.id }.toSet()
            publish { it.copy(loaded = true, hasOlder = false) }
        }
    }

    /** Waits until the messages [showCached] reads have landed, or were not used. */
    suspend fun cachedShown() {
        cacheRead?.join()
    }

    fun stop() {
        subscription?.let(live::unsubscribe)
        subscription = null
        watching?.cancel()
        watching = null
        leftView()
        closeThread()
        stopped = true
        composer.close(abandon = blank && pending.isEmpty() && _state.value.startFailure == null)
        for (send in pending) {
            if (send.state == SendState.Failed) drafts?.release(send.id)
            if (send.state != SendState.Sending) drafts?.discard(pendingFiles[send.id].orEmpty())
        }
    }

    /**
     * The chat opened. Reads the read mark before the open marks the chat read, so the rows can
     * show where the unread messages start; what the chat holds waits for the next read of the
     * newest page.
     */
    private fun beginOpen() {
        if (!concierge || blank || openRead != null) return
        openFetched = false
        openedThrough = Long.MIN_VALUE
        openRead = scope.launch {
            // The wait starts once the Rome may be asked: a preview's session holds requests until its open.
            try {
                api.session.ready()
            } catch (_: java.io.IOException) {
                // Not opened after all: the read below fails as offline.
            }
            // The one read of the chat at an open: its read mark, and the model it runs.
            val changes = modelChanges
            val chat = withTimeoutOrNull(readMarkWait) { runCatching { api.chatSession(sessionId) }.getOrNull() }
            if (chat != null) holdChat(chat, changes)
            // Too slow, or failed: the chat's model is read once more, so the composer still shows it.
            if (chat == null && _state.value.chat == null) readChat()
            openMark = chat?.lastSeenActivityAt?.let(UnreadAtOpen::second)
            settleUnread()
        }
    }

    /** The open ends: the line goes, the next open looks again, and no retry waits. */
    private fun endOpen() {
        autoRetry?.cancel()
        autoRetry = null
        openRead?.cancel()
        openRead = null
        openMark = null
        openFetched = false
        openedThrough = Long.MIN_VALUE
        openUnread = null
        unreadPill.reset()
        if (unread != null) {
            unread = null
            publish { it }
        }
    }

    /**
     * The bar's Retry: reads the newest page again, visibly. The spinner shows for at least
     * [retryHold]; then the bar goes, or shows Retry again and shakes.
     */
    fun retryLoad() {
        if (blank || _state.value.retrying) return
        _state.update { it.copy(retrying = true) }
        scope.launch {
            val started = System.currentTimeMillis()
            refresh()
            refreshing?.join()
            val left = retryHold - (System.currentTimeMillis() - started)
            if (left > 0) delay(left)
            _state.update { it.copy(retrying = false, retryFailures = it.retryFailures + if (it.loadError == LoadError.Failed) 1 else 0) }
        }
    }

    private fun loadWorked() {
        failedLoads = 0
        autoRetry?.cancel()
        autoRetry = null
    }

    /**
     * A read of the newest page failed. The bar shows when the read before it failed too, or at
     * once for a lost session or a chat gone from the server, which no retry mends. While the chat
     * is open, any other failed read is tried again.
     */
    private fun readFailed(error: Exception) {
        if (autoRetry == null) failedLoads += 1
        val lost = error is ApiException && (error.status == 401 || error.status == 404)
        if (lost || failedLoads >= 2) {
            val cause = if (error !is ApiException && Connectivity.offline()) LoadError.Offline else LoadError.Failed
            _state.update { it.copy(loadError = cause) }
        }
        if (lost) {
            // No retry mends it: one already waiting goes too.
            autoRetry?.cancel()
            autoRetry = null
            return
        }
        if (!shown || autoRetry != null) return
        val wait = min(autoRetryFirst shl min(failedLoads - 1, 5), AUTO_RETRY_MOST)
        autoRetry = scope.launch {
            delay(wait)
            autoRetry = null
            // A read under way answers for this try: if it fails, it waits for the next one.
            if (refreshing?.isActive != true) refresh()
        }
    }

    /** Fixes what was unread at open, once the read mark and the newest page are both known. */
    private fun settleUnread() {
        val mark = openMark ?: return
        if (openUnread != null || !openFetched) return
        openUnread = UnreadAtOpen.Snapshot(mark, openedThrough)
        summarizeUnread()
        publish { it }
    }

    private fun summarizeUnread() {
        unread = openUnread?.let { UnreadAtOpen.summary(messages, it, hasOlder = cursor != null) }
        // No line drawn yet, the run going on into an older page: the pill shows as for a line above the screen.
        if (unread?.let { it.firstId == null } == true) unreadPill.dividerAbove(true)
    }

    /**
     * The pill was tapped: older pages come in until the line is drawn. True when it is,
     * false when the start of the run cannot be found, null when the chat closed meanwhile.
     */
    suspend fun revealUnread(): Boolean? {
        if (unread == null) return null
        var stalled = 0
        while (unread != null && unread?.firstId == null && cursor != null && stalled < 2) {
            val before = messages.size
            beginOlder()?.let { loadOlderNow(it) }
            if (messages.size == before) {
                stalled += 1
                delay(150)
            } else {
                stalled = 0
            }
        }
        val found = unread ?: return null
        return found.firstId != null
    }

    /**
     * Reads the newest page and whether a turn runs, both at once: the list waits one round
     * trip, not two. A failed read of the turns keeps what was known (iOS `refreshRunning`).
     */
    fun refresh() {
        if (blank) return
        if (refreshing?.isActive == true) {
            refreshAgain = true
            return
        }
        refreshing = scope.launch {
            do {
                refreshAgain = false
                try {
                    val (page, turns) = coroutineScope {
                        val turns = async {
                            try {
                                api.activeTurns(sessionId)
                            } catch (e: Exception) {
                                if (e is CancellationException) throw e
                                null
                            }
                        }
                        api.messages(sessionId) to turns.await()
                    }
                    val known = messages.map { it.id }.toSet()
                    // Replies a read brings count like live ones; the first read only shows the chat.
                    val arrived = _state.value.loaded && page.messages.any { it.id !in known && !it.isUser && !it.isTrace }
                    // The server wins over the copy kept on the phone: a kept message the page does not hold was deleted.
                    val merged = Transcript.mergeLatest(messages, page.messages, page.nextCursor != null, dropping = cachedIds.orEmpty())
                    if (merged.restarted || !_state.value.loaded || cachedIds != null) cursor = page.nextCursor
                    cachedIds = null
                    messages = merged.messages
                    // One asked for meanwhile, as by a reconnect, may bring more.
                    if (!refreshAgain) caughtUp = true
                    if (thread?.catchUp(page.messages) == true) loadThread(ThreadFocus.Side.After, reconcile = true)
                    if (openRead != null && !openFetched) {
                        openFetched = true
                        openedThrough = UnreadAtOpen.newest(page.messages)
                        settleUnread()
                    }
                    publish {
                        val running = turns?.any { turn -> turn.quiet != true } ?: it.running
                        it.copy(
                            loaded = true,
                            readOnce = true,
                            loadError = null,
                            hasOlder = cursor != null,
                            running = running,
                            arrivals = it.arrivals + if (arrived) 1 else 0,
                        )
                    }
                    loadWorked()
                    markRead()
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    // The chat is gone from the server: its kept copy goes too, from the screen and the phone.
                    if ((e as? ApiException)?.status == 404) {
                        gone = true
                        cache?.remove(sessionId)
                        if (cachedIds != null) {
                            cachedIds = null
                            messages = emptyList()
                            kept = messages
                            publish { it.copy(loaded = false) }
                        }
                    }
                    readFailed(e)
                }
            } while (refreshAgain)
        }
    }

    fun loadOlder() {
        val before = beginOlder() ?: return
        scope.launch { loadOlderNow(before) }
    }

    private fun beginOlder(): String? {
        val before = cursor ?: return null
        if (_state.value.loadingOlder) return null
        _state.update { it.copy(loadingOlder = true) }
        return before
    }

    private suspend fun loadOlderNow(before: String) {
        var applied = false
        try {
            val page = api.messages(sessionId, before = before)
            // A refresh or a jump to a quote may have moved the start of the history.
            if (cursor != before) return
            messages = Transcript.prepend(messages, page.messages)
            cursor = page.nextCursor
            applied = true
            summarizeUnread()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
        } finally {
            val stale = !applied && cursor != before
            publish {
                it.copy(
                    loadingOlder = false,
                    hasOlder = cursor != null,
                    olderPageResets = if (stale) it.olderPageResets + 1 else it.olderPageResets,
                )
            }
        }
    }

    /**
     * Makes sure `messageId` is held, reading the history down from it when it is not, and
     * says whether it is. A quote's tap goes to the message it quotes.
     */
    suspend fun reveal(messageId: String): Boolean {
        if (messages.any { it.id == messageId }) return true
        val page = runCatching { api.messagesThrough(sessionId, messageId) }.getOrNull() ?: return false
        messages = Transcript.mergeLatest(messages, page.messages, page.nextCursor != null).messages.let { merged ->
            // The page reaches down to the newest message: it holds everything below the quote.
            if (merged.none { it.id == messageId }) page.messages else merged
        }
        cursor = page.nextCursor
        publish { it.copy(hasOlder = cursor != null) }
        return messages.any { it.id == messageId }
    }

    /**
     * Sends a message. With no reply picked, a send while a reply chain is in focus answers
     * the chain's last message with words in it, so it joins the chain.
     */
    fun send(text: String, files: List<PickedFile> = emptyList(), replyTo: Quote? = null) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() && files.isEmpty()) return
        val reply = replyTo ?: thread?.reply?.let(::quoteOf)
        go(PendingSend(UUID.randomUUID().toString(), trimmed, uploads = files.map { Upload(it.file.name, it.localUri, picked = it.file) }, replyTo = reply), files, fromComposer = true)
    }

    /** A message as a reply quotes it: its first words, by who said them. */
    private fun quoteOf(message: ChatMessage): Quote {
        val text = Part.parse(message.content).filterIsInstance<Part.Text>().joinToString("\n\n") { it.text }
        val author = when {
            message.isAutomated -> "automated"
            message.isUser -> "guardian"
            else -> "agent"
        }
        return Quote(message.id, author, message.sender?.name.takeIf { message.isAutomated }, Upload.split(text).first)
    }

    /**
     * A quote's tap in `row`, the row of message `from`: the reply chain `from` is in opens over
     * the chat, from the chain's messages the chat holds, and reads its window around `from`.
     * Returns the quoted message when the server has no chains, so the chat goes to it instead.
     */
    suspend fun openThread(from: String, row: String, original: String): String? {
        if (!concierge || thread != null) return null
        val root = messages.firstOrNull { it.id == from }?.chatThreadId ?: from
        val focus = ThreadFocus(from, original, root, row, ThreadFocus.memory(messages, root, from))
        thread = focus
        publish { it }
        return readThread(focus)
    }

    private suspend fun readThread(focus: ThreadFocus): String? {
        try {
            val page = api.threadPage(sessionId, focus.anchor)
            if (thread !== focus) return null
            focus.hydrate(page)
            publish { it }
            if (focus.reconcilePending) {
                focus.reconcilePending = false
                if (!focus.hasNewer) loadThread(ThreadFocus.Side.After, reconcile = true)
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (thread !== focus) return null
            when ((e as? ApiException)?.status) {
                // No chains on this server, or no right to read it: the quote goes to its original.
                404, 401, 403 -> {
                    closeThread()
                    return focus.original.takeIf { (e as ApiException).status == 404 }
                }
                else -> {
                    focus.failed()
                    publish { it }
                }
            }
        }
        return null
    }

    /** The banner's Retry after the chain's first read failed. */
    fun retryThread() {
        val focus = thread ?: return
        if (focus.read != ThreadRead.Failed) return
        focus.retry()
        publish { it }
        scope.launch { readThread(focus) }
    }

    /** The turns of the rows shown now, which share mode picks. */
    fun shareTurns(): ShareTurns = ShareTurns.of(messages, _state.value.rows)

    /** Links of this chat's turns. They are made in the store's scope, so one made after its screen has gone is still revoked. */
    fun shareLink(): ShareLink = ShareLink(sessionId, api, scope)

    /** The chain closes: the chat under it shows again as it was. */
    fun closeThread() {
        if (thread == null) return
        thread = null
        publish { it }
    }

    /**
     * Scrolling to an end of the chain reads 20 more there while the server has more.
     * `reconcile` reads on from the last message a read confirmed.
     */
    fun loadThread(side: ThreadFocus.Side, reconcile: Boolean = false) {
        val focus = thread ?: return
        if (focus.read != null || focus.loading) {
            if (reconcile) focus.reconcilePending = true
            return
        }
        val cursor = focus.cursor(side, reconcile) ?: return
        focus.loading = true
        scope.launch {
            val page = try {
                api.threadPage(
                    sessionId,
                    focus.anchor,
                    before = cursor.takeIf { side == ThreadFocus.Side.Before },
                    after = cursor.takeIf { side == ThreadFocus.Side.After },
                    limit = 20,
                )
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                null
            }
            focus.loading = false
            if (thread !== focus) return@launch
            if (page != null) {
                focus.take(side, cursor, page)
                publish { it }
            }
            if (focus.reconcilePending) {
                focus.reconcilePending = false
                if (!focus.hasNewer) loadThread(ThreadFocus.Side.After, reconcile = true)
            }
        }
    }

    /**
     * Sends a message again, whole: its text, its files and the message it replies to. A
     * pending send that failed goes again as it was, under its own id: the server keeps a
     * message under the id it came with and answers a second send of it with the first, so
     * a send that got through but whose answer was lost does not show twice (as on iOS). A
     * message the server stored as failed or unknown goes again as a new message, since the
     * server would drop it under its old id, with its files read back, and the copy takes its place.
     */
    fun retry(rowKey: String) {
        val failed = pending.firstOrNull { "pending-${it.id}" == rowKey }
        if (failed != null) {
            // A send going out already goes once.
            if (failed.state != SendState.Failed) return
            val again = failed.copy(state = SendState.Sending)
            pending = pending.map { if (it.id == again.id) again else it }
            deliver(again, pendingFiles[again.id].orEmpty())
            return
        }
        val messageId = rowKey.substringBefore(':')
        val message = messages.firstOrNull { it.id == messageId && it.isUser } ?: return
        val parts = Part.parse(message.content)
        val (text, uploads) = Upload.fromParts(parts)
        val quote = parts.firstNotNullOfOrNull { (it as? Part.ReplyTo)?.quote }
        // Its files are being read back already: a second tap must not create another copy.
        if (messageId in resent || messageId in resending) return
        // The stored message stays in the chat whatever happens to the copy: no draft.
        val copy = PendingSend(UUID.randomUUID().toString(), text.trim(), uploads = uploads, replyTo = quote, keepsDraft = false)
        if (uploads.isEmpty()) {
            resent += messageId
            go(copy, emptyList())
            return
        }
        // It takes its place in the line now, and reads its files there, so a model picked meanwhile
        // goes after it. The original shows until they are read, and stays when they cannot be.
        resending += messageId
        val priority = priority()
        waiting += Outgoing.Send { refused ->
            val files = try {
                if (refused) null else readBack(uploads)
            } finally {
                resending -= messageId
            }
            if (files != null) {
                resent += messageId
                hold(copy, files)
                publish { it }
                post(copy, files, priority, refused = false)
            }
        }
        advance()
    }

    /** The files of a stored message, read back to go again; null when they cannot be, which the chat says. */
    private suspend fun readBack(uploads: List<Upload>): List<PickedFile>? {
        var targets = emptyList<File>()
        return try {
            targets = checkNotNull(drafts).reserveFiles(uploads.size)
            var remaining = OutgoingFile.MESSAGE_LIMIT
            uploads.mapIndexed { index, upload ->
                val file = api.downloadForResend(upload.link, targets[index], remaining, upload.name, mimeOf(upload.name))
                remaining -= file.size
                PickedFile(file, upload.link)
            }
        } catch (e: Exception) {
            drafts?.discardFiles(targets)
            if (e is CancellationException) throw e
            say(ChatNotice.ResendFailed)
            null
        }
    }

    /** Takes a send the blank page made this chat for, and sends it as its own. */
    internal fun carry(send: PendingSend, files: List<PickedFile>) = go(send, files)

    /** Sends a new message. `fromComposer`: it left the composer just now, whose draft goes at once. */
    private fun go(send: PendingSend, files: List<PickedFile>, fromComposer: Boolean = false) {
        hold(send, files)
        deliver(send, files, fromComposer)
    }

    private fun hold(send: PendingSend, files: List<PickedFile>) {
        promptSuggestion = null
        pending = pending + send
        pendingFiles[send.id] = files
    }

    /**
     * Posts a pending send, the first time or again. One that `keepsDraft` is kept as the
     * chat's draft until the server takes it, so a send that fails or is cut off by a kill
     * comes back into the composer; a retry writes its slot again, under the same id.
     */
    private fun deliver(send: PendingSend, files: List<PickedFile>, fromComposer: Boolean = false) {
        if (send.keepsDraft) drafts?.sending(sessionId, send.id, send.text, files, send.replyTo, fromComposer)
        if (blank) {
            publish { it.copy(startFailure = null) }
            makeChat()
            return
        }
        publish { it }
        val priority = priority()
        waiting += Outgoing.Send { refused -> post(send, files, priority, refused) }
        advance()
    }

    /** What a message does to a running turn, by how things stand as the guardian sends it. */
    private fun priority(): String = if (concierge && !voiceTalks()) "now" else "next"

    /** A pending send's POST. `refused`: the model picked before it was not set, so it fails here and offers Send again. */
    private suspend fun post(send: PendingSend, files: List<PickedFile>, priority: String, refused: Boolean) {
        val receipt = if (refused) {
            null
        } else {
            try {
                api.send(
                    sessionId,
                    send.text,
                    send.id,
                    priority = priority,
                    replyTo = send.replyTo?.messageId,
                    files = files.map { it.file },
                )
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                null
            }
        }
        val result = if (receipt == null) SendState.Failed else SendState.Sent
        if (result == SendState.Sent) drafts?.delivered(sessionId, send.id)
        else if (stopped) drafts?.release(send.id)
        if (stopped || pending.none { it.id == send.id }) {
            drafts?.discard(files)
            return
        }

        // A repeated send or an older Rome can omit content. In that case the next read supplies the links.
        val stored = receipt?.content?.takeIf { files.isNotEmpty() }?.let { content ->
            Upload.fromParts(Part.parse(content)).second.takeIf { it.size == files.size }
        }
        if (result == SendState.Sent) {
            val (previews, done) = files.partition {
                stored == null && it.localUri.startsWith("file:") && Upload(it.file.name, it.localUri).isImage
            }
            drafts?.discard(done)
            pendingFiles[send.id] = previews
        }
        pending = pending.map {
            if (it.id == send.id) it.copy(state = result, uploads = stored ?: it.uploads) else it
        }
        publish { it }
        if (result == SendState.Sent) refresh()
    }

    /**
     * Messages and model picks go in the order they were made, so a message runs on the model that
     * showed when it was sent: the server reads the chat's model once it has the whole message.
     * One it queues behind a running turn takes the chat's model as its own turn starts.
     */
    private sealed interface Outgoing {
        /** `refused`: the message fails at once and offers Send again. */
        class Send(val post: suspend (refused: Boolean) -> Unit) : Outgoing
        class Pick(val selection: String) : Outgoing
    }
    private val waiting = ArrayDeque<Outgoing>()
    private var sendsOut = 0
    private var pickOut = false

    private val _sending = MutableStateFlow(false)
    /**
     * A message or a pick is on its way, or waits for its turn. Only this store knows it, so the
     * workspace keeps a chat left meanwhile in its store until this ends.
     */
    val sending: StateFlow<Boolean> = _sending.asStateFlow()

    private fun advance() {
        startWaiting()
        _sending.value = pickOut || sendsOut > 0 || waiting.isNotEmpty()
    }

    /** Starts what can go: messages side by side, a pick on its own. */
    private fun startWaiting() {
        while (!pickOut) {
            when (val next = waiting.firstOrNull() ?: return) {
                is Outgoing.Send -> {
                    waiting.removeFirst()
                    sendsOut += 1
                    scope.launch {
                        next.post(false)
                        sendsOut -= 1
                        advance()
                    }
                }
                is Outgoing.Pick -> {
                    if (sendsOut > 0) return
                    waiting.removeFirst()
                    pickOut = true
                    scope.launch {
                        setModel(next.selection)
                        pickOut = false
                        advance()
                    }
                }
            }
        }
    }

    /** Goes up as a pick is made and as it ends, so a read of the chat that ran beside one is told apart. */
    private var modelChanges = 0
    private var readsAfterPick = false

    /** Sets the chat's model, or Auto. Of picks waiting with no message between them, only the newest is sent. */
    fun pickModel(selection: String) {
        if (blank) return
        modelChanges += 1
        _state.update { it.copy(pickingModel = selection) }
        if (waiting.lastOrNull() is Outgoing.Pick) waiting.removeLast()
        waiting += Outgoing.Pick(selection)
        advance()
    }

    private suspend fun setModel(selection: String) {
        try {
            val chat = api.setModel(sessionId, selection)
            _state.update { it.copy(chat = chat) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            // A newer pick right behind it makes up for it.
            if (waiting.firstOrNull() is Outgoing.Pick) return
            say(ChatNotice.ModelFailed)
            // The messages sent on it do not go to the model from before.
            while (true) {
                val send = waiting.firstOrNull() as? Outgoing.Send ?: break
                waiting.removeFirst()
                scope.launch { send.post(true) }
            }
            // The server may have the pick even so.
            readsAfterPick = true
        }
        if (waiting.any { it is Outgoing.Pick }) return
        modelChanges += 1
        _state.update { it.copy(pickingModel = null) }
        if (readsAfterPick) {
            readsAfterPick = false
            readChat()
        }
    }

    // A voice conversation in this chat shows the guardian's words as Rome hears them, faint at the
    // end of the chat, then as the message Rome sent them as, which the stored message replaces by
    // its id (iOS `TranscriptStore: VoiceConversationWords`).

    override fun voiceHeard(words: String) {
        val text = words.trim()
        if (stopped || pending.firstOrNull { it.id == HEARD }?.text.orEmpty() == text) return
        pending = pending.filter { it.id != HEARD } + listOfNotNull(
            PendingSend(HEARD, text, SendState.Heard, keepsDraft = false).takeIf { text.isNotEmpty() },
        )
        publish { it }
    }

    override fun voiceTurnSent(text: String, inputId: String) {
        if (stopped) return
        val held = messages.any { it.id == inputId } || pending.any { it.id == inputId }
        pending = pending.filter { it.id != HEARD } + listOfNotNull(
            PendingSend(inputId, text.trim(), SendState.Sent, keepsDraft = false).takeIf { !held && text.isNotBlank() },
        )
        voiceSent += inputId
        promptSuggestion = null
        publish { if (concierge) it.copy(running = true) else it }
        // Rome stores the turn just after it says so, and never announces it: read now, then again,
        // so the reply never draws above the words it answers.
        refresh()
        scope.launch {
            for (wait in VOICE_TURN_CHECKS) {
                delay(wait)
                if (stopped || pending.none { it.id == inputId }) return@launch
                refresh()
            }
        }
    }

    override fun voiceTurnsRefused() {
        pending = pending.filter { it.id !in voiceSent }
        voiceSent.clear()
        publish { it }
        refresh()
    }

    /**
     * Makes the blank page's chat for a voice conversation started on it, as a first send would,
     * and answers its id; null when it cannot be made, and the page says why.
     */
    suspend fun makeForVoice(): String? {
        if (making?.isActive != true) {
            publish { it.copy(startFailure = null) }
            makeChat()
        }
        composer.hold()
        try {
            making?.join()
        } finally {
            composer.release(made?.composer)
        }
        return made?.sessionId
    }

    /** The chat [makeChat] made. */
    private var made: ChatStore? = null

    /**
     * Makes the blank page's chat, once: every send waiting then goes to it in order. When it
     * cannot be made (a picked computer is offline, a project is gone, an app stopped), no
     * bubble stays, as on iOS: the messages go back into the composer with their files, the
     * page shows the server's reason, and its picks stay to be changed before the next send.
     * A page already left keeps them as its draft, for the next blank page.
     */
    private fun makeChat() {
        val make = make ?: return
        if (making?.isActive == true) return
        making = scope.launch {
            val chat = try {
                make(this@ChatStore)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                val sends = pending
                pending = emptyList()
                val reason = (e as? ApiException)?.let { FolderPicking.errorText(it.body) }.orEmpty()
                // A voice conversation started it: nothing to take back.
                if (sends.isEmpty()) {
                    if (!stopped) publish { it.copy(startFailure = reason) }
                    return@launch
                }
                val taken = DraftStore.combined(sends.map { Draft(it.text, pendingFiles.remove(it.id).orEmpty(), it.replyTo) })
                if (stopped) {
                    for (send in sends) drafts?.release(send.id)
                    drafts?.discard(taken.files)
                    return@launch
                }
                composer.takeBack(taken)
                drafts?.takeBack(sessionId, sends.map { it.id }, composer.draft)
                publish { it.copy(startFailure = reason) }
                return@launch
            }
            made = chat
            val sends = pending
            for (send in sends) chat.carry(send, pendingFiles[send.id].orEmpty())
        }
    }

    private fun mimeOf(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
        "jpg", "jpeg" -> "image/jpeg"
        "png" -> "image/png"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "heic" -> "image/heic"
        "pdf" -> "application/pdf"
        "txt", "md" -> "text/plain"
        else -> "application/octet-stream"
    }

    /**
     * Stops every running turn of the chat (iOS `stopTurn`). The socket usually says the turn
     * ended; when it does not, the active turns are read again a few times, so Stop never
     * leaves the chat looking busy. A failed stop says so and lets the guardian try again.
     */
    fun stopTurn() {
        if (blank || _state.value.stopping) return
        _state.update { it.copy(stopping = true) }
        scope.launch {
            try {
                api.activeTurns(sessionId).forEach { api.interrupt(it.turnId) }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                _state.update { it.copy(stopping = false) }
                say(ChatNotice.StopFailed)
                return@launch
            }
            for (wait in STOP_CHECKS) {
                delay(wait)
                if (!_state.value.stopping) return@launch
                val running = runCatching { api.activeTurns(sessionId).any { it.quiet != true } }.getOrNull() ?: continue
                if (!running) {
                    _state.update { it.copy(running = false, stopping = false) }
                    refresh()
                    return@launch
                }
            }
            // Still running: let the guardian try again.
            _state.update { it.copy(stopping = false) }
        }
    }

    /** Reads the chat's model. A failed read keeps what shows. While a pick is on its way, it goes after. */
    fun readChat() {
        if (blank) return
        if (_state.value.pickingModel != null) {
            readsAfterPick = true
            return
        }
        val changes = modelChanges
        scope.launch {
            val chat = runCatching { api.chatSession(sessionId) }.getOrNull() ?: return@launch
            holdChat(chat, changes)
        }
    }

    /** Takes a read of the chat, unless a model was picked since it began (`changes`): it may hold the one from before. */
    private fun holdChat(chat: ChatSession, changes: Int) {
        if (changes == modelChanges && _state.value.pickingModel == null) _state.update { it.copy(chat = chat) }
        else if (_state.value.pickingModel != null) readsAfterPick = true
    }

    /**
     * Runs a failure card's button on the server (iOS `TranscriptStore.send`), then reads the
     * chat: the card settles once its turn runs again, and waits at most [failurePendingLimit]
     * for that before its buttons come back. An option that no longer worked wrote a fresh card in
     * its place, which the read shows, with no error.
     */
    fun pressFailure(action: FailureAction, messageId: String) {
        if (blank || messageId in _state.value.failurePending) return
        _state.update { it.copy(failurePending = it.failurePending + messageId, failureErrors = it.failureErrors - messageId) }
        scope.launch {
            val refreshed = try {
                val change = action.switchBody
                if (change != null) api.switchProviderFailure(messageId, change) else api.continueProviderFailure(messageId).let { false }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                _state.update { it.copy(failurePending = it.failurePending - messageId, failureErrors = it.failureErrors + (messageId to action)) }
                return@launch
            }
            // A switch pins this chat, or lets it follow a new default: the chat is read again too.
            refresh()
            readChat()
            if (refreshed) {
                _state.update { it.copy(failurePending = it.failurePending - messageId) }
                return@launch
            }
            delay(failurePendingLimit)
            _state.update { it.copy(failurePending = it.failurePending - messageId) }
        }
    }

    /** How long a pressed card waits for the server to settle it before its buttons come back. */
    var failurePendingLimit = 60_000L

    private var noticeJob: Job? = null

    /** Shows `notice` over the chat for a few seconds. */
    private fun say(notice: ChatNotice) {
        _state.update { it.copy(notice = notice) }
        noticeJob?.cancel()
        noticeJob = scope.launch {
            delay(NOTICE_MILLIS)
            _state.update { it.copy(notice = null) }
        }
    }

    /**
     * Fires a card's event. Every press goes to core, as on the web and iOS: core checks
     * the card declares the event, calls the app for a card the agent does not wait on, and
     * answers the agent for one it does.
     */
    suspend fun cardEvent(widgetId: String, name: String, context: JsonObject?): CardReply = try {
        CardReply.of(api.widgetEvent(widgetId, name, context)).also { refresh() }
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        val body = (e as? ApiException)?.body
        // Answered already, by another device: the card is done all the same.
        if (body?.contains("already answered") == true) {
            refresh()
            CardReply(ok = true, answered = true)
        } else {
            CardReply.refused(body)
        }
    }

    private val approvals = mutableMapOf<String, Approval>()
    private val reconnects = MutableStateFlow(0)

    internal fun approval(id: String): Approval = approvals.getOrPut(id) {
        Approval(scope, reconnects, { api.approval(id) }, { api.resolveApproval(id, it) }) {
            if (!stopped) refresh()
        }
    }

    internal fun grantVault(request: VaultGrant, pin: String) {
        if (!VaultGrant.accepts(pin)) return
        approval(request.approvalId).grant { api.grantVault(request, pin) }
    }

    private val _routineCards = MutableStateFlow(RoutineCards())
    /** The routines the chat's routine cards read, and their presses. */
    val routineCards: StateFlow<RoutineCards> = _routineCards.asStateFlow()
    private var routinesRead: Pair<Long, Job>? = null

    /**
     * Reads the routines for the routine cards on screen (TranscriptStore.loadRoutines on iOS).
     * Cards that appear together share one read, and a card seen again a few seconds later reads
     * them again, so a routine turned on in the dashboard shows as on. A failed read keeps what
     * was read before; with nothing, the state line stays out.
     */
    suspend fun loadRoutines() {
        val now = System.currentTimeMillis()
        val held = routinesRead
        val job = if (held != null && now - held.first < ROUTINES_FRESH_MILLIS) {
            held.second
        } else {
            scope.launch {
                runCatching { api.routines() }.onSuccess { list -> _routineCards.update { it.copy(routines = list) } }
            }.also { routinesRead = now to it }
        }
        job.join()
    }

    /**
     * A routine card's Turn it on: makes the routine as the dashboard's card does, in this chat.
     * The card shows it on at once.
     */
    suspend fun turnOn(part: RoutineDraftPart) {
        val body = RoutineCard.createBody(part, sessionId) ?: return
        val id = part.toolUseId
        if (id in _routineCards.value.turningOn) return
        _routineCards.update { it.copy(turningOn = it.turningOn + id, failures = it.failures - id) }
        try {
            val made = api.createRoutine(body)
            val ref = RoutineRef(made.id, made.name ?: part.name, made.key ?: part.routineKey, made.enabled ?: true)
            _routineCards.update { cards -> cards.copy(routines = cards.routines.orEmpty().filter { it.id != made.id } + ref) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (e is ApiException && e.status == 409 && part.routineKey != null) {
                // Made already, by another press or device, and left as it is, perhaps paused:
                // its own state is read rather than taken as on.
                routinesRead = null
                loadRoutines()
                // Not read back: say so rather than offer a press that answers 409 again.
                if (_routineCards.value.status(part)?.routineId == null) {
                    _routineCards.update { it.copy(failures = it.failures + (id to TurnOnFailure.AlreadyOn)) }
                }
            } else {
                _routineCards.update { it.copy(failures = it.failures + (id to TurnOnFailure.of(e))) }
            }
        } finally {
            _routineCards.update { it.copy(turningOn = it.turningOn - id) }
        }
    }

    /** A card's `bind`: a GET in the app's own API, as JSON. */
    suspend fun appRead(appId: String, path: String): JsonElement? =
        runCatching { RomeJson.parseToJsonElement(api.appCall(appId, path)) }.getOrNull()

    private fun markRead() {
        // Out of view (another page on top, a cover, the background), a read that lands marks nothing the guardian did not see.
        if (blank || !shown) return
        // A Concierge chat is read only while it is open and its newest page came in: a page landing
        // after it closed, or a cover lifting before the page, marks nothing.
        if (concierge && (openRead == null || !openFetched)) return
        // A read before the open's read mark is known would erase it.
        val waiting = openRead
        scope.launch {
            if (waiting != null) {
                waiting.join()
                // The chat closed, or opened again, while it waited: a read now would clear messages never seen.
                if (openRead !== waiting) return@launch
            }
            if (!shown) return@launch
            runCatching { api.markRead(sessionId) }.onSuccess { onRead(sessionId) }
        }
    }

    private fun handle(event: LiveEvent) {
        when (event) {
            is LiveEvent.MessageInsert -> if (event.message.sessionId == sessionId) {
                val held = messages.firstOrNull { it.id == event.message.id }
                val message = if (held == null) event.message else event.message.keepingMetadata(held)
                // The reply chain may hold a message outside the chat's loaded pages.
                val threadChanged = thread?.receive(message, rewritten = event.rewritten) == true
                if (event.rewritten && held == null) {
                    if (threadChanged) publish { it }
                    return
                }
                messages = Transcript.mergeLive(messages, message)
                val arrived = held == null && !message.isUser && !message.isTrace
                publish { if (arrived) it.copy(arrivals = it.arrivals + 1) else it }
                if (!event.rewritten && !message.isUser) markRead()
            }
            is LiveEvent.Running -> if (event.sessionId == sessionId) {
                _state.update { it.copy(running = event.running, stopping = event.running && it.stopping) }
                // A turn started: its message may come from another device, which the server
                // never announces. A turn ended: its reply and trace are final now. A task chat's
                // new depth comes with the turn it is for: its model and effort are read too.
                refresh()
                if (!concierge) readChat()
            }
            is LiveEvent.Reaction -> if (event.sessionId == sessionId) {
                messages = messages.map { if (it.id == event.messageId) it.copy(reaction = event.reaction) else it }
                thread?.let { focus -> focus.messages.firstOrNull { it.id == event.messageId }?.let { focus.receive(it.copy(reaction = event.reaction)) } }
                publish { it }
            }
            is LiveEvent.Status -> if (event.sessionId == sessionId) {
                messages = messages.map { if (it.id == event.messageId) it.copy(status = event.status) else it }
                thread?.let { focus -> focus.messages.firstOrNull { it.id == event.messageId }?.let { focus.receive(it.copy(status = event.status)) } }
                publish { it }
            }
            is LiveEvent.PromptSuggestion -> if (event.sessionId == sessionId) {
                promptSuggestion = event.text
                publish { it }
            }
            // The server fills each task card's question or approval when it hands a page out.
            is LiveEvent.CardSettled -> if (event.sessionId == sessionId) refresh()
            // A reconnect may follow a change of the default made elsewhere: the chat's model is read again too.
            LiveEvent.Reconnected -> {
                // The server sends the one that still holds after this.
                promptSuggestion = null
                caughtUp = false
                publish { it }
                reconnects.value++
                refresh()
                readChat()
            }
            else -> Unit
        }
    }

    // Report: a reply's Report, from its long-press menu (`TranscriptStore.reporting` on iOS).

    private val _reporting = MutableStateFlow<ReportTarget?>(null)

    /** The reply the Report sheet is open on. */
    val reporting: StateFlow<ReportTarget?> = _reporting.asStateFlow()

    /** A reply's Report: the sheet opens on it. */
    fun beginReport(messageId: String, text: String) {
        _reporting.value = ReportTarget(sessionId, messageId, text)
    }

    /** The Report sheet closed. */
    fun endReport() {
        _reporting.value = null
    }

    /**
     * Sends the report as feedback, with the reply's ids and words, so it reaches the same triage
     * as Settings' Send feedback. Throws when it did not go.
     */
    suspend fun sendReport(target: ReportTarget, note: String) {
        api.sendFeedback(target.body(note), BuildConfig.VERSION_NAME, target.context)
    }

    // Rebuild rows when their inputs change. For flags and notices, update _state directly.
    private fun publish(change: (ChatState) -> ChatState) {
        val stored = messages.map { it.id }.toSet()
        for (send in pending) {
            if (send.id in stored && send.state != SendState.Sending) drafts?.discard(pendingFiles[send.id].orEmpty())
        }
        pending = pending.filter { it.id !in stored }
        pendingFiles.keys.retainAll(pending.map { it.id }.toSet())
        val rows = Transcript.rows(messages.filter { it.id !in resent }, pending, concierge, unreadFrom = unread?.firstId)
        val suggestion = promptSuggestion?.takeIf { caughtUp && !Transcript.waitsOnGuardian(messages) }
        _state.update { now ->
            change(now).copy(rows = rows, unread = unread, thread = threadView(rows), suggestion = suggestion)
        }
        // Only a shown chat is kept (never a live message alone over the kept copy), and never by a
        // store that left the screen, whose late read would write over the one that replaced it.
        if (cache != null && !blank && !stopped && _state.value.loaded && messages !== kept) {
            kept = messages
            cache.save(sessionId, messages)
        }
    }

    /**
     * The chain's rows: its messages, then the guardian's sends to it the server has not stored
     * yet. A reply the chat shows keeps the quote it shows there, so it moves over unchanged, as on iOS.
     */
    private fun threadView(chat: List<Row>): ThreadView? {
        val focus = thread ?: return null
        val held = focus.messages.map { it.id }.toSet()
        val sends = pending.filter { it.replyTo?.messageId in held }
        val shown = chat.filterIsInstance<Row.AgentText>().associateBy { it.key }
        return ThreadView(
            anchor = focus.anchor,
            row = focus.row,
            rows = Transcript.rows(focus.messages.filter { it.id !in resent }, sends, concierge).map { row ->
                if (row is Row.AgentText) shown[row.key]?.let { row.copy(quote = it.quote) } ?: row else row
            },
            read = focus.read,
            hasOlder = focus.hasOlder,
            hasNewer = focus.hasNewer,
        )
    }
}

/** After a stop, the waits before each read of whether the turn still runs (iOS: 0.5, 1, 2, 4 s). */
private val STOP_CHECKS = listOf(500L, 1_000L, 2_000L, 4_000L)

/** The pending row that holds a voice conversation's words while Rome hears them. */
private const val HEARD = "voice-heard"

/** After a spoken turn, the waits before the chat is read again until it holds the turn (iOS: 1.5, then 3 s). */
private val VOICE_TURN_CHECKS = listOf(1_500L, 3_000L)

/** How long a notice stays over the chat. */
private const val NOTICE_MILLIS = 4_000L
