package cc.romeos.mobile.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

// Wire types of the instance API the app reads, as ios/Rome/Networking/Models.swift
// reads them. Every field a server may leave out is optional, and unknown fields are
// ignored, so a newer server never breaks an older app.

val RomeJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
}

/** One Rome on the Rome Cloud account (`GET v1/instances`). */
@Serializable
data class CloudInstance(
    val id: String,
    val name: String,
    val slug: String = "",
    val origin: String,
    val status: String,
    /** `owner`, or `visitor` for a Rome shared with this account. */
    val role: String? = null,
) {
    val isRunning: Boolean get() = status == "running"
    val isVisitor: Boolean get() = role == "visitor"
}

/** `GET /concierge/session`: the main Chat's id. */
@Serializable
data class ConciergeSessionInfo(val id: String, val unread: Int = 0)

/** A Concierge chat: the main Chat, or a topic chat. An untitled one has an empty name. */
@Serializable
data class ConciergeChat(
    val id: String,
    val name: String = "",
    val main: Boolean = false,
    val unread: Int? = null,
    val activityAt: String? = null,
    val pinnedAt: String? = null,
    val appId: String? = null,
)

/** `GET /concierge/chats`: the main chat first, then the topic chats, oldest first. */
@Serializable
data class ConciergeChatsResponse(val chats: List<ConciergeChat> = emptyList())

/** One stored message. `content` is a JSON array of parts, or plain text on old rows. */
@Serializable
data class ChatMessage(
    val id: String,
    val sessionId: String,
    val turnId: String? = null,
    val role: String,
    val content: String,
    val createdAt: String,
    val traceSummary: TraceSummary? = null,
    val sender: MessageSender? = null,
    /** `failed` or `unknown`: the message was not (or may not have been) handed to the agent. */
    val inputState: String? = null,
    /** The emoji the Concierge reacted to a guardian message with. */
    val reaction: String? = null,
    /** Rome's status on a guardian message of its Chat: `working` or `failed`. It shows over the reaction. */
    val status: String? = null,
) {
    val isUser: Boolean get() = role == "user"
    val isTrace: Boolean get() = role == "trace"

    /** Sent in by a routine, an app or an agent, not written by the guardian. */
    val isAutomated: Boolean get() = isUser && sender?.kind == "automated"
}

@Serializable
data class MessageSender(val kind: String? = null, val sourceType: String? = null, val name: String? = null)

@Serializable
data class TraceSummary(
    val totalSteps: Int? = null,
    val turnStatus: String? = null,
    val stoppedByUser: Boolean? = null,
    val terminalError: String? = null,
)

/** `GET /chat/sessions/:id/messages?limit=&before=`: oldest first. */
@Serializable
data class MessagePage(val messages: List<ChatMessage> = emptyList(), val nextCursor: String? = null)

/** `POST /chat/sessions/:id/turns`. */
@Serializable
data class CreatedTurn(val turnId: String? = null, val inputId: String? = null, val disposition: String? = null)

/** One in-flight turn of `GET /chat/sessions/:id/turns`. */
@Serializable
data class ActiveTurn(val turnId: String, val status: String? = null, val quiet: Boolean? = null)

/** One row of `GET /chat/sessions`: what a task card reads of its task chat. */
@Serializable
data class ChatSession(
    val id: String,
    val name: String = "",
    val running: Boolean? = null,
    /** The chat waits on the guardian (a question or an approval) and no turn runs. */
    val awaitingGuardian: Boolean? = null,
)

/** `GET /approvals/:id`: whether an approval is answered. A stored `approval_card` part always says `pending`. */
@Serializable
data class ApprovalRecord(
    val id: String,
    val status: String,
    val executionState: String? = null,
    val executionError: String? = null,
)

/** `GET /voice-input`. */
@Serializable
data class VoiceInputInfo(val available: Boolean = false)

/** A file the guardian sends with a message. */
class OutgoingFile(val name: String, val mimeType: String, val bytes: ByteArray)
