package cc.romeos.mobile.chat

import androidx.annotation.VisibleForTesting
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.WorkingFolder
import java.io.File
import java.io.IOException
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

/** A chat's unsent messages, merged oldest first, and the slots they came from (`slots` also names ones that got through). */
class Unsent(val draft: Draft, val slots: List<String>)

/**
 * One draft per chat of one Rome, kept on this phone only (DraftStore on iOS).
 *
 * Each chat has a live slot, saved a moment after each edit, and a slot per message being
 * sent, removed once the server takes it. The live slot never holds a sent message, so it
 * comes back the moment the chat opens (`live`). A send that fails, or is cut off when the
 * app is killed, comes back once the chat's messages are read and show it did not get through
 * (`unsent`): it merges into what the composer holds, and from then on the live slot is the
 * only draft (`adopt`). Files are kept beside the text, in a folder Android never backs up.
 *
 * All disk work runs on one thread, in the order it was asked for, so a late save can never
 * bring back a draft that was sent or discarded. Sending moves the saved directory. When
 * a move fails the old slot stays until a replacement is written or the server accepts the
 * message. Closing the store stops new writes. Already submitted uploads can still clean up.
 *
 * The working files live outside the slots. Moving a draft or clearing the field cannot
 * remove a file that an upload, a preview or a retry still needs.
 */
class DraftStore(
    val root: File,
    val instance: String,
    private val scope: CoroutineScope,
    private val shown: File,
    private val onSaveFailure: () -> Unit = {},
) {
    /** Sends of this chat screen still going or failed: their bubble shows, so they do not come back as a draft too. */
    private val unsettled = mutableSetOf<String>()
    /** The latest composer of each chat not yet written. */
    private val pending = mutableMapOf<String, Draft>()
    private val debounce = mutableMapOf<String, Job>()
    private val closed = AtomicBoolean(false)
    private val working = File(shown, runPrefix + UUID.randomUUID())

    init {
        // Another workspace may still be uploading. Only clean up after an earlier process here.
        onDisk { shown.listFiles()?.filterNot { it.name.startsWith(runPrefix) }?.forEach { it.deleteRecursively() } }
    }

    // Reading

    /** The chat's draft as the composer left it: the unwritten save, else the live slot. Needs nothing from the server. */
    suspend fun live(chat: String): Draft? {
        pending[chat]?.let { return it }
        val live = File(folder(chat), LIVE)
        return restore { copies ->
            val retained = unwritten[live]?.draft
            if (retained != null && !persist(live, retained, retry = true)) {
                // The editor takes the original working files back until storage recovers.
                retained.files.forEach { deferredDeletes.remove(it.file.content) }
                retained
            } else {
                read(live, copies)
            }
        }
    }

    /** The caller owns the new files only once the whole read returns, including the hop back to the UI. */
    private suspend fun <T> restore(load: (MutableList<File>) -> T?): T? {
        val copies = mutableListOf<File>()
        try {
            return value(null) { load(copies) }
        } catch (e: Exception) {
            diskScope.launch { copies.forEach { it.delete() } }
            throw e
        }
    }

    /**
     * The chat's unsent messages, oldest first, for once its messages are read: a slot whose
     * message is among `sent` (the ids of the guardian's messages the chat holds) got through
     * and brings nothing back, and a send whose bubble still shows is left alone. Null when
     * there are none. Nothing is removed until `adopt`.
     */
    suspend fun unsent(chat: String, sent: Set<String>): Unsent? {
        val going = unsettled.map(::safe).toSet()
        val stored = sent.map(::safe).toSet()
        val folder = folder(chat)
        return restore { copies ->
            val adopted = unwritten[File(folder, LIVE)]?.replaced.orEmpty()
            val slots = (folder.listFiles() ?: emptyArray())
                .filter { it.name.startsWith(SENDING) && it.name !in adopted && it.name.removePrefix(SENDING) !in going }
                .sortedBy { File(it, MANIFEST).lastModified() }
            if (slots.isEmpty()) return@restore null
            val drafts = slots.filter { it.name.removePrefix(SENDING) !in stored }.mapNotNull { read(it, copies) }
            Unsent(merged(drafts).copy(replyTo = replyOf(drafts)), slots.map { it.name })
        }
    }

    /**
     * The composer took the unsent messages in: `draft` becomes the live slot, pictures and videos past four
     * wait in a slot of their own, and only once both are written do the `slots` go. Returns
     * what the composer shows.
     */
    fun adopt(chat: String, draft: Draft, slots: List<String>): Draft {
        debounce.remove(chat)?.cancel()
        pending.remove(chat)
        val (kept, rest) = fitting(draft.files)
        val fitted = draft.copy(files = kept)
        val folder = folder(chat)
        onDisk {
            val live = File(folder, LIVE)
            val restKept = rest.isEmpty() || write(File(folder, SENDING + "kept-" + UUID.randomUUID()), Draft("", rest))
            if (restKept) persist(live, fitted, slots)
            removeIfEmpty(folder)
        }
        discard(rest)
        return fitted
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
     * A retry goes under the same id and writes the same slot again, which keeps what it
     * held when it cannot be written.
     */
    fun sending(chat: String, inputId: String, text: String, files: List<PickedFile>, replyTo: Quote?, fromComposer: Boolean) {
        unsettled += inputId
        val folder = folder(chat)
        if (fromComposer) {
            debounce.remove(chat)?.cancel()
            pending.remove(chat)
        }
        onDisk {
            val draft = Draft(text, files, replyTo)
            val live = File(folder, LIVE)
            val name = SENDING + safe(inputId)
            val sending = File(folder, name)
            val ownsLive = fromComposer || awaitingDelivery[live] == inputId
            if (ownsLive) {
                // Include edits still in the debounce window before moving the whole slot.
                if (!persist(live, draft, sending = sending)) awaitingDelivery[live] = inputId
            } else {
                // A new chat inherits the blank page's slot. A retry already has its own.
                val first = File(folder(Workspace.NEW_CHAT), name)
                if (chat != Workspace.NEW_CHAT && File(first, MANIFEST).isFile && !sending.exists()) {
                    folder.mkdirs()
                    if (first.renameTo(sending)) {
                        removeIfEmpty(first.parentFile!!)
                        return@onDisk
                    }
                }
                if (write(sending, draft) && chat != Workspace.NEW_CHAT) retire(Workspace.NEW_CHAT, inputId)
            }
        }
    }

    /** A POST can finish after its workspace closes. Only remove this send's slots. */
    fun delivered(chat: String, inputId: String) {
        unsettled -= inputId
        diskScope.launch {
            retire(chat, inputId)
            if (chat != Workspace.NEW_CHAT) retire(Workspace.NEW_CHAT, inputId)
        }
    }

    private fun retire(chat: String, inputId: String) {
        val folder = folder(chat)
        val live = File(folder, LIVE)
        if (awaitingDelivery[live] == inputId) persist(live, Draft("", emptyList()))
        File(folder, SENDING + safe(inputId)).deleteRecursively()
        removeIfEmpty(folder)
    }

    /**
     * A blank page's first messages did not start its chat: they go back into its composer
     * (takeBack on iOS). The live slot takes them, before what was typed meanwhile, and only
     * once it is written do their own slots go.
     */
    fun takeBack(chat: String, inputIds: List<String>, draft: Draft) {
        unsettled -= inputIds.toSet()
        debounce.remove(chat)?.cancel()
        pending.remove(chat)
        val folder = folder(chat)
        onDisk {
            val live = File(folder, LIVE)
            persist(live, draft, inputIds.map { SENDING + safe(it) })
        }
    }

    /** A failed send's bubble left the screen: the next time the chat opens, it comes back into the composer. */
    fun release(inputId: String) {
        unsettled -= inputId
        diskScope.launch { awaitingDelivery.values.remove(inputId) }
    }

    // A new topic chat's working folders

    /**
     * The working folders a new topic chat's blank page picked, kept beside the drafts until its
     * first message starts the chat with them (NewTopicFolders on iOS), and wiped with them.
     */
    suspend fun newTopicFolders(): List<WorkingFolder> = value(emptyList()) {
        runCatching { json.decodeFromString(FOLDERS, newTopicFile().readText()) }.getOrDefault(emptyList())
    }

    fun keepNewTopicFolders(folders: List<WorkingFolder>) {
        val file = newTopicFile()
        onDisk {
            if (folders.isEmpty()) {
                file.delete()
            } else {
                runCatching {
                    file.parentFile?.mkdirs()
                    atomically(file) { it.writeText(json.encodeToString(FOLDERS, folders)) }
                }
            }
        }
    }

    private fun newTopicFile() = File(File(root, safe(instance)), NEW_TOPIC_FOLDERS)

    /**
     * No more disk work: the account signed out, another Rome opened, or the app closed. What
     * the composer holds is written first; work already queued still runs, and a sign-out wipe
     * queued after it removes it all.
     */
    fun close() {
        writeNow()
        // Uploads can outlive a workspace switch. Their completion removes the last files.
        onDisk { removeIfEmpty(working) }
        closed.set(true)
    }

    // Plumbing

    private fun commit(chat: String) {
        debounce.remove(chat)?.cancel()
        val draft = pending.remove(chat) ?: return
        onDisk { persist(File(folder(chat), LIVE), draft) }
    }

    /** On a failed write the working files are the only copy. Keep them reachable across workspace changes. */
    private fun persist(
        live: File,
        draft: Draft,
        replaced: List<String> = emptyList(),
        retry: Boolean = false,
        sending: File? = null,
    ): Boolean {
        if (!retry) awaitingDelivery.remove(live)
        val previous = unwritten[live]
        val retired = previous?.replaced.orEmpty() + replaced
        val saved = if (draft.isEmpty) live.deleteRecursively() else write(live, draft)
        // Moving a saved directory needs no extra space for the attachments. A blocked
        // live slot may still allow writing directly to the sending slot.
        val handedOff = sending != null && (
            (saved && !sending.exists() && live.renameTo(sending)) || write(sending, draft)
        )
        if (saved || handedOff) {
            if (handedOff && live.exists()) live.deleteRecursively()
            forgetUnwritten(live)
            for (name in retired) File(live.parentFile, name).deleteRecursively()
            removeIfEmpty(live.parentFile!!)
        } else {
            unwritten[live] = Unsaved(draft, retired)
            if (previous == null) scope.launch { onSaveFailure() }
            previous?.draft?.files?.forEach { releaseIfUnused(it.file.content) }
        }
        return if (sending == null) saved else handedOff
    }

    private fun folder(chat: String) = File(File(root, safe(instance)), safe(chat))

    /** Queues disk work, unless the store is closed. */
    @VisibleForTesting
    internal fun onDisk(work: () -> Unit) {
        if (closed.get()) return
        diskScope.launch { work() }
    }

    private suspend fun <T> value(fallback: T, work: () -> T): T =
        if (closed.get()) fallback else withContext(disk) { work() }

    /**
     * Writes a slot: each file named by its id, written once; typing rewrites only the small
     * manifest. False when it could not be written (a full disk), so the slot it replaces stays.
     */
    private fun write(slot: File, draft: Draft): Boolean =
        try {
            slot.mkdirs()
            val wanted = draft.files.map { safe(it.id) }.toSet()
            for (picked in draft.files) {
                val file = File(slot, safe(picked.id))
                if (!file.exists()) atomically(file) { picked.file.content.copyTo(it, overwrite = true) }
            }
            val manifest = Manifest(
                text = draft.text,
                files = draft.files.map { FileEntry(it.id, it.file.name, it.file.mimeType) },
                reply = draft.replyTo?.let { ReplyEntry(it.messageId, it.author, it.name, it.text) },
            )
            val metadata = File(slot, MANIFEST)
            val encoded = json.encodeToString(Manifest.serializer(), manifest)
            if (!metadata.isFile || metadata.readText() != encoded) atomically(metadata) { it.writeText(encoded) }
            slot.listFiles()?.filter { it.name != MANIFEST && it.name !in wanted }?.forEach { it.delete() }
            true
        } catch (_: Exception) {
            false
        }

    suspend fun workingFile(): File? = try {
        reserveFiles(1).single()
    } catch (_: IOException) {
        null
    }

    /** Reserve the entire resend before its first download. Close can then remove only empty directories. */
    internal suspend fun reserveFiles(count: Int): List<File> = restore { targets ->
        if (closed.get()) return@restore null
        if (!working.isDirectory && !working.mkdirs()) throw IOException("Cannot prepare attachments")
        repeat(count) { targets.add(File.createTempFile("attachment-", null, working)) }
        targets
    } ?: throw IOException("Workspace closed")

    fun discard(files: List<PickedFile>) = discardFiles(files.map { it.file.content })

    /** Queued after any writes that still need the files. Deletions can outlive this workspace. */
    internal fun discardFiles(files: List<File>) {
        if (files.isEmpty()) return
        diskScope.launch {
            for (file in files) {
                val parent = file.parentFile ?: continue
                if (parent.parentFile != shown || !parent.name.startsWith(runPrefix)) continue
                deferredDeletes.add(file)
                releaseIfUnused(file)
            }
            if (closed.get()) removeIfEmpty(working)
        }
    }

    internal class ReadFailure(val slot: File, cause: IOException) : IOException(cause)

    /** Keep the unreadable slot beside the chat, outside the live and sending slots. */
    internal suspend fun setAside(failure: ReadFailure): Boolean = value(false) {
        val slot = failure.slot
        !slot.exists() || slot.renameTo(File(slot.parentFile, "unreadable-" + UUID.randomUUID()))
    }

    private fun read(slot: File, copies: MutableList<File>): Draft? = try {
        readDraft(slot, copies)
    } catch (e: IOException) {
        throw ReadFailure(slot, e)
    }

    private fun readDraft(slot: File, copies: MutableList<File>): Draft? {
        val metadata = File(slot, MANIFEST)
        if (!metadata.exists()) return null
        val manifest = try {
            json.decodeFromString(Manifest.serializer(), metadata.readText())
        } catch (e: IllegalArgumentException) {
            throw IOException("Cannot read draft", e)
        }
        val files = manifest.files.map { entry ->
            val source = File(slot, safe(entry.id))
            if (!source.isFile) throw IOException("Missing draft attachment")
            val file = File(working, UUID.randomUUID().toString())
            copies.add(file)
            source.copyTo(file)
            val address = if (Upload(entry.name, "").isImage) "file://" + file.absolutePath else ""
            PickedFile(OutgoingFile(entry.name, entry.mimeType, file), address, id = entry.id)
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
        private const val NEW_TOPIC_FOLDERS = "new-topic-folders.json"
        private val FOLDERS = kotlinx.serialization.builtins.ListSerializer(WorkingFolder.serializer())
        /** Where a Rome opened past Rome Cloud (debug builds) keeps its drafts: never swept by Cloud's list. */
        private const val LOCAL_PREFIX = "local-"

        private val runPrefix = UUID.randomUUID().toString() + "-"
        private val json = Json { ignoreUnknownKeys = true }

        /** Every draft file of every store, one at a time, in order. */
        private val disk = Executors.newSingleThreadExecutor { Thread(it, "rome-drafts") }.asCoroutineDispatcher()
        private val diskScope = CoroutineScope(SupervisorJob() + disk)

        // Accessed only on disk, keyed by the absolute slot across workspace switches.
        // The slots merged into a failed save must not be merged a second time on reopening.
        private class Unsaved(val draft: Draft, val replaced: List<String>)
        private val unwritten = mutableMapOf<File, Unsaved>()
        private val awaitingDelivery = mutableMapOf<File, String>()

        private fun forgetUnwritten(live: File) {
            unwritten.remove(live)?.draft?.files?.forEach { releaseIfUnused(it.file.content) }
        }

        private fun releaseIfUnused(file: File) {
            if (file !in deferredDeletes || viewers.values.any { file in it }) return
            if (unwritten.values.any { entry -> entry.draft.files.any { it.file.content == file } }) return
            deferredDeletes.remove(file)
            file.delete()
            removeIfEmpty(file.parentFile!!)
        }

        // A viewer can outlive the pending bubble that opened it. All holds and deletes run on disk.
        private val viewers = mutableMapOf<Any, Set<File>>()
        private val deferredDeletes = mutableSetOf<File>()

        internal fun holdPictures(pictures: List<Picture>): AutoCloseable {
            val files = pictures.mapNotNullTo(mutableSetOf()) { it.picked?.content }
            if (files.isEmpty()) return AutoCloseable {}
            val viewer = Any()
            diskScope.launch { viewers[viewer] = files }
            return AutoCloseable {
                diskScope.launch {
                    viewers.remove(viewer)
                    files.forEach(::releaseIfUnused)
                }
            }
        }

        /** The draft instance of a Rome opened past Rome Cloud. */
        fun localInstance(host: String) = LOCAL_PREFIX + host

        /** Sign-out: every Rome's drafts, after any disk work already asked for. */
        fun removeAll(root: File, shown: File) {
            diskScope.launch {
                unwritten.keys.removeAll { it.startsWith(root) }
                awaitingDelivery.keys.removeAll { it.startsWith(root) }
                deferredDeletes.removeAll { it.startsWith(shown) }
                root.deleteRecursively()
                shown.deleteRecursively()
            }
        }

        /**
         * A Rome moved to another address: its drafts go with it, after the writes before (a draft
         * typed while it could not be reached). What the new address already holds stays.
         */
        fun moveInstance(root: File, from: String, to: String) {
            if (from == to) return
            diskScope.launch {
                val old = File(root, safe(from))
                val new = File(root, safe(to))
                for (slot in (unwritten.keys + awaitingDelivery.keys).filter { it.startsWith(old) }) {
                    val target = File(new, slot.relativeTo(old).path)
                    if (!target.exists() && target !in unwritten && target !in awaitingDelivery) {
                        unwritten[slot]?.let { unwritten[target] = it }
                        awaitingDelivery[slot]?.let { awaitingDelivery[target] = it }
                    }
                    forgetUnwritten(slot)
                    awaitingDelivery.remove(slot)
                }
                moveFolder(old, new)
            }
        }

        /** Moves `from` into `to`, file by file, keeping what `to` already holds. */
        internal fun moveFolder(from: File, to: File) {
            if (!from.isDirectory || from == to) return
            if (!to.exists() && from.renameTo(to)) return
            from.walkBottomUp().forEach { file ->
                val target = File(to, file.relativeTo(from).path)
                if (file.isFile && !target.exists()) {
                    target.parentFile?.mkdirs()
                    file.renameTo(target)
                }
            }
            from.deleteRecursively()
        }

        /** Drafts of Romes the account no longer has. Local ones stay. */
        fun removeInstances(root: File, keeping: Set<String>) {
            val kept = keeping.map(::safe).toSet()
            diskScope.launch {
                fun removed(dir: File) = dir.name !in kept && !dir.name.startsWith(safe(LOCAL_PREFIX))
                for (slot in unwritten.keys + awaitingDelivery.keys) {
                    val instance = slot.parentFile?.parentFile ?: continue
                    if (instance.parentFile == root && removed(instance)) {
                        forgetUnwritten(slot)
                        awaitingDelivery.remove(slot)
                    }
                }
                root.listFiles()?.filter(::removed)?.forEach { it.deleteRecursively() }
            }
        }

        /** Texts joined by a blank line, files in order. */
        internal fun merged(drafts: List<Draft>): Draft = Draft(
            text = drafts.map { it.text.trim() }.filter { it.isNotEmpty() }.joinToString("\n\n"),
            files = drafts.flatMap { it.files },
        )

        /** Drafts joined: texts by a blank line, files in order, and the reply only when all of them had it. */
        fun combined(drafts: List<Draft>): Draft = merged(drafts).copy(replyTo = replyOf(drafts))

        /** The reply a merged draft goes back to: only when everything in it replied to that one message. */
        internal fun replyOf(drafts: List<Draft>): Quote? {
            val parts = drafts.filter { !it.isEmpty }
            val first = parts.firstOrNull()?.replyTo ?: return null
            return first.takeIf { parts.all { it.replyTo?.messageId == first.messageId } }
        }

        /** The files a message takes: every file, and pictures and videos up to four; the rest wait. */
        internal fun fitting(files: List<PickedFile>): Pair<List<PickedFile>, List<PickedFile>> {
            var pictures = 0
            return files.partition { !(Upload(it.file.name, "").isImage || it.file.mimeType.startsWith("video/")) || ++pictures <= PHOTO_LIMIT }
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
            try {
                write(temp)
                if (!temp.renameTo(file)) throw IOException("Cannot replace draft file")
            } finally {
                temp.delete()
            }
        }
    }
}
