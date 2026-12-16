package cc.romeos.mobile.chat

import cc.romeos.mobile.net.OutgoingFile
import java.io.File
import java.net.URLEncoder
import java.util.UUID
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

/** What the guardian left in a chat's composer: the text, the picked files, and the message it replies to. */
data class Draft(val text: String, val files: List<PickedFile>, val replyTo: Quote? = null) {
    /** Nothing worth keeping: no text and no file. */
    val isEmpty: Boolean get() = text.isBlank() && files.isEmpty()
}

/**
 * One draft per chat of one Rome, kept on this phone only (DraftStore on iOS).
 *
 * Each chat has a live slot, saved a moment after each edit, and a slot per message being
 * sent, removed once the server takes it. A send that fails, or is cut off when the app is
 * killed, comes back into the composer the next time the chat opens: unsent slots merge
 * into the live one, oldest first, and from then on the live slot is the only draft. Files
 * are kept beside the text, in a folder Android never backs up.
 *
 * All disk work runs on one thread, in the order it was asked for, so a late save can never
 * bring back a draft that was sent or discarded. Once the store is closed its disk work does
 * nothing, so nothing comes back after the sign-out wipe either.
 *
 * `shown`: where a restored picture is copied for the composer and the pending bubble to
 * draw, as the picker's own address is gone after a restart.
 */
class DraftStore(
    val root: File,
    val instance: String,
    private val scope: CoroutineScope,
    private val shown: File,
) {
    /** Sends of this chat screen still going or failed: their bubble shows, so they do not come back as a draft too. */
    private val unsettled = mutableSetOf<String>()
    /** The latest composer of each chat not yet written. */
    private val pending = mutableMapOf<String, Draft>()
    private val debounce = mutableMapOf<String, Job>()
    private val closed = AtomicBoolean(false)

    init {
        // Nothing on screen draws a copy made for an earlier store.
        onDisk { shown.deleteRecursively() }
    }

    // Reading

    /**
     * The chat's draft. Unsent slots merge into it, oldest first, except ones whose message is
     * already among `sent` (the ids of the guardian's messages the chat shows); pictures past
     * four stay in a slot of their own for later.
     */
    suspend fun load(chat: String, sent: Set<String> = emptySet()): Draft? {
        pending[chat]?.let { return it }
        val skip = unsettled.toSet()
        val folder = folder(chat)
        return value(null) { restore(folder, skip, sent) }
    }

    // Writing

    /** Keeps the composer as it is, written a moment later; an empty one clears the live slot. */
    fun save(chat: String, draft: Draft) {
        pending[chat] = draft
        debounce.remove(chat)?.cancel()
        debounce[chat] = scope.launch {
            delay(SAVE_DELAY_MS)
            commit(chat)
        }
    }

    /** Writes every pending save now, without the wait: the chat is left or the app goes to the background. */
    fun writeNow() {
        for (chat in pending.keys.toList()) commit(chat)
    }

    /** Writes every pending save now, and waits for the disk. */
    suspend fun flush() {
        writeNow()
        value(Unit) {}
    }

    /**
     * A message is going out: kept until `delivered`. `fromComposer`: it came out of the
     * composer just now, so the live slot goes at once, with no wait a kill could cut off.
     */
    fun sending(chat: String, inputId: String, text: String, files: List<PickedFile>, replyTo: Quote?, fromComposer: Boolean) {
        unsettled += inputId
        val folder = folder(chat)
        if (fromComposer) {
            debounce.remove(chat)?.cancel()
            pending.remove(chat)
        }
        onDisk {
            if (fromComposer) File(folder, LIVE).deleteRecursively()
            // With the reply it was for, so a relaunch takes it back there.
            write(File(folder, SENDING + safe(inputId)), Draft(text, files, replyTo))
        }
    }

    /** The server took the message, or it was sent again under another id. */
    fun delivered(chat: String, inputId: String) {
        unsettled -= inputId
        val folder = folder(chat)
        onDisk {
            File(folder, SENDING + safe(inputId)).deleteRecursively()
            removeIfEmpty(folder)
        }
    }

    /** A failed send's bubble left the screen: the next time the chat opens, it comes back into the composer. */
    fun release(inputId: String) {
        unsettled -= inputId
    }

    /** No more disk work: the account signed out or another Rome opened. */
    fun close() {
        for (job in debounce.values) job.cancel()
        debounce.clear()
        pending.clear()
        closed.set(true)
    }

    // Plumbing

    private fun commit(chat: String) {
        debounce.remove(chat)?.cancel()
        val draft = pending.remove(chat) ?: return
        val folder = folder(chat)
        onDisk {
            val live = File(folder, LIVE)
            if (draft.isEmpty) {
                live.deleteRecursively()
                removeIfEmpty(folder)
            } else {
                write(live, draft)
            }
        }
    }

    private fun folder(chat: String) = File(File(root, safe(instance)), safe(chat))

    private fun onDisk(work: () -> Unit) {
        diskScope.launch { if (!closed.get()) work() }
    }

    private suspend fun <T> value(fallback: T, work: () -> T): T =
        withContext(disk) { if (closed.get()) fallback else work() }

    /** The live draft with every unsent slot merged in, oldest first. Runs on the disk thread. */
    private fun restore(folder: File, skip: Set<String>, sent: Set<String>): Draft? {
        val live = File(folder, LIVE)
        val own = read(live)
        val going = skip.map(::safe).toSet()
        val stored = sent.map(::safe).toSet()
        val slots = (folder.listFiles() ?: emptyArray())
            .filter { it.name.startsWith(SENDING) && it.name.removePrefix(SENDING) !in going }
            .sortedBy { File(it, MANIFEST).lastModified() }
        if (slots.isEmpty()) return own
        val drafts = listOfNotNull(own).toMutableList()
        for (slot in slots) {
            // The server has the message already (the answer to its POST was lost): it stores it under the slot's id.
            val draft = read(slot)?.takeIf { slot.name.removePrefix(SENDING) !in stored }
            slot.deleteRecursively()
            if (draft != null) drafts += draft
        }
        val all = merged(drafts)
        if (all.isEmpty) {
            live.deleteRecursively()
            removeIfEmpty(folder)
            return null
        }
        // Pictures past four wait in their own slot for the next draft.
        val (kept, rest) = fitting(all.files)
        val draft = all.copy(files = kept, replyTo = replyOf(drafts))
        write(live, draft)
        if (rest.isNotEmpty()) write(File(folder, SENDING + "kept-" + UUID.randomUUID()), Draft("", rest))
        return draft
    }

    /** Writes a slot: each file named by its id, written once; typing rewrites only the small manifest. */
    private fun write(slot: File, draft: Draft) {
        try {
            slot.mkdirs()
            val wanted = draft.files.map { safe(it.id) }.toSet()
            slot.listFiles()?.filter { it.name != MANIFEST && it.name !in wanted }?.forEach { it.delete() }
            for (picked in draft.files) {
                val file = File(slot, safe(picked.id))
                if (!file.exists()) atomically(file) { it.writeBytes(picked.file.bytes) }
            }
            val manifest = Manifest(
                text = draft.text,
                files = draft.files.map { FileEntry(it.id, it.file.name, it.file.mimeType) },
                reply = draft.replyTo?.let { ReplyEntry(it.messageId, it.author, it.name, it.text) },
            )
            atomically(File(slot, MANIFEST)) { it.writeText(json.encodeToString(Manifest.serializer(), manifest)) }
        } catch (_: Exception) {
            // A draft that cannot be written is lost, as it was before drafts.
        }
    }

    /** A slot's draft; a restored picture is copied where the composer can draw it. */
    private fun read(slot: File): Draft? {
        val manifest = runCatching { json.decodeFromString(Manifest.serializer(), File(slot, MANIFEST).readText()) }.getOrNull() ?: return null
        val files = manifest.files.mapNotNull { entry ->
            val file = File(slot, safe(entry.id))
            val bytes = runCatching { file.readBytes() }.getOrNull() ?: return@mapNotNull null
            // Only a picture is drawn from its address; another file shows by its name.
            val address = if (Upload(entry.name, "").isImage) {
                val copy = File(shown, safe(entry.id))
                if (!copy.exists()) runCatching { shown.mkdirs(); copy.writeBytes(bytes) }
                "file://" + copy.absolutePath
            } else {
                ""
            }
            PickedFile(OutgoingFile(entry.name, entry.mimeType, bytes), address, id = entry.id)
        }
        val reply = manifest.reply?.let { Quote(it.messageId, it.author, it.name, it.text) }
        return Draft(manifest.text, files, reply)
    }

    @Serializable
    private class Manifest(val text: String, val files: List<FileEntry> = emptyList(), val reply: ReplyEntry? = null)

    @Serializable
    private class FileEntry(val id: String, val name: String, val mimeType: String)

    @Serializable
    private class ReplyEntry(val messageId: String, val author: String? = null, val name: String? = null, val text: String = "")

    companion object {
        const val SAVE_DELAY_MS = 300L
        /** Up to this many pictures go with one message, as the composer allows. */
        const val PHOTO_LIMIT = 4
        private const val LIVE = "live"
        private const val SENDING = "sending-"
        private const val MANIFEST = "draft.json"
        /** Where a Rome opened past Rome Cloud (debug builds) keeps its drafts: never swept by Cloud's list. */
        private const val LOCAL_PREFIX = "local-"

        private val json = Json { ignoreUnknownKeys = true }

        /** Every draft file of every store, one at a time, in order. */
        private val disk = Executors.newSingleThreadExecutor { Thread(it, "rome-drafts") }.asCoroutineDispatcher()
        private val diskScope = CoroutineScope(SupervisorJob() + disk)

        /** The draft instance of a Rome opened past Rome Cloud. */
        fun localInstance(host: String) = LOCAL_PREFIX + host

        /** Sign-out: every Rome's drafts, after any disk work already asked for. */
        fun removeAll(root: File, shown: File) {
            diskScope.launch {
                root.deleteRecursively()
                shown.deleteRecursively()
            }
        }

        /** Drafts of Romes the account no longer has. Local ones stay. */
        fun removeInstances(root: File, keeping: Set<String>) {
            val kept = keeping.map(::safe).toSet()
            diskScope.launch {
                root.listFiles()?.filter { it.name !in kept && !it.name.startsWith(safe(LOCAL_PREFIX)) }?.forEach { it.deleteRecursively() }
            }
        }

        /** Texts joined by a blank line, files in order. */
        internal fun merged(drafts: List<Draft>): Draft = Draft(
            text = drafts.map { it.text.trim() }.filter { it.isNotEmpty() }.joinToString("\n\n"),
            files = drafts.flatMap { it.files },
        )

        /** The reply a merged draft goes back to: only when everything in it replied to that one message. */
        internal fun replyOf(drafts: List<Draft>): Quote? {
            val parts = drafts.filter { !it.isEmpty }
            val first = parts.firstOrNull()?.replyTo ?: return null
            return first.takeIf { parts.all { it.replyTo?.messageId == first.messageId } }
        }

        /** The files a message takes: every file, and pictures up to four; the rest wait. */
        internal fun fitting(files: List<PickedFile>): Pair<List<PickedFile>, List<PickedFile>> {
            var pictures = 0
            return files.partition { !Upload(it.file.name, "").isImage || ++pictures <= PHOTO_LIMIT }
        }

        /** A folder name from a host or an id: letters, digits, - and _ stay; everything else is percent-encoded. */
        fun safe(name: String): String {
            val encoded = URLEncoder.encode(name, "UTF-8").replace("+", "%20").replace(".", "%2E").replace("*", "%2A")
            return encoded.ifEmpty { "_" }
        }

        private fun removeIfEmpty(dir: File) {
            if (dir.list()?.isEmpty() == true) dir.delete()
        }

        private fun atomically(file: File, write: (File) -> Unit) {
            val temp = File(file.parentFile, file.name + ".tmp")
            write(temp)
            if (!temp.renameTo(file)) {
                file.delete()
                temp.renameTo(file)
            }
        }
    }
}
