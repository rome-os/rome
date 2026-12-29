package cc.romeos.mobile.chat

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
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
    val textField = TextFieldState()
    var text: String
        get() = textField.text.toString()
        set(value) {
            if (canEdit && value != text) textField.setTextAndPlaceCursorAtEnd(value)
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
    /** How many times an unsent message came back into the draft. */
    private var returned = 0
    private var lastSnapshot = Draft("", emptyList())
    /** The live draft is read: edits are safe, even while interrupted sends wait for the server. */
    private var restored by mutableStateOf(drafts == null)
    /**
     * A voice conversation is making the blank page's chat, whose page then takes this one's place:
     * the field takes no edits until then, as on iOS, for they would go with the page.
     */
    var held by mutableStateOf(false)
        private set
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
                    returned++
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

    /** What waits here unsent goes to the chat a voice conversation just made, whose composer takes it as it opens. */
    suspend fun moveTo(chatId: String) {
        if (!held || drafts == null) return
        // A picture still being read goes along.
        snapshotFlow { files.preparing }.first { !it }
        if (draft.isEmpty) return
        drafts.save(chatId, draft)
        if (scope.isActive) drafts.save(chat.sessionId, Draft("", emptyList()))
        replace(Draft("", emptyList()))
    }

    /** What was put in meanwhile goes into the made chat's composer, or in here when no chat was made. */
    fun release(made: ComposerState?) {
        held = false
        // The page was left and no chat was made: its draft goes, as any left blank page's does.
        if (!scope.isActive) drafts?.discard(files.picked)
        if (made != null) putIn(made) else if (canEdit) putIn(this)
    }

    private fun putIn(to: ComposerState) {
        val all = waiting.toList()
        waiting.clear()
        all.forEach { it(to) }
    }

    /** A recovered send or a take-back can change the draft even while the field is read-only. */
    fun dictationWriter(): (String) -> Boolean {
        val base = text
        var last = base
        return write@{ words ->
            if (text != last) return@write false
            last = VoiceWire.join(base, words)
            text = last
            true
        }
    }

    /** Whether no unsent message has come back into the draft since this call. */
    fun unmixed(): () -> Boolean {
        val before = returned
        return { returned == before }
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
        returned++
    }

    private fun replace(value: Draft) {
        if (text != value.text) textField.setTextAndPlaceCursorAtEnd(value.text)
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
        if (held) {
            // The chat still being made takes what is here ([moveTo]); the next blank page starts empty.
            drafts?.save(chat.sessionId, Draft("", emptyList()))
            drafts?.writeNow()
            return
        }
        save(if (abandon) Draft("", emptyList()) else draft)
        drafts?.writeNow()
        drafts?.discard(files.picked)
    }
}
