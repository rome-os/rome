package cc.romeos.mobile.agent

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.TaskLinkInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * What the task links of one Concierge chat show: each task chat's live name and status
 * (docs/domains/chats.md#task-link), as the iOS app's `TaskLinkStore` reads them. The chat's
 * messages watch the task chats they name while they are drawn; a new one is read alone, and a
 * read answers for many. A task may come from any of the owner's Concierge chats. While the chat
 * is open, its `tasks_changed` events, which fire on any of its owner's tasks, read again the drawn
 * task chats they name, so a chip moves as its task chat runs. Runs on the scope's one thread.
 */
class TaskLinkStore(
    val chatId: String,
    private val api: InstanceApi,
    private val live: LiveEvents,
    private val scope: CoroutineScope,
) {
    private val _info = MutableStateFlow<Map<String, TaskLinkInfo>>(emptyMap())
    /** The task chats read so far, by id. One a read did not answer for is none of this chat's owner's: its link reads as plain text. */
    val info: StateFlow<Map<String, TaskLinkInfo>> = _info.asStateFlow()

    /** Every id a read answered for. */
    private val asked = mutableSetOf<String>()
    /** The ids drawn now, with how many texts draw each. */
    private val watched = mutableMapOf<String, Int>()
    /** Ids read before that may have changed since, while not drawn: read again once drawn. */
    private val stale = mutableSetOf<String>()
    /** Ids to read once the read on its way ends. */
    private val due = mutableSetOf<String>()
    /** The ids of the read on its way, and those of them a change named meanwhile. */
    private val inFlight = mutableSetOf<String>()
    private val changedInFlight = mutableSetOf<String>()
    private var reading: Job? = null
    private var subscription: Any? = null

    /** Listens for the chat's task changes. */
    fun start() {
        if (subscription != null) return
        subscription = live.subscribe(LiveTopic.tasks(chatId)) { event ->
            when (event) {
                is LiveEvent.TasksChanged -> if (event.chatId == chatId) changed(event.taskIds)
                // Changes may have been missed: any may have changed.
                LiveEvent.Reconnected -> changed(null)
                else -> Unit
            }
        }
    }

    fun stop() {
        subscription?.let(live::unsubscribe)
        subscription = null
    }

    /** A text draws these task chats: each is read now unless it was read and has not changed since. */
    fun watch(ids: Set<String>) {
        for (id in ids) watched[id] = (watched[id] ?: 0) + 1
        ask(ids.filter { it !in asked || it in stale }.toSet())
    }

    /** A text no longer draws them. */
    fun unwatch(ids: Set<String>) {
        for (id in ids) {
            val left = (watched[id] ?: 1) - 1
            if (left > 0) watched[id] = left else watched.remove(id)
        }
    }

    /** Tasks `taskIds` changed, or any when null: the drawn ones are read again, the rest once drawn. */
    internal fun changed(taskIds: List<String>?) {
        val named = taskIds?.toSet()
        for (id in named ?: (asked + inFlight)) {
            if (id !in asked && id !in inFlight) continue
            stale += id
            // What the read on its way answers may be older than this change.
            if (id in inFlight) changedInFlight += id
        }
        ask(watched.keys.filter { named?.contains(it) ?: true }.toSet())
    }

    private fun ask(ids: Set<String>) {
        if (ids.isEmpty()) return
        due += ids
        read()
    }

    /** Reads what is due, one read at a time; what comes due meanwhile follows. */
    private fun read() {
        if (reading?.isActive == true) return
        reading = scope.launch {
            while (due.isNotEmpty()) {
                val ids = due.sorted()
                due.clear()
                for (page in ids.chunked(PAGE)) {
                    inFlight += page
                    try {
                        val found = api.taskLinks(chatId, page)
                        _info.value = _info.value - page.toSet() + found.associateBy { it.id }
                        asked += page
                        stale -= page.toSet() - changedInFlight
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        // Each is read again once drawn again.
                        stale += page
                    }
                    inFlight -= page.toSet()
                    changedInFlight -= page.toSet()
                }
            }
        }
    }

    companion object {
        /** The most ids one read asks for, so its address stays short (`TASK_LINKS_PAGE`). */
        const val PAGE = 100
    }
}
