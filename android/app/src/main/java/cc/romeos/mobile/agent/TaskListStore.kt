package cc.romeos.mobile.agent

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatOutput
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.OutputShare
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.LiveEvents
import cc.romeos.mobile.net.LiveTopic
import cc.romeos.mobile.net.TaskGroup
import cc.romeos.mobile.net.TaskRow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The two lists of one chat's Agent page: its tasks, which light its header's dot too, and its outputs, read while the page shows. */
class AgentLists(val tasks: TaskListStore, val outputs: OutputsStore) {
    fun stop() {
        tasks.stop()
        outputs.stop()
    }
}

/** A row's action, and what its row says while it runs. */
enum class TaskAction { Stop, Done, Cancel, Unfollow, Pause, Resume, Delete }

data class TaskListState(
    val groups: List<TaskGroup> = emptyList(),
    val loaded: Boolean = false,
    val failed: Boolean = false,
    /** Rows with an action running, by row key. */
    val pending: Map<String, TaskAction> = emptyMap(),
    /** An action that failed, shown for a moment. */
    val notice: TaskAction? = null,
    val loadingMore: Boolean = false,
) {
    val needsYou: Boolean get() = TaskGroups.needsYou(groups)
}

/**
 * A chat's task list (Tasks on the Agent page, and the dot on the header's Tasks button).
 * Read on open, on `tasks_changed` for the chat and after a reconnect; one read at a time.
 */
class TaskListStore(
    val chatId: String,
    private val api: InstanceApi,
    private val live: LiveEvents,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow(TaskListState())
    val state: StateFlow<TaskListState> = _state.asStateFlow()

    private var subscription: Any? = null
    /** The groups as the last read gave them, before older ended pages join. */
    private var firstPage: List<TaskGroup> = emptyList()
    /** Older ended rows read with Show more, and where the next page starts (null: none read yet). */
    private var olderEnded: List<TaskRow> = emptyList()
    private var olderCursor: String? = null
    private var olderRead = false
    /**
     * Goes up when the first ended page moves (a task ended, rows shifted): older pages read
     * before then would leave gaps or repeats, so they go, and a page still on its way is dropped.
     */
    private var endedGeneration = 0

    fun start() {
        if (subscription != null) return
        subscription = live.subscribe(LiveTopic.tasks(chatId)) { event ->
            when (event) {
                is LiveEvent.TasksChanged -> if (event.chatId == chatId && event.list) read()
                LiveEvent.Reconnected -> read()
                else -> Unit
            }
        }
        read()
    }

    fun stop() {
        subscription?.let(live::unsubscribe)
        subscription = null
    }

    private val reads = ListReads(scope, ::load)
    fun read(): Deferred<Boolean> = reads.read()

    private suspend fun load(): Boolean {
        _state.update { it.copy(failed = false) }
        try {
            val groups = api.taskList(chatId)
            // A first Ended page that moved starts Show more over from the new one.
            if (firstEndedKeys(groups) != firstEndedKeys(firstPage)) {
                endedGeneration++
                olderEnded = emptyList()
                olderCursor = null
                olderRead = false
            }
            firstPage = groups
            publish()
            return true
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            _state.update { it.copy(failed = true) }
            return false
        }
    }

    /** The next page of ended rows. */
    fun loadMore() {
        val cursor = endedCursor() ?: return
        if (_state.value.loadingMore) return
        _state.update { it.copy(loadingMore = true) }
        val generation = endedGeneration
        scope.launch {
            try {
                val page = api.taskList(chatId, endedBefore = cursor).firstOrNull { it.key == "ended" }
                // A refresh moved the first page while this one was on its way: it belongs to a list no longer shown.
                if (generation == endedGeneration) {
                    olderEnded = olderEnded + page?.items.orEmpty()
                    olderCursor = page?.nextCursor
                    olderRead = true
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            }
            _state.update { it.copy(loadingMore = false) }
            publish()
        }
    }

    /** Where the next page of ended rows starts: after the older pages read, else after the first page. */
    private fun endedCursor(): String? =
        if (olderRead) olderCursor else firstPage.firstOrNull { it.key == "ended" }?.nextCursor

    private fun publish() {
        _state.update {
            it.copy(groups = TaskGroups.ordered(withOlderEnded(firstPage, olderEnded, endedCursor())), loaded = true, failed = false)
        }
    }

    /** Whether more ended rows are left to show, and how many. */
    fun moreEnded(): Int {
        val ended = _state.value.groups.firstOrNull { it.key == "ended" } ?: return 0
        if (ended.nextCursor == null) return 0
        return ((ended.total ?: 0) - ended.items.size).coerceIn(0, 20)
    }

    fun act(row: TaskRow, action: TaskAction) {
        val key = key(row)
        _state.update { it.copy(pending = it.pending + (key to action)) }
        scope.launch {
            val ok = runCatching {
                when (row) {
                    is TaskRow.Task -> api.taskAction(chatId, "tasks/${InstanceApi.seg(row.task.id)}/${if (action == TaskAction.Stop) "stop" else "done"}")
                    is TaskRow.Check -> api.taskAction(chatId, "tasks/checks/${InstanceApi.seg(row.check.id)}/cancel")
                    is TaskRow.Follow -> api.taskAction(
                        chatId,
                        "tasks/follows/unfollow",
                        body = JsonObject(mapOf("source" to JsonPrimitive(row.source), "target" to JsonPrimitive(row.target))),
                    )
                    is TaskRow.Routine -> when (action) {
                        TaskAction.Delete -> api.taskAction(chatId, "tasks/routines/${InstanceApi.seg(row.id)}", method = "DELETE")
                        else -> api.taskAction(chatId, "tasks/routines/${InstanceApi.seg(row.id)}/${if (action == TaskAction.Pause) "pause" else "resume"}")
                    }
                }
            }.isSuccess
            read().join()
            _state.update { it.copy(pending = it.pending - key, notice = if (ok) it.notice else action) }
            if (!ok) {
                delay(3_000)
                _state.update { if (it.notice == action) it.copy(notice = null) else it }
            }
        }
    }

    companion object {
        private fun firstEndedKeys(groups: List<TaskGroup>): List<String> =
            groups.firstOrNull { it.key == "ended" }?.items.orEmpty().map(::key)

        /**
         * The groups with the older ended rows read so far under Ended, each row once: a row the
         * latest read holds anywhere (a task that left Ended, one now on the first page) is never
         * also drawn from an older page, as the list keys its rows by identity.
         */
        fun withOlderEnded(groups: List<TaskGroup>, older: List<TaskRow>, cursor: String?): List<TaskGroup> {
            val current = groups.flatMap { group -> group.items.map(::key) }.toSet()
            val extra = older.filter { key(it) !in current }.distinctBy(::key)
            return groups.map { group ->
                if (group.key == "ended") group.copy(items = group.items + extra, nextCursor = cursor) else group
            }
        }

        /** A row's identity in its list. */
        fun key(row: TaskRow): String = when (row) {
            is TaskRow.Task -> "task:${row.task.id}"
            is TaskRow.Check -> "check:${row.check.id}"
            is TaskRow.Follow -> "follow:${row.source}:${row.target}"
            is TaskRow.Routine -> "routine:${row.id}"
        }

        /** The actions a row's menu offers. */
        fun actions(row: TaskRow): List<TaskAction> = when (row) {
            is TaskRow.Task -> when {
                row.task.status == "ended" -> emptyList()
                row.schedule != null -> listOf(TaskAction.Stop)
                else -> listOf(TaskAction.Done, TaskAction.Stop)
            }
            is TaskRow.Check -> listOf(TaskAction.Cancel)
            is TaskRow.Follow -> listOf(TaskAction.Unfollow)
            is TaskRow.Routine -> listOf(if (row.enabled) TaskAction.Pause else TaskAction.Resume, TaskAction.Delete)
        }
    }
}

/** A chat's outputs: read on open, on `outputs_changed` for the chat and after a reconnect. */
class OutputsStore(
    val chatId: String,
    private val api: InstanceApi,
    private val live: LiveEvents,
    private val scope: CoroutineScope,
) {
    data class State(
        val outputs: List<ChatOutput> = emptyList(),
        val indexing: Boolean = false,
        val loaded: Boolean = false,
        val failed: Boolean = false,
        /**
         * The outputs whose share request runs. One runs at a time: until it ends, every row's
         * Share, Update and Stop sharing wait, and only Copy share link stays, so a later share
         * never races an earlier one to the clipboard.
         */
        val sharing: Set<String> = emptySet(),
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()
    private var subscription: Any? = null

    fun start() {
        if (subscription != null) return
        subscription = live.subscribe(LiveTopic.chat(chatId)) { event ->
            when (event) {
                is LiveEvent.OutputsChanged -> if (event.chatId == chatId) read()
                LiveEvent.Reconnected -> read()
                else -> Unit
            }
        }
        read()
    }

    fun stop() {
        subscription?.let(live::unsubscribe)
        subscription = null
    }

    private val reads = ListReads(scope, ::load)
    fun read(): Deferred<Boolean> = reads.read()

    private suspend fun load(): Boolean {
        _state.update { it.copy(failed = false) }
        try {
            val reply = api.outputs(chatId)
            _state.update { it.copy(outputs = reply.outputs, indexing = reply.indexing, loaded = true, failed = false) }
            return true
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            _state.update { it.copy(failed = true) }
            return false
        }
    }

    /**
     * Makes the file's link, or with `update` gives its link a copy of the file as it is now,
     * then reads the list again; answers the link, absolute, or null when it failed. A file
     * that got a link since the list was read answers that link as it is, as the web does. The
     * row shows the link at once, so a read that fails keeps it. It runs in the store's scope,
     * so it ends and the row follows even when the screen that asked has gone.
     */
    fun share(output: ChatOutput, update: Boolean): Deferred<String?> {
        _state.update { it.copy(sharing = it.sharing + output.id) }
        return scope.async { shareNow(output, update) }
    }

    private suspend fun shareNow(output: ChatOutput, update: Boolean): String? {
        try {
            val result = try {
                api.shareOutput(chatId, output.id, update)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                null
            }
            if (result != null) patch(output.id) { it.copy(share = OutputShare(result.id, result.url, stale = false)) }
            read().await()
            return result?.let { url(it.url) }
        } finally {
            _state.update { it.copy(sharing = it.sharing - output.id) }
        }
    }

    /**
     * Revokes the file's link, then reads the list again. A link the instance no longer knows was
     * revoked already. It runs in the store's scope, as `share` does.
     */
    fun stopSharing(output: ChatOutput): Deferred<Boolean> {
        val link = output.share ?: return CompletableDeferred(false)
        _state.update { it.copy(sharing = it.sharing + output.id) }
        return scope.async { stopSharingNow(output, link) }
    }

    private suspend fun stopSharingNow(output: ChatOutput, link: OutputShare): Boolean {
        try {
            val stopped = try {
                api.revokeShare(link.id)
                true
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                e is ApiException && e.status == 404
            }
            // The rows drop the link at once, so a read that fails keeps it gone.
            if (stopped) {
                _state.update { state -> state.copy(outputs = state.outputs.map { if (it.share?.id == link.id) it.copy(share = null) else it }) }
            }
            read().await()
            return stopped
        } finally {
            _state.update { it.copy(sharing = it.sharing - output.id) }
        }
    }

    /** A link's `url` on the instance, made absolute against its origin. */
    fun url(path: String): String = if ("://" in path) path else InstanceApi.originOf(api.originUrl) + path

    private fun patch(id: String, change: (ChatOutput) -> ChatOutput) {
        _state.update { state -> state.copy(outputs = state.outputs.map { if (it.id == id) change(it) else it }) }
    }
}

/** A change can arrive during a read. Read once more for all such changes and report the final result to a pull. */
private class ListReads(private val scope: CoroutineScope, private val load: suspend () -> Boolean) {
    private var reading: Deferred<Boolean>? = null
    private var readAgain = false

    fun read(): Deferred<Boolean> {
        reading?.takeIf { it.isActive }?.let {
            readAgain = true
            return it
        }
        return scope.async {
            var success: Boolean
            do {
                readAgain = false
                success = load()
            } while (readAgain)
            success
        }.also { reading = it }
    }
}
