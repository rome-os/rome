package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatSettings
import cc.romeos.mobile.net.ChatSettingsUpdate
import cc.romeos.mobile.net.WorkingFolder

/**
 * What a chat's Settings save, apart from the page so tests reach it. As iOS's
 * `ChatSettingsChanges` (ios/Rome/Features/Topics/ChatSettingsSheet.swift).
 */
object ChatSettingsChanges {
    /**
     * Only the fields that changed: a topic chat's name, and the folders with the list as read.
     * [keepsName] is the main Chat's, which never changes its name.
     */
    fun update(loaded: ChatSettings, keepsName: Boolean, name: String, folders: List<WorkingFolder>): ChatSettingsUpdate {
        var update = ChatSettingsUpdate()
        if (!keepsName && name != loaded.name) update = update.copy(name = name)
        if (folders.map { it.id } != loaded.workingFolders.map { it.id }) {
            update = update.copy(workingFolders = folders, expectedWorkingFolders = loaded.workingFolders)
        }
        return update
    }

    /**
     * After a 409: the settings to show, when the folders changed elsewhere, or null when they
     * did not (the chat cannot change now, such as archived). The name keeps the baseline it
     * was read with, so a rename made elsewhere is never undone by the next Save.
     */
    fun afterConflict(loaded: ChatSettings, fresh: ChatSettings): ChatSettings? =
        if (fresh.workingFolders.map { it.id } == loaded.workingFolders.map { it.id }) null else fresh.copy(name = loaded.name)

    /** Whether a name or folder search matches, the same way at every level of the picker. */
    fun matches(name: String, query: String): Boolean = query.trim().let { it.isEmpty() || name.contains(it, ignoreCase = true) }

    /** A child path, with the separator the device's path uses. */
    fun join(parent: String, name: String): String {
        val separator = if (parent.contains('\\') && !parent.contains('/')) "\\" else "/"
        return if (parent.endsWith(separator)) parent + name else parent + separator + name
    }
}
