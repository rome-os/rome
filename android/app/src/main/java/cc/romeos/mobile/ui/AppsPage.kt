package cc.romeos.mobile.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.apps.AppAction
import cc.romeos.mobile.apps.AppActionsStore
import cc.romeos.mobile.apps.AppLinks
import cc.romeos.mobile.apps.RecentApps
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstalledApp
import kotlinx.coroutines.launch

/**
 * The drawer's Apps page, as iOS draws it (`AppsScreen`): the apps the guardian made or
 * installed, laid out like a home screen, each opening full screen. The apps last opened from
 * this phone come first under Recent; "New app" at the end offers ideas to make one with Chat,
 * and with no apps yet a short guide does. A long press offers the app's menu, as the web's.
 */
@Composable
fun AppsPage(workspace: Workspace, onMenu: () -> Unit, menuDot: Boolean) {
    val all by workspace.apps.collectAsStateWithLifecycle()
    val account by workspace.account.collectAsStateWithLifecycle()
    val context = LocalContext.current
    // Read each time the page shows (an app over it leaves it, and it comes back anew): an app opened since goes first.
    val recentIds = remember(workspace) { RecentApps.of(context, workspace.api.originUrl.host).ids() }
    var failed by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val load: () -> kotlinx.coroutines.Job = {
        scope.launch {
            failed = false
            if (workspace.readApps() == null && workspace.apps.value == null) failed = true
            // What the apps' long-press menus offer. Each showing reads them, as after an app's details page.
            workspace.appActions.refresh()
        }
    }
    LaunchedEffect(workspace) { load() }
    var showIdeas by remember { mutableStateOf(false) }
    var confirming by remember { mutableStateOf<Pair<InstalledApp, AppAction>?>(null) }
    // As in the app's own menu: none for a visitor.
    val manages = account?.guardian != false
    val run: (AppAction, InstalledApp) -> Unit = { action, app ->
        when {
            action.opensDetails -> workspace.openPage(AppLinks.detailsUrl(workspace.api.session.origin, app.id))
            action.confirms -> confirming = app to action
            else -> workspace.appActions.perform(action, app)
        }
    }

    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).statusBarsPadding()) {
            PageHeader(onMenu, menuDot, stringResource(R.string.apps))
            VoiceReturnBanner(workspace, chat = null, Modifier.align(Alignment.CenterHorizontally).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 8.dp))
            val list = all?.let(AppLinks::mine)
            when {
                list == null && failed -> Centered {
                    Text(stringResource(R.string.could_not_load_apps), fontSize = 17.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                    Spacer(Modifier.height(6.dp))
                    Text(stringResource(R.string.check_network_hint), fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
                    Spacer(Modifier.height(16.dp))
                    OutlinedButton(onClick = { load() }) { Text(stringResource(R.string.try_again)) }
                }
                list == null -> Box(Modifier.fillMaxWidth().padding(top = 60.dp), contentAlignment = Alignment.TopCenter) {
                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.5.dp)
                }
                else -> Refreshable(onRefresh = load, modifier = Modifier.fillMaxSize()) {
                    if (list.isEmpty()) {
                        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(top = 60.dp, bottom = 32.dp)) {
                            AppGuide(onStart = workspace::startInChat)
                        }
                    } else {
                        val recent = RecentApps.pick(recentIds, list)
                        AppGrid(
                            workspace = workspace,
                            groups = if (recent.isEmpty()) listOf(R.string.my_apps to list) else listOf(R.string.recent to recent, R.string.my_apps to list),
                            actions = workspace.appActions.takeIf { manages },
                            onAction = run,
                            onOpen = { workspace.openApp(it) },
                            onNew = { showIdeas = true },
                        )
                    }
                }
            }
        }
        // A write's failure says so here: the chat's notices are under this page.
        AppActionNotices(workspace.appActions, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().widthIn(max = Layout.ReadableWidth))
    }
    if (showIdeas) {
        AppIdeasSheet(onDismiss = { showIdeas = false }) { prompt ->
            showIdeas = false
            workspace.startInChat(prompt)
        }
    }
    confirming?.let { (app, action) ->
        UninstallDialog(app, erase = action == AppAction.UninstallAndErase, onDismiss = { confirming = null }) {
            confirming = null
            workspace.appActions.perform(action, app)
        }
    }
}

/** The words of an app menu's entry, as the web's menu says them; `acting` while its write runs. */
@Composable
internal fun AppAction.title(acting: Boolean): String = when (this) {
    AppAction.Remix -> stringResource(R.string.app_remix)
    is AppAction.Upgrade -> if (acting) stringResource(R.string.app_upgrading) else stringResource(R.string.app_upgrade_to, version)
    AppAction.Details -> stringResource(R.string.app_view_details)
    AppAction.Pin -> stringResource(R.string.app_pin)
    AppAction.Unpin -> stringResource(R.string.app_unpin)
    AppAction.Access -> stringResource(R.string.app_access)
    AppAction.Publish -> stringResource(R.string.app_publish)
    AppAction.Disable -> stringResource(if (acting) R.string.app_disabling else R.string.app_disable)
    AppAction.Enable -> stringResource(if (acting) R.string.app_enabling else R.string.app_enable)
    AppAction.Uninstall -> stringResource(R.string.app_uninstall)
    AppAction.UninstallAndErase -> stringResource(R.string.app_uninstall_erase)
}

@Composable
private fun AppAction.icon() = when (this) {
    AppAction.Remix -> RomeIcons.Remix
    is AppAction.Upgrade -> RomeIcons.ArrowCircleUp
    AppAction.Details -> RomeIcons.Info
    AppAction.Pin -> RomeIcons.Pin
    AppAction.Unpin -> RomeIcons.PinOff
    AppAction.Access -> RomeIcons.Language
    AppAction.Publish -> RomeIcons.Publish
    AppAction.Disable, AppAction.Enable -> RomeIcons.Power
    AppAction.Uninstall, AppAction.UninstallAndErase -> RomeIcons.Delete
}

/** An app's menu entries, a group per section of the web's menu. A write is dimmed while one runs. */
@Composable
internal fun appMenu(app: InstalledApp, store: AppActionsStore, onAction: (AppAction) -> Unit): List<List<MenuAction>> {
    // Read so the menu follows what the store learns while it is open.
    store.upgrades.collectAsStateWithLifecycle().value
    store.pinned.collectAsStateWithLifecycle().value
    val acting by store.acting.collectAsStateWithLifecycle()
    return store.menu(app).map { group ->
        group.map { action ->
            MenuAction(
                label = action.title(acting == AppActionsStore.Acting(app.id, action)),
                icon = action.icon(),
                destructive = action.destructive,
                enabled = !(action.changesApp && acting != null),
            ) { onAction(action) }
        }
    }
}

/** A failed write of an app's menu, said briefly, at the bottom of the page that shows it. */
@Composable
internal fun AppActionNotices(store: AppActionsStore, modifier: Modifier = Modifier) {
    val failure by store.failure.collectAsStateWithLifecycle()
    val notices = remember { SnackbarHostState() }
    val text = failure?.let {
        stringResource(
            when (it.action) {
                is AppAction.Upgrade -> R.string.app_failed_upgrade
                AppAction.Enable -> R.string.app_failed_enable
                AppAction.Disable -> R.string.app_failed_disable
                AppAction.Pin -> R.string.app_failed_pin
                AppAction.Unpin -> R.string.app_failed_unpin
                else -> R.string.app_failed_uninstall
            },
            it.name,
        )
    }
    LaunchedEffect(failure) {
        if (text != null) {
            notices.currentSnackbarData?.dismiss()
            notices.showSnackbar(text)
        }
    }
    SnackbarHost(notices, modifier)
}

/** The uninstall an app's menu asks about first, in the web dialog's words. */
@Composable
internal fun UninstallDialog(app: InstalledApp, erase: Boolean, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.app_uninstall_title, app.name)) },
        text = { Text(stringResource(if (erase) R.string.app_uninstall_erase_detail else R.string.app_uninstall_detail)) },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(stringResource(if (erase) R.string.app_uninstall_erase else R.string.app_uninstall), color = MaterialTheme.colorScheme.error)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

private val ICON = 60.dp
private val PADDING = 20.dp
private val SPACING = 8.dp

/** The apps as a home screen: icons in rows of four, three at the largest text sizes, more on a wide page. */
internal object AppGridLayout {
    /** Four columns on a phone, three at the largest text sizes; a wider page adds columns of about a phone's width instead of spreading four apart. */
    fun columns(width: Dp, large: Boolean): Int {
        val base = if (large) 3 else 4
        val narrowest = if (large) 120.dp else 92.dp
        val fits = ((width - PADDING * 2 + SPACING) / (narrowest + SPACING)).toInt()
        return maxOf(base, fits)
    }
}

@Composable
private fun AppGrid(
    workspace: Workspace,
    groups: List<Pair<Int, List<InstalledApp>>>,
    actions: AppActionsStore?,
    onAction: (AppAction, InstalledApp) -> Unit,
    onOpen: (InstalledApp) -> Unit,
    onNew: () -> Unit,
) {
    val large = LocalDensity.current.fontScale >= 1.5f
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val count = AppGridLayout.columns(maxWidth, large)
        // A group's title sits on the first icon's edge.
        val column = (maxWidth - PADDING * 2 - SPACING * (count - 1)) / count
        val edge = maxOf(0.dp, (column - ICON) / 2)
        LazyVerticalGrid(
            columns = GridCells.Fixed(count),
            modifier = Modifier.fillMaxSize(),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(start = PADDING, end = PADDING, top = 8.dp, bottom = 32.dp),
            horizontalArrangement = Arrangement.spacedBy(SPACING),
            verticalArrangement = Arrangement.spacedBy(22.dp),
        ) {
            groups.forEachIndexed { index, (title, apps) ->
                val mine = index == groups.lastIndex
                item(key = "title-$title", span = { GridItemSpan(maxLineSpan) }) {
                    Text(
                        stringResource(title),
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = edge, top = if (index == 0) 12.dp else 20.dp).semantics { heading() },
                    )
                }
                items(apps, key = { "$title:${it.id}" }) { app ->
                    AppCell(workspace, app, actions, onAction = { onAction(it, app) }) { onOpen(app) }
                }
                if (mine) item(key = "new") { NewAppCell(onNew) }
            }
        }
    }
}

/**
 * One app: its icon and its name below. An app that is not running, or has no page, stays in the
 * grid, dimmed, and does not open; its long-press menu still does, so it can be turned on again.
 * While a write from the menu runs on it, a spinner turns over its icon.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AppCell(workspace: Workspace, app: InstalledApp, actions: AppActionsStore?, onAction: (AppAction) -> Unit, onOpen: () -> Unit) {
    val opens = app.fullHref != null
    val acting = actions?.acting?.collectAsStateWithLifecycle()?.value?.appId == app.id
    val point = rememberPressPoint()
    var menu by remember { mutableStateOf(false) }
    val notRunning = stringResource(R.string.not_running)
    val loading = stringResource(R.string.loading)
    Box {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .fillMaxWidth()
                .notePress(point)
                .clip(RoundedCornerShape(12.dp))
                .combinedClickable(
                    role = Role.Button,
                    onClick = { if (opens) onOpen() },
                    onLongClick = if (actions != null) ({ menu = true }) else null,
                )
                .semantics(mergeDescendants = true) {
                    when {
                        acting -> stateDescription = loading
                        !opens -> stateDescription = notRunning
                    }
                }
                .alpha(if (opens) 1f else 0.4f),
        ) {
            Box(contentAlignment = Alignment.Center) {
                AppIcon(workspace, app.id, app.name, ICON)
                if (acting) {
                    Box(Modifier.size(ICON).clip(RoundedCornerShape(ICON * 0.225f)).background(Color.Black.copy(alpha = 0.35f)))
                    CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp)
                }
            }
            CellName(app.name)
        }
        if (actions != null) {
            PressMenu(point, menu, onDismiss = { menu = false }, groups = appMenu(app, actions, onAction))
        }
    }
}

/** The last cell: makes a new app from an idea. */
@Composable
private fun NewAppCell(onClick: () -> Unit) {
    val shape = RoundedCornerShape(ICON * 0.225f)
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable(role = Role.Button, onClick = onClick),
    ) {
        Box(
            Modifier.size(ICON).clip(shape).background(surfaceColors().fill).border(1.dp, surfaceColors().hair, shape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(RomeIcons.Add, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(26.dp))
        }
        CellName(stringResource(R.string.new_app))
    }
}

@Composable
private fun CellName(text: String) {
    Text(
        text,
        fontSize = 12.sp,
        color = MaterialTheme.colorScheme.onSurface,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth(),
    )
}

/** An app the guardian can ask Chat to make, as a ready prompt (AppIdea on iOS). */
private enum class AppIdea(@StringRes val title: Int, @StringRes val detail: Int?, @StringRes val prompt: Int) {
    Own(R.string.app_idea_own, null, R.string.app_idea_own_prompt),
    Habits(R.string.app_idea_habits, R.string.app_idea_habits_detail, R.string.app_idea_habits_prompt),
    Packing(R.string.app_idea_packing, R.string.app_idea_packing_detail, R.string.app_idea_packing_prompt),
    Reading(R.string.app_idea_reading, R.string.app_idea_reading_detail, R.string.app_idea_reading_prompt),
    ;

    val icon @Composable get() = when (this) {
        Own -> RomeIcons.Edit
        Habits -> RomeIcons.CheckCircle
        Packing -> RomeIcons.Luggage
        Reading -> RomeIcons.MenuBook
    }
}

/** With no apps yet: what an app is here, a blank start and three ideas, each putting its prompt in Chat's composer. */
@Composable
private fun AppGuide(onStart: (String) -> Unit) {
    val resources = LocalResources.current
    Column(Modifier.fillMaxWidth().padding(horizontal = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Mascot(Modifier.width(64.dp))
        Spacer(Modifier.height(14.dp))
        Text(stringResource(R.string.app_guide_title), fontSize = 22.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
        Spacer(Modifier.height(10.dp))
        Text(stringResource(R.string.app_guide_detail), fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        Spacer(Modifier.height(20.dp))
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
            AppIdea.entries.forEach { idea ->
                val own = idea == AppIdea.Own
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .heightIn(min = 40.dp)
                        .clip(CircleShape)
                        .background(surfaceColors().elevated)
                        .border(0.5.dp, surfaceColors().hair, CircleShape)
                        .clickable(role = Role.Button) { onStart(resources.getString(idea.prompt)) }
                        .padding(horizontal = 18.dp, vertical = 9.dp),
                ) {
                    val color = if (own) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
                    if (own) Icon(RomeIcons.Edit, contentDescription = null, tint = color, modifier = Modifier.size(16.dp))
                    Text(stringResource(idea.title), fontSize = 15.sp, fontWeight = FontWeight.Medium, color = color)
                }
            }
        }
    }
}

/** "New app": a blank start that looks like Chat's composer, then the ideas in one card. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AppIdeasSheet(onDismiss: () -> Unit, onStart: (String) -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val resources = LocalResources.current
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        containerColor = surfaceColors().sheet,
        scrimColor = surfaceColors().sheetScrim,
    ) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).navigationBarsPadding().padding(bottom = 24.dp)) {
            Text(
                stringResource(R.string.new_app),
                fontSize = 24.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(bottom = 8.dp).semantics { heading() },
            )
            Text(stringResource(R.string.app_ideas_detail), fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 18.dp))
            SectionTitle(R.string.app_ideas_own)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .padding(top = 8.dp, bottom = 22.dp)
                    .fillMaxWidth()
                    .heightIn(min = 50.dp)
                    .clip(RoundedCornerShape(25.dp))
                    .background(surfaceColors().elevated)
                    .border(0.5.dp, surfaceColors().hair, RoundedCornerShape(25.dp))
                    .clickable(role = Role.Button) { onStart(resources.getString(AppIdea.Own.prompt)) }
                    .padding(start = 7.dp, end = 14.dp),
            ) {
                Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) {
                    Icon(RomeIcons.Add, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Text(stringResource(R.string.app_ideas_placeholder), fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            }
            SectionTitle(R.string.app_ideas)
            Column(
                Modifier
                    .padding(top = 8.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(surfaceColors().elevated)
                    .border(0.5.dp, surfaceColors().hair, RoundedCornerShape(16.dp)),
            ) {
                val ideas = AppIdea.entries.filter { it != AppIdea.Own }
                ideas.forEachIndexed { index, idea ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 56.dp)
                            .clickable(role = Role.Button) { onStart(resources.getString(idea.prompt)) }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                    ) {
                        Box(
                            Modifier.size(34.dp).clip(RoundedCornerShape(9.dp)).background(surfaceColors().primarySoft),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(idea.icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(stringResource(idea.title), fontSize = 16.sp, fontWeight = FontWeight.Medium)
                            idea.detail?.let { Text(stringResource(it), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        }
                        Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
                    }
                    if (index < ideas.lastIndex) {
                        Box(Modifier.padding(start = 60.dp).fillMaxWidth().height(0.5.dp).background(surfaceColors().hair))
                    }
                }
            }
        }
    }
}

@Composable
private fun SectionTitle(@StringRes text: Int) {
    Text(
        stringResource(text),
        fontSize = 13.sp,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.semantics { heading() },
    )
}

@Composable
private fun Centered(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        content()
    }
}
