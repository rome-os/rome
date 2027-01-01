package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import java.time.Instant
import java.time.ZoneId
import kotlin.math.roundToInt
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

/** A live update can omit the reply chain, reaction or status already known to the chat. */
internal fun ChatMessage.keepingMetadata(held: ChatMessage): ChatMessage =
    copy(chatThreadId = chatThreadId ?: held.chatThreadId, reaction = reaction ?: held.reaction, status = status ?: held.status)

/** A local bubble. An accepted send stays here as Sent until its stored message arrives. */
data class PendingSend(
    val id: String,
    val text: String,
    val state: SendState = SendState.Sending,
    /** Local picks until the receipt or stored message supplies the server links. */
    val uploads: List<Upload> = emptyList(),
    val replyTo: Quote? = null,
    /**
     * Kept as the chat's draft until the server takes it (PendingSend.keepsDraft on iOS); a
     * resend of a stored message is not, since the stored message stays in the chat, and its
     * retries are not either.
     */
    val keepsDraft: Boolean = true,
)

enum class SendState {
    Sent, Sending, Failed, Unknown,

    /** A voice conversation's words as Rome hears them, not sent yet: a faint bubble that still grows. */
    Heard,
}

/** Where a bubble sits in a run of agent bubbles, which squares the corners it shares. */
enum class Position { Single, First, Middle, Last }

/** How a question or approval card ended, as its folded line says. */
sealed interface Outcome {
    /** "Answered: Tea" for a short answer, else "Answered". */
    data class Answered(val short: String?) : Outcome
    data object Dismissed : Outcome
    /** The phone's position was shared, precise to `accuracy`, such as "18 m". The chat never keeps where it was. */
    data class LocationShared(val accuracy: String) : Outcome
    data object LocationNotShared : Outcome
}

/** One row of the transcript, top to bottom. */
sealed interface Row {
    val key: String

    /** A time line between messages an hour or more apart, or on another day. */
    data class Time(override val key: String, val at: Instant) : Row
    data class UserText(
        override val key: String,
        /** The stored message's id; null while it is a pending send. */
        val messageId: String?,
        val text: String,
        val uploads: List<Upload>,
        val state: SendState,
        /** The Concierge's mark on it: its status (👀, ⚠️) or its reaction. */
        val mark: String?,
        val quote: Quote?,
        /** Someone said it on a chat on a connection's platform: their name, over the first of their messages in a row. */
        val sender: String? = null,
    ) : Row
    data class AgentText(
        override val key: String,
        val messageId: String,
        val text: String,
        val quote: Quote?,
        val position: Position,
    ) : Row
    /** A failed turn, or an error a turn stored, with the next step the guardian has. */
    data class Error(override val key: String, val error: TurnError) : Row
    /** A faint centered line: the chat moving to another model, or a failure card that settled. */
    data class Notice(override val key: String, val text: Words) : Row
    /**
     * A faint centered line that says what happened in the chat. Not a [Notice]: one of those
     * says how the error before it was settled, and replaces it.
     */
    data class StatusLine(override val key: String, val text: Words) : Row
    /** A turn whose provider could not run: what stopped and the ways forward. `messageId` holds the card. */
    data class ProviderFailure(override val key: String, val part: ProviderFailurePart, val messageId: String) : Row
    /** The main Chat's notice of the tasks one provider failure stopped, with their links. */
    data class ProviderOutage(override val key: String, val part: ProviderOutagePart) : Row
    data class WebOnly(override val key: String) : Row
    /** A card to connect a service; `sessionId` is the chat its card tells once it connects. */
    data class Connect(override val key: String, val part: ConnectCardPart, val sessionId: String) : Row
    /** Chat's card to connect Claude or ChatGPT, answered once an account is in; `done` once its answer is stored. */
    data class AiTools(override val key: String, val toolUseId: String, val sessionId: String, val done: Boolean) : Row
    /**
     * A task's card: its name, live state and a tap into its task chat. `card` is the question
     * or approval a card from before `show` shows under it; only the newest card of a task
     * (`latest`) takes an answer.
     */
    data class TaskCard(override val key: String, val chatId: String, val title: String, val card: JsonObject?, val latest: Boolean) : Row
    /**
     * A task's question or approval shown on its own (`show: "ask"`), as the Concierge
     * forwards it: drawn from `card` alone, answered here while it waits and is the newest
     * card of its task (`latest`), else folded to what it asked and how it ended.
     */
    data class TaskAsk(override val key: String, val chatId: String, val title: String, val card: JsonObject?, val latest: Boolean) : Row
    data class Approval(override val key: String, val part: ApprovalPart) : Row
    /** A card described as data. A connect card keeps its contents and shows the answer below them. */
    data class Widget(override val key: String, val messageId: String, val part: WidgetPart, val answer: JsonElement? = null) : Row
    /** A routine the Chat proposed: Turn it on makes it here. */
    data class RoutineDraft(override val key: String, val part: RoutineDraftPart) : Row
    /** A question card that was answered or dismissed, folded to one line. */
    data class Settled(override val key: String, val title: String, val outcome: Outcome) : Row

    /** "New messages", above the first message that was unread when the chat opened. */
    data object UnreadDivider : Row {
        override val key = "unread-divider"
    }
}

/**
 * Builds the rows of a chat from its stored messages, in the order the server gave them,
 * then the sends still pending. As ios/Rome/Features/Chat/TranscriptBuilder draws them.
 */
object Transcript {
    /** Messages this far apart, or on another day, get a time line between them. */
    private const val TIME_GAP_SECONDS = 3600L

    fun rows(
        messages: List<ChatMessage>,
        pending: List<PendingSend>,
        concierge: Boolean = true,
        zone: ZoneId = ZoneId.systemDefault(),
        /** The first message that was unread at open: "New messages" goes above it. */
        unreadFrom: String? = null,
    ): List<Row> {
        val parsed = messages.map { Part.parse(it.content) }
        // A provider failure card says why its turn did not run: no failed line, no failed send.
        val cardedTurns = messages.indices
            .filter { !messages[it].isTrace && parsed[it].any { p -> p is Part.ProviderFailure } }
            .mapNotNull { messages[it].turnId }
            .toSet()
        val storedErrors = messages.indices
            .filter { !messages[it].isTrace && parsed[it].any { p -> p is Part.Error } }
            .mapNotNull { messages[it].turnId }
            .toSet() + cardedTurns
        val guardianTurns = messages.filter { it.isUser && !it.isAutomated }.mapNotNull { it.turnId }.toSet()
        val answers = answers(messages, parsed)
        // Whether a later message of another turn says something a guardian reads: the chat
        // recovered from a failure (a switch of model, a retry), so the failure needs no line.
        val recovered = BooleanArray(messages.size)
        val replyTurns = mutableListOf<String?>()
        for (index in messages.indices.reversed()) {
            val turn = messages[index].turnId
            recovered[index] = replyTurns.any { it != turn }
            if (isReply(messages[index], parsed[index]) && replyTurns.size < 2 && turn !in replyTurns) replyTurns += turn
        }
        // Only the newest card of each task, a task card or a question or approval, takes an answer.
        val latestTaskCard = mutableMapOf<String, String>()
        for ((index, message) in messages.withIndex()) {
            parsed[index].forEachIndexed { i, part ->
                if (part is Part.TaskChat) latestTaskCard[part.chatId] = "${message.id}:$i"
            }
        }

        val rows = mutableListOf<Row>()
        var lastAt: Instant? = null
        // Who said the last message on the platform, so a run of theirs is named once.
        var speaker: String? = null
        // The first unread message was reached, and nothing was drawn from there on yet.
        var unread = false
        for ((index, message) in messages.withIndex()) {
            // A Chat holds no automated messages; what answers them still shows.
            if (concierge && message.isAutomated) continue
            val at = runCatching { Instant.parse(message.createdAt) }.getOrNull()
            if (message.isTrace) {
                val summary = message.traceSummary
                val turn = message.turnId
                if (summary?.turnStatus == "error" && turn != null && (turn in guardianTurns || !concierge) && turn !in storedErrors && !recovered[index]) {
                    rows += Row.Error(
                        "failed-${message.id}",
                        TurnError(
                            text = summary.terminalError?.trim().orEmpty(),
                            code = summary.terminalErrorCode,
                            provider = summary.terminalErrorProvider,
                            reason = summary.terminalErrorReason,
                            didntFinish = true,
                        ),
                    )
                }
                continue
            }
            val start = rows.size
            if (at != null && (lastAt == null || newStretch(lastAt, at, zone))) rows += Row.Time("time-${message.id}", at)
            if (message.id == unreadFrom) unread = true
            if (unread) rows += Row.UnreadDivider
            val top = rows.size
            val quote = parsed[index].firstNotNullOfOrNull { (it as? Part.ReplyTo)?.quote }
            // A provider failure card takes the place of the error written beside it.
            val carded = parsed[index].any { it is Part.ProviderFailure }
            var quoted = false
            for ((partIndex, part) in parsed[index].withIndex()) {
                val key = "${message.id}:$partIndex"
                when (part) {
                    is Part.Text -> if (part.text.isNotBlank()) {
                        val shows = quote.takeIf { !quoted }
                        quoted = true
                        rows += if (message.isUser) {
                            val (text, uploads) = Upload.split(part.text)
                            // A provider failure card says why its turn did not run: no failed send, no ⚠️.
                            val carded = message.turnId in cardedTurns
                            val state = if (carded) SendState.Sent else sendState(message.inputState)
                            // Said on the platform: its marks are the platform's own, and a run of one person's is named once.
                            val account = if (message.saidOnPlatform) message.sender?.accountId ?: message.sender?.name else null
                            val named = message.sender?.name?.takeIf { account != null && account != speaker && it.isNotBlank() }
                            speaker = account
                            val mark = if (concierge && account == null) mark(message, carded) else null
                            Row.UserText(key, message.id, text, uploads, state, mark, shows, named)
                        } else {
                            Row.AgentText(key, message.id, part.text, shows, Position.Single)
                        }
                    }
                    is Part.Error -> if (!carded) rows += Row.Error(key, part.error)
                    is Part.Notice -> rows += Row.Notice(key, part.switch.words)
                    is Part.StatusLine -> rows += Row.StatusLine(key, part.text)
                    is Part.ProviderFailure -> {
                        val failure = part.part
                        val resolved = failure.resolved
                        when {
                            failure.drawsNothing -> Unit
                            resolved != null -> rows += Row.Notice(key, FailureCopy.resolved(resolved))
                            else -> rows += Row.ProviderFailure(key, failure, message.id)
                        }
                    }
                    is Part.ProviderOutage -> {
                        val settled = part.part.settled
                        // The notice's tasks ran again: whether each continued is theirs to say.
                        rows += if (settled != null) Row.Notice(key, FailureCopy.resolved(settled.copy(continued = false))) else Row.ProviderOutage(key, part.part)
                    }
                    is Part.TaskChat -> {
                        val latest = latestTaskCard[part.chatId] == key
                        rows += when (part.show) {
                            "ask" -> Row.TaskAsk(key, part.chatId, part.title, part.card, latest)
                            // A task card shows a waiting question or approval only when it is from before `show`.
                            "task" -> Row.TaskCard(key, part.chatId, part.title, null, latest)
                            else -> Row.TaskCard(key, part.chatId, part.title, part.card, latest)
                        }
                    }
                    is Part.Approval -> rows += Row.Approval(key, part.part)
                    is Part.Widget -> {
                        val widget = part.part
                        val answer = if (widget.waits) answers[message.id] else null
                        rows += if (answer != null && widget.componentId != "connect-card") {
                            Row.Settled(key, widget.question ?: widget.text, if (widget.asksLocation) locationOutcome(answer) else outcome(answer))
                        } else {
                            Row.Widget(key, message.id, widget, answer)
                        }
                    }
                    is Part.RoutineDraft -> rows += Row.RoutineDraft(key, part.part)
                    is Part.WebOnly -> if (rows.lastOrNull() !is Row.WebOnly) rows += Row.WebOnly(key)
                    is Part.Connect -> rows += Row.Connect(key, part.part, message.sessionId)
                    is Part.AiTools -> if (!message.isUser) {
                        rows += Row.AiTools(key, part.toolUseId, message.sessionId, done = answers[message.id] != null)
                    }
                    is Part.Answer, is Part.ReplyTo, Part.Hidden -> Unit
                }
            }
            // A message that draws nothing puts no line above it, and the next one's time counts from the last drawn.
            if (rows.size == top) {
                rows.subList(start, top).clear()
            } else {
                if (at != null) lastAt = at
                unread = false
            }
        }
        val stored = messages.map { it.id }.toSet()
        for (send in pending) {
            if (send.id in stored) continue
            rows += Row.UserText("pending-${send.id}", null, send.text, send.uploads, send.state, null, send.replyTo)
        }
        return withoutResolvedErrors(withPositions(rows, parsed.withIndex().associate { (i, p) -> messages[i].id to p }))
    }

    /** An agent message with something to read: text or a card. An error, a model switch and a status line do not count. */
    private fun isReply(message: ChatMessage, parts: List<Part>): Boolean =
        !message.isUser && !message.isTrace && parts.any {
            when (it) {
                is Part.Text -> it.text.isNotBlank()
                is Part.TaskChat, is Part.Approval, is Part.Widget, is Part.RoutineDraft, is Part.WebOnly, is Part.Connect, is Part.AiTools -> true
                is Part.Error, is Part.Notice, is Part.StatusLine, is Part.Answer, is Part.ReplyTo, Part.Hidden, is Part.ProviderFailure, is Part.ProviderOutage -> false
            }
        }

    /**
     * A stored error that a model switch follows draws nothing: the switch line says what
     * happened. A failed turn's own line (`failed-…`) always stays.
     */
    private fun withoutResolvedErrors(rows: List<Row>): List<Row> = rows.filterIndexed { index, row ->
        if (row !is Row.Error || row.key.startsWith("failed-")) return@filterIndexed true
        var next = index + 1
        while (next < rows.size && (rows[next] is Row.Error || rows[next] is Row.Time || rows[next] == Row.UnreadDivider)) next++
        rows.getOrNull(next) !is Row.Notice
    }

    /**
     * A run is consecutive agent bubbles of one message, or of messages that answer the same
     * message (one `reply_to` target). A run's quote shows once, on its first bubble, and not
     * right under the guardian message it answers.
     */
    private fun withPositions(rows: List<Row>, parts: Map<String, List<Part>>): List<Row> {
        fun runKey(row: Row.AgentText): String {
            val target = parts[row.messageId]?.firstNotNullOfOrNull { (it as? Part.ReplyTo)?.quote?.messageId }
            return target?.let { "reply:$it" } ?: "message:${row.messageId}"
        }
        val out = rows.toMutableList()
        var i = 0
        while (i < out.size) {
            val start = out[i] as? Row.AgentText
            if (start == null) {
                i++
                continue
            }
            val key = runKey(start)
            var end = i
            while (end + 1 < out.size && (out[end + 1] as? Row.AgentText)?.let(::runKey) == key) end++
            for (j in i..end) {
                val row = out[j] as Row.AgentText
                val position = when {
                    i == end -> Position.Single
                    j == i -> Position.First
                    j == end -> Position.Last
                    else -> Position.Middle
                }
                val before = out.getOrNull(i - 1)
                val underTarget = before is Row.UserText && before.messageId != null && before.messageId == row.quote?.messageId
                out[j] = row.copy(position = position, quote = row.quote.takeIf { j == i && !underTarget })
            }
            i = end + 1
        }
        return out
    }

    /**
     * The answers to cards, by the message that holds the card. A provider uses its tool-use ids
     * (`item_0`) again in later turns, so an answer that does not name its card's message is for
     * the newest open card before it, never a later one.
     */
    private fun answers(messages: List<ChatMessage>, parsed: List<List<Part>>): Map<String, JsonElement> {
        val out = mutableMapOf<String, JsonElement>()
        // The message of the newest open card with each tool-use id.
        val open = mutableMapOf<String, String>()
        for ((index, message) in messages.withIndex()) {
            for (part in parsed[index]) {
                if (message.isUser) {
                    if (part !is Part.Answer) continue
                    val card = part.messageId ?: open[part.toolUseId] ?: continue
                    out[card] = part.output
                    open.remove(part.toolUseId, card)
                } else {
                    waitsOn(part)?.let { open[it] = message.id }
                }
            }
        }
        return out
    }

    /**
     * Whether a card waits on the guardian, by the web's rules: one the latest turn asked with,
     * any approval, or the newest card of a task.
     */
    fun waitsOnGuardian(messages: List<ChatMessage>): Boolean {
        val parsed = messages.map { Part.parse(it.content) }
        val taskCards = mutableMapOf<String, JsonObject?>()
        for ((index, message) in messages.withIndex()) {
            if (message.isUser || message.isTrace) continue
            for (part in parsed[index]) {
                if (part is Part.Approval && part.part.status == null) return true
                if (part is Part.TaskChat && part.show != "task") taskCards[part.chatId] = part.card
            }
        }
        if (taskCards.values.any { AskMode.of(it, latest = true) == AskMode.Waiting }) return true
        // A status line is no reply: a card before it still waits.
        val talk = messages.indices.filter { parsed[it].none { part -> part is Part.StatusLine } }
        val turn = talk.lastOrNull()?.let { messages[it].turnId }
        val answers = answers(messages, parsed)
        return talk.asReversed()
            .takeWhile { messages[it].turnId == turn && !messages[it].isUser }
            .any { !messages[it].isTrace && messages[it].id !in answers && parsed[it].any { part -> waitsOn(part) != null } }
    }

    /** The tool use a card's turn waits on, which its answer names; null for a part that waits on none. */
    private fun waitsOn(part: Part): String? = when (part) {
        is Part.Widget -> part.part.toolUseId.takeIf { part.part.waits }
        is Part.AiTools -> part.toolUseId
        is Part.WebOnly -> part.toolUseId
        else -> null
    }

    /** "Answered: Tea" for an answer of at most 24 characters, else "Answered"; or "Dismissed". */
    fun outcome(output: JsonElement): Outcome {
        val obj = output as? JsonObject ?: return Outcome.Answered(null)
        if (obj.bool("dismissed")) return Outcome.Dismissed
        val text = obj.arr("answers").orEmpty()
            .mapNotNull { (it as? JsonObject)?.str("value")?.takeIf(String::isNotBlank) }
            .joinToString(", ")
        return Outcome.Answered(text.takeIf { it.isNotEmpty() && it.length <= 24 })
    }

    /** How a share-location card ended. One a message closed reads as not shared. */
    fun locationOutcome(output: JsonElement): Outcome {
        val obj = output as? JsonObject
        val meters = (obj?.get("accuracyMeters") as? JsonPrimitive)?.doubleOrNull
        if (obj?.str("status") != "shared" || meters == null) return Outcome.LocationNotShared
        return Outcome.LocationShared(if (meters < 1000) "${meters.roundToInt()} m" else "${(meters / 1000).roundToInt()} km")
    }

    /** The Concierge's mark on a guardian message: a known status wins over its reaction. */
    fun mark(message: ChatMessage, carded: Boolean = false): String? = when {
        message.status == "working" -> "👀"
        // A failure card of its turn says what went wrong: the ⚠️ would say it twice.
        message.status == "failed" && !carded -> "⚠️"
        else -> message.reaction?.takeIf { it.isNotBlank() }
    }

    private fun newStretch(last: Instant, at: Instant, zone: ZoneId): Boolean =
        at.epochSecond - last.epochSecond >= TIME_GAP_SECONDS || last.atZone(zone).toLocalDate() != at.atZone(zone).toLocalDate()

    private fun sendState(inputState: String?) = when (inputState) {
        "failed" -> SendState.Failed
        "unknown" -> SendState.Unknown
        else -> SendState.Sent
    }

    /**
     * The newest page merged into the held messages, as TranscriptStore.mergeLatest does:
     * from the page's first held message on, the page replaces what is held, what stands
     * above it stays, and a held message after it that the page does not carry (a live one
     * the server read too early) stays after it. A page that shares nothing with the held
     * messages while older ones remain starts the history over from the page.
     * `dropping`: the ids of the copy kept on the phone, which the server wins over: one the page
     * does not carry was deleted, below the page's first message, and above it too when the page
     * holds the whole history. Live messages that came meanwhile are not in it, and stay.
     */
    fun mergeLatest(held: List<ChatMessage>, page: List<ChatMessage>, pageHasOlder: Boolean, dropping: Set<String> = emptySet()): MergeResult {
        val ids = page.map { it.id }.toSet()
        val heldIds = held.map { it.id }.toSet()
        val anchor = page.firstOrNull { !it.isTrace && it.id in heldIds }
        val at = anchor?.let { a -> held.indexOfFirst { it.id == a.id } } ?: -1
        if (at < 0) {
            return if (held.isNotEmpty() && pageHasOlder) {
                MergeResult(page, restarted = true)
            } else {
                MergeResult(page + held.filter { it.id !in ids && it.id !in dropping }, restarted = false)
            }
        }
        val above = held.subList(0, at).filter { it.id !in ids && (pageHasOlder || it.id !in dropping) }
        val below = held.subList(at, held.size).filter { it.id !in ids && it.id !in dropping }
        return MergeResult(above + page + below, restarted = false)
    }

    data class MergeResult(val messages: List<ChatMessage>, val restarted: Boolean)

    /** A live message: replaces the held one with its id where it stands, else goes last. */
    fun mergeLive(held: List<ChatMessage>, message: ChatMessage): List<ChatMessage> {
        val index = held.indexOfFirst { it.id == message.id }
        return if (index >= 0) held.toMutableList().also { it[index] = message } else held + message
    }

    /** An older page goes above the held messages; a message it carries again takes the page's place. */
    fun prepend(held: List<ChatMessage>, older: List<ChatMessage>): List<ChatMessage> {
        val ids = older.map { it.id }.toSet()
        return older + held.filter { it.id !in ids }
    }
}
