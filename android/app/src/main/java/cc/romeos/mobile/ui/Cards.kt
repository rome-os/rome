package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ApprovalDecision
import cc.romeos.mobile.chat.ApprovalPart
import cc.romeos.mobile.chat.ApprovalStatus
import cc.romeos.mobile.chat.AskEnd
import cc.romeos.mobile.chat.AskMode
import cc.romeos.mobile.chat.CardReply
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Outcome
import cc.romeos.mobile.chat.Part
import cc.romeos.mobile.chat.askTitle
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.widget.WidgetCard
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.HttpUrl

private fun JsonObject.s(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull

/**
 * A task the Chat started: its state (Working, Needs you) from the chat list, its name,
 * and a tap into its task chat. Under the newest card of a task, its question or approval
 * takes an answer here while the task waits on it.
 */
@Composable
fun TaskCard(row: TranscriptRow.TaskCard, session: ChatSession?, store: ChatStore, onWeb: () -> Unit, onOpen: () -> Unit) {
    val state = when {
        session == null -> null
        session.running == true -> R.string.task_working
        session.awaitingGuardian == true -> R.string.task_needs_you
        else -> null
    }
    val label = when {
        session == null -> stringResource(R.string.task)
        state != null -> stringResource(R.string.task_chat) + " · " + stringResource(state)
        else -> stringResource(R.string.task_chat)
    }
    val card = row.card
    val waits = card != null && AskMode.of(card, row.latest) == AskMode.Waiting
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedCard(onClick = onOpen, modifier = Modifier.fillMaxWidth()) {
            Row(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                if (session?.running == true) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                } else if (state == R.string.task_needs_you) {
                    // It waits on the guardian: a dot, as an unread mark.
                    Box(Modifier.size(18.dp), contentAlignment = Alignment.Center) {
                        Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
                    }
                } else {
                    Icon(RomeIcons.CheckCircle, contentDescription = null, tint = MaterialTheme.colorScheme.outline, modifier = Modifier.size(18.dp))
                }
                Spacer(Modifier.size(12.dp))
                Column {
                    Text(
                        label,
                        style = MaterialTheme.typography.labelMedium,
                        color = if (state == R.string.task_needs_you) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(session?.name?.takeIf { it.isNotBlank() } ?: row.title, style = MaterialTheme.typography.titleSmall)
                }
            }
        }
        if (card != null && waits && session?.running != true) TaskAsk(card, store, onWeb, onOpen)
    }
}

/**
 * A task's question or approval shown on its own (`show: "ask"`), as the Concierge forwards
 * it: no task card around it, drawn from its card alone. The newest one that waits takes its
 * answer here; any other folds to what it asked and how it ended.
 */
@Composable
fun TaskAskRow(row: TranscriptRow.TaskAsk, store: ChatStore, onWeb: () -> Unit, onOpen: () -> Unit) {
    val card = row.card
    if (card == null || AskMode.of(card, row.latest) == AskMode.Unavailable) {
        Line(stringResource(R.string.ask_unavailable))
        return
    }
    val end = AskEnd.of(card, row.latest)
    if (end == null) {
        TaskAsk(card, store, onWeb, onOpen)
        return
    }
    val (text, mark) = when (end) {
        is AskEnd.Answer -> outcomeLine(end.outcome)
        AskEnd.Approved -> stringResource(R.string.approved) to Mark.Done
        AskEnd.ApprovedRunning -> stringResource(R.string.approved_running) to Mark.Done
        AskEnd.ApprovedFailed -> stringResource(R.string.approved_failed) to Mark.Ended
        AskEnd.Rejected -> stringResource(R.string.rejected) to Mark.Ended
        AskEnd.TurnedDownNoAnswer -> stringResource(R.string.turned_down_no_answer) to Mark.Ended
        AskEnd.TurnedDownStopped -> stringResource(R.string.turned_down_task_stopped) to Mark.Ended
        AskEnd.Expired -> stringResource(R.string.ask_expired) to Mark.Ended
        AskEnd.Closed -> stringResource(R.string.ask_closed) to Mark.Ended
        AskEnd.WaitingBelow -> stringResource(R.string.ask_waiting_below) to Mark.Waiting
    }
    Resolved(askTitle(card) ?: row.title, text, mark)
}

/** A task's waiting question or approval, answered in the Chat. */
@Composable
private fun TaskAsk(card: JsonObject, store: ChatStore, onWeb: () -> Unit, onOpen: () -> Unit) {
    when (card.s("kind")) {
        "question" -> {
            val render = card["render"] as? JsonObject
            val ui = render?.get("ui") as? JsonObject
            val messageId = card.s("messageId")
            if (ui == null || messageId == null || render.s("componentId") != "question-card") {
                // An app's own card, such as a sign-in, is answered in its task chat.
                Box(Modifier.clickable(onClick = onOpen)) { Line(stringResource(R.string.open_task_to_answer)) }
                return
            }
            CardFrame { WidgetCard(ui, emptyMap(), waits = true, onEvent = { n, c -> store.cardEvent(messageId, n, c) }, read = { null }) }
        }
        "approval" -> {
            val id = card.s("id") ?: return
            // What is being approved, as a standalone approval card shows it: its preview's text and fields.
            val part = Part.approval(card, id)
            val title = card.s("title")?.takeIf { it.isNotBlank() } ?: part.title
            ApprovalCard(part.copy(title = title), store, onWeb, forwarded = true)
        }
    }
}

/** A forwarded task card already says whether it waits. The task supplies its outcome on refresh. */
@Composable
fun ApprovalCard(part: ApprovalPart, store: ChatStore, onWeb: () -> Unit, forwarded: Boolean = false) {
    val approval = store.approval(part.approvalId)
    val view by approval.view.collectAsStateWithLifecycle()
    if (!forwarded) {
        LaunchedEffect(approval, part.status) { approval.watch(part.status) }
    }
    val status = view.status ?: part.status ?: if (forwarded) ApprovalStatus.Pending else null
    when (status) {
        null -> Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            Spacer(Modifier.size(10.dp))
            Text(stringResource(R.string.loading_approval), color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        ApprovalStatus.Pending -> CardFrame {
            val request = part.vault
            if (request != null) {
                VaultPinCard(
                    request, part.summary, view.decision, view.vaultFailure,
                    reject = { approval.resolve(false) },
                    submit = { store.grantVault(request, it) },
                )
            } else {
                ApprovalButtons(part, view.decision, onWeb, approval::resolve)
            }
        }
        else -> {
            val (text, mark) = when (status) {
                ApprovalStatus.TimedOut -> R.string.turned_down_no_answer to Mark.Ended
                ApprovalStatus.Stopped -> R.string.turned_down_task_stopped to Mark.Ended
                ApprovalStatus.Rejected -> R.string.rejected to Mark.Ended
                ApprovalStatus.Failed -> R.string.approved_failed to Mark.Ended
                ApprovalStatus.Running -> R.string.approved_running to Mark.Done
                else -> R.string.approved to Mark.Done
            }
            Resolved(part.title, stringResource(text), mark)
        }
    }
}

@Composable
private fun ApprovalButtons(part: ApprovalPart, decision: ApprovalDecision, onWeb: () -> Unit, onResolve: (Boolean) -> Unit) {
    val busy = decision == ApprovalDecision.Sending
    val needsWeb = part.needsPin || decision == ApprovalDecision.NeedsPin
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.approval), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        Text(part.title, style = MaterialTheme.typography.titleMedium)
        part.summary?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
        for ((label, value) in part.fields) {
            Row {
                Text(fieldLabel(label) + "  ", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(value, style = MaterialTheme.typography.bodySmall)
            }
        }
        if (decision == ApprovalDecision.AlreadyAnswered) {
            Text(stringResource(R.string.approval_answered), style = MaterialTheme.typography.bodySmall)
            return@Column
        }
        if (needsWeb) Text(stringResource(R.string.approve_on_web), style = MaterialTheme.typography.bodySmall)
        val error = when (decision) {
            ApprovalDecision.Forbidden -> R.string.approval_forbidden
            ApprovalDecision.Failed -> R.string.approval_failed
            else -> null
        }
        if (error != null) Text(stringResource(error), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            OutlinedButton(onClick = { onResolve(false) }, enabled = !busy) { Text(stringResource(R.string.reject)) }
            if (needsWeb) {
                Button(onClick = onWeb, enabled = !busy) { Text(stringResource(R.string.approval_open_web)) }
            } else {
                Button(onClick = { onResolve(true) }, enabled = !busy) {
                    Text(stringResource(R.string.approve))
                }
            }
        }
    }
}

internal fun approvalPage(origin: HttpUrl, chatId: String, main: Boolean): String {
    val page = origin.newBuilder().encodedPath("/")
    if (main || chatId == "concierge") page.addPathSegment("message")
    else page.addPathSegment("chat").addPathSegment(chatId)
    return page.build().toString()
}

@Composable
private fun fieldLabel(key: String): String = when (key) {
    "channel" -> stringResource(R.string.field_channel)
    "app" -> stringResource(R.string.field_app)
    "connection" -> stringResource(R.string.field_connection)
    "operations" -> stringResource(R.string.field_operations)
    else -> key
}

/** The mark beside a folded card: it went through, it ended without, or it still waits. */
private enum class Mark { Done, Ended, Waiting }

@Composable
private fun Resolved(title: String, outcome: String, mark: Mark) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(
            when (mark) {
                Mark.Done -> RomeIcons.CheckCircle
                Mark.Ended -> RomeIcons.Close
                Mark.Waiting -> RomeIcons.Schedule
            },
            contentDescription = null,
            tint = if (mark == Mark.Done) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(18.dp),
        )
        Spacer(Modifier.size(10.dp))
        Column {
            Text(outcome, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
        }
    }
}

/** A card described as data: what `show_card` shows, or a question the Chat waits on. */
@Composable
fun WidgetRow(row: TranscriptRow.Widget, store: ChatStore) {
    val send: suspend (String, JsonObject?) -> CardReply = { name, context -> store.cardEvent(row.messageId, name, context) }
    var locating by remember { mutableStateOf(false) }
    val onEvent = if (row.part.asksLocation) sharingLocation(send) { locating = it } else send
    CardFrame {
        WidgetCard(
            ui = row.part.ui,
            bind = row.part.bind,
            waits = row.part.waits,
            answer = row.answer,
            onEvent = onEvent,
            progress = if (locating) stringResource(R.string.location_finding) else null,
            read = { path -> store.appRead(row.part.appId, path) },
        )
    }
}

/** A card that was answered or dismissed, folded to how it ended and what it asked. */
@Composable
fun SettledLine(title: String, outcome: Outcome) {
    val (text, mark) = outcomeLine(outcome)
    Resolved(title, text, mark)
}

@Composable
private fun outcomeLine(outcome: Outcome): Pair<String, Mark> = when (outcome) {
    is Outcome.Answered -> (outcome.short?.let { stringResource(R.string.answered_with, it) } ?: stringResource(R.string.answered)) to Mark.Done
    Outcome.Dismissed -> stringResource(R.string.dismissed) to Mark.Ended
    is Outcome.LocationShared -> stringResource(R.string.location_shared, outcome.accuracy) to Mark.Done
    Outcome.LocationNotShared -> stringResource(R.string.location_not_shared) to Mark.Ended
}

@Composable
internal fun chatCardColors() = CardDefaults.outlinedCardColors(
    containerColor = surfaceColors().elevated,
    contentColor = MaterialTheme.colorScheme.onSurface,
)

@Composable
internal fun CardFrame(content: @Composable () -> Unit) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        colors = chatCardColors(),
    ) {
        Column(Modifier.padding(16.dp)) { content() }
    }
}

