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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ApprovalPart
import cc.romeos.mobile.chat.AskEnd
import cc.romeos.mobile.chat.AskMode
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Outcome
import cc.romeos.mobile.chat.Part
import cc.romeos.mobile.chat.askTitle
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.net.ApprovalRecord
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.widget.WidgetCard
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

private fun JsonObject.s(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull

/**
 * A task the Chat started: its state (Working, Needs you) from the chat list, its name,
 * and a tap into its task chat. Under the newest card of a task, its question or approval
 * takes an answer here while the task waits on it.
 */
@Composable
fun TaskCard(row: TranscriptRow.TaskCard, session: ChatSession?, store: ChatStore, onOpen: () -> Unit) {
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
        if (card != null && waits && session?.running != true) TaskAsk(card, store, onOpen)
    }
}

/**
 * A task's question or approval shown on its own (`show: "ask"`), as the Concierge forwards
 * it: no task card around it, drawn from its card alone. The newest one that waits takes its
 * answer here; any other folds to what it asked and how it ended.
 */
@Composable
fun TaskAskRow(row: TranscriptRow.TaskAsk, store: ChatStore, onOpen: () -> Unit) {
    val card = row.card
    if (card == null || AskMode.of(card, row.latest) == AskMode.Unavailable) {
        Line(stringResource(R.string.ask_unavailable), warning = false)
        return
    }
    val end = AskEnd.of(card, row.latest)
    if (end == null) {
        TaskAsk(card, store, onOpen)
        return
    }
    val (text, mark) = when (end) {
        is AskEnd.Answer -> when (val outcome = end.outcome) {
            is Outcome.Answered -> (outcome.short?.let { stringResource(R.string.answered_with, it) } ?: stringResource(R.string.answered)) to Mark.Done
            Outcome.Dismissed -> stringResource(R.string.dismissed) to Mark.Ended
        }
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
private fun TaskAsk(card: JsonObject, store: ChatStore, onOpen: () -> Unit) {
    when (card.s("kind")) {
        "question" -> {
            val render = card["render"] as? JsonObject
            val ui = render?.get("ui") as? JsonObject
            val messageId = card.s("messageId")
            if (ui == null || messageId == null || render.s("componentId") != "question-card") {
                // An app's own card, such as a sign-in, is answered in its task chat.
                Box(Modifier.clickable(onClick = onOpen)) { Line(stringResource(R.string.open_task_to_answer), warning = false) }
                return
            }
            CardFrame { WidgetCard(ui, emptyMap(), waits = true, onEvent = { n, c -> store.cardEvent(messageId, n, c) }, read = { null }) }
        }
        "approval" -> {
            val id = card.s("id") ?: return
            // What is being approved, as a standalone approval card shows it: its preview's text and fields.
            val part = Part.approval(card, id)
            val title = card.s("title")?.takeIf { it.isNotBlank() } ?: part.title
            CardFrame { ApprovalButtons(title, part.summary, part.fields, onResolve = { store.resolveApproval(id, it) }) }
        }
    }
}

/**
 * An approval the Chat asked for. The stored part always says `pending`, so the card reads
 * the approval itself before it offers its buttons.
 */
@Composable
fun ApprovalCard(part: ApprovalPart, store: ChatStore) {
    var record by remember(part.approvalId) { mutableStateOf<ApprovalRecord?>(null) }
    var reads by remember { mutableIntStateOf(0) }
    LaunchedEffect(part.approvalId, reads) {
        // After an answer the record settles in a moment: read it again a few times.
        for (wait in if (reads == 0) listOf(0L) else listOf(0L, 250L, 500L)) {
            delay(wait)
            store.approval(part.approvalId)?.let { record = it }
        }
        // Until a read answers, keep asking, less often each time.
        var backoff = 1_000L
        while (record == null) {
            delay(backoff)
            store.approval(part.approvalId)?.let { record = it }
            backoff = (backoff * 2).coerceAtMost(30_000L)
        }
    }
    val current = record
    when {
        current == null -> Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            Spacer(Modifier.size(10.dp))
            Text(stringResource(R.string.loading_approval), color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        current.status == "pending" -> CardFrame {
            ApprovalButtons(part.title, part.summary, part.fields, onResolve = { approve ->
                store.resolveApproval(part.approvalId, approve).also { reads++ }
            })
        }
        else -> {
            val (text, ok) = when {
                part.resolvedBy == "rome:task-ended" -> R.string.turned_down_no_answer to false
                part.resolvedBy == "rome:task-stopped" -> R.string.turned_down_task_stopped to false
                current.status == "rejected" -> R.string.rejected to false
                current.executionState == "failed" -> R.string.approved_failed to false
                current.executionState == "running" || current.executionState == "queued" -> R.string.approved_running to true
                else -> R.string.approved to true
            }
            Resolved(part.title, stringResource(text), if (ok) Mark.Done else Mark.Ended)
        }
    }
}

@Composable
private fun ApprovalButtons(title: String, summary: String?, fields: List<Pair<String, String>>, onResolve: suspend (Boolean) -> Boolean) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.approval), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        Text(title, style = MaterialTheme.typography.titleMedium)
        summary?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
        for ((label, value) in fields) {
            Row {
                Text(fieldLabel(label) + "  ", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(value, style = MaterialTheme.typography.bodySmall)
            }
        }
        if (failed) Text(stringResource(R.string.approve_on_web), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            val press = { approve: Boolean ->
                busy = true
                scope.launch {
                    failed = !onResolve(approve)
                    busy = false
                }
                Unit
            }
            OutlinedButton(onClick = { press(false) }, enabled = !busy) { Text(stringResource(R.string.reject)) }
            Button(onClick = { press(true) }, enabled = !busy) { Text(stringResource(R.string.approve)) }
        }
    }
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
    CardFrame {
        WidgetCard(
            ui = row.part.ui,
            bind = row.part.bind,
            waits = row.part.waits,
            onEvent = { name, context -> store.cardEvent(row.messageId, name, context) },
            read = { path -> store.appRead(row.part.appId, path) },
        )
    }
}

/** A question card that was answered or dismissed, folded to one line. */
@Composable
fun SettledLine(title: String, outcome: Outcome) {
    val text = when (outcome) {
        is Outcome.Answered -> outcome.short?.let { stringResource(R.string.answered_with, it) } ?: stringResource(R.string.answered)
        Outcome.Dismissed -> stringResource(R.string.dismissed)
    }
    Resolved(title, text, if (outcome is Outcome.Dismissed) Mark.Ended else Mark.Done)
}

@Composable
private fun CardFrame(content: @Composable () -> Unit) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLowest),
    ) {
        Column(Modifier.padding(16.dp)) { content() }
    }
}

