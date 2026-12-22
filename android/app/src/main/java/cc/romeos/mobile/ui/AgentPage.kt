package cc.romeos.mobile.ui

import android.os.Build
import android.text.format.DateUtils
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.TopAppBarState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.util.lerp
import kotlin.math.roundToInt
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.agent.OutputShareAction
import cc.romeos.mobile.game.TapStreak
import cc.romeos.mobile.agent.OutputType
import cc.romeos.mobile.agent.Outputs
import cc.romeos.mobile.agent.OutputsStore
import cc.romeos.mobile.agent.TaskAction
import cc.romeos.mobile.agent.TaskListStore
import cc.romeos.mobile.chat.Screen
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatOutput
import cc.romeos.mobile.net.RoutineTrigger
import cc.romeos.mobile.net.TaskGroup
import cc.romeos.mobile.net.TaskRow
import cc.romeos.mobile.net.millisOf
import coil3.compose.AsyncImage
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.format.TextStyle
import java.util.Locale
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.launch

/**
 * The Agent page of the Concierge chat on screen, or of an app's main chat over its app ([appAgent]):
 * the mascot and the Concierge's name, over the chat's Tasks and Outputs. An app chat's shows its
 * app's icon and name instead, as its header does. The
 * mascot's top is level with the close button's, as on iOS; scrolling a tab's list up folds the
 * mascot and the name into one row beside the close button, and scrolling back to the top opens
 * them again.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentPage(workspace: Workspace, tab: AgentTab, onGame: (String) -> Unit = {}, appAgent: Screen.AppAgent? = null) {
    val current by workspace.current.collectAsStateWithLifecycle()
    val chat = appAgent?.over?.store ?: current
    val app = chat?.let { chatApp(workspace, it) } ?: appAgent?.over?.app
    val name by workspace.agentName.collectAsStateWithLifecycle()
    val currentTasks by workspace.tasks.collectAsStateWithLifecycle()
    val currentOutputs by workspace.outputs.collectAsStateWithLifecycle()
    val tasks = appAgent?.over?.lists?.tasks ?: currentTasks
    val outputs = appAgent?.over?.lists?.outputs ?: currentOutputs
    val onTab: (AgentTab) -> Unit = { if (appAgent == null) workspace.openAgentPage(it) else workspace.openAppAgent(appAgent.over, it) }
    val notices = LocalNotices.current
    val fold = TopAppBarDefaults.exitUntilCollapsedScrollBehavior()
    // A tap pokes it: the next reaction, as on iOS. Ten quick ones open the stacking game.
    var pokes by remember { mutableIntStateOf(0) }
    val streak = remember { TapStreak() }
    val shownName = agentDisplayName(name)
    val currentName by rememberUpdatedState(shownName)
    Scaffold(
        snackbarHost = { SnackbarHost(notices) },
        topBar = {
            AgentHeader(
                state = fold.state,
                name = app?.name ?: shownName,
                onClose = { if (appAgent == null) workspace.closeAgentPage() else workspace.closeAppAgent(appAgent) },
                avatar = {
                    val shared = Modifier.agentAvatar(chat)
                    if (app != null) {
                        AppAvatar(AgentHeaderSize.Disc, shared) { AppIcon(workspace, app.id, app.name, it) }
                    } else {
                        MascotAvatar(
                            AgentHeaderSize.Disc,
                            busy = false,
                            pokes = pokes,
                            modifier = shared.pointerInput(Unit) {
                                detectTapGestures {
                                    pokes += 1
                                    if (streak.tap(System.nanoTime() / 1e9)) onGame(currentName)
                                }
                            },
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).readableColumn()) {
            // The tabs swipe sideways as well as answer a tap; the page shown is the Agent page's tab.
            val pager = rememberPagerState(initialPage = tab.ordinal) { AgentTab.entries.size }
            val shown by rememberUpdatedState(tab)
            val scope = rememberCoroutineScope()
            LaunchedEffect(tab) { if (pager.targetPage != tab.ordinal) pager.animateScrollToPage(tab.ordinal) }
            LaunchedEffect(pager) {
                snapshotFlow { pager.settledPage }.collect { settled ->
                    if (settled != shown.ordinal) onTab(AgentTab.entries[settled])
                }
            }
            PrimaryTabRow(selectedTabIndex = pager.targetPage) {
                val muted = MaterialTheme.colorScheme.onSurfaceVariant
                for (page in AgentTab.entries) {
                    Tab(
                        selected = pager.targetPage == page.ordinal,
                        onClick = { scope.launch { pager.animateScrollToPage(page.ordinal) } },
                        text = { Text(stringResource(if (page == AgentTab.Tasks) R.string.tasks else R.string.outputs)) },
                        unselectedContentColor = muted,
                    )
                }
            }
            HorizontalPager(state = pager, modifier = Modifier.weight(1f), verticalAlignment = Alignment.Top) { page ->
                Box(Modifier.fillMaxSize()) {
                    CompositionLocalProvider(LocalHeaderFold provides fold.nestedScrollConnection) {
                        when (AgentTab.entries[page]) {
                        // A new chat's blank page has neither yet.
                            AgentTab.Tasks -> tasks?.let { TasksTab(it, onOpenChat = workspace::openTask) } ?: Empty(R.string.no_tasks, R.string.no_tasks_hint)
                            AgentTab.Outputs -> outputs?.let { OutputsTab(it, workspace) } ?: Empty(R.string.no_outputs, R.string.no_outputs_hint)
                        }
                    }
                }
            }
        }
    }
}

// Tasks

@Composable
private fun AgentList(loaded: Boolean, failed: Boolean, error: Int, read: () -> Deferred<Boolean>, content: @Composable () -> Unit) {
    val scope = rememberCoroutineScope()
    val notices = LocalNotices.current
    val message = stringResource(error)
    Refreshable(onRefresh = {
        scope.launch {
            if (!read().await() && loaded) scope.launch { notices.showSnackbar(message) }
        }
    }) {
        when {
            loaded -> content()
            failed -> Centered { RetryNotice(error) { read() } }
            else -> Centered { CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp) }
        }
    }
}

@Composable
private fun TasksTab(store: TaskListStore, onOpenChat: (String) -> Unit) {
    val state by store.state.collectAsStateWithLifecycle()
    var endedOpen by rememberSaveable { mutableStateOf(true) }
    var confirm by remember { mutableStateOf<Pair<TaskRow, TaskAction>?>(null) }
    AgentList(state.loaded, state.failed, R.string.tasks_failed, store::read) {
        if (state.groups.isEmpty()) {
            Empty(R.string.no_tasks, R.string.no_tasks_hint)
        } else {
            LazyColumn(Modifier.fillMaxSize().nestedScroll(LocalHeaderFold.current)) {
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
    }
    val notices = LocalNotices.current
    val failedNotice = state.notice?.let { stringResource(failedText(it)) }
    LaunchedEffect(failedNotice) { failedNotice?.let { notices.showSnackbar(it) } }
    confirm?.let { (row, action) ->
        val (title, body) = when (row) {
            is TaskRow.Follow -> stringResource(R.string.confirm_unfollow, rowTitle(row)) to stringResource(R.string.confirm_unfollow_body)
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
            // Every group's title is muted, Needs you's too: its rows' marks and lines carry the hue (iOS).
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f),
        )
        if (ended) Icon(if (open) RomeIcons.ChevronUp else RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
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
    val more = stringResource(R.string.more_options)
    val canAct = actions.isNotEmpty() && pending == null
    val line = pending?.let { stringResource(pendingText(it)) } ?: rowLine(row)
    // A tap opens the task's chat; a row with no chat opens its actions. Its actions are also
    // behind ⋮ at its end and a long press.
    ListItem(
        onClick = { chatId?.let(onOpenChat) ?: run { if (canAct) menu = true } },
        onLongClick = if (canAct) ({ menu = true }) else null,
        onLongClickLabel = more,
        supportingContent = if (line.isEmpty()) null else {
            {
                Text(
                    line,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    color = when {
                        pending != null -> MaterialTheme.colorScheme.onSurfaceVariant
                        row is TaskRow.Task && row.task.status == "needs_you" -> LocalStatusColors.current.warningText
                        row is TaskRow.Routine && row.lastRun?.status == "error" -> MaterialTheme.colorScheme.error
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
        },
        leadingContent = { RowMark(row) },
        trailingContent = if (actions.isEmpty()) null else {
            {
                Box {
                    IconButton(onClick = { menu = true }, enabled = pending == null) {
                        Icon(RomeIcons.MoreVert, contentDescription = more, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    RomeMenu(
                        expanded = menu,
                        onDismiss = { menu = false },
                        label = row.createdAt?.let { stringResource(R.string.created_at, dateText(it)) },
                        actions = actions.map { action ->
                            MenuAction(
                                stringResource(actionText(action)),
                                destructive = action == TaskAction.Stop || action == TaskAction.Delete,
                            ) { onAction(action) }
                        },
                    )
                }
            }
        },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
    ) {
        Text(rowTitle(row), maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.alpha(if (dim) 0.6f else 1f))
    }
}

@Composable
private fun RowMark(row: TaskRow) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
        when (row) {
            // The same mark as the task's links in the chat.
            is TaskRow.Task -> TaskMark(row.task.status, row.task.endReason, Modifier.fillMaxSize())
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
            // The service leads the line, unless it names the row already.
            if (row.target.isNotEmpty()) parts += row.label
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
    val links = LocalUriHandler.current as? ChatLinkOpener
    val opening = links?.openingOutput
    val scope = rememberCoroutineScope()
    val notices = LocalNotices.current
    val unavailable = stringResource(R.string.cannot_open)
    val missing = stringResource(R.string.moved_or_deleted)
    var filter by rememberSaveable { mutableStateOf(OutputsFilter.All) }
    val openViewer = LocalPictureViewer.current
    val share = rememberOutputSharing(store)
    // A picture opens among the pictures the list shows, so a swipe sideways shows the next.
    val open: (ChatOutput, List<ChatOutput>) -> Unit = open@{ output, rows ->
        Outputs.gallery(output, rows, cc.romeos.mobile.ImageAuth.session?.origin, Build.VERSION.SDK_INT)?.let { (pictures, start) ->
            links?.cancel()
            openViewer(pictures, start)
            return@open
        }
        val file = Outputs.linkedFile(output)
        if (file == null || links == null) {
            scope.launch { notices.showSnackbar(if (output.missing) missing else unavailable) }
        } else {
            links.open(file, output.id, scope)
        }
    }
    AgentList(state.loaded, state.failed, R.string.outputs_failed, store::read) {
        when {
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
                val rows = recent + earlier
                val openAmong: (ChatOutput) -> Unit = { open(it, rows) }
                LazyColumn(Modifier.fillMaxSize().nestedScroll(LocalHeaderFold.current)) {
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
                    outputSection("today", R.string.today, recent, opening, state.sharing.isNotEmpty(), openAmong, workspace::openTask, share::ask)
                    outputSection("earlier", R.string.earlier, earlier, opening, state.sharing.isNotEmpty(), openAmong, workspace::openTask, share::ask)
                }
            }
        }
    }
    share.Question()
}

/**
 * What an output's share entries do, as iOS's Outputs tab: Copy share link copies at once; Share,
 * Update share link and Stop sharing ask first, with the web's words, then run. A link made or
 * updated is copied, as the web copies it, unless anything else was copied while it was on its
 * way. docs/domains/chats.md#share-link
 */
private class OutputSharing(
    private val store: OutputsStore,
    private val scope: kotlinx.coroutines.CoroutineScope,
    private val clipboard: android.content.ClipboardManager?,
    private val notices: androidx.compose.material3.SnackbarHostState,
    private val text: (Int) -> String,
) {
    /** The question waiting for its answer. */
    var asking by mutableStateOf<Pair<OutputShareAction, ChatOutput>?>(null)
        private set

    /** Goes up with every change of the clipboard while the tab shows, here or anywhere. */
    var clipChanges = 0

    fun ask(action: OutputShareAction, output: ChatOutput) {
        if (action != OutputShareAction.CopyLink) {
            if (store.state.value.sharing.isEmpty()) asking = action to output
            return
        }
        val link = output.share?.url
        if (link == null) {
            say(R.string.output_share_failed)
        } else {
            copy(store.url(link))
            copied(R.string.output_link_copied)
        }
    }

    /**
     * The request and the row's change run in the store's scope, so they finish even when the
     * tab goes meanwhile; only the copy and the notice wait here, with the tab.
     */
    private fun answer(action: OutputShareAction, output: ChatOutput) {
        asking = null
        when (action) {
            OutputShareAction.Share, OutputShareAction.Update -> {
                val before = clipChanges
                val request = store.share(output, update = action == OutputShareAction.Update)
                scope.launch {
                    val url = request.await()
                    when {
                        url == null -> say(R.string.output_share_failed)
                        // Something else was copied meanwhile: it stays on the clipboard.
                        clipChanges != before -> Unit
                        else -> {
                            copy(url)
                            copied(if (action == OutputShareAction.Update) R.string.output_link_updated else R.string.output_link_copied)
                        }
                    }
                }
            }
            OutputShareAction.Stop -> {
                val request = store.stopSharing(output)
                scope.launch { say(if (request.await()) R.string.output_share_stopped else R.string.output_stop_failed) }
            }
            OutputShareAction.CopyLink -> Unit
        }
    }

    private fun copy(url: String) {
        clipboard?.setPrimaryClip(android.content.ClipData.newPlainText("link", url))
    }

    /** Android 13 and later show their own line for a copy; earlier ones get the app's. */
    private fun copied(message: Int) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) say(message)
    }

    private fun say(message: Int) {
        scope.launch {
            notices.currentSnackbarData?.dismiss()
            notices.showSnackbar(text(message))
        }
    }

    @Composable
    fun Question() {
        val (action, output) = asking ?: return
        val name = output.name
        val (title, body, confirm) = when (action) {
            OutputShareAction.Update -> Triple(stringResource(R.string.output_update_title, name), R.string.output_update_body, R.string.output_update_link)
            OutputShareAction.Stop -> Triple(stringResource(R.string.output_stop_title, name), R.string.output_stop_body, R.string.shared_links_stop)
            else -> Triple(stringResource(R.string.output_share_title, name), R.string.output_share_body, R.string.output_share_confirm)
        }
        AlertDialog(
            onDismissRequest = { asking = null },
            title = { Text(title) },
            text = { Text(stringResource(body)) },
            confirmButton = {
                TextButton(onClick = { answer(action, output) }) {
                    Text(stringResource(confirm), color = if (action == OutputShareAction.Stop) MaterialTheme.colorScheme.error else androidx.compose.ui.graphics.Color.Unspecified)
                }
            },
            dismissButton = { TextButton(onClick = { asking = null }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

@Composable
private fun rememberOutputSharing(store: OutputsStore): OutputSharing {
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    val notices = LocalNotices.current
    // The words of a notice as the current configuration has them, without a new holder (and its open question) on a change.
    val resources by rememberUpdatedState(androidx.compose.ui.platform.LocalResources.current)
    val clipboard = remember(context) { context.getSystemService(android.content.ClipboardManager::class.java) }
    val sharing = remember(store, scope, clipboard, notices) { OutputSharing(store, scope, clipboard, notices) { resources.getString(it) } }
    androidx.compose.runtime.DisposableEffect(clipboard, sharing) {
        val listener = android.content.ClipboardManager.OnPrimaryClipChangedListener { sharing.clipChanges++ }
        clipboard?.addPrimaryClipChangedListener(listener)
        onDispose { clipboard?.removePrimaryClipChangedListener(listener) }
    }
    return sharing
}

private fun LazyListScope.outputSection(
    key: String,
    title: Int,
    outputs: List<ChatOutput>,
    opening: String?,
    sharing: Boolean,
    open: (ChatOutput) -> Unit,
    openChat: (String) -> Unit,
    onShare: (OutputShareAction, ChatOutput) -> Unit,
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
    items(outputs, key = { it.id }) { output -> OutputRow(output, opening == output.id, sharing, open, openChat) { onShare(it, output) } }
}

/**
 * One output: its kind's icon or a thumbnail, its title, what it is and where it came from, and
 * how long ago. Its ⋮, and a long press, offer its file's share link entries and, for one from a
 * task chat, that chat. While the instance shares files every row keeps the ⋮'s place, so the
 * times line up, and a row whose menu has nothing shows none there.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OutputRow(
    output: ChatOutput,
    opening: Boolean,
    sharing: Boolean,
    open: (ChatOutput) -> Unit,
    openChat: (String) -> Unit,
    onShare: (OutputShareAction) -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    val type = OutputType.of(output)
    val source = when {
        output.missing -> stringResource(R.string.moved_or_deleted)
        output.from != null -> stringResource(R.string.output_from, output.from.name)
        output.kind == "shown" -> stringResource(R.string.output_shown)
        else -> stringResource(R.string.output_written)
    }
    val more = stringResource(R.string.more_options)
    val taskChat = output.from?.chatId
    val shareActions = Outputs.shareActions(output)
    val hasMenu = shareActions.isNotEmpty() || taskChat != null
    val entries = shareActions.map { action ->
        MenuAction(
            stringResource(shareText(action)),
            shareIcon(action),
            destructive = action == OutputShareAction.Stop,
            // A share request of the list runs: every entry but Copy share link waits for it.
            enabled = !sharing || action == OutputShareAction.CopyLink,
        ) { onShare(action) }
    }
    val chatEntry = taskChat?.let { listOf(MenuAction(stringResource(R.string.open_task_chat), RomeIcons.Messages) { openChat(it) }) }.orEmpty()
    ListItem(
        onClick = { if (!opening) open(output) },
        onLongClick = if (hasMenu) ({ menu = true }) else null,
        onLongClickLabel = more,
        supportingContent = { Text(stringResource(typeText(type)) + " · " + source, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        leadingContent = { OutputThumb(output, type) },
        trailingContent = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (opening) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    Text(relative(isoMillis(output.at)), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (hasMenu) {
                    Box {
                        IconButton(onClick = { menu = true }) {
                            Icon(RomeIcons.MoreVert, contentDescription = more, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        // The task chat goes apart from the link's entries, as iOS's divider sets it.
                        if (entries.isEmpty()) {
                            RomeMenu(expanded = menu, onDismiss = { menu = false }, actions = chatEntry)
                        } else {
                            RomeMenu(expanded = menu, onDismiss = { menu = false }, actions = entries, apart = chatEntry)
                        }
                    }
                } else if (Outputs.sharesFiles(output)) {
                    Spacer(Modifier.size(48.dp))
                }
            }
        },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.alpha(if (output.missing) 0.6f else 1f),
    ) {
        Text(Outputs.title(output.name), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

private fun shareText(action: OutputShareAction) = when (action) {
    OutputShareAction.Share -> R.string.share
    OutputShareAction.CopyLink -> R.string.output_copy_link
    OutputShareAction.Update -> R.string.output_update_link
    OutputShareAction.Stop -> R.string.shared_links_stop
}

@Composable
private fun shareIcon(action: OutputShareAction) = when (action) {
    OutputShareAction.Share -> RomeIcons.Share
    OutputShareAction.CopyLink -> RomeIcons.Link
    OutputShareAction.Update -> RomeIcons.Refresh
    OutputShareAction.Stop -> RomeIcons.Cancel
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
    Surface(color = MaterialTheme.colorScheme.secondaryContainer, shape = RoundedCornerShape(8.dp), modifier = Modifier.size(40.dp)) {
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

@Composable
private fun Centered(content: @Composable () -> Unit) {
    Still { Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) { content() } }
}

@Composable
private fun Empty(title: Int, hint: Int) {
    Still {
        Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
            Text(stringResource(title), style = MaterialTheme.typography.titleMedium)
            Spacer(Modifier.size(8.dp))
            Text(stringResource(hint), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        }
    }
}

/**
 * A tab's page with nothing to scroll still takes a drag, so a folded header opens again on a
 * drag down: a tab opened with the header folded may have no list to scroll back to its top.
 */
@Composable
private fun Still(content: @Composable () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val height = maxHeight
        Box(Modifier.nestedScroll(LocalHeaderFold.current).verticalScroll(rememberScrollState())) {
            Box(Modifier.fillMaxWidth().height(height)) { content() }
        }
    }
}

// Header

/** Where a tab's scrolling goes before its list's: the header, which it folds and opens. */
private val LocalHeaderFold = staticCompositionLocalOf<NestedScrollConnection> { object : NestedScrollConnection {} }

private object AgentHeaderSize {
    /** The top bar's height, and the header's when folded. */
    val Bar = 64.dp
    /** The mascot's disc, open. */
    val Disc = 88.dp
    /** The mascot's disc in the folded row. */
    val SmallDisc = 32.dp
    /** The close button's top and the disc's, open. */
    val Top = 8.dp
    val NameGap = 12.dp
    val Bottom = 16.dp
    /** Between the small disc and the name in the folded row. */
    val RowGap = 8.dp
    /** Kept clear on each side of the name: the close button's width and its inset. */
    val Side = 56.dp
}

/**
 * The close button, the mascot and the name. Open, the disc stands centred with its top level with
 * the close button's and the name under it; as [state] folds, the disc shrinks and the name eases
 * into one centred row with it, the top bar's height.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AgentHeader(state: TopAppBarState, name: String, onClose: () -> Unit, avatar: @Composable () -> Unit) {
    val nameStyle = MaterialTheme.typography.headlineSmall
    // Folded, the name is a top bar's title.
    val nameScale = MaterialTheme.typography.titleLarge.fontSize.value / nameStyle.fontSize.value
    Layout(
        content = {
            IconButton(onClick = onClose) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.close)) }
            avatar()
            Text(
                name,
                style = nameStyle,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .semantics { heading() }
                    .graphicsLayer {
                        val scale = lerp(1f, nameScale, state.collapsedFraction)
                        scaleX = scale
                        scaleY = scale
                        transformOrigin = TransformOrigin(0f, 0f)
                    },
            )
        },
        modifier = Modifier.windowInsetsPadding(TopAppBarDefaults.windowInsets).clipToBounds(),
    ) { measurables, constraints ->
        val width = constraints.maxWidth
        val bar = AgentHeaderSize.Bar.roundToPx()
        val top = AgentHeaderSize.Top.roundToPx()
        val close = measurables[0].measure(Constraints())
        val fullDisc = AgentHeaderSize.Disc.roundToPx()
        val text = measurables[2].measure(Constraints(maxWidth = (width - 2 * AgentHeaderSize.Side.roundToPx()).coerceAtLeast(0)))
        val nameTop = top + fullDisc + AgentHeaderSize.NameGap.roundToPx()
        val open = nameTop + text.height + AgentHeaderSize.Bottom.roundToPx()
        // How far the header folds: from its open height to the bar's.
        val limit = (bar - open).toFloat()
        if (state.heightOffsetLimit != limit) state.heightOffsetLimit = limit
        val fraction = state.collapsedFraction
        // The shared element needs the visible size when closing from a folded header.
        val diameter = lerp(fullDisc, AgentHeaderSize.SmallDisc.roundToPx(), fraction)
        val disc = measurables[1].measure(Constraints.fixed(diameter, diameter))
        val height = (open + state.heightOffset).roundToInt().coerceIn(bar, open)
        layout(width, height) {
            close.place(4.dp.roundToPx(), (bar - close.height) / 2)
            val small = AgentHeaderSize.SmallDisc.toPx()
            val textWidth = text.width * nameScale
            val textHeight = text.height * nameScale
            val rowStart = (width - (small + AgentHeaderSize.RowGap.toPx() + textWidth)) / 2
            disc.place(
                lerp((width - fullDisc) / 2f, rowStart, fraction).roundToInt(),
                lerp(top.toFloat(), (bar - small) / 2, fraction).roundToInt(),
            )
            text.place(
                lerp((width - text.width) / 2f, rowStart + small + AgentHeaderSize.RowGap.toPx(), fraction).roundToInt(),
                lerp(nameTop.toFloat(), (bar - textHeight) / 2, fraction).roundToInt(),
            )
        }
    }
}
