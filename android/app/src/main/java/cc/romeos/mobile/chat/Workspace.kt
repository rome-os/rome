package cc.romeos.mobile.chat

import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.OutputsStore
import cc.romeos.mobile.agent.TaskLinkStore
import cc.romeos.mobile.agent.TaskListStore
import cc.romeos.mobile.net.AccountIdentity
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.ConciergeChatWork
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.settings.AiModelStore
import cc.romeos.mobile.settings.ChatGptLogin
import cc.romeos.mobile.settings.ClaudeLogin
import cc.romeos.mobile.settings.ServiceConnections
import cc.romeos.mobile.settings.SettingsPage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject

/** One open Rome: its Concierge chats, the chat on screen, and the live socket they share. */
class Workspace(
    name: String,
    val api: InstanceApi,
    private val scope: CoroutineScope,
    /** Something covers the chats from the start (the Rome's update check): nothing is read until [cover] lifts it. */
    covered: Boolean = false,
    /** Each chat's draft, kept on this phone. */
    val drafts: DraftStore? = null,
    /** The newest messages of the main Chat and each topic chat, kept on this phone. */
    private val transcripts: TranscriptCache? = null,
    /** The app is in front as the workspace is made; one opened while it is in the background waits for [foreground]. */
    inFront: Boolean = true,
) {
    val live = LiveEvents(api, scope)

    /** The app is in front: the live socket runs, and the chat on top is open. */
    private var inFront = inFront.also { if (!it) live.pause() }

    private val _name = MutableStateFlow(name)
    /** The Rome's name: the one kept, until the open has Rome Cloud's. */
    val name: StateFlow<String> = _name.asStateFlow()

    /** Rome Cloud lists the Rome under this name now. */
    fun renamed(name: String) {
        _name.value = name
    }

    /**
     * Goes up with each change to the chat list made here (a topic made, archived, restored, deleted,
     * pinned): a read of the list that left before it is old, and is read again instead.
     */
    private var listChanged = 0

    private val _voiceInput = MutableStateFlow(false)
    /** Whether this Rome takes dictation: the composer shows its microphone. */
    val voiceInput: StateFlow<Boolean> = _voiceInput.asStateFlow()

    private val _chats = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The main Chat first, then the topic chats in the order Rome lists them, pinned first. */
    val chats: StateFlow<List<ConciergeChat>> = _chats.asStateFlow()

    private val _archived = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The archived topic chats, the latest archived first: the drawer's Archived group. */
    val archived: StateFlow<List<ConciergeChat>> = _archived.asStateFlow()

    private val _current = MutableStateFlow<ChatStore?>(null)
    /** The Concierge chat on screen. */
    val current: StateFlow<ChatStore?> = _current.asStateFlow()

    private val _task = MutableStateFlow<ChatStore?>(null)
    /** A task chat opened from a task card, over the Concierge chat; null when none is open. */
    val task: StateFlow<ChatStore?> = _task.asStateFlow()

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

    private val _agentPage = MutableStateFlow<AgentTab?>(null)
    /** The Agent page of the Concierge chat on screen, on this tab; null while closed. */
    val agentPage: StateFlow<AgentTab?> = _agentPage.asStateFlow()

    private val _agentTab = MutableStateFlow(AgentTab.Tasks)
    /** The Agent page's tab, kept after the page closes, so the page draws it while it slides away. */
    val agentTab: StateFlow<AgentTab> = _agentTab.asStateFlow()

    /** The Concierge chat's task list on screen: it lights the header's Tasks dot. */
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
     * takes dictation), before anything is read. Returns the main Chat's id; null when nothing was kept.
     */
    suspend fun restore(): String? {
        // The folders a new topic chat's blank page picked, before a first send can start one.
        drafts?.newTopicFolders()?.let { if (_newFolders.value.isEmpty()) _newFolders.value = it }
        val kept = transcripts?.launch() ?: return null
        restored = true
        if (_chats.value.isEmpty()) setChats(kept.chats)
        if (_agentName.value == null) _agentName.value = kept.agentName
        _voiceInput.value = kept.voiceInput
        return kept.mainChat
    }

    /** The chats were read from the server at least once. */
    private var loaded = false

    /** The chats shown came from what the phone kept, before any read. */
    private var restored = false

    /** Reads the chats; opens the main Chat when no chat is on screen. Throws when the instance cannot answer. */
    suspend fun load() {
        val changed = listChanged
        val chats = api.conciergeChats()
        // Closed while it read (another Rome opened, a sign-out): nothing starts.
        if (closed) return
        // A topic made or dropped while it read: the list it brought is old, and is read again.
        if (changed == listChanged) setChats(chats) else refreshChats()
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
                    if (!event.running && event.sessionId != _current.value?.sessionId && _chats.value.any { it.id == event.sessionId }) refreshChats()
                }
                is LiveEvent.AgentName -> {
                    _agentName.value = event.name
                    keepLaunch()
                }
                LiveEvent.Reconnected -> {
                    readSessions()
                    readAgentName()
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
        refreshArchived()
        scope.launch { runCatching { api.account() }.onSuccess { _account.value = it } }
    }

    /** Reads the chat list again; returns the read. */
    fun refreshChats(): Job = scope.launch {
        val changed = listChanged
        runCatching { api.conciergeChats() }.onSuccess {
            // A change made here while it read: the list it brought is old, and is read again.
            if (changed != listChanged) {
                refreshChats()
                return@onSuccess
            }
            setChats(it)
            keepLaunch()
        }
    }

    private fun readVoiceInput() {
        scope.launch {
            runCatching { api.voiceInput().available }.onSuccess {
                _voiceInput.value = it
                keepLaunch()
            }
        }
    }

    /** Keeps what was read, for the next launch to show before it reads again. Only a workspace that showed chats keeps. */
    private fun keepLaunch() {
        if (!loaded && !restored) return
        transcripts?.keepLaunch(TranscriptCache.Launch(_chats.value.map { it.copy(activity = null) }, _voiceInput.value, _agentName.value))
    }

    fun open(chatId: String) {
        if (_current.value?.sessionId == chatId) {
            closeTask()
            closeAgentPage()
            return
        }
        show(ChatStore(chatId, api, live, scope, drafts = drafts, cache = transcripts))
    }

    /**
     * New chat: a blank page, as on iOS. The topic chat is made only by its first send
     * (`makeChat`), so a New chat left without one leaves nothing behind.
     */
    fun newChat() {
        val current = _current.value
        val failed = current?.blank == true && current.state.value.startFailure != null
        if (current?.blank == true && !failed) {
            closeTask()
            closeAgentPage()
            return
        }
        // Each blank page starts empty. A first message whose chat a kill cut off being made
        // stays in its own slot, and comes back into the next blank page. One whose chat the
        // server turned down is back in the composer, and stays there on the fresh page.
        if (!failed) drafts?.save(NEW_CHAT, Draft("", emptyList()))
        show(ChatStore(NEW_CHAT, api, live, scope, drafts = drafts, make = ::makeChat))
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
        val store = ChatStore(chat.id, api, live, scope, drafts = drafts, cache = transcripts)
        // A closed workspace (another Rome opened, signed out) starts nothing: the store only sends.
        if (_current.value === blank && !closed) show(store, empty = true)
        return store
    }

    /** Something covers the chats (the Rome's update page): what arrives is not marked read. */
    private var covered = covered
    /** The cover ended the chat's open: lifting it opens the chat again, so its unread line shows. */
    private var openEnded = false

    /**
     * The Rome's update page covers the chats, or lifts. While covered nothing is marked read, so
     * the guardian keeps the unread line for replies they never saw.
     */
    fun cover(on: Boolean) {
        if (covered == on) return
        covered = on
        val stores = listOfNotNull(_current.value, _task.value)
        if (on) {
            for (store in stores) {
                store.holdReads()
                store.endOpen()
            }
            openEnded = true
        } else {
            for (store in stores) {
                // A new open reads the read mark first; the read then waits for it. Only the store
                // on top opens, and only in front.
                if (openEnded && inFront && store === visible()) store.reopen()
                store.releaseReads()
            }
            openEnded = false
        }
    }

    private fun show(store: ChatStore, empty: Boolean = false) {
        dropTask()
        dropAgentPage()
        _current.value?.stop()
        if (covered) store.holdReads()
        // Made while the app is in the background (a first send's chat, landing late): it opens when the app comes back.
        _current.value = store.also { it.start(empty, inFront = inFront) }
        // A blank page has no tasks yet.
        _tasks.value?.stop()
        _tasks.value = if (store.blank) null else TaskListStore(store.sessionId, api, live, scope).also { it.start() }
        _taskLinks.value?.stop()
        _taskLinks.value = if (store.blank) null else TaskLinkStore(store.sessionId, api, live, scope).also { it.start() }
    }

    /** Opens the Agent page of the Concierge chat on screen, on `tab`. */
    fun openAgentPage(tab: AgentTab) {
        val current = _current.value ?: return
        val chatId = current.sessionId
        if (_outputs.value?.chatId != chatId) {
            _outputs.value?.stop()
            // A blank page has no outputs yet.
            _outputs.value = if (current.blank) null else OutputsStore(chatId, api, live, scope)
        }
        _outputs.value?.start()
        _agentTab.value = tab
        // The page covers the chat: its open ends, and what arrives meanwhile is not marked read.
        if (_agentPage.value == null && _task.value == null) current.endOpen()
        _agentPage.value = tab
    }

    fun closeAgentPage() {
        val open = _agentPage.value != null
        dropAgentPage()
        if (open) uncovered()
    }

    private fun dropAgentPage() {
        _agentPage.value = null
        _outputs.value?.stop()
    }

    /** The store on top of [Screen.stack], the one the guardian sees: a task chat, else the chat unless the Agent page covers it. */
    private fun visible(): ChatStore? = _task.value ?: _current.value.takeIf { _agentPage.value == null }

    /**
     * A task chat or the Agent page closed: the chat under it, when it is on top again, opens
     * again (iOS `ChatLeaveWatch`), so what arrived meanwhile gets its unread line.
     */
    private fun uncovered() {
        if (inFront && !covered && visible() === _current.value) _current.value?.reopen()
    }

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
     * The app's Settings while open: its pages, Settings itself first; empty while closed. Kept
     * here, they outlive Activity recreation, which a new appearance starts.
     */
    val settings: StateFlow<List<SettingsPage>> = _settings.asStateFlow()

    private val _release = MutableStateFlow<String?>(null)
    /** The release the Rome runs, for Settings' account card; null until read, or for a build that names none. */
    val release: StateFlow<String?> = _release.asStateFlow()

    /** The AI accounts and default model, for Settings' AI Tools row and page. */
    val aiModel = AiModelStore(api, scope)

    /** The Rome's accounts and services, for Settings' Connections and the pages it opens. */
    val connections = ServiceConnections(api, scope, InstanceApi.originOf(api.originUrl))

    private val _chatGptLogin = MutableStateFlow<ChatGptLogin?>(null)
    /** A ChatGPT login in progress on Settings' page; kept here, so turning the phone keeps its code. */
    val chatGptLogin: StateFlow<ChatGptLogin?> = _chatGptLogin.asStateFlow()

    private val _claudeLogin = MutableStateFlow<ClaudeLogin?>(null)
    /** A Claude login in progress on Settings' page, with its socket; kept here, so turning the phone keeps it. */
    val claudeLogin: StateFlow<ClaudeLogin?> = _claudeLogin.asStateFlow()

    fun openSettings() {
        setSettings(listOf(SettingsPage.Main))
        if (_release.value == null) scope.launch { runCatching { api.release() }.onSuccess { _release.value = it } }
        aiModel.refreshSoon()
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

    /** Back from Settings' page on top; from Settings itself, it closes. */
    fun settingsBack() {
        setSettings(_settings.value.dropLast(1))
    }

    fun closeSettings() {
        setSettings(emptyList())
    }

    /** A login whose page left the stack stops, on the server too. */
    private fun setSettings(pages: List<SettingsPage>) {
        _settings.value = pages
        if (SettingsPage.ChatGptLogin !in pages) {
            _chatGptLogin.value?.cancel()
            _chatGptLogin.value = null
        }
        if (SettingsPage.ClaudeLogin !in pages) {
            _claudeLogin.value?.stop()
            _claudeLogin.value = null
        }
    }

    fun openTask(chatId: String) {
        if (_task.value?.sessionId == chatId) return
        // The task covers the chat (and the Agent page): its open ends until it shows again.
        if (_task.value == null && _agentPage.value == null) _current.value?.endOpen()
        _task.value?.stop()
        _task.value = ChatStore(chatId, api, live, scope, concierge = false, drafts = drafts).also {
            if (covered) it.holdReads()
            it.start(inFront = inFront)
        }
    }

    fun closeTask() {
        val open = _task.value != null
        dropTask()
        if (open) uncovered()
    }

    private fun dropTask() {
        _task.value?.stop()
        _task.value = null
    }

    /** Back from the screen on top of the stack ([Screen.stack]): a task chat, else the Agent page. */
    fun back() {
        if (_task.value != null) closeTask() else closeAgentPage()
    }

    /**
     * The Rome restarted on a new release, after an upgrade from this phone: every store reads again
     * from the new process, and the live socket starts over. Settings' version is read again.
     */
    fun restarted() {
        if (inFront) live.resume()
        refreshChats()
        refreshArchived()
        scope.launch { runCatching { api.release() }.onSuccess { _release.value = it } }
    }

    fun foreground(on: Boolean) {
        inFront = on
        if (on) {
            // Back from a connect's page in the browser.
            connections.returned()
            live.resume()
            refreshChats()
            // Back in front, the chat on top opens again: what arrived meanwhile is unread. One a
            // task or the Agent page covers opens when they close.
            visible()?.reopen()
        } else {
            live.pause()
            // In the background a chat tries no failed read again.
            _current.value?.endOpen()
            _task.value?.endOpen()
            // Drafts and the chats' newest messages are written before the app may be killed.
            drafts?.writeNow()
            transcripts?.flush()
        }
    }

    /** Reads the archived topic chats again; returns the read. */
    fun refreshArchived(): Job = scope.launch { runCatching { api.archivedChats() }.onSuccess { _archived.value = it } }

    /** The chat on screen was read: its count leaves the list now, not at the next read. */
    fun noteRead(chatId: String) {
        if (_chats.value.any { it.id == chatId && (it.unread ?: 0) > 0 }) {
            _chats.value = _chats.value.map { if (it.id == chatId) it.copy(unread = 0) else it }
        }
    }

    /**
     * Pins or unpins a topic chat atop the drawer's list. The row moves now; the list is read
     * again once it has settled, for the server's order.
     */
    fun pinTopic(chatId: String, pinned: Boolean) {
        scope.launch {
            runCatching { api.pinChat(chatId, pinned) }.onSuccess {
                listChanged += 1
                _chats.value = TopicList.repinned(_chats.value, chatId, pinned, java.time.Instant.now().toString())
                delay(1_000)
                refreshChats()
            }
        }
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
        if (runCatching { api.archiveChat(chatId, stoppingWork) }.isFailure) return false
        dropTopic(chatId)
        _archived.value = listOf((chat ?: ConciergeChat(chatId)).copy(archived = true, pinnedAt = null, unread = 0)) + _archived.value.filter { it.id != chatId }
        refreshArchived()
        return true
    }

    /** Restores an archived topic chat to the list, pinned again if it was. Returns whether the server took it. */
    suspend fun restoreTopic(chatId: String, movingFollowsBack: Boolean): Boolean {
        if (runCatching { api.unarchiveChat(chatId, movingFollowsBack) }.isFailure) return false
        listChanged += 1
        _archived.value = _archived.value.filter { it.id != chatId }
        refreshChats()
        return true
    }

    /** Deletes a topic chat for good. Returns whether the server took it. */
    suspend fun deleteTopic(chatId: String, stoppingWork: Boolean): Boolean {
        if (runCatching { api.deleteChat(chatId, stoppingWork) }.isFailure) return false
        dropTopic(chatId)
        // Gone for good: its messages kept on the phone go too. An archived chat keeps them.
        transcripts?.remove(chatId)
        _archived.value = _archived.value.filter { it.id != chatId }
        return true
    }

    /** A topic chat archived or deleted: it leaves the list, and when it is on screen, the main Chat shows. */
    private fun dropTopic(chatId: String) {
        listChanged += 1
        _chats.value = _chats.value.filter { it.id != chatId }
        // The next launch, offline too, no longer lists it.
        keepLaunch()
        if (_current.value?.sessionId == chatId) _chats.value.firstOrNull { it.main }?.let { open(it.id) }
    }

    private var closed = false

    fun close() {
        closed = true
        _chatGptLogin.value?.cancel()
        _claudeLogin.value?.stop()
        connections.stop()
        _current.value?.stop()
        _task.value?.stop()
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
