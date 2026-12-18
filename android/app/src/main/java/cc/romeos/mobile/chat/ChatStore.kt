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
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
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
    /** The running turn is writing its reply. */
    val writing: Boolean = false,
    /** Stop was pressed and the turn has not ended yet: Stop waits. */
    val stopping: Boolean = false,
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
    /** What a failed start gave back to the blank page's composer, until the composer took it (`tookBack`). */
    val takenBack: Draft? = null,
    /** The chat as the server shows it, for whether it follows the default. Null until read. */
    val chat: ChatSession? = null,
    /** "Back to default" is on its way. */
    val followingDefault: Boolean = false,
    /** Failure cards whose button the server is acting on, by message id: they show "Continuing…". */
    val failurePending: Set<String> = emptySet(),
    /** The button that failed on each card, by message id, until the next press. */
    val failureErrors: Map<String, FailureAction> = emptyMap(),
)

/** What the notice over a chat says. */
enum class ChatNotice { StopFailed, FollowDefaultFailed }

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
) {
    /** A new topic chat's blank page: no chat on the server yet. */
    val blank: Boolean get() = make != null

    private val _state = MutableStateFlow(ChatState())
    val state: StateFlow<ChatState> = _state.asStateFlow()

    private var messages: List<ChatMessage> = emptyList()
    private var pending: List<PendingSend> = emptyList()
    /** The files of each pending send, by its id, so a failed send goes again whole. */
    private val pendingFiles = mutableMapOf<String, List<PickedFile>>()
    /** Stored messages the guardian sent again: their copy takes their place, so they draw nothing. */
    private val resent = mutableSetOf<String>()
    private var cursor: String? = null
    private var subscription: Any? = null
    /** Only one read of the newest page is in flight; a request during it runs once after it. */
    private var refreshing: Job? = null
    private var refreshAgain = false
    private var stopped = false
    /** The reply chain in focus. A read for a chain closed since is dropped. */
    private var thread: ThreadFocus? = null
    /** The blank page's chat being made; the sends meanwhile go to it too. */
    private var making: Job? = null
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
        if (blank || empty) publish { it.copy(loaded = true, readOnce = true) }
        if (blank) return
        showCached()
        subscription = live.subscribe(LiveTopic.chat(sessionId), ::handle)
        refresh()
        watching = scope.launch { visibility.distinctUntilChanged().collect { if (it) cameIntoView() else leftView() } }
    }

    /**
     * The chat came into view: a new open (iOS `chatShown`), which the read of the newest page
     * completes: the one under way, else a new one. A chat whose read failed tries again where it
     * shows, its bar's spinner running.
     */
    private fun cameIntoView() {
        shown = true
        beginOpen()
        // A Concierge chat's open reads the chat with its read mark; a task chat reads it here.
        if (!concierge && !blank) readChat()
        when {
            _state.value.loadError == LoadError.Failed && !_state.value.retrying -> retryLoad()
            // A read under way (the first, or Retry's) answers for the open; failing now, it waits for a retry.
            refreshing?.isActive == true -> Unit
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
        // Their bubbles leave the screen: the chat's draft takes them back.
        for (send in pending) if (send.failed) drafts?.release(send.id)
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
            // The one read of the chat at an open: its read mark, and whether it follows the default.
            val chat = withTimeoutOrNull(readMarkWait) { runCatching { api.chatSession(sessionId) }.getOrNull() }
            if (chat != null) publish { it.copy(chat = chat) }
            // Too slow, or failed: whether the chat follows the default is read once more, so its hint still comes.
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
        publish { it.copy(retrying = true) }
        scope.launch {
            val started = System.currentTimeMillis()
            refresh()
            refreshing?.join()
            val left = retryHold - (System.currentTimeMillis() - started)
            if (left > 0) delay(left)
            publish { it.copy(retrying = false, retryFailures = it.retryFailures + if (it.loadError == LoadError.Failed) 1 else 0) }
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
            publish { it.copy(loadError = cause) }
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
        // One lookup for the pill's jump: a screen back from under another awaits the one still going.
        val lookup = revealing?.takeIf { it.isActive } ?: scope.async { revealUnreadNow() }.also { revealing = it }
        return lookup.await()
    }

    private var revealing: Deferred<Boolean?>? = null

    private suspend fun revealUnreadNow(): Boolean? {
        if (unread == null) return null
        var stalled = 0
        // A stopped store (another chat opened) reads no further: the reveal outlives only the screen leaving.
        while (!stopped && unread != null && unread?.firstId == null && cursor != null && stalled < 2) {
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
                            writing = running && it.writing,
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
    suspend fun reveal(messageId: String): Boolean = owned { revealNow(messageId) }

    private suspend fun revealNow(messageId: String): Boolean {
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
        go(PendingSend(UUID.randomUUID().toString(), trimmed, uploads = files.map { Upload(it.file.name, it.localUri) }, replyTo = reply), files, fromComposer = true)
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
        // The chain still fills in for when the chat comes back from under a screen over it.
        return owned { readThread(focus) }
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
            if (!failed.failed) return
            val again = failed.copy(failed = false)
            pending = pending.map { if (it.id == again.id) again else it }
            deliver(again, pendingFiles[again.id].orEmpty())
            return
        }
        val messageId = rowKey.substringBefore(':')
        val message = messages.firstOrNull { it.id == messageId && it.isUser } ?: return
        val parts = Part.parse(message.content)
        val (text, uploads) = Upload.split(parts.filterIsInstance<Part.Text>().joinToString("\n\n") { it.text })
        val quote = parts.firstNotNullOfOrNull { (it as? Part.ReplyTo)?.quote }
        scope.launch {
            val files = uploads.map { upload ->
                val bytes = runCatching { api.download(upload.link) }.getOrNull() ?: return@launch
                PickedFile(OutgoingFile(upload.name, mimeOf(upload.name), bytes), upload.link)
            }
            resent += messageId
            // The stored message stays in the chat whatever happens to the copy: no draft.
            go(PendingSend(UUID.randomUUID().toString(), text.trim(), uploads = uploads, replyTo = quote, keepsDraft = false), files)
        }
    }

    /** Takes a send the blank page made this chat for, and sends it as its own. */
    internal fun carry(send: PendingSend, files: List<PickedFile>) = go(send.copy(failed = false), files)

    /** Sends a new message. `fromComposer`: it left the composer just now, whose draft goes at once. */
    private fun go(send: PendingSend, files: List<PickedFile>, fromComposer: Boolean = false) {
        pending = pending + send
        pendingFiles[send.id] = files
        deliver(send, files, fromComposer)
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
        publish { it.copy(running = true) }
        scope.launch {
            try {
                api.send(
                    sessionId,
                    send.text,
                    send.id,
                    priority = if (concierge) "now" else "next",
                    replyTo = send.replyTo?.messageId,
                    files = files.map { it.file },
                )
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                pending = pending.map { if (it.id == send.id) it.copy(failed = true) else it }
                if (stopped) drafts?.release(send.id)
                publish { it }
                return@launch
            }
            drafts?.delivered(sessionId, send.id)
            refresh()
        }
    }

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
                val taken = DraftStore.combined(sends.map { Draft(it.text, pendingFiles.remove(it.id).orEmpty(), it.replyTo) })
                if (stopped) {
                    for (send in sends) drafts?.release(send.id)
                    return@launch
                }
                drafts?.takeBack(sessionId, sends.map { it.id }, taken)
                val reason = (e as? ApiException)?.let { FolderPicking.errorText(it.body) }.orEmpty()
                publish { it.copy(startFailure = reason, takenBack = taken) }
                return@launch
            }
            val sends = pending
            for (send in sends) chat.carry(send, pendingFiles[send.id].orEmpty())
            // The chat keeps each one as its draft now; the blank page's copy goes.
            for (send in sends) drafts?.handedOver(sessionId, send.id)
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

    /** The composer took back what a failed start gave it. */
    fun tookBack() {
        publish { it.copy(takenBack = null) }
    }

    /**
     * Stops every running turn of the chat (iOS `stopTurn`). The socket usually says the turn
     * ended; when it does not, the active turns are read again a few times, so Stop never
     * leaves the chat looking busy. A failed stop says so and lets the guardian try again.
     */
    fun stopTurn() {
        if (blank || _state.value.stopping) return
        publish { it.copy(stopping = true) }
        scope.launch {
            try {
                api.activeTurns(sessionId).forEach { api.interrupt(it.turnId) }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                publish { it.copy(stopping = false) }
                say(ChatNotice.StopFailed)
                return@launch
            }
            for (wait in STOP_CHECKS) {
                delay(wait)
                if (!_state.value.stopping) return@launch
                val running = runCatching { api.activeTurns(sessionId).any { it.quiet != true } }.getOrNull() ?: continue
                if (!running) {
                    publish { it.copy(running = false, writing = false, stopping = false) }
                    refresh()
                    return@launch
                }
            }
            // Still running: let the guardian try again.
            publish { it.copy(stopping = false) }
        }
    }

    /** Reads whether the chat follows the default. A failed read keeps what shows. */
    fun readChat() {
        if (blank) return
        scope.launch {
            val chat = runCatching { api.chatSession(sessionId) }.getOrNull() ?: return@launch
            publish { it.copy(chat = chat) }
        }
    }

    /** "Back to default": the chat follows the default from its next turn. A failure says so over the chat, and the hint stays. */
    fun followDefault() {
        if (blank || _state.value.followingDefault) return
        publish { it.copy(followingDefault = true) }
        scope.launch {
            try {
                val chat = api.followDefault(sessionId)
                publish { it.copy(chat = chat, followingDefault = false) }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                publish { it.copy(followingDefault = false) }
                say(ChatNotice.FollowDefaultFailed)
            }
        }
    }

    /**
     * Runs a failure card's button on the server (iOS `TranscriptStore.send`), then reads the
     * chat: the card settles once its turn runs again, and waits at most [failurePendingLimit]
     * for that before its buttons come back. An option that no longer worked wrote a fresh card in
     * its place, which the read shows, with no error.
     */
    fun pressFailure(action: FailureAction, messageId: String) {
        if (blank || messageId in _state.value.failurePending) return
        publish { it.copy(failurePending = it.failurePending + messageId, failureErrors = it.failureErrors - messageId) }
        scope.launch {
            val refreshed = try {
                val change = action.switchBody
                if (change != null) api.switchProviderFailure(messageId, change) else api.continueProviderFailure(messageId).let { false }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                publish { it.copy(failurePending = it.failurePending - messageId, failureErrors = it.failureErrors + (messageId to action)) }
                return@launch
            }
            // A switch pins this chat, or lets it follow a new default: the chat is read again too.
            refresh()
            readChat()
            if (refreshed) {
                publish { it.copy(failurePending = it.failurePending - messageId) }
                return@launch
            }
            delay(failurePendingLimit)
            publish { it.copy(failurePending = it.failurePending - messageId) }
        }
    }

    /** How long a pressed card waits for the server to settle it before its buttons come back. */
    var failurePendingLimit = 60_000L

    private var noticeJob: Job? = null

    /** Shows `notice` over the chat for a few seconds. */
    private fun say(notice: ChatNotice) {
        publish { it.copy(notice = notice) }
        noticeJob?.cancel()
        noticeJob = scope.launch {
            delay(NOTICE_MILLIS)
            publish { it.copy(notice = null) }
        }
    }

    /**
     * Fires a card's event. Every press goes to core, as on the web and iOS: core checks
     * the card declares the event, calls the app for a card the agent does not wait on, and
     * answers the agent for one it does.
     */
    /** One press's round trip, as [pressCard] makes it; tests call it directly. */
    internal suspend fun cardEvent(widgetId: String, name: String, context: JsonObject?): CardReply = cardEventNow(widgetId, name, context)

    private val _cardPresses = MutableStateFlow<Map<String, CardReply?>>(emptyMap())
    /**
     * Each card's press, by the message that holds the card: under way (null), or core's reply the
     * card has not taken yet. Kept here, not by the card, so a screen over the chat (Settings) that
     * takes the card out of composition neither frees its buttons nor drops a link core returned.
     */
    val cardPresses: StateFlow<Map<String, CardReply?>> = _cardPresses.asStateFlow()

    /** Presses a card's button; one press at a time per card. */
    fun pressCard(widgetId: String, name: String, context: JsonObject?) {
        if (widgetId in _cardPresses.value) return
        _cardPresses.update { it + (widgetId to null) }
        scope.launch {
            val reply = cardEventNow(widgetId, name, context)
            _cardPresses.update { it + (widgetId to reply) }
        }
    }

    /**
     * Takes a press's reply for the card to act on, once: a card drawn twice (in the chat and in a
     * reply chain over it) gets it in one copy only, so a link opens once. The card can be pressed again.
     */
    fun takeCardReply(widgetId: String): CardReply? {
        var taken: CardReply? = null
        _cardPresses.update { presses ->
            taken = presses[widgetId]
            if (taken != null) presses - widgetId else presses
        }
        return taken
    }

    private suspend fun cardEventNow(widgetId: String, name: String, context: JsonObject?): CardReply = try {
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
    suspend fun turnOn(part: RoutineDraftPart) = owned { turnOnNow(part) }

    private suspend fun turnOnNow(part: RoutineDraftPart) {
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
            runCatching { api.markRead(sessionId) }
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
            is LiveEvent.Writing -> if (event.sessionId == sessionId) publish { it.copy(writing = event.writing) }
            is LiveEvent.Running -> if (event.sessionId == sessionId) {
                publish { it.copy(running = event.running, writing = event.running && it.writing, stopping = event.running && it.stopping) }
                // A turn started: its message may come from another device, which the server
                // never announces. A turn ended: its reply and trace are final now.
                refresh()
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
            // The server fills each task card's question or approval when it hands a page out.
            is LiveEvent.CardSettled -> if (event.sessionId == sessionId) refresh()
            // A reconnect may follow a change of the default made elsewhere: whether the chat is pinned is read again too.
            LiveEvent.Reconnected -> {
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

    /**
     * Runs `work` in the store's scope and waits for it. The chat's screen leaves composition
     * while a screen over it (Settings, a task chat) shows, which cancels what it launched: that
     * cancels only the wait, and the work the guardian started still lands in the store.
     */
    private suspend fun <T> owned(work: suspend () -> T): T = scope.async { work() }.await()

    private fun publish(change: (ChatState) -> ChatState) {
        val stored = messages.map { it.id }.toSet()
        pending = pending.filter { it.id !in stored }
        pendingFiles.keys.retainAll(pending.map { it.id }.toSet())
        val rows = Transcript.rows(messages.filter { it.id !in resent }, pending, concierge, unreadFrom = unread?.firstId)
        _state.update { now ->
            val next = change(now)
            // A pinned chat always says so, in its last row, an empty one too.
            val hint = PinnedHint.of(next.chat)?.let { listOf(Row.PinnedHint(it)) }.orEmpty()
            next.copy(rows = rows + hint, unread = unread, thread = threadView(rows))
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

/** How long a notice stays over the chat. */
private const val NOTICE_MILLIS = 4_000L
