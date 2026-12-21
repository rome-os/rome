package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatSettings
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.net.adding
import cc.romeos.mobile.net.serverError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Settings asked for a Concierge chat: a topic chat's, from its header's ⋮ or its row in the
 * drawer, or the main Chat's, from its header's ⋮. The main Chat and an app's main chat keep
 * their names.
 */
data class ChatSettingsRequest(val chatId: String, val main: Boolean = false, val appMain: Boolean = false) {
    /** The name shows, never changes. */
    val keepsName: Boolean get() = main || appMain
}

/**
 * One open chat Settings: what was read, the guardian's edits, and a save in progress. The
 * [Workspace] holds it, so turning the phone or any other Activity recreation keeps the page
 * open with its edits, and a save started goes on; Cancel or a done save ends it.
 */
class ChatSettingsSession(
    val request: ChatSettingsRequest,
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    /** A save went through: the chat list reads again, and the page closes. */
    private val onSaved: () -> Unit,
) {
    /** Why a save did not go through. */
    sealed interface Notice {
        /** The folders or the notes changed elsewhere; they were read again. */
        data object ChangedMeanwhile : Notice

        /** The instance's own words, such as why the chat cannot change now. */
        data class Server(val message: String) : Notice

        data object Failed : Notice
    }

    data class State(
        val loaded: ChatSettings? = null,
        val loadFailed: Boolean = false,
        val name: String = "",
        val folders: List<WorkingFolder> = emptyList(),
        val notes: String = "",
        /** Decisions taken out here, which go on Save. */
        val removed: List<String> = emptyList(),
        /** The working folder picker is open over the page. */
        val picking: Boolean = false,
        val saving: Boolean = false,
        val notice: Notice? = null,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    fun start() {
        scope.launch {
            try {
                show(api.chatSettings(request.chatId))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _state.update { it.copy(loadFailed = true) }
            }
        }
    }

    private fun show(settings: ChatSettings) {
        _state.update { it.copy(loaded = settings, name = settings.name, folders = settings.workingFolders, notes = settings.notes.orEmpty()) }
    }

    fun setName(name: String) = _state.update { it.copy(name = name) }

    fun setNotes(notes: String) = _state.update { it.copy(notes = notes) }

    fun removeFolder(folder: WorkingFolder) = _state.update { s -> s.copy(folders = s.folders.filter { it.id != folder.id }) }

    fun addFolder(folder: WorkingFolder) = _state.update { it.copy(folders = it.folders.adding(folder)) }

    fun removeDecision(id: String) = _state.update { it.copy(removed = it.removed + id) }

    fun setPicking(open: Boolean) = _state.update { it.copy(picking = open) }

    /** The chat keeps its name: as asked, or a chat on a connection's, as the instance says. */
    fun keepsName(s: State = _state.value): Boolean = request.keepsName || s.loaded?.fixedName == true

    /** What Save would send now; null until the settings are read. */
    fun update(s: State = _state.value) = s.loaded?.let {
        ChatSettingsChanges.update(it, keepsName = keepsName(s), name = s.name.trim(), folders = s.folders, notes = s.notes, removed = s.removed)
    }

    /** Whether closing now drops edits: any change Save would send, valid to send or not. */
    fun edited(s: State = _state.value): Boolean = update(s)?.isEmpty == false

    fun canSave(s: State = _state.value): Boolean {
        val update = update(s) ?: return false
        return !s.saving && (keepsName(s) || s.name.trim().isNotEmpty()) && !update.isEmpty &&
            ChatSettingsChanges.length(s.notes) <= ChatSettingsChanges.NOTES_MAX
    }

    /** Sends only what changed. A 409 reads the folders and notes again when they changed elsewhere, and says so. */
    fun save() {
        val start = _state.value
        if (!canSave(start)) return
        val sending = update(start) ?: return
        val baseline = start.loaded ?: return
        _state.update { it.copy(saving = true, notice = null) }
        scope.launch {
            val notice = try {
                api.updateChatSettings(request.chatId, sending)
                null
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 409) conflict(baseline, e) else e.serverError?.let(Notice::Server) ?: Notice.Failed
            } catch (_: Exception) {
                Notice.Failed
            }
            _state.update { it.copy(saving = false, notice = notice) }
            if (notice == null) onSaved()
        }
    }

    /** The folders or the notes changed elsewhere, as the Concierge may change them, or the chat cannot change now (archived): read them again to tell which. */
    private suspend fun conflict(baseline: ChatSettings, error: ApiException): Notice {
        val fresh = runCatching { api.chatSettings(request.chatId) }.getOrNull()
        val now = _state.value
        val merged = fresh?.let { ChatSettingsChanges.afterConflict(baseline, it, now.folders, now.notes) }
            ?: return error.serverError?.let(Notice::Server) ?: Notice.Failed
        _state.update { it.copy(loaded = merged.loaded, folders = merged.folders, notes = merged.notes) }
        return Notice.ChangedMeanwhile
    }
}
