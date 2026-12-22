package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** The unread messages of a chat at open, as far as its loaded pages show them. */
data class UnreadSummary(
    /** The first one the chat draws; null while the run may start on an older page. */
    val firstId: String?,
    /** How many the chat draws among the loaded messages. */
    val count: Int,
    /** More wait on an older page: the count reads "N+". */
    val more: Boolean,
)

/**
 * What was unread when a Concierge chat opened, by the server's rule: an agent message is
 * unread when it was made after the chat's read mark. Both times are whole seconds, so a
 * message in the mark's own second is read. (`UnreadAtOpen` on iOS.)
 */
object UnreadAtOpen {
    fun second(iso: String): Long? = runCatching { Instant.parse(iso).epochSecond }.getOrNull()

    /**
     * The read mark at open, and when the newest message the chat held then was made: a
     * message made after it arrived live, and is never unread.
     */
    data class Snapshot(val mark: Long, val through: Long)

    /** When the newest message of `messages` was made, `Long.MIN_VALUE` for none. A trace is no message. */
    fun newest(messages: List<ChatMessage>): Long =
        messages.filter { !it.isTrace }.mapNotNull { second(it.createdAt) }.maxOrNull() ?: Long.MIN_VALUE

    /**
     * The unread messages of `messages`, which are in time order, the chat draws: how many,
     * and the first; null when none is drawn. While older pages remain and the oldest loaded
     * message is unread, the run may start on an older page: no first until it loads, and
     * the count is a lower bound.
     */
    fun summary(messages: List<ChatMessage>, open: Snapshot, hasOlder: Boolean): UnreadSummary? {
        val drawn = messages.filter { message ->
            val at = second(message.createdAt) ?: return@filter false
            message.role == "assistant" && at > open.mark && at <= open.through && isReply(message)
        }
        val first = drawn.firstOrNull() ?: return null
        val oldest = messages.firstOrNull { !it.isTrace }?.let { second(it.createdAt) }
        val more = hasOlder && oldest != null && oldest > open.mark
        return UnreadSummary(firstId = if (more) null else first.id, count = drawn.size, more = more)
    }

    /** An agent message the chat draws as a reply: one with a visible part, not only an error or a reply mark. */
    fun isReply(message: ChatMessage): Boolean {
        if (message.isUser || message.isTrace) return false
        return Part.parse(message.content).any { part ->
            when (part) {
                is Part.Text -> part.text.isNotBlank()
                is Part.TaskChat, is Part.Approval, is Part.Widget, is Part.RoutineDraft, is Part.Connect, is Part.AiTools -> true
                else -> false
            }
        }
    }
}

/**
 * When the "N new messages" pill shows. It appears once the unread line is above the
 * visible transcript (under the header counts), or not loaded yet, and goes for good when
 * tapped or when the line comes into view. A line that stays in view from the open,
 * because the unread messages fit on screen, never shows it. (`UnreadPill` on iOS.)
 */
class UnreadPill(private val scope: CoroutineScope, private val settleDelay: Long = 600) {
    enum class Phase { Waiting, Shown, Done }

    private val _phase = MutableStateFlow(Phase.Waiting)
    val phase: StateFlow<Phase> = _phase.asStateFlow()
    /** A line in view must stay so this long before the pill gives up on it: cards and pictures that load late can still push it up. */
    private var settle: Job? = null

    /** Where the line is against the visible transcript. */
    fun dividerAbove(above: Boolean) {
        if (_phase.value == Phase.Done) return
        if (above) {
            settle?.cancel()
            settle = null
            _phase.value = Phase.Shown
            return
        }
        if (_phase.value == Phase.Shown) {
            _phase.value = Phase.Done
            return
        }
        if (settle != null) return
        settle = scope.launch {
            delay(settleDelay)
            if (_phase.value == Phase.Waiting) _phase.value = Phase.Done
        }
    }

    fun tapped() {
        settle?.cancel()
        settle = null
        _phase.value = Phase.Done
    }

    /** A new open of the chat. */
    fun reset() {
        settle?.cancel()
        settle = null
        _phase.value = Phase.Waiting
    }
}
