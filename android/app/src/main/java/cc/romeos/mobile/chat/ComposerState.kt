package cc.romeos.mobile.chat

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import cc.romeos.mobile.net.ChatDevice
import cc.romeos.mobile.ui.ComposerFiles
import cc.romeos.mobile.ui.Picked
import cc.romeos.mobile.voice.VoiceWire
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** One editor per open chat. Closing it cancels reads, while submitted sends run in the workspace. */
internal class ComposerState(
    private val chat: ChatStore,
    private val drafts: DraftStore?,
    parent: CoroutineScope,
) {
    private val scope = CoroutineScope(parent.coroutineContext + SupervisorJob(parent.coroutineContext[Job]))
    /** What the guardian sees and edits: the draft with a device picked with `@` as its name. */
    val textField = TextFieldState()
    /** The devices picked in the field, whose names in it are their links in [text]. */
    var devices by mutableStateOf<List<PickedDevice>>(emptyList())
        private set
    /** The draft's text, a picked device as its link. */
    var text: String
        get() = DeviceMentions.linked(textField.text.toString(), devices)
        set(value) {
            if (canEdit && value != text) show(value)
        }
    var replyTo by mutableStateOf<Quote?>(null)
    /** A text was put in from outside ([prefill]): the field takes the keyboard once, then [focusTaken]. */
    var wantsFocus by mutableStateOf(false)
        private set
    /** What was put in before the draft was read, or while the field was [held]: it goes after what the draft holds. */
    private val waiting = mutableListOf<(ComposerState) -> Unit>()
    val files = ComposerFiles(discard = { drafts?.discard(it) })
    val draft get() = Draft(text, files.picked, replyTo)

    private var opened = false
    private var lastSnapshot = Draft("", emptyList())
    /** The live draft is read: edits are safe, even while interrupted sends wait for the server. */
    private var restored by mutableStateOf(drafts == null)
    /**
     * A voice conversation is making the blank page's chat, whose page then takes this one's place:
     * the field takes no edits until then, as on iOS, for they would go with the page.
     */
    private var held by mutableStateOf(false)
    val canEdit get() = restored && !held
    private var failure by mutableStateOf<DraftStore.ReadFailure?>(null)
    val failed get() = failure != null
    var ready by mutableStateOf(drafts == null)
        private set

    /** Reattaching a screen leaves the field, the current read and the restore in place. */
    fun open() {
        if (opened || drafts == null || !scope.isActive) return
        opened = true
        restore(drafts)
    }

    fun retry(setAside: Boolean = false) {
        val previous = failure ?: return
        failure = null
        restore(checkNotNull(drafts), if (setAside) previous else null)
    }

    private fun restore(store: DraftStore, skip: DraftStore.ReadFailure? = null) {
        scope.launch {
            if (skip != null && !store.setAside(skip)) {
                failure = skip
                return@launch
            }
            try {
                if (!restored) {
                    val live = store.live(chat.sessionId)
                    restored = true
                    if (live != null) {
                        replace(live)
                        lastSnapshot = live
                    }
                    if (canEdit) putIn(this@ComposerState)
                    scope.launch { snapshotFlow { draft }.collect(::save) }
                }
                // The live draft works offline. Only the server's first page can confirm a send.
                if (!chat.state.value.readOnce) {
                    ready = true
                    chat.state.first { it.readOnce }
                    ready = false
                }
                store.unsent(chat.sessionId, chat.sentIds)?.let { unsent ->
                    val merged = DraftStore.combined(listOf(draft, unsent.draft))
                    replace(store.adopt(chat.sessionId, merged, unsent.slots))
                }
                ready = true
            } catch (e: DraftStore.ReadFailure) {
                failure = e
            }
        }
    }

    private fun save(value: Draft) {
        if (!canEdit || value == lastSnapshot) return
        drafts?.save(chat.sessionId, value)
        lastSnapshot = value
    }

    /** Takes no edits until [release]. */
    fun hold() {
        held = true
    }

    /** What was put in meanwhile goes into the made chat's composer, or in here when no chat was made. */
    fun release(made: ComposerState?) {
        held = false
        if (made != null) putIn(made) else if (canEdit) putIn(this)
    }

    private fun putIn(to: ComposerState) {
        val all = waiting.toList()
        waiting.clear()
        all.forEach { it(to) }
    }

    /** A recovered send or a take-back can change the draft even while the field is read-only. */
    fun dictationWriter(): (String) -> Boolean {
        val base = textField.text.toString()
        var last = base
        return write@{ words ->
            if (textField.text.toString() != last) return@write false
            last = VoiceWire.join(base, words)
            if (canEdit) textField.setTextAndPlaceCursorAtEnd(last)
            true
        }
    }

    /**
     * Puts a starting text (an app idea, a quote from an app) into the field, unsent, after what
     * it holds, for the guardian to finish. While the field takes no edits it waits.
     */
    fun prefill(value: String) {
        if (!canEdit) {
            waiting += { it.prefill(value) }
            return
        }
        text = cc.romeos.mobile.apps.ComposerPrefill.merged(text, value)
        wantsFocus = true
    }

    /** Puts in what another app shared, unsent, after what the composer holds. While the field takes no edits it waits. */
    fun <T> receive(text: String?, photos: List<T>, files: List<T>, read: suspend (T, photo: Boolean) -> Picked) {
        if (!canEdit) {
            waiting += { it.receive(text, photos, files, read) }
            return
        }
        if (photos.isNotEmpty()) pick(photos, photos = true) { read(it, true) }
        if (files.isNotEmpty()) pick(files, photos = false) { read(it, false) }
        text?.let(::prefill)
    }

    /** The field took the keyboard for the text put in: coming back to the chat later does not again. */
    fun focusTaken() {
        wantsFocus = false
    }

    fun takeBack(previous: Draft) {
        val current = draft
        replace(if (current.isEmpty) previous else DraftStore.combined(listOf(previous, current)))
    }

    private fun show(value: String) {
        val shown = DeviceMentions.shown(value)
        devices = shown.picked
        textField.setTextAndPlaceCursorAtEnd(shown.text)
    }

    /** The `@` being typed at the cursor, whose devices the field offers. */
    val mention: DeviceMentions.Token?
        get() = textField.selection.takeIf { it.collapsed }?.let { DeviceMentions.token(textField.text.toString(), it.start, devices) }

    /** Puts the device's name in place of the `@` being typed. */
    fun name(device: ChatDevice) {
        val token = mention?.takeIf { canEdit } ?: return
        val shown = textField.text.toString()
        // Devices whose names are gone from the text free theirs.
        val others = devices.filter { "@${it.label}" in shown }
        val label = DeviceMentions.label(device.name, device.id, others)
        devices = others.filter { it.label != label } + PickedDevice(device.id, label)
        textField.edit {
            val space = if (shown.getOrNull(token.end)?.isWhitespace() == true) "" else " "
            replace(token.start, token.end, "@$label$space")
            placeCursorBeforeCharAt(token.start + 1 + label.length + space.length)
        }
    }

    private fun replace(value: Draft) {
        if (text != value.text) show(value.text)
        files.picked = value.files
        replyTo = value.replyTo
    }

    fun <T> pick(items: List<T>, photos: Boolean, read: suspend (T) -> Picked): Job? {
        if (!canEdit || !scope.isActive) return null
        return files.add(scope, items, photos, read) { files.outcome = it }
    }

    val canSend get() = ready && !files.preparing && !files.tooLarge && !draft.isEmpty

    fun send(): Boolean {
        if (!scope.isActive || !canSend) return false
        chat.send(text, files.picked, replyTo)
        // DraftStore.sending clears the live slot only after the send is safe on disk.
        replace(Draft("", emptyList()))
        lastSnapshot = draft
        return true
    }

    fun close(abandon: Boolean) {
        if (!scope.isActive) return
        scope.cancel()
        save(if (abandon) Draft("", emptyList()) else draft)
        drafts?.writeNow()
        drafts?.discard(files.picked)
    }
}
