package cc.romeos.mobile.chat

import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.OutputsStore
import cc.romeos.mobile.agent.TaskLinkStore
import cc.romeos.mobile.agent.TaskListStore
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/** One open Rome: its Concierge chats, the chat on screen, and the live socket they share. */
class Workspace(
    val name: String,
    val api: InstanceApi,
    private val scope: CoroutineScope,
    /** Whether this Rome takes dictation: the composer shows its microphone. */
    val voiceInput: Boolean = false,
    /** Each chat's draft, kept on this phone. */
    val drafts: DraftStore? = null,
) {
    val live = LiveEvents(api, scope)

    private val _chats = MutableStateFlow<List<ConciergeChat>>(emptyList())
    /** The main Chat first, then the topic chats, newest first. */
    val chats: StateFlow<List<ConciergeChat>> = _chats.asStateFlow()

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

    private val _activity = MutableStateFlow<Map<String, JsonObject>>(emptyMap())
    /** What the Concierge does in each chat now, by chat id; a chat at rest has none. */
    val activity: StateFlow<Map<String, JsonObject>> = _activity.asStateFlow()
    private val activityAt = mutableMapOf<String, Double>()

    private val _agentPage = MutableStateFlow<AgentTab?>(null)
    /** The Agent page of the Concierge chat on screen, on this tab; null while closed. */
    val agentPage: StateFlow<AgentTab?> = _agentPage.asStateFlow()

    /** The Concierge chat's task list on screen: it lights the header's Tasks dot. */
    private val _tasks = MutableStateFlow<TaskListStore?>(null)
    val tasks: StateFlow<TaskListStore?> = _tasks.asStateFlow()

    /** What its task links show: each linked task chat's live name and status. */
    private val _taskLinks = MutableStateFlow<TaskLinkStore?>(null)
    val taskLinks: StateFlow<TaskLinkStore?> = _taskLinks.asStateFlow()

    /** Its outputs, read while the Agent page shows. */
    private val _outputs = MutableStateFlow<OutputsStore?>(null)
    val outputs: StateFlow<OutputsStore?> = _outputs.asStateFlow()

    /** Reads the chats; opens the main Chat when no chat is on screen. Throws when the instance cannot answer. */
    suspend fun load() {
        setChats(api.conciergeChats())
        if (_current.value == null) _chats.value.firstOrNull { it.main }?.let { open(it.id) }
        live.subscribe(LiveTopic.STATUS) { event ->
            when (event) {
                // A chat started or stopped: a task card's state may have changed.
                is LiveEvent.Running -> readSessions()
                is LiveEvent.AgentName -> _agentName.value = event.name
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
    }

    /** Reads the chat list again; returns the read. */
    fun refreshChats(): Job = scope.launch { runCatching { setChats(api.conciergeChats()) } }

    fun open(chatId: String) {
        closeTask()
        closeAgentPage()
        if (_current.value?.sessionId == chatId) return
        _current.value?.stop()
        _current.value = ChatStore(chatId, api, live, scope, drafts = drafts).also { it.start() }
        _tasks.value?.stop()
        _tasks.value = TaskListStore(chatId, api, live, scope).also { it.start() }
        _taskLinks.value?.stop()
        _taskLinks.value = TaskLinkStore(chatId, api, live, scope).also { it.start() }
    }

    /** Opens the Agent page of the Concierge chat on screen, on `tab`. */
    fun openAgentPage(tab: AgentTab) {
        val chatId = _current.value?.sessionId ?: return
        if (_outputs.value?.chatId != chatId) {
            _outputs.value?.stop()
            _outputs.value = OutputsStore(chatId, api, live, scope)
        }
        _outputs.value?.start()
        _agentPage.value = tab
    }

    fun closeAgentPage() {
        _agentPage.value = null
        _outputs.value?.stop()
    }

    fun openTask(chatId: String) {
        if (_task.value?.sessionId == chatId) return
        _task.value?.stop()
        _task.value = ChatStore(chatId, api, live, scope, concierge = false, drafts = drafts).also { it.start() }
    }

    fun closeTask() {
        _task.value?.stop()
        _task.value = null
    }

    fun newChat() {
        scope.launch {
            runCatching { api.startTopicChat() }.onSuccess { chat ->
                setChats(listOf(chat) + _chats.value.filter { it.id != chat.id })
                open(chat.id)
            }
        }
    }

    fun foreground(on: Boolean) {
        if (on) {
            live.resume()
            refreshChats()
            // Back in front, the chat opens again: what arrived meanwhile is unread.
            _current.value?.reopen()
        } else {
            live.pause()
            _current.value?.endOpen()
            // Drafts are written before the app may be killed.
            drafts?.writeNow()
        }
    }

    fun close() {
        _current.value?.stop()
        _task.value?.stop()
        _tasks.value?.stop()
        _taskLinks.value?.stop()
        _outputs.value?.stop()
        live.close()
        drafts?.close()
    }

    private fun readAgentName() {
        scope.launch { runCatching { api.agentName() }.onSuccess { _agentName.value = it } }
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

    private fun setChats(chats: List<ConciergeChat>) {
        // The list's activity is a snapshot; a live event already held is newer.
        for (chat in chats) if (chat.id !in activityAt) {
            _activity.value = if (chat.activity == null) _activity.value - chat.id else _activity.value + (chat.id to chat.activity)
        }
        val (main, topics) = chats.partition { it.main }
        // Newest first, as the drawers of the web and iOS list them.
        _chats.value = main + topics.sortedByDescending { it.activityAt ?: "" }
    }
}
