package cc.romeos.mobile.chat

import cc.romeos.mobile.agent.AgentLists
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.OutputsStore
import cc.romeos.mobile.agent.TaskLinkStore
import cc.romeos.mobile.agent.TaskListStore
import cc.romeos.mobile.apps.AppActionsStore
import cc.romeos.mobile.apps.AppLinks
import cc.romeos.mobile.apps.AppPage
import cc.romeos.mobile.net.AccountIdentity
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ChatSettingsUpdate
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.ConciergeChatWork
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.ModelOptions
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.settings.AiModelStore
import cc.romeos.mobile.settings.ChatGptLogin
import cc.romeos.mobile.settings.ClaudeLogin
import cc.romeos.mobile.settings.ServiceConnections
import cc.romeos.mobile.settings.SettingsPage
import cc.romeos.mobile.voice.ConversationController
import cc.romeos.mobile.voice.ConversationPhone
import cc.romeos.mobile.voice.ConversationVoice
import cc.romeos.mobile.voice.SamplePlayer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonObject

/** One open Rome: its Concierge chats, the chat on screen, and the live socket they share. */
class Workspace(
    name: String,
    val api: InstanceApi,
    private val scope: CoroutineScope,
    /** Something covers the chats from the start (the Rome's update check): none is seen until [cover] lifts it. */
    covered: Boolean = false,
    /** Each chat's draft, kept on this phone. */
    val drafts: DraftStore? = null,
    /** The newest messages of the main Chat and each topic chat, kept on this phone. */
    private val transcripts: TranscriptCache? = null,
    /** The app is in front: the app's own state, which the workspace follows from the moment it is made. */
    private val front: StateFlow<Boolean> = MutableStateFlow(true),
    /** The parts of the phone a voice conversation uses; null offers none. */
    phone: ConversationPhone? = null,
    /** Plays the voices' samples in Settings. */
    samples: SamplePlayer? = null,
) {
    val live = LiveEvents(api, scope)

    private var pendingUpgrade = false
    /** The front state the workspace last acted on (the socket, the drafts); [watchFront] follows the app's. */
    private var inFront = front.value.also { if (!it) live.pause() }
    private val watchFront = scope.launch {
        front.collect { on ->
            if (on == inFront) return@collect
            inFront = on
            foreground(on)
        }
    }

    private val _name = MutableStateFlow(name)
    /** The Rome's name: the one kept, until the open has Rome Cloud's. */
    val name: StateFlow<String> = _name.asStateFlow()

    /** Rome Cloud lists the Rome under this name now. */
    fun renamed(name: String) {
        _name.value = name
    }

    /**
     * Goes up with each change to the chat list made here (a topic made, archived, restored, deleted,
     * pinned, moved or read): a read of the list that left before it is old, and is read again instead.
     */
    private var listChanged = 0
    private var listRead: Deferred<Result<Unit>>? = null

    private var voiceRead: Job? = null
    private var retryVoiceRead = false
    private val _voiceInput = MutableStateFlow(false)
    /** Whether this Rome takes dictation: the composer shows its microphone. */
    val voiceInput: StateFlow<Boolean> = _voiceInput.asStateFlow()

    private val _voiceProblem = MutableStateFlow<String?>(null)
    /** Why Rome Cloud cannot serve voice input right now, for Settings; null while it can. */
    val voiceProblem: StateFlow<String?> = _voiceProblem.asStateFlow()

    private val _voiceConversation = MutableStateFlow(false)
    /** Whether this Rome offers a voice conversation: a chat's header shows its phone. */
    val voiceConversation: StateFlow<Boolean> = _voiceConversation.asStateFlow()

    /** The Rome's one voice conversation, which goes on whatever is on screen. */
    val calls: ConversationController? = phone?.let { ConversationController(api, scope, it, front, ::shownChat) }

    /** The voice a conversation speaks in, for Settings' row and its Voice page. */
    val conversationVoice: ConversationVoice? = samples?.let { ConversationVoice(scope, api::voiceSpeaking, api::saveVoiceSpeaking, api::voiceSample, it) }

    private val _chats = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The main Chat first, then the topic chats in the order Rome lists them, pinned first. */
    val chats: StateFlow<List<ConciergeChat>> = _chats.asStateFlow()

    private val _archived = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The archived topic chats, the latest archived first: the drawer's Archived group. */
    val archived: StateFlow<List<ConciergeChat>> = _archived.asStateFlow()

    private val _current = MutableStateFlow<ChatStore?>(null)
    /** The Concierge chat on screen. */
    val current: StateFlow<ChatStore?> = _current.asStateFlow()

    private val _pages = MutableStateFlow<List<Screen>>(emptyList())
    /**
     * The pages over the chat on screen and its Agent or Search page, bottom to top, each over the
     * one it was opened from: the Apps page, task chats, apps and dashboard pages full screen, an
     * app's main chat and its Agent page. A page opens on top ([push]) and only back takes it off: opening never cuts
     * the stack, so back always walks through every page opened. A chat is one store wherever it
     * shows, on the stack more than once too, the chat on screen included.
     */
    val pages: StateFlow<List<Screen>> = _pages.asStateFlow()

    /**
     * The chats left with a message or a model pick still on its way, each with the wait for its end.
     * The chat opened again meanwhile goes on in the same store, so what is sent next keeps its place
     * in line and the model picked still shows (iOS keeps such a store too).
     */
    private val leaving = mutableMapOf<ChatStore, Job>()

    /** The chats on screen or under it. */
    private fun openStores(): List<ChatStore> = (listOfNotNull(_current.value) + _pages.value.mapNotNull { it.chat }).distinct()

    private val _task = MutableStateFlow<ChatStore?>(null)
    /** The topmost task chat on [pages]; null when none is open. */
    val task: StateFlow<ChatStore?> = _task.asStateFlow()

    /** Counts the changes of what is on screen: a lookup that started before one no longer opens anything. */
    private var moves = 0

    private val _sessions = MutableStateFlow<Map<String, ChatSession>>(emptyMap())
    /** Every chat by id, which a task card reads its state (Working, Needs you) and name from. */
    val sessions: StateFlow<Map<String, ChatSession>> = _sessions.asStateFlow()

    private var sessionsRead: Job? = null

    private val _agentName = MutableStateFlow<String?>(null)
    /** The Concierge's name, as the guardian named it; null shows "Rome". */
    val agentName: StateFlow<String?> = _agentName.asStateFlow()

    private val _account = MutableStateFlow<AccountIdentity?>(null)
    /** Who is signed in, for the blank page's greeting; null until read. */
    val account: StateFlow<AccountIdentity?> = _account.asStateFlow()

    private val _newFolders = MutableStateFlow<List<WorkingFolder>>(emptyList())
    /**
     * The working folders a new topic chat's blank page picked, kept on this phone until its
     * first message starts the chat with them, as the web keeps its new topic draft.
     */
    val newFolders: StateFlow<List<WorkingFolder>> = _newFolders.asStateFlow()

    private val _newApp = MutableStateFlow<InstalledApp?>(null)
    /**
     * The app a new topic chat's blank page picked (Choose app), which its first message starts
     * it as an app chat with; null for a plain topic chat. Kept while the Rome is open.
     */
    val newApp: StateFlow<InstalledApp?> = _newApp.asStateFlow()

    fun pickNewFolders(folders: List<WorkingFolder>) {
        _newFolders.value = folders
        drafts?.keepNewTopicFolders(folders)
    }

    fun pickNewApp(app: InstalledApp?) {
        _newApp.value = app
    }

    private val _activity = MutableStateFlow<Map<String, JsonObject>>(emptyMap())
    /** What the Concierge does in each chat now, by chat id; a chat at rest has none. */
    val activity: StateFlow<Map<String, JsonObject>> = _activity.asStateFlow()
    private val activityAt = mutableMapOf<String, Double>()

    /** The guardian's devices, which `@` in a Concierge chat's composer offers. */
    val devices = ChatDevices(api)

    private val _modelOptions = MutableStateFlow<ModelOptions?>(null)
    /** The models a chat can be set to; null until read, and on a Rome from before the list. */
    val modelOptions: StateFlow<ModelOptions?> = _modelOptions.asStateFlow()

    /** Reads the models again, since a login changes which ones run. A failed read keeps what is shown. */
    fun readModels() {
        scope.launch { runCatching { api.modelOptions() }.onSuccess { _modelOptions.value = it } }
    }

    private val _agentPage = MutableStateFlow<AgentTab?>(null)
    /** The Agent page of the Concierge chat on screen, on this tab; null while closed. */
    val agentPage: StateFlow<AgentTab?> = _agentPage.asStateFlow()

    private val _search = MutableStateFlow<MessageSearch?>(null)

    private val _apps = MutableStateFlow<List<InstalledApp>?>(null)
    /** Every app of the Rome as last read, the ones that ship with it too; null before the first read. */
    val apps: StateFlow<List<InstalledApp>?> = _apps.asStateFlow()

    /** The app menu's upgrades, pins and writes, as the Apps page and an app's own menu offer them. */
    val appActions = AppActionsStore(api, scope, reloadApps = ::readApps)

    private val _appChatOpening = MutableStateFlow<String?>(null)
    /** The app whose main chat is being made, for its chat button to turn while it waits. */
    val appChatOpening: StateFlow<String?> = _appChatOpening.asStateFlow()

    /** The drawer's Search page, over the chat on screen; null while closed. Each opening starts with an empty field, as on iOS. */
    val search: StateFlow<MessageSearch?> = _search.asStateFlow()

    private val _agentTab = MutableStateFlow(AgentTab.Tasks)
    /** The Agent page's tab, kept after the page closes, so the page draws it while it slides away. */
    val agentTab: StateFlow<AgentTab> = _agentTab.asStateFlow()

    /** The Concierge chat's task list, for its Agent page. */
    private val _tasks = MutableStateFlow<TaskListStore?>(null)
    val tasks: StateFlow<TaskListStore?> = _tasks.asStateFlow()

    /** What its task links show: each linked task chat's live name and status. */
    private val _taskLinks = MutableStateFlow<TaskLinkStore?>(null)
    val taskLinks: StateFlow<TaskLinkStore?> = _taskLinks.asStateFlow()

    /** Its outputs, read while the Agent page shows. */
    private val _outputs = MutableStateFlow<OutputsStore?>(null)
    val outputs: StateFlow<OutputsStore?> = _outputs.asStateFlow()

    /**
     * Shows what this phone kept from the Rome's last open (its chats, its agent's name, whether it
     * takes dictation and voice conversations), before anything is read. Returns the main Chat's id; null when nothing was kept.
     */
    suspend fun restore(): String? {
        // The folders a new topic chat's blank page picked, before a first send can start one.
        drafts?.newTopicFolders()?.let { if (_newFolders.value.isEmpty()) _newFolders.value = it }
        val kept = transcripts?.launch() ?: return null
        restored = true
        if (_chats.value.isEmpty()) setChats(kept.chats)
        if (_agentName.value == null) _agentName.value = kept.agentName
        _voiceInput.value = kept.voiceInput
        _voiceConversation.value = kept.voiceConversation
        return kept.mainChat
    }

    /** The chats were read from the server at least once. */
    private var loaded = false

    /** The chats shown came from what the phone kept, before any read. */
    private var restored = false

    /** Reads the chats; opens the main Chat when no chat is on screen. Throws when the instance cannot answer. */
    suspend fun load() {
        readChats().await().getOrThrow()
        if (closed) return
        loaded = true
        keepLaunch()
        if (_current.value == null) _chats.value.firstOrNull { it.main }?.let { open(it.id) }
        live.subscribe(LiveTopic.STATUS) { event ->
            when (event) {
                // A chat started or stopped: a task card's state may have changed. A turn that ended
                // in another listed chat may have left a reply there, for the drawer's counts and
                // its button's dot, or named a topic chat.
                is LiveEvent.Running -> {
                    readSessions()
                    val hidden = _search.value != null || _pages.value.isNotEmpty() || event.sessionId != _current.value?.sessionId
                    if (!event.running && hidden && _chats.value.any { it.id == event.sessionId }) refreshChats()
                }
                is LiveEvent.AgentName -> {
                    _agentName.value = event.name
                    keepLaunch()
                }
                LiveEvent.Reconnected -> {
                    readSessions()
                    readAgentName()
                    readVoiceInput()
                    readAccount()
                    readModels()
                }
                else -> Unit
            }
        }
        live.subscribe(LiveTopic.ACTIVITY) { event ->
            if (event is LiveEvent.Activity) setActivity(event.chatId, event.activity, event.at)
        }
        readSessions()
        readAgentName()
        readVoiceInput()
        readAccount()
    }

    private var accountRead: Job? = null

    /**
     * Reads who is signed in while it is unknown (iOS's `readRole`): at the open, and again on
     * each reconnect and each return to the front until one read answers, so one failed read
     * never leaves the guardian without Apps.
     */
    private fun readAccount() {
        if (accountRead?.isActive == true || (_account.value != null && !appsUnread())) return
        accountRead = scope.launch {
            if (_account.value == null) runCatching { api.account() }.onSuccess { _account.value = it }
            // An app chat goes by its app's name and tells whether the app has a page to open.
            if (appsUnread()) readApps()
        }
    }

    /** Only the guardian's apps are read ahead, as on iOS. */
    private fun appsUnread() = _account.value?.guardian == true && _apps.value == null

    /** The drawer or pinned list owns this loop only while it is visible. */
    internal suspend fun watchChatList() {
        while (!closed) {
            if (front.value) refreshChats().join()
            delay(60_000)
        }
    }

    fun refreshChats(): Job = readChats()

    // Startup, pull and silent refresh share one request. Only startup surfaces a failure.
    private fun readChats(): Deferred<Result<Unit>> {
        listRead?.takeIf { it.isActive }?.let { return it }
        return scope.async {
            runCatching {
                while (!closed) {
                    val changed = listChanged
                    val chats = api.conciergeChats()
                    currentCoroutineContext().ensureActive()
                    if (closed) break
                    // A local edit made while the request ran invalidates its snapshot.
                    if (changed != listChanged) continue
                    val (archived, active) = chats.partition { it.archived }
                    _archived.value = archived
                    // It may hold the pins' order from before a move on its way: they stay as shown.
                    setChats(if (pinMovesOut.isEmpty()) active else TopicList.pinnedAs(active, _chats.value.filter { it.pinnedAt != null }.map { it.id }))
                    if (loaded) keepLaunch()
                    break
                }
            }
        }.also { listRead = it }
    }

    private fun readVoiceInput() {
        // Coalesce reconnects during a read. Even a successful answer may predate the reconnect.
        if (voiceRead?.isActive == true) {
            retryVoiceRead = true
            return
        }
        voiceRead = scope.launch {
            do {
                retryVoiceRead = false
                val input = runCatching { api.voiceInput() }.getOrNull()
                currentCoroutineContext().ensureActive()
                if (input != null) {
                    _voiceInput.value = input.available
                    _voiceProblem.value = input.placeUnknown.takeIf { input.place == null }
                    keepLaunch()
                }
                // Kept as it was when the Rome cannot say now; one older than voice conversations never can.
                val conversation = runCatching { api.voiceConversation().available }.getOrNull()
                currentCoroutineContext().ensureActive()
                if (conversation != null) {
                    _voiceConversation.value = conversation
                    keepLaunch()
                }
            } while (retryVoiceRead)
        }
    }

    /** Keeps what was read, for the next launch to show before it reads again. Only a workspace that showed chats keeps. */
    private fun keepLaunch() {
        if (!loaded && !restored) return
        transcripts?.keepLaunch(TranscriptCache.Launch(_chats.value.map { it.copy(activity = null) }, _voiceInput.value, _agentName.value, _voiceConversation.value))
    }

    private fun onRead(chatId: String) {
        if (_chats.value.none { it.id == chatId && (it.unread ?: 0) > 0 }) return
        // A request started before the read mark can still carry the old count.
        listChanged += 1
        refreshChats()
    }

    /** The Concierge chat with this id on this phone's screens, on top or under another page. */
    private fun shownChat(chatId: String): ChatStore? =
        (listOfNotNull(_current.value) + _pages.value.mapNotNull { it.chat }).firstOrNull { it.concierge && it.sessionId == chatId }

    /** Starts a voice conversation in `store`'s chat; on a blank page, in the chat it then makes. */
    fun startConversation(store: ChatStore) {
        calls?.start(store.sessionId, if (store.blank) store::makeForVoice else null)
    }

    /** The line on another page while a voice conversation runs: its chat in front, as from the drawer. */
    fun returnToConversation() {
        val call = calls?.call?.value ?: return
        val chatId = call.chatId ?: return
        if (!call.active || call.makingChat) return
        _current.value?.takeIf { it.sessionId == chatId }?.closeThread()
        open(chatId)
    }

    fun open(chatId: String) {
        if (_current.value?.sessionId == chatId) {
            closeAgentPage()
            closeSearch()
            setPages(emptyList())
            return
        }
        show { storeOf(chatId) }
    }

    /** The chat's store: the one it is open in, or was left in with something on its way, else a new one. */
    private fun storeOf(chatId: String, concierge: Boolean = true): ChatStore {
        val held = (openStores() + leaving.keys).firstOrNull { it.concierge == concierge && it.sessionId == chatId }
        if (held != null) {
            leaving.remove(held)?.cancel()
            return held
        }
        if (!concierge) return ChatStore(chatId, api, live, scope, concierge = false, drafts = drafts)
        return ChatStore(chatId, api, live, scope, drafts = drafts, cache = transcripts, onRead = ::onRead, voiceTalks = { calls?.call?.value?.runsIn(chatId) == true })
    }

    private fun begin(store: ChatStore, empty: Boolean = false) {
        if (!store.started) store.start(empty, visibility(store))
    }

    /** The guardian left the chat: it stops, once what it is sending has gone. */
    private fun leave(store: ChatStore) {
        if (store.sending.value) stopWhenSent(store) else store.stop()
    }

    private fun stopWhenSent(store: ChatStore) {
        store.closeThread()
        drafts?.writeNow()
        leaving[store] = scope.launch {
            // A chat just made takes its first messages right after this ([makeChat]).
            yield()
            store.sending.first { !it }
            leaving.remove(store)
            store.stop()
        }
    }

    /**
     * New chat: a blank page, as on iOS. The topic chat is made only by its first send
     * (`makeChat`), so a New chat left without one leaves nothing behind.
     */
    fun newChat() {
        val current = _current.value
        val failed = current?.blank == true && current.state.value.startFailure != null
        if (current?.blank == true && !failed) {
            closeAgentPage()
            closeSearch()
            setPages(emptyList())
            return
        }
        // Each blank page starts empty. A first message whose chat a kill cut off being made
        // stays in its own slot, and comes back into the next blank page. One whose chat the
        // server turned down is back in the composer, and stays there on the fresh page.
        if (!failed) drafts?.save(NEW_CHAT, Draft("", emptyList()))
        show { ChatStore(NEW_CHAT, api, live, scope, drafts = drafts, make = ::makeChat) }
    }

    /**
     * Makes the topic chat a blank page's first send starts, and lists it. Answers the chat's
     * store, which takes the send: the one on screen in place of the blank page, or, when the
     * guardian has left it meanwhile, one that only sends.
     */
    private suspend fun makeChat(blank: ChatStore): ChatStore {
        val folders = _newFolders.value
        val app = _newApp.value
        val chat = api.startTopicChat(folders, app?.id)
        // The chat holds them now; the next blank page starts with none. A failed start keeps them.
        if (folders.isNotEmpty() && _newFolders.value == folders) pickNewFolders(emptyList())
        if (_newApp.value == app) _newApp.value = null
        listChanged += 1
        setChats(TopicList.added(_chats.value, chat))
        // The next launch, offline too, lists it.
        keepLaunch()
        blank.composer.moveTo(chat.id)
        val store = storeOf(chat.id)
        when {
            closed -> store.stop()
            // The blank page is gone: the chat only sends, and a failed send returns to its draft once it stops.
            _current.value !== blank -> if (store !in openStores()) {
                begin(store, empty = true)
                stopWhenSent(store)
            }
            // Search, the Apps page or a page opened meanwhile stays over the chat as it was.
            _search.value != null || _pages.value.isNotEmpty() -> replaceCurrent(store, empty = true)
            else -> show(empty = true) { store }
        }
        return store
    }

    /** Something covers the chats (the Rome's update page, the AI data consent page). */
    private val coveredBy = MutableStateFlow(covered)

    /** The Rome's update page or the consent page covers the chats, or lifts. */
    fun cover(on: Boolean) {
        coveredBy.value = on
    }

    /**
     * The chat the guardian sees, or null: the app is in front, the Rome open (a preview's session
     * has opened) and uncovered, and the chat on top of [Screen.stack]. A full-screen sheet over it
     * (Settings) does not count. A chat is open while it is this one, and only then marks what it
     * shows read and tries a failed read again by itself.
     */
    private val seen: Flow<ChatStore?> =
        combine(
            combine(front, api.session.isOpen, coveredBy) { inFront, opened, covered -> inFront && opened && !covered },
            _current,
            _agentPage,
            _search,
            _pages,
        ) { seeing, current, agentPage, search, pages ->
            if (!seeing) null else Screen.stack(current, agentPage != null, search, pages).lastOrNull()?.chat
        }

    /** Whether `store` is the chat the guardian sees, as it changes. */
    private fun visibility(store: ChatStore): Flow<Boolean> = seen.map { it === store }

    /** `store` is asked for once the pages over the chat are gone: one of them may have been the same chat. */
    private fun show(empty: Boolean = false, store: () -> ChatStore) {
        closeAgentPage()
        closeSearch()
        setPages(emptyList())
        replaceCurrent(store(), empty)
    }

    // A first send can finish under Search or the pages over the chat without dismissing them.
    private fun replaceCurrent(store: ChatStore, empty: Boolean) {
        moves += 1
        _current.value?.takeIf { old -> _pages.value.none { it.chat === old } }?.let(::leave)
        _current.value = store
        begin(store, empty)
        // A blank page has no tasks yet.
        _tasks.value?.stop()
        _tasks.value = if (store.blank) null else TaskListStore(store.sessionId, api, live, scope).also { it.start() }
        _taskLinks.value?.stop()
        _taskLinks.value = if (store.blank) null else TaskLinkStore(store.sessionId, api, live, scope).also { it.start() }
        calls?.chatShown()
    }

    /** Opens the Search page over the chat on screen. */
    fun openSearch() {
        if (_current.value == null) return
        closeAgentPage()
        setPages(emptyList())
        if (_search.value == null) _search.value = MessageSearch(scope) { api.search(it) }
    }

    fun closeSearch() {
        _search.value?.stop()
        _search.value = null
    }

    /** Search can be older than the drawer. Only the chat's identity determines where it opens. */
    fun openSearchHit(session: ChatSession) {
        when (session.chatKind(_chats.value.firstOrNull { it.main }?.id)) {
            "main", "topic" -> {
                _current.value?.takeIf { it.sessionId == session.id }?.closeThread()
                open(session.id)
            }
            else -> openTask(session.id)
        }
    }

    /** Opens the Agent page of the Concierge chat on screen, on `tab`. */
    fun openAgentPage(tab: AgentTab) {
        val current = _current.value ?: return
        moves += 1
        closeSearch()
        val chatId = current.sessionId
        // Starting Outputs below already reads it on the first opening.
        if (tab == AgentTab.Tasks || _agentPage.value != null) refreshAgentTab(tab)
        if (_outputs.value?.chatId != chatId) {
            _outputs.value?.stop()
            // A blank page has no outputs yet.
            _outputs.value = if (current.blank) null else OutputsStore(chatId, api, live, scope)
        }
        _outputs.value?.start()
        _agentTab.value = tab
        _agentPage.value = tab
    }

    /** A tab shown before its subscription returns must catch up over HTTP. */
    private fun refreshAgentTab(tab: AgentTab?, tasks: TaskListStore? = _tasks.value, outputs: OutputsStore? = _outputs.value) {
        when (tab) {
            AgentTab.Tasks -> tasks?.let {
                if (it.state.value.failed || live.awaitingConfirmation(LiveTopic.tasks(it.chatId))) it.read()
            }
            AgentTab.Outputs -> outputs?.let {
                if (it.state.value.failed || live.awaitingConfirmation(LiveTopic.chat(it.chatId))) it.read()
            }
            null -> Unit
        }
    }

    fun closeAgentPage() {
        _agentPage.value = null
        _outputs.value?.stop()
    }

    /**
     * Opens the Agent page of an app's main chat over it, on `tab`; on the page already, shows that
     * tab. Nothing once the chat has left the top.
     */
    fun openAppAgent(chat: Screen.AppChat, tab: AgentTab) {
        val top = _pages.value.lastOrNull()
        val open = top is Screen.AppAgent && top.over == chat
        if (!open && top != chat) return
        refreshAgentTab(tab, chat.lists.tasks, chat.lists.outputs)
        chat.lists.outputs.start()
        _agentTab.value = tab
        if (!open) push(Screen.AppAgent(chat))
    }

    fun closeAppAgent(page: Screen.AppAgent) = setPages(_pages.value.filterNot { it == page })

    private val _chatSettings = MutableStateFlow<ChatSettingsSession?>(null)
    /** A chat's Settings open over the shell, with their unsaved edits; null while closed. Kept here, they outlive Activity recreation. */
    val chatSettings: StateFlow<ChatSettingsSession?> = _chatSettings.asStateFlow()

    fun openChatSettings(request: ChatSettingsRequest) {
        if (_chatSettings.value?.request == request) return
        lateinit var session: ChatSettingsSession
        session = ChatSettingsSession(request, api, scope) {
            // A new name shows in the drawer and the header.
            refreshChats()
            if (_chatSettings.value === session) _chatSettings.value = null
        }
        _chatSettings.value = session.also { it.start() }
    }

    /** Cancel: the edits go. */
    fun closeChatSettings() {
        _chatSettings.value = null
    }

    private val _settings = MutableStateFlow<List<SettingsPage>>(emptyList())
    /**
     * The app's Settings while open: its pages, Settings itself first, or the Connections page a
     * link opens ([openConnections]); empty while closed. Kept here, they outlive Activity
     * recreation, which a new appearance starts.
     */
    val settings: StateFlow<List<SettingsPage>> = _settings.asStateFlow()

    private val _release = MutableStateFlow<String?>(null)
    /** The release the Rome runs, for Settings' account card; null until read, or for a build that names none. */
    val release: StateFlow<String?> = _release.asStateFlow()

    /** The AI accounts and default model, for Settings' AI Tools row and page. */
    val aiModel = AiModelStore(api, scope)

    /**
     * The default or a login changed, which can change the model of any chat. The server announces
     * neither, and Settings covers a chat without closing it, so the open ones are read again.
     */
    private val watchDefault = scope.launch {
        aiModel.state.mapNotNull { it.status }
            .map { listOf(it.defaultProvider?.provider, it.claude?.loggedIn, it.codex?.loggedIn) }
            .distinctUntilChanged()
            .collect {
                readModels()
                (openStores() + leaving.keys).forEach { it.readChat() }
            }
    }

    /** The Rome's accounts and services, for Settings' Connections and the pages it opens. */
    val connections = ServiceConnections(api, scope, InstanceApi.originOf(api.originUrl))

    /** The chats' cards that connect a service or an AI account: their runs and answers. */
    val cards = ChatCards(api, scope, InstanceApi.originOf(api.originUrl))

    private val _chatGptLogin = MutableStateFlow<ChatGptLogin?>(null)
    /** A ChatGPT login in progress on Settings' page; kept here, so turning the phone keeps its code. */
    val chatGptLogin: StateFlow<ChatGptLogin?> = _chatGptLogin.asStateFlow()

    private val _claudeLogin = MutableStateFlow<ClaudeLogin?>(null)
    /** A Claude login in progress on Settings' page, with its socket; kept here, so turning the phone keeps it. */
    val claudeLogin: StateFlow<ClaudeLogin?> = _claudeLogin.asStateFlow()

    fun openSettings() {
        setSettings(listOf(SettingsPage.Main))
        // Rome Cloud can move voice input, or turn it off, at any time.
        readVoiceInput()
        if (_voiceConversation.value) conversationVoice?.load()
        if (_release.value == null) scope.launch { runCatching { api.release() }.onSuccess { _release.value = it } }
        aiModel.refreshSoon()
    }

    /**
     * A failure card's Log in: Settings opens on the account's login page, over AI Tools, where
     * Android logs in (iOS opens a login sheet). Rome credits, which have no login, open AI Tools.
     */
    fun openAiLogin(provider: String) {
        openSettings()
        openSettingsPage(SettingsPage.AiTools)
        when (AiAccount.of(provider)) {
            AiAccount.ChatGpt -> openSettingsPage(SettingsPage.ChatGptLogin)
            AiAccount.Claude -> openSettingsPage(SettingsPage.ClaudeLogin)
            null -> Unit
        }
    }

    fun openSettingsPage(page: SettingsPage) {
        if (_settings.value.isEmpty() || _settings.value.last() == page) return
        if (page == SettingsPage.ChatGptLogin) {
            lateinit var login: ChatGptLogin
            login = ChatGptLogin(api, scope) { status ->
                aiModel.update(status)
                aiModel.refreshSoon()
                // The success shows a moment, then the page goes back to AI Tools.
                scope.launch {
                    delay(LOGIN_DONE_HOLD)
                    if (_chatGptLogin.value === login && _settings.value.lastOrNull() == SettingsPage.ChatGptLogin) settingsBack()
                }
            }
            _chatGptLogin.value = login.also { it.start() }
        }
        if (page == SettingsPage.ClaudeLogin) {
            lateinit var login: ClaudeLogin
            login = ClaudeLogin(api, scope) { status ->
                aiModel.update(status)
                aiModel.refreshSoon()
                scope.launch {
                    delay(LOGIN_DONE_HOLD)
                    if (_claudeLogin.value === login && _settings.value.lastOrNull() == SettingsPage.ClaudeLogin) settingsBack()
                }
            }
            _claudeLogin.value = login.also { it.start() }
        }
        setSettings(_settings.value + page)
    }

    /** Settings, at the AI Tools page: an AI card's Connect. */
    fun openAiTools() {
        openSettings()
        openSettingsPage(SettingsPage.AiTools)
    }

    /**
     * Settings' sheet, starting on Connections, or on the page of the service or account `name`
     * stands for: a link in a chat, or a connect card's Settings. Back and Close go to the chat.
     */
    fun openConnections(name: String? = null) {
        setSettings(listOf(if (name == null) SettingsPage.Connections else SettingsPage.LinkedConnection(name)))
    }

    /** Back from Settings' page on top; from its first page, it closes. */
    fun settingsBack() {
        setSettings(_settings.value.dropLast(1))
    }

    fun closeSettings() {
        setSettings(emptyList())
    }

    /** A login whose page left the stack stops, on the server too. */
    private fun setSettings(pages: List<SettingsPage>) {
        _settings.value = pages
        if (SettingsPage.Voice !in pages) conversationVoice?.stopSample()
        if (SettingsPage.ChatGptLogin !in pages) {
            _chatGptLogin.value?.cancel()
            _chatGptLogin.value = null
        }
        if (SettingsPage.ClaudeLogin !in pages) {
            _claudeLogin.value?.stop()
            _claudeLogin.value = null
        }
    }

    /**
     * Opens a task chat on top. One already on the stack is the same store, opened on top again:
     * back still walks through the pages between.
     */
    fun openTask(chatId: String) {
        val opened = { it: Screen -> it is Screen.Task && it.store.sessionId == chatId }
        if (shownOrUnder(opened)) return
        val store = storeOf(chatId, concierge = false)
        push(Screen.Task(store))
        begin(store)
    }

    /** Puts `page` on top of the stack. */
    private fun push(page: Screen) = setPages(_pages.value + page)

    /**
     * What opening a page does when it is on screen already, or right under the one on screen:
     * nothing, or back to it (an app and its own chat, opened from each other in turn). Answers
     * whether it did either; anything else opens on top.
     */
    private fun shownOrUnder(page: (Screen) -> Boolean): Boolean {
        val stack = Screen.stack(_current.value, _agentPage.value != null, _search.value, _pages.value)
        if (stack.lastOrNull()?.let(page) == true) return true
        if (stack.size < 2 || !page(stack[stack.size - 2])) return false
        back()
        return true
    }

    /** Back from the screen on top of the stack ([Screen.stack]). */
    fun back() {
        when {
            _pages.value.isNotEmpty() -> setPages(_pages.value.dropLast(1))
            _search.value != null -> closeSearch()
            else -> closeAgentPage()
        }
    }

    /**
     * Puts the pages over the chat. A chat that left them, and is not the chat on screen, stops;
     * one that stays, in another place too, keeps its store.
     */
    private fun setPages(next: List<Screen>) {
        val old = _pages.value
        moves += 1
        _pages.value = next
        _task.value = next.lastOrNull { it is Screen.Task }?.chat
        val kept = next.mapNotNull { it.chat }.toSet() + listOfNotNull(_current.value)
        old.mapNotNull { it.chat }.distinct().filter { it !in kept }.forEach(::leave)
        val lists = next.mapNotNull { (it as? Screen.AppChat)?.lists }.toSet()
        old.mapNotNull { (it as? Screen.AppChat)?.lists }.distinct().filter { it !in lists }.forEach { it.stop() }
        // Outputs are read only while an Agent page shows them.
        val reading = next.mapNotNull { (it as? Screen.AppAgent)?.over?.lists }.toSet()
        lists.filter { it !in reading }.forEach { it.outputs.stop() }
        if (old.any { it is Screen.Task } && next.none { it is Screen.Task }) refreshAgentTab(_agentPage.value)
    }

    /** Reads the Rome's apps again; answers them, or null when the read failed. */
    suspend fun readApps(): List<InstalledApp>? =
        try {
            api.apps().also { _apps.value = it }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }

    /** Opens the drawer's Apps page over the chat on screen. */
    fun openApps() {
        if (_current.value == null) return
        closeAgentPage()
        closeSearch()
        setPages(listOf(Screen.Apps))
    }

    /**
     * Opens `app` full screen on top, at `start` (a page of it a chat linked to) or its first page.
     * The app right under its own chat shows again as it was.
     */
    fun openApp(app: InstalledApp, start: String? = null) {
        if (_current.value == null) return
        if (start == null && shownOrUnder { it is Screen.Web && it.page.app?.id == app.id }) return
        push(Screen.Web(AppPage(app, start ?: AppLinks.fullUrl(api.session.origin, app))))
    }

    /**
     * Opens the app a chat links to. One just built may not be in the list yet, so it is read
     * again first; still missing, the link opens as a page of the Rome. Anything opened while the
     * list is read wins: the link then opens nothing.
     */
    fun openLinkedApp(appId: String, page: String?, start: String?) {
        _apps.value?.firstOrNull { it.id == appId }?.let { return openApp(it, start) }
        val asked = moves
        scope.launch {
            val app = readApps()?.firstOrNull { it.id == appId }
            if (closed || moves != asked) return@launch
            when {
                app != null -> openApp(app, start)
                page != null -> openPage(page)
            }
        }
    }

    /** Opens a page of the Rome (the dashboard's) full screen over what is on screen, in the app's web view, signed in. */
    fun openPage(url: String) {
        if (_current.value == null) return
        push(Screen.Web(AppPage(null, url)))
    }

    /**
     * Takes a page full screen off the stack: its Close, on top, is back. An app uninstalled from
     * its page while something was opened over it goes from under that, which stays.
     */
    fun closePage(page: AppPage) = setPages(_pages.value.filterNot { it is Screen.Web && it.page === page })

    /**
     * The app's chat button: its main chat on top, while the button turns. The server makes it at
     * its first open and unarchives an archived one, so the chat shows only once the server has
     * answered: the phone's list may not know yet that it was archived elsewhere. When the server
     * cannot be asked, a listed chat still opens, as any chat does offline. Nothing opens once the
     * app's page `from` has closed meanwhile. A chat already on the stack is the same store; the
     * chat right under the app has the app close onto it.
     */
    fun openAppChat(app: InstalledApp, from: AppPage, then: (ChatStore) -> Unit = {}) {
        if (_appChatOpening.value != null) return
        val listed = _chats.value.firstOrNull { it.appMain && it.appId == app.id }?.id
        _appChatOpening.value = app.id
        scope.launch {
            try {
                val chat = runCatching { api.openAppMainChat(app.id) }.getOrNull()
                val chatId = chat?.id ?: listed
                if (chatId == null || closed) return@launch
                if (chat != null) {
                    listChanged += 1
                    _archived.value = _archived.value.filter { it.id != chat.id }
                    // One already listed keeps its pin and place.
                    if (_chats.value.none { it.id == chat.id }) setChats(TopicList.added(_chats.value, chat))
                }
                // Its pin and place, or whether it is archived, come with the list.
                if (listed == null || chat == null) refreshChats()
                showAppChat(app, from, chatId, then)
            } finally {
                _appChatOpening.value = null
            }
        }
    }

    private fun showAppChat(app: InstalledApp, from: AppPage, chatId: String, then: (ChatStore) -> Unit) {
        val pages = _pages.value
        // The app's page closed by now: its chat no longer opens.
        if (pages.none { it is Screen.Web && it.page === from }) return
        val held = openStores().firstOrNull { it.concierge && it.sessionId == chatId }
        if (held != null && shownOrUnder { it.chat === held }) return then(held)
        val store = storeOf(chatId)
        // The same chat further down has its lists already.
        val lists = pages.firstNotNullOfOrNull { (it as? Screen.AppChat)?.takeIf { page -> page.store === store }?.lists }
            ?: AgentLists(TaskListStore(chatId, api, live, scope).also { it.start() }, OutputsStore(chatId, api, live, scope))
        push(Screen.AppChat(store, app, lists))
        begin(store)
        then(store)
    }

    /** Opens the main Chat with `prompt` in its composer, unsent, after what it already holds. */
    fun startInChat(prompt: String) {
        val main = _chats.value.firstOrNull { it.main } ?: return
        open(main.id)
        _current.value?.prefill(prompt)
    }

    /** Opens the chat the guardian picked for what another app shared: a new chat's blank page for null. */
    fun openForShare(chatId: String?): ChatStore? {
        closeSettings()
        closeChatSettings()
        // The share goes to the chat, not to a reply chain left open in it.
        _current.value?.closeThread()
        if (chatId == null) newChat() else open(chatId)
        return _current.value
    }

    /**
     * The Rome restarted on a new release, after an upgrade from this phone: every store reads again
     * from the new process, and the live socket starts over. Settings' version is read again.
     */
    fun restarted() {
        pendingUpgrade = !front.value
        if (!pendingUpgrade) live.resume(afterUpgrade = true)
        refreshChats()
        scope.launch { runCatching { api.release() }.onSuccess { _release.value = it } }
    }

    /** The app came to the front or left it. The chat on top opens and closes with it by itself ([seen]). */
    private fun foreground(on: Boolean) {
        if (on) {
            // Back from a connect's page in the browser.
            connections.returned()
            cards.returned()
            calls?.cameToFront()
            live.resume(afterUpgrade = pendingUpgrade)
            if (!pendingUpgrade) {
                if (loaded) readVoiceInput()
                // Task chips and cards read their status separately from the messages.
                _taskLinks.value?.changed(null)
                val hasTaskCards = _current.value?.state?.value?.rows?.any { it is Row.TaskCard } == true
                if (_task.value != null || hasTaskCards) readSessions()
                if (_task.value == null) refreshAgentTab(_agentPage.value)
            }
            pendingUpgrade = false
            refreshChats()
            if (loaded) readAccount()
        } else {
            live.pause()
            // Drafts and the chats' newest messages are written before the app may be killed.
            drafts?.writeNow()
            transcripts?.flush()
        }
    }

    /**
     * Pins or unpins a topic chat atop the drawer's list. The row moves now; the list is read
     * again once it has settled, for the server's order.
     */
    suspend fun pinTopic(chatId: String, pinned: Boolean): Boolean {
        if (!changeTopic { api.pinChat(chatId, pinned) }) return false
        listChanged += 1
        val at = java.time.Instant.now().toString()
        _chats.value = TopicList.repinned(_chats.value, chatId, pinned, at)
        settledPins = TopicList.repinned(settledPins, chatId, pinned, at)
        scope.launch {
            delay(1_000)
            refreshChats()
        }
        return true
    }

    /** Renames a topic chat; its row shows the new name now. Returns whether the server took it. */
    suspend fun renameTopic(chatId: String, name: String): Boolean {
        if (!changeTopic { api.updateChatSettings(chatId, ChatSettingsUpdate(name = name)) }) return false
        listChanged += 1
        _chats.value = _chats.value.map { if (it.id == chatId) it.copy(name = name) else it }
        refreshChats()
        return true
    }

    private val pinMoves = Mutex()
    /** The pin moves the server has not answered, each a chat and the one it goes under, oldest first. */
    private val pinMovesOut = mutableListOf<Pair<String, String?>>()
    /** The list with only the answered moves in it, while others are out. */
    private var settledPins = emptyList<ConciergeChat>()

    /**
     * Moves a pinned chat right under the pinned chat [after], or on top when null. The row moves
     * now, and goes back when the server refuses. Moves reach the server one at a time, in the
     * order they were made, since each names the chat above it.
     */
    suspend fun movePin(chatId: String, after: String?): Boolean {
        val pins = _chats.value.filter { !it.main && it.pinnedAt != null }.map { it.id }
        if (chatId !in pins || after == pins.getOrNull(pins.indexOf(chatId) - 1)) return true
        if (pinMovesOut.isEmpty()) settledPins = _chats.value
        val move = chatId to after
        pinMovesOut += move
        _chats.value = TopicList.moved(_chats.value, chatId, after)
        var taken = false
        try {
            taken = pinMoves.withLock { changeTopic { api.movePin(chatId, after) } }
        } finally {
            // By identity: the same move may be out twice.
            pinMovesOut.removeAt(pinMovesOut.indexOfFirst { it === move })
            listChanged += 1
            if (taken) {
                settledPins = TopicList.moved(settledPins, chatId, after)
            } else {
                val settled = TopicList.pinnedAs(_chats.value, settledPins.filter { it.pinnedAt != null }.map { it.id })
                _chats.value = pinMovesOut.fold(settled) { chats, (id, above) -> TopicList.moved(chats, id, above) }
            }
            // After a cancelled move too: the server may have taken it.
            if (pinMovesOut.isEmpty()) {
                settledPins = emptyList()
                // A read meanwhile kept the order shown then, which may have been refused.
                if (loaded) keepLaunch()
                refreshChats()
            }
        }
        return taken
    }

    private suspend fun changeTopic(request: suspend () -> Unit): Boolean = try {
        request()
        true
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        false
    }

    /** What archiving or deleting a topic chat would move or stop; null when it cannot be read within 3 s, and then it moves. */
    suspend fun topicWork(chatId: String): ConciergeChatWork? {
        // The clock starts once the Rome may be asked: a preview's session waits for its open.
        try {
            api.session.ready()
        } catch (_: java.io.IOException) {
            return null
        }
        return withTimeoutOrNull(3_000) { runCatching { api.chatWork(chatId) }.getOrNull() }
    }

    /** Archives a topic chat; it leaves the list for Archived. Returns whether the server took it. */
    suspend fun archiveTopic(chatId: String, stoppingWork: Boolean): Boolean {
        val chat = _chats.value.firstOrNull { it.id == chatId }
        if (!changeTopic { api.archiveChat(chatId, stoppingWork) }) return false
        dropTopic(chatId)
        _archived.value = listOf((chat ?: ConciergeChat(chatId)).copy(archived = true, pinnedAt = null, unread = 0)) + _archived.value.filter { it.id != chatId }
        refreshChats()
        return true
    }

    /** Restores an archived topic chat to the list, pinned again if it was. Returns whether the server took it. */
    suspend fun restoreTopic(chatId: String, movingFollowsBack: Boolean): Boolean {
        if (!changeTopic { api.unarchiveChat(chatId, movingFollowsBack) }) return false
        listChanged += 1
        _archived.value = _archived.value.filter { it.id != chatId }
        refreshChats()
        return true
    }

    /** Deletes a topic chat for good. Returns whether the server took it. */
    suspend fun deleteTopic(chatId: String, stoppingWork: Boolean): Boolean {
        if (!changeTopic { api.deleteChat(chatId, stoppingWork) }) return false
        dropTopic(chatId)
        // Gone for good: its messages kept on the phone go too. An archived chat keeps them.
        transcripts?.remove(chatId)
        _archived.value = _archived.value.filter { it.id != chatId }
        return true
    }

    /** Archives a task chat and leaves it. Returns whether the server took it. */
    suspend fun archiveTask(chatId: String): Boolean = changeTopic { api.archiveChat(chatId) }.also { if (it) leaveTask(chatId) }

    /** Deletes a task chat for good and leaves it. Returns whether the server took it. */
    suspend fun deleteTask(chatId: String): Boolean = changeTopic { api.deleteChat(chatId) }.also { if (it) leaveTask(chatId) }

    private fun leaveTask(chatId: String) {
        val left = _pages.value.filterNot { it is Screen.Task && it.store.sessionId == chatId }
        // The guardian may have gone back already: then nothing on screen changes.
        if (left.size != _pages.value.size) setPages(left)
        readSessions()
    }

    /** A topic chat archived or deleted: it leaves the list, and when it is on screen, the main Chat shows. */
    private fun dropTopic(chatId: String) {
        // A voice conversation there has nowhere to send its turns.
        if (calls?.call?.value?.runsIn(chatId) == true) calls.end()
        listChanged += 1
        _chats.value = _chats.value.filter { it.id != chatId }
        // The next launch, offline too, no longer lists it.
        keepLaunch()
        if (_current.value?.sessionId != chatId) return
        val main = _chats.value.firstOrNull { it.main } ?: return
        // From the drawer over the Apps page, Search or a page: they stay, over the main Chat.
        if (_search.value == null && _pages.value.isEmpty()) return open(main.id)
        closeAgentPage()
        replaceCurrent(storeOf(main.id), empty = false)
    }

    private var closed = false

    fun close() {
        closed = true
        calls?.end()
        conversationVoice?.stopSample()
        watchFront.cancel()
        watchDefault.cancel()
        listRead?.cancel()
        voiceRead?.cancel()
        accountRead?.cancel()
        _chatGptLogin.value?.cancel()
        _claudeLogin.value?.stop()
        connections.stop()
        cards.stop()
        leaving.values.forEach { it.cancel() }
        (openStores() + leaving.keys).forEach { it.stop() }
        leaving.clear()
        _pages.value.forEach { (it as? Screen.AppChat)?.lists?.stop() }
        _search.value?.stop()
        _tasks.value?.stop()
        _taskLinks.value?.stop()
        _outputs.value?.stop()
        live.close()
        drafts?.close()
        transcripts?.close()
    }

    private fun readAgentName() {
        scope.launch {
            runCatching { api.agentName() }.onSuccess {
                _agentName.value = it
                keepLaunch()
            }
        }
    }

    /** Keeps the newest activity of a chat: an older event arriving late changes nothing. */
    private fun setActivity(chatId: String, activity: JsonObject?, at: Double?) {
        if (at != null) {
            if ((activityAt[chatId] ?: 0.0) > at) return
            activityAt[chatId] = at
        }
        _activity.value = if (activity == null || (activity["kind"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "idle") {
            _activity.value - chatId
        } else {
            _activity.value + (chatId to activity)
        }
    }

    /** Reads the chat list once a burst of changes settles. */
    private fun readSessions() {
        sessionsRead?.cancel()
        sessionsRead = scope.launch {
            delay(300)
            runCatching { api.sessions() }.onSuccess { list -> _sessions.value = list.associateBy { it.id } }
        }
    }

    companion object {
        /** The blank page's key, for its draft, before its chat exists. */
        const val NEW_CHAT = "new-chat"

        /** How long a login's success shows before its page goes back, as on iOS. */
        const val LOGIN_DONE_HOLD = 1_400L
    }

    private fun setChats(chats: List<ConciergeChat>) {
        // The list's activity is a snapshot; a live event already held is newer.
        for (chat in chats) if (chat.id !in activityAt) {
            _activity.value = if (chat.activity == null) _activity.value - chat.id else _activity.value + (chat.id to chat.activity)
        }
        // In the order Rome lists them, pinned first, as the web and iOS draw them.
        _chats.value = chats.filter { it.main } + chats.filter { !it.main }
    }
}
