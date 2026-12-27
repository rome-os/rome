package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ConciergeChat
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * The newest messages of the main Chat and each topic chat, kept on this phone, per Rome, so a
 * chat shows its last page at once when it opens again, offline too (TranscriptCache on iOS).
 * Task chats are not kept. Beside them, what the Rome's last open read ([Launch]): a cached
 * launch shows it at once, and the reads after it replace it.
 *
 * One JSON file per chat beside the drafts, in a folder Android never backs up. A copy older
 * than [MAX_AGE_MS], in another format, or for another chat is thrown away when read. Writes
 * wait a moment and run on one thread shared by every Rome, in the order they were asked for,
 * so the sign-out wipe queued after them always lands last. Once closed, the cache takes no
 * more writes, so a late read of a chat never brings it back after the wipe.
 */
class TranscriptCache(
    val root: File,
    val instance: String,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** The newest messages of each chat not yet written. */
    private val pending = ConcurrentHashMap<String, List<ChatMessage>>()
    private val debounce = ConcurrentHashMap<String, Job>()
    private val closed = AtomicBoolean(false)

    // Reading

    /** The chat's kept messages, oldest first; null when none are fit to show. Read off the main thread. */
    suspend fun messages(chat: String): List<ChatMessage>? {
        pending[chat]?.let { return it }
        if (closed.get()) return null
        val file = file(chat)
        val kept = withContext(disk) { read(file, chat, now()) }
        // A save while it read is newer than the file.
        pending[chat]?.let { return it }
        return kept?.messages?.takeIf { it.isNotEmpty() }
    }

    /** What the Rome's last open read; null when nothing was kept. */
    suspend fun launch(): Launch? {
        if (closed.get()) return null
        val file = File(folder, LAUNCH)
        return withContext(disk) { runCatching { json.decodeFromString(Launch.serializer(), file.readText()) }.getOrNull() }
    }

    // Writing

    /** A chat deleted for good: its kept messages go, after the writes before. */
    fun remove(chat: String) {
        debounce.remove(chat)?.cancel()
        pending.remove(chat)
        val file = file(chat)
        onDisk { file.delete() }
    }

    /** Keeps the chat's newest [KEEP] messages, written a moment later. */
    fun save(chat: String, messages: List<ChatMessage>) {
        if (closed.get()) return
        pending[chat] = messages.takeLast(KEEP)
        debounce.remove(chat)?.cancel()
        debounce[chat] = scope.launch {
            delay(SAVE_DELAY_MS)
            commit(chat)
        }
    }

    /** Keeps what the Rome's open read, for the next launch to show before it reads again. */
    fun keepLaunch(launch: Launch) {
        val folder = folder
        onDisk { atomically(File(folder.apply { mkdirs() }, LAUNCH)) { it.writeText(json.encodeToString(Launch.serializer(), launch)) } }
    }

    /** Writes every waiting save now: the app goes to the background, or the Rome closes. */
    fun flush() {
        for (chat in pending.keys.toList()) commit(chat)
    }

    /** No more writes: the account signed out, another Rome opened, or the app closed. What waits is written first. */
    fun close() {
        flush()
        closed.set(true)
    }

    private fun commit(chat: String) {
        debounce.remove(chat)?.cancel()
        val messages = pending.remove(chat) ?: return
        val file = file(chat)
        val savedAt = now()
        // Encoded on the disk's thread too: fifty messages take a while.
        onDisk {
            file.parentFile?.mkdirs()
            atomically(file) { it.writeText(json.encodeToString(Snapshot.serializer(), Snapshot(FORMAT, savedAt, chat, messages))) }
        }
    }

    // Files

    private val folder: File get() = File(root, DraftStore.safe(instance))

    private fun file(chat: String) = File(folder, DraftStore.safe(chat) + ".json")

    /** Queues disk work, unless the cache is closed. */
    private fun onDisk(work: () -> Unit) {
        if (closed.get()) return
        diskScope.launch { runCatching(work) }
    }

    @Serializable
    internal class Snapshot(val format: Int, val savedAt: Long, val chatId: String, val messages: List<ChatMessage>)

    /**
     * What a Rome's last open read, for a cached launch: the chat list (its activity left out, which
     * is only true now), whether the Rome takes dictation and voice conversations, and the agent's name.
     */
    @Serializable
    data class Launch(val chats: List<ConciergeChat> = emptyList(), val voiceInput: Boolean = false, val agentName: String? = null, val voiceConversation: Boolean = false) {
        val mainChat: String? get() = chats.firstOrNull { it.main }?.id
    }

    companion object {
        const val FORMAT = 1
        /** How many of a chat's newest messages are kept. */
        const val KEEP = 50
        /** How long a kept copy is shown: three days. */
        const val MAX_AGE_MS = 3L * 24 * 3600 * 1000
        const val SAVE_DELAY_MS = 800L
        private const val LAUNCH = "launch.json"

        private val json = Json { ignoreUnknownKeys = true }

        /** Every transcript file of every Rome, one at a time, in order. */
        private val disk = Executors.newSingleThreadExecutor { Thread(it, "rome-transcripts").apply { isDaemon = true } }.asCoroutineDispatcher()
        private val diskScope = CoroutineScope(SupervisorJob() + disk)

        /** Sign-out: every Rome's chats, after any write already asked for. */
        fun removeAll(root: File) {
            diskScope.launch { root.deleteRecursively() }
        }

        /** A Rome moved to another address: its kept chats go with it, after the writes before. */
        fun moveInstance(root: File, from: String, to: String) {
            diskScope.launch { DraftStore.moveFolder(File(root, DraftStore.safe(from)), File(root, DraftStore.safe(to))) }
        }

        /** Chats of Romes the account no longer has. Local ones stay. */
        fun removeInstances(root: File, keeping: Set<String>) {
            val kept = keeping.map(DraftStore::safe).toSet()
            val local = DraftStore.safe(DraftStore.localInstance(""))
            diskScope.launch {
                root.listFiles()?.filter { it.name !in kept && !it.name.startsWith(local) }?.forEach { it.deleteRecursively() }
            }
        }

        /** Waits for the disk work asked for so far; tests read after it. */
        internal suspend fun settle() = withContext(disk) {}

        /** Holds the disk until the latch opens; tests land a read of the chat before the kept copy. */
        internal fun holdDisk(): java.util.concurrent.CountDownLatch =
            java.util.concurrent.CountDownLatch(1).also { latch -> diskScope.launch { latch.await(10, java.util.concurrent.TimeUnit.SECONDS) } }

        /** A kept copy fit to show: another format, another chat, too old, or unreadable, and the file goes. */
        private fun read(file: File, chat: String, now: Long): Snapshot? {
            if (!file.exists()) return null
            val snapshot = runCatching { json.decodeFromString(Snapshot.serializer(), file.readText()) }.getOrNull()
            if (snapshot == null || snapshot.format != FORMAT || snapshot.chatId != chat || now - snapshot.savedAt >= MAX_AGE_MS) {
                file.delete()
                return null
            }
            return snapshot
        }

        private fun atomically(file: File, write: (File) -> Unit) {
            val temp = File(file.parentFile, file.name + ".tmp")
            write(temp)
            if (!temp.renameTo(file)) {
                file.delete()
                if (!temp.renameTo(file)) throw java.io.IOException("cannot write ${file.name}")
            }
        }
    }
}
