package cc.romeos.mobile.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.text.format.DateUtils
import android.webkit.MimeTypeMap
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.OutputType
import cc.romeos.mobile.agent.Outputs
import cc.romeos.mobile.agent.OutputsStore
import cc.romeos.mobile.agent.TaskAction
import cc.romeos.mobile.agent.TaskListStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatOutput
import cc.romeos.mobile.net.RoutineTrigger
import cc.romeos.mobile.net.TaskGroup
import cc.romeos.mobile.net.TaskRow
import cc.romeos.mobile.net.millisOf
import coil3.compose.AsyncImage
import java.io.File
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.format.TextStyle
import java.util.Locale
import kotlinx.coroutines.launch

/** The Agent page: the mascot and the Concierge's name, over the chat's Tasks and Outputs. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentPage(workspace: Workspace, tab: AgentTab) {
    val name by workspace.agentName.collectAsStateWithLifecycle()
    val tasks by workspace.tasks.collectAsStateWithLifecycle()
    val outputs by workspace.outputs.collectAsStateWithLifecycle()
    Scaffold(
        topBar = {
            TopAppBar(
                title = {},
                navigationIcon = {
                    IconButton(onClick = workspace::closeAgentPage) { Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.close)) }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Column(Modifier.fillMaxWidth().padding(bottom = 16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                MascotAvatar(88.dp, busy = false)
                Spacer(Modifier.size(12.dp))
                Text(agentDisplayName(name), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
            }
            PrimaryTabRow(selectedTabIndex = tab.ordinal) {
                val muted = MaterialTheme.colorScheme.onSurfaceVariant
                Tab(selected = tab == AgentTab.Tasks, onClick = { workspace.openAgentPage(AgentTab.Tasks) }, text = { Text(stringResource(R.string.tasks)) }, unselectedContentColor = muted)
                Tab(selected = tab == AgentTab.Outputs, onClick = { workspace.openAgentPage(AgentTab.Outputs) }, text = { Text(stringResource(R.string.outputs)) }, unselectedContentColor = muted)
            }
            Box(Modifier.weight(1f)) {
                when (tab) {
                    AgentTab.Tasks -> tasks?.let { TasksTab(it, onOpenChat = workspace::openTask) }
                    AgentTab.Outputs -> outputs?.let { OutputsTab(it, workspace) }
                }
            }
        }
    }
}

// Tasks

@Composable
private fun TasksTab(store: TaskListStore, onOpenChat: (String) -> Unit) {
    val state by store.state.collectAsStateWithLifecycle()
    var endedOpen by rememberSaveable { mutableStateOf(true) }
    var confirm by remember { mutableStateOf<Pair<TaskRow, TaskAction>?>(null) }
    when {
        !state.loaded && !state.failed -> Centered { CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp) }
        state.failed -> Centered { Text(stringResource(R.string.tasks_failed), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        state.groups.isEmpty() -> Empty(R.string.no_tasks, R.string.no_tasks_hint)
        else -> LazyColumn(Modifier.fillMaxSize()) {
            for (group in state.groups) {
                val ended = group.key == "ended"
                item(key = "head-${group.key}") {
                    GroupHeader(group, ended, endedOpen) { endedOpen = !endedOpen }
                }
                if (!ended || endedOpen) {
                    items(group.items, key = { TaskListStore.key(it) }) { row ->
                        TaskRowItem(
                            row = row,
                            pending = state.pending[TaskListStore.key(row)],
                            onOpenChat = onOpenChat,
                            onAction = { action ->
                                if (action == TaskAction.Unfollow || action == TaskAction.Delete) confirm = row to action else store.act(row, action)
                            },
                        )
                    }
                    val more = if (ended) store.moreEnded() else 0
                    if (more > 0) {
                        item(key = "more") {
                            TextButton(onClick = store::loadMore, enabled = !state.loadingMore, modifier = Modifier.padding(horizontal = 8.dp)) {
                                Text(stringResource(R.string.show_more, more))
                            }
                        }
                    }
                }
            }
        }
    }
    state.notice?.let { failed ->
        Box(Modifier.fillMaxSize().padding(16.dp), contentAlignment = Alignment.BottomCenter) {
            Surface(color = MaterialTheme.colorScheme.inverseSurface, shape = RoundedCornerShape(8.dp)) {
                Text(stringResource(failedText(failed)), color = MaterialTheme.colorScheme.inverseOnSurface, modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
            }
        }
    }
    confirm?.let { (row, action) ->
        val (title, body) = when (row) {
            is TaskRow.Follow -> stringResource(R.string.confirm_unfollow, row.target) to stringResource(R.string.confirm_unfollow_body)
            is TaskRow.Routine -> stringResource(R.string.confirm_delete, row.name) to stringResource(R.string.confirm_delete_body)
            else -> "" to ""
        }
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(title) },
            text = { Text(body) },
            confirmButton = {
                TextButton(onClick = {
                    confirm = null
                    store.act(row, action)
                }) { Text(stringResource(actionText(action)), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

@Composable
private fun GroupHeader(group: TaskGroup, ended: Boolean, open: Boolean, onToggle: () -> Unit) {
    val title = stringResource(
        when (group.key) {
            "needs_you" -> R.string.group_needs_you
            "active" -> R.string.group_active
            "later" -> R.string.group_later
            "scheduled" -> R.string.group_scheduled
            else -> R.string.group_ended
        },
    )
    Row(
        Modifier.fillMaxWidth().let { if (ended) it.combinedClickableOn(onToggle) else it }.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            if (ended) "$title · ${group.total ?: group.items.size}" else title,
            style = MaterialTheme.typography.titleSmall,
            color = if (group.key == "needs_you") MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f),
        )
        if (ended) Icon(if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.combinedClickableOn(onClick: () -> Unit) = combinedClickable(onClick = onClick)

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TaskRowItem(row: TaskRow, pending: TaskAction?, onOpenChat: (String) -> Unit, onAction: (TaskAction) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val actions = TaskListStore.actions(row)
    val chatId = (row as? TaskRow.Task)?.task?.chat?.id
    val dim = when (row) {
        is TaskRow.Task -> row.task.status == "ended"
        is TaskRow.Routine -> !row.enabled
        is TaskRow.Follow -> row.state != "active"
        else -> false
    }
    Box {
        ListItem(
            headlineContent = { Text(rowTitle(row), maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.alpha(if (dim) 0.6f else 1f)) },
            supportingContent = {
                val line = pending?.let { stringResource(pendingText(it)) } ?: rowLine(row)
                if (line.isNotEmpty()) {
                    Text(
                        line,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        color = when {
                            pending != null -> MaterialTheme.colorScheme.onSurfaceVariant
                            row is TaskRow.Task && row.task.status == "needs_you" -> MaterialTheme.colorScheme.primary
                            row is TaskRow.Routine && row.lastRun?.status == "error" -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
            },
            leadingContent = { RowMark(row) },
            colors = ListItemDefaults.colors(containerColor = Color.Transparent),
            modifier = Modifier.combinedClickable(
                onClick = { chatId?.let(onOpenChat) },
                onLongClick = { if (actions.isNotEmpty() && pending == null) menu = true },
            ),
        )
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            row.createdAt?.let { created ->
                DropdownMenuItem(text = { Text(stringResource(R.string.created_at, dateText(created)), style = MaterialTheme.typography.labelMedium) }, onClick = {}, enabled = false)
                HorizontalDivider()
            }
            for (action in actions) {
                val red = action == TaskAction.Stop || action == TaskAction.Delete
                DropdownMenuItem(
                    text = { Text(stringResource(actionText(action)), color = if (red) MaterialTheme.colorScheme.error else Color.Unspecified) },
                    onClick = {
                        menu = false
                        onAction(action)
                    },
                )
            }
        }
    }
}

@Composable
private fun RowMark(row: TaskRow) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
        when (row) {
            is TaskRow.Task -> when (row.task.status) {
                "needs_you" -> Surface(color = MaterialTheme.colorScheme.primary, shape = CircleShape, modifier = Modifier.size(10.dp)) {}
                "active" -> CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                "later" -> Icon(RomeIcons.Schedule, contentDescription = null, tint = muted, modifier = Modifier.size(20.dp))
                else -> when (row.task.endReason) {
                    "failed" -> Icon(Icons.Filled.Warning, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(20.dp))
                    "stopped", "no_response" -> Icon(Icons.Filled.Close, contentDescription = null, tint = muted, modifier = Modifier.size(20.dp))
                    else -> Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = muted, modifier = Modifier.size(20.dp))
                }
            }
            is TaskRow.Check -> Icon(RomeIcons.Schedule, contentDescription = null, tint = muted, modifier = Modifier.size(20.dp))
            is TaskRow.Follow -> Icon(RomeIcons.Feed, contentDescription = null, tint = muted, modifier = Modifier.size(20.dp))
            is TaskRow.Routine -> Icon(RomeIcons.Repeat, contentDescription = null, tint = muted, modifier = Modifier.size(20.dp))
        }
    }
}

private fun rowTitle(row: TaskRow): String = cc.romeos.mobile.agent.TaskRows.title(row)

/** A row's line: its state, then when, joined by " · ". */
@Composable
private fun rowLine(row: TaskRow): String {
    val parts = mutableListOf<String>()
    when (row) {
        is TaskRow.Task -> {
            val task = row.task
            val schedule = row.schedule?.let { scheduleText(it.at, it.days) }
            when (task.status) {
                "needs_you" -> {
                    val approval = (task.openWait?.get("kind") as? kotlinx.serialization.json.JsonPrimitive)?.content == "approval"
                    parts += stringResource(if (approval) R.string.waiting_approval else R.string.waiting_answer)
                    millisOf(task.waitingSince)?.let { parts += relative(it) }
                }
                "later" -> {
                    val at = row.check?.at
                    when {
                        at != null && row.check.recurring -> {
                            schedule?.let { parts += it }
                            parts += relative(at)
                        }
                        at != null -> parts += stringResource(R.string.checks_at, relative(at))
                        schedule != null -> parts += schedule
                        millisOf(task.laterAt) != null -> parts += stringResource(R.string.checks_at, relative(millisOf(task.laterAt)!!))
                    }
                }
                "ended" -> {
                    parts += stringResource(
                        when (task.endReason) {
                            "failed" -> R.string.ended_failed
                            "stopped" -> R.string.ended_stopped
                            "no_response" -> R.string.ended_no_response
                            else -> R.string.ended_done
                        },
                    )
                    (millisOf(task.completedAt) ?: millisOf(task.updatedAt))?.let { parts += relative(it) }
                }
                else -> {
                    schedule?.let { parts += it }
                    parts += stringResource(R.string.group_active)
                    millisOf(task.updatedAt)?.let { parts += relative(it) }
                }
            }
        }
        is TaskRow.Check -> {
            val check = row.check
            if (check.waitingFor != null) {
                parts += stringResource(R.string.waiting_for, check.waitingFor)
                check.at?.let { parts += relative(it) }
            } else if (check.at != null) {
                parts += stringResource(R.string.checks_at, relative(check.at))
            }
        }
        is TaskRow.Follow -> {
            // The service leads the line; the row is named by what it follows.
            parts += row.label
            when (row.state) {
                "unavailable" -> parts += stringResource(R.string.not_available)
                "off" -> parts += stringResource(R.string.off)
            }
            val clocks = row.digestTimes.map { clock(it) }
            if (clocks.isNotEmpty()) parts += stringResource(R.string.digest_daily, clocks.joinToString(", "))
            row.nextAt?.let { parts += relative(it) }
        }
        is TaskRow.Routine -> {
            parts += triggerText(row.trigger)
            if (!row.enabled) parts += stringResource(R.string.paused)
            row.nextRunAt?.let { parts += relative(it) }
            if (row.lastRun?.status == "error") parts += stringResource(R.string.last_run_failed)
            row.fromTask?.title?.takeIf { it.isNotBlank() }?.let { parts += stringResource(R.string.from_task, it) }
        }
    }
    return parts.filter { it.isNotBlank() }.joinToString(" · ")
}

@Composable
private fun scheduleText(at: String, days: List<String>?): String {
    val time = clock(at)
    return if (days == null || days.size >= 7) stringResource(R.string.daily_at, time) else stringResource(R.string.days_at, weekdays(days), time)
}

@Composable
private fun triggerText(trigger: RoutineTrigger): String {
    val locale = locale()
    val time = trigger.localTime?.let { clock(it) }
    return when (trigger.type) {
        "manual" -> stringResource(R.string.by_hand)
        "event-bus" -> stringResource(R.string.when_arrives, trigger.eventName.orEmpty())
        "schedule" -> {
            val rule = trigger.rrule.orEmpty().split(';').associate { it.substringBefore('=') to it.substringAfter('=', "") }
            val once = trigger.date?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
            when {
                once != null && time != null -> stringResource(R.string.days_at, DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(locale, "MMMd"), locale).format(once), time)
                time != null && rule["FREQ"] == "DAILY" && (rule["INTERVAL"] ?: "1") == "1" -> stringResource(R.string.daily_at, time)
                time != null && rule["FREQ"] == "WEEKLY" && (rule["INTERVAL"] ?: "1") == "1" && rule["BYDAY"] != null -> {
                    val days = rule["BYDAY"]!!.split(',').map { it.take(2).lowercase() }
                    if (days.size >= 7) stringResource(R.string.daily_at, time) else stringResource(R.string.days_at, weekdays(days), time)
                }
                else -> stringResource(R.string.on_schedule)
            }
        }
        else -> stringResource(R.string.on_schedule)
    }
}

@Composable
private fun locale(): Locale = LocalConfiguration.current.locales[0] ?: Locale.ROOT

/** `HH:mm` in the phone's own way of writing a time. */
@Composable
private fun clock(at: String): String {
    val locale = locale()
    return runCatching { LocalTime.parse(at).format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale)) }.getOrDefault(at)
}

/** `mon`, `tue`… (or `MO`, `TU`…) as the phone's short weekday names, in week order. */
@Composable
private fun weekdays(days: List<String>): String {
    val names = mapOf("mo" to DayOfWeek.MONDAY, "tu" to DayOfWeek.TUESDAY, "we" to DayOfWeek.WEDNESDAY, "th" to DayOfWeek.THURSDAY, "fr" to DayOfWeek.FRIDAY, "sa" to DayOfWeek.SATURDAY, "su" to DayOfWeek.SUNDAY)
    val locale = locale()
    return days.mapNotNull { names[it.take(2).lowercase()] }.distinct().sorted().joinToString(", ") { it.getDisplayName(TextStyle.SHORT, locale) }
}

private fun isoMillis(iso: String): Long = runCatching { Instant.parse(iso).toEpochMilli() }.getOrDefault(System.currentTimeMillis())

/** "now", "5 min. ago", "in 2 hr." — the phone's own words for a near time; under a minute is now. */
@Composable
private fun relative(millis: Long): String {
    val now = System.currentTimeMillis()
    if (kotlin.math.abs(now - millis) < DateUtils.MINUTE_IN_MILLIS) return stringResource(R.string.just_now)
    return DateUtils.getRelativeTimeSpanString(millis, now, DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE).toString()
}

@Composable
private fun dateText(millis: Long): String {
    val locale = locale()
    return Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale))
}

private fun actionText(action: TaskAction) = when (action) {
    TaskAction.Stop -> R.string.stop
    TaskAction.Done -> R.string.action_done
    TaskAction.Cancel -> R.string.action_cancel
    TaskAction.Unfollow -> R.string.action_unfollow
    TaskAction.Pause -> R.string.action_pause
    TaskAction.Resume -> R.string.action_resume
    TaskAction.Delete -> R.string.action_delete
}

private fun pendingText(action: TaskAction) = when (action) {
    TaskAction.Stop -> R.string.pending_stop
    TaskAction.Done -> R.string.pending_done
    TaskAction.Cancel -> R.string.pending_cancel
    TaskAction.Unfollow -> R.string.pending_unfollow
    TaskAction.Pause -> R.string.pending_pause
    TaskAction.Resume -> R.string.pending_resume
    TaskAction.Delete -> R.string.pending_delete
}

private fun failedText(action: TaskAction) = when (action) {
    TaskAction.Stop -> R.string.failed_stop
    TaskAction.Done -> R.string.failed_done
    TaskAction.Cancel -> R.string.failed_cancel
    TaskAction.Unfollow -> R.string.failed_unfollow
    TaskAction.Pause -> R.string.failed_pause
    TaskAction.Resume -> R.string.failed_resume
    TaskAction.Delete -> R.string.failed_delete
}

// Outputs

private enum class OutputsFilter { All, Files, Media }

@Composable
private fun OutputsTab(store: OutputsStore, workspace: Workspace) {
    val state by store.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var filter by rememberSaveable { mutableStateOf(OutputsFilter.All) }
    var opening by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<Int?>(null) }
    val open: (ChatOutput) -> Unit = { output ->
        val link = output.contentUrl?.takeIf { it.startsWith("/api/") && !output.missing }
        if (link == null) {
            notice = if (output.missing) R.string.moved_or_deleted else R.string.cannot_open
        } else {
            opening = output.id
            notice = null
            scope.launch {
                notice = openOutput(context, workspace, output, link)
                opening = null
            }
        }
    }
    when {
        !state.loaded && !state.failed -> Centered { CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp) }
        state.failed -> Centered { Text(stringResource(R.string.outputs_failed), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        state.outputs.isEmpty() && state.indexing -> Centered { Text(stringResource(R.string.outputs_indexing), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        state.outputs.isEmpty() -> Empty(R.string.no_outputs, R.string.no_outputs_hint)
        else -> {
            val filtering = state.outputs.size > Outputs.FILTER_FROM
            val shown = state.outputs.filter { output ->
                val media = OutputType.of(output).media
                !filtering || filter == OutputsFilter.All || (filter == OutputsFilter.Media) == media
            }
            val today = LocalDate.now()
            val (recent, earlier) = shown.partition { runCatching { Instant.parse(it.at).atZone(ZoneId.systemDefault()).toLocalDate() == today }.getOrDefault(false) }
            LazyColumn(Modifier.fillMaxSize()) {
                if (filtering) {
                    item(key = "filters") {
                        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            for ((value, label) in listOf(OutputsFilter.All to R.string.filter_all, OutputsFilter.Files to R.string.filter_files, OutputsFilter.Media to R.string.filter_media)) {
                                FilterChip(selected = filter == value, onClick = { filter = value }, label = { Text(stringResource(label)) })
                            }
                        }
                    }
                }
                if (shown.isEmpty()) {
                    item(key = "none") {
                        Text(
                            stringResource(if (filter == OutputsFilter.Media) R.string.no_media else R.string.no_files),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(16.dp),
                        )
                    }
                }
                outputSection("today", R.string.today, recent, opening, open, workspace::openTask)
                outputSection("earlier", R.string.earlier, earlier, opening, open, workspace::openTask)
            }
        }
    }
    notice?.let {
        Box(Modifier.fillMaxSize().padding(16.dp), contentAlignment = Alignment.BottomCenter) {
            Surface(color = MaterialTheme.colorScheme.inverseSurface, shape = RoundedCornerShape(8.dp)) {
                Text(stringResource(it), color = MaterialTheme.colorScheme.inverseOnSurface, modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
            }
        }
    }
}

private fun LazyListScope.outputSection(
    key: String,
    title: Int,
    outputs: List<ChatOutput>,
    opening: String?,
    open: (ChatOutput) -> Unit,
    openChat: (String) -> Unit,
) {
    if (outputs.isEmpty()) return
    item(key = "head-$key") {
        Text(
            stringResource(title),
            style = MaterialTheme.typography.titleSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
        )
    }
    items(outputs, key = { it.id }) { output -> OutputRow(output, opening == output.id, open, openChat) }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OutputRow(output: ChatOutput, opening: Boolean, open: (ChatOutput) -> Unit, openChat: (String) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val type = OutputType.of(output)
    val source = when {
        output.missing -> stringResource(R.string.moved_or_deleted)
        output.from != null -> stringResource(R.string.output_from, output.from.name)
        output.kind == "shown" -> stringResource(R.string.output_shown)
        else -> stringResource(R.string.output_written)
    }
    Box {
        ListItem(
            headlineContent = { Text(Outputs.title(output.name), maxLines = 1, overflow = TextOverflow.Ellipsis) },
            supportingContent = { Text(stringResource(typeText(type)) + " · " + source, maxLines = 1, overflow = TextOverflow.Ellipsis) },
            leadingContent = { OutputThumb(output, type) },
            trailingContent = {
                if (opening) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    Text(relative(isoMillis(output.at)), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
            colors = ListItemDefaults.colors(containerColor = Color.Transparent),
            modifier = Modifier.alpha(if (output.missing) 0.6f else 1f).combinedClickable(
                onClick = { if (!opening) open(output) },
                onLongClick = { if (output.from != null) menu = true },
            ),
        )
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.open_task_chat)) },
                onClick = {
                    menu = false
                    output.from?.chatId?.let(openChat)
                },
            )
        }
    }
}

@Composable
private fun OutputThumb(output: ChatOutput, type: OutputType) {
    var failed by remember(output.id) { mutableStateOf(false) }
    val origin = cc.romeos.mobile.ImageAuth.session?.origin
    val thumb = output.thumbnailUrl
        ?.takeIf { type == OutputType.Picture && !output.missing && !failed && origin != null }
        ?.let { Outputs.thumbnailAddress(origin!!, it) }
    if (thumb != null) {
        // A thumbnail that does not load gives way to the type's icon.
        AsyncImage(
            model = thumb,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            onError = { failed = true },
            modifier = Modifier.size(40.dp).clip(RoundedCornerShape(8.dp)),
        )
        return
    }
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(8.dp), modifier = Modifier.size(40.dp)) {
        Box(contentAlignment = Alignment.Center) {
            Icon(
                when (type) {
                    OutputType.Document -> RomeIcons.Document
                    OutputType.Spreadsheet -> RomeIcons.Table
                    OutputType.Page -> RomeIcons.Page
                    OutputType.Picture -> RomeIcons.Photo
                    OutputType.Audio -> RomeIcons.Audio
                    OutputType.Video -> RomeIcons.Video
                    OutputType.Code -> RomeIcons.Code
                    OutputType.File -> RomeIcons.File
                },
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(22.dp),
            )
        }
    }
}

private fun typeText(type: OutputType) = when (type) {
    OutputType.Document -> R.string.type_document
    OutputType.Spreadsheet -> R.string.type_spreadsheet
    OutputType.Page -> R.string.type_page
    OutputType.Picture -> R.string.type_picture
    OutputType.Audio -> R.string.type_audio
    OutputType.Video -> R.string.type_video
    OutputType.Code -> R.string.type_code
    OutputType.File -> R.string.type_file
}

/** Files this large are not opened on the phone. */
private const val OUTPUT_LIMIT = 100L * 1024 * 1024

/**
 * Downloads an output into the app's cache and hands it to an app that opens its type; a
 * page or a drawing goes to the share sheet. Returns a notice when it cannot.
 */
private suspend fun openOutput(context: Context, workspace: Workspace, output: ChatOutput, link: String): Int? {
    val dir = File(context.cacheDir, "outputs/${output.id.replace(Regex("[^A-Za-z0-9_-]"), "_")}").apply { mkdirs() }
    val file = File(dir, output.name.replace(Regex("[/\\\\]"), "_").ifBlank { "file" })
    val ok = try {
        workspace.api.downloadTo(link, file, OUTPUT_LIMIT)
    } catch (e: Exception) {
        if (e is kotlinx.coroutines.CancellationException) throw e
        return if ((e as? cc.romeos.mobile.net.ApiException)?.status == 404) R.string.moved_or_deleted else R.string.file_failed
    }
    if (!ok) {
        file.delete()
        return R.string.too_large_open
    }
    val uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)
    val type = output.mimeType ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
    val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    val share = Intent.createChooser(
        Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
        null,
    )
    try {
        context.startActivity(if (Outputs.shares(output)) share else view)
    } catch (_: ActivityNotFoundException) {
        context.startActivity(share)
    }
    return null
}

@Composable
private fun Centered(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) { content() }
}

@Composable
private fun Empty(title: Int, hint: Int) {
    Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Text(stringResource(title), style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.size(8.dp))
        Text(stringResource(hint), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
    }
}
