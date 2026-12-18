package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatDecision
import cc.romeos.mobile.net.ChatSettings
import cc.romeos.mobile.net.ChatSettingsUpdate
import cc.romeos.mobile.net.WorkingFolder
import java.time.Instant

/**
 * What a chat's Settings save and show, apart from the page so tests reach it. As iOS's
 * `ChatSettingsChanges` (ios/Rome/Features/Topics/ChatSettingsSheet.swift).
 */
object ChatSettingsChanges {
    /** The longest notes a chat keeps, as the server counts them. */
    const val NOTES_MAX = 2000

    /** From this many characters the notes show their count. */
    const val COUNT_FROM = 1800

    /** The most decisions a chat keeps. */
    const val DECISIONS_MAX = 20

    /** Characters as the server counts them: code points, after trimming. */
    fun length(notes: String): Int = notes.trim().let { it.codePointCount(0, it.length) }

    /** Newest first, without the ones taken out. */
    fun shown(decisions: List<ChatDecision>, removed: Collection<String>): List<ChatDecision> =
        decisions.filter { it.id !in removed }.sortedByDescending { runCatching { Instant.parse(it.at) }.getOrNull() ?: Instant.EPOCH }

    /**
     * Only the fields that changed: a topic chat's name, the folders with the list as read,
     * the notes with the notes as read, and the decisions taken out. Instructions go only when
     * the instance lets the caller change them. [keepsName] is the main Chat's, which never changes its name.
     */
    fun update(
        loaded: ChatSettings,
        keepsName: Boolean,
        name: String,
        folders: List<WorkingFolder>,
        notes: String,
        removed: List<String>,
    ): ChatSettingsUpdate {
        var update = ChatSettingsUpdate()
        if (!keepsName && name != loaded.name) update = update.copy(name = name)
        if (folders.map { it.id } != loaded.workingFolders.map { it.id }) {
            update = update.copy(workingFolders = folders, expectedWorkingFolders = loaded.workingFolders)
        }
        val read = loaded.notes
        if (loaded.canChangeInstructions == false || read == null) return update
        val trimmed = notes.trim()
        if (trimmed != read) update = update.copy(notes = trimmed, expectedNotes = read)
        if (removed.isNotEmpty()) update = update.copy(removeDecisions = removed)
        return update
    }

    /** What the page shows after a 409 that the folders or the notes changing elsewhere explains. */
    data class Merged(val loaded: ChatSettings, val folders: List<WorkingFolder>, val notes: String)

    /**
     * After a 409: the settings to show, when the folders or the notes changed elsewhere, or
     * null when they did not (the chat cannot change now, such as archived). Only what changed
     * elsewhere is read again; the guardian's other edits stay. The name keeps the baseline it
     * was read with, so a rename made elsewhere is never undone by the next Save.
     */
    fun afterConflict(loaded: ChatSettings, fresh: ChatSettings, folders: List<WorkingFolder>, notes: String): Merged? {
        val foldersChanged = fresh.workingFolders.map { it.id } != loaded.workingFolders.map { it.id }
        val notesChanged = fresh.notes.orEmpty() != loaded.notes.orEmpty()
        if (!foldersChanged && !notesChanged) return null
        return Merged(
            loaded = fresh.copy(name = loaded.name),
            folders = if (foldersChanged) fresh.workingFolders else folders,
            notes = if (notesChanged) fresh.notes.orEmpty() else notes,
        )
    }

    /** Whether a name or folder search matches, the same way at every level of the picker. */
    fun matches(name: String, query: String): Boolean = query.trim().let { it.isEmpty() || name.contains(it, ignoreCase = true) }

    /** A child path, with the separator the device's path uses. */
    fun join(parent: String, name: String): String {
        val separator = if (parent.contains('\\') && !parent.contains('/')) "\\" else "/"
        return if (parent.endsWith(separator)) parent + name else parent + separator + name
    }
}
