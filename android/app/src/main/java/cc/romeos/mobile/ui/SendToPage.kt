package cc.romeos.mobile.ui

import android.os.Build
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.annotation.RequiresApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.TopicList
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ConciergeChat

/** The frames an activity started again takes to open the shell's windows: a sheet, and a dialog over it. */
private const val SHELL_FRAMES = 4

/**
 * Picks the chat for what another app shared. It is a window of its own, opened last, so it comes
 * over the sheets, dialogs and viewers the chat has open, and they are as they were once it goes.
 * Close and Back drop the share and return to that app.
 */
@Composable
fun SendToPage(workspace: Workspace, app: AppModel) {
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val several by app.severalRomes.collectAsStateWithLifecycle()
    val name by workspace.name.collectAsStateWithLifecycle()
    LaunchedEffect(workspace) { workspace.watchChatList() }
    var last by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        repeat(SHELL_FRAMES) { withFrameNanos {} }
        last = true
    }
    if (!last) {
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background))
        return
    }
    Dialog(
        onDismissRequest = app::dropShare,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        ListWindow()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !WindowInsets.isImeVisible) BackFirst(app::dropShare)
        SendToList(
            workspace = workspace,
            chats = chats,
            title = if (several) stringResource(R.string.send_to_rome, name) else stringResource(R.string.send_to),
            onClose = app::dropShare,
            onPick = { app.sendShareTo(workspace, it) },
        )
    }
}

/** The list's window comes and goes at once. */
@Composable
private fun ListWindow() {
    val view = LocalView.current
    SideEffect { (view.parent as? DialogWindowProvider)?.window?.setWindowAnimations(0) }
    PageBarIcons()
}

/** In a dialog that fills the screen: its system bars' icons follow the page's background. A window's own are light. */
@Composable
internal fun PageBarIcons() {
    val view = LocalView.current
    val light = MaterialTheme.colorScheme.background.luminance() > 0.5f
    SideEffect {
        val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
        WindowCompat.getInsetsController(window, view).run {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }
}

/**
 * Back closes the list at the first press. When the app was left with its keyboard up, the keyboard's
 * own Back stays on the window opened next, hidden as it is, and would take that press.
 */
@RequiresApi(Build.VERSION_CODES.TIRAMISU)
@Composable
private fun BackFirst(onBack: () -> Unit) {
    val dispatcher = (LocalView.current.parent as? DialogWindowProvider)?.window?.onBackInvokedDispatcher ?: return
    val back by rememberUpdatedState(onBack)
    DisposableEffect(dispatcher) {
        val callback = OnBackInvokedCallback { back() }
        dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_OVERLAY, callback)
        onDispose { dispatcher.unregisterOnBackInvokedCallback(callback) }
    }
}

@Composable
internal fun SendToList(
    workspace: Workspace,
    chats: List<ConciergeChat>,
    title: String,
    onClose: () -> Unit,
    /** The chat picked, by id; null for a new chat. */
    onPick: (String?) -> Unit,
) {
    val field = rememberTextFieldState()
    val focusManager = LocalFocusManager.current
    val query = field.text.trim()
    val chatName = stringResource(R.string.chat)
    val newChat = stringResource(R.string.new_chat)
    val main = chats.firstOrNull { it.main && chatName.contains(query, ignoreCase = true) }
    val topics = TopicList.sendable(chats).filter { it.name.ifBlank { newChat }.contains(query, ignoreCase = true) }
    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding()
            .imePadding(),
    ) {
        TitleBar(title) {
            GlassCircleButton(onClick = onClose, label = stringResource(R.string.close)) { Icon(RomeIcons.Close, contentDescription = null) }
        }
        Column(Modifier.fillMaxSize().readableColumn()) {
            SearchCapsule(field, label = stringResource(R.string.search), onSearch = focusManager::clearFocus)
            Refreshable(onRefresh = workspace::refreshChats) {
                val list = rememberLazyListState()
                LaunchedEffect(list) { snapshotFlow { list.isScrollInProgress }.collect { if (it) focusManager.clearFocus() } }
                LazyColumn(
                    state = list,
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                    modifier = Modifier.fillMaxSize().navigationBarsPadding(),
                ) {
                    if (query.isEmpty()) {
                        item(key = "new") {
                            DrawerItem(newChat, selected = false, unread = 0, onClick = { onPick(null) }) { tint ->
                                Icon(RomeIcons.Add, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp))
                            }
                        }
                    }
                    if (main != null) {
                        item(key = "main") {
                            DrawerItem(chatName, selected = false, unread = 0, onClick = { onPick(main.id) }) { tint ->
                                Icon(RomeIcons.Chat, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp))
                            }
                        }
                    }
                    if (query.isEmpty() && topics.isNotEmpty()) {
                        item(key = "topics") {
                            Column {
                                Spacer(Modifier.padding(start = 12.dp, end = 12.dp, top = 14.dp).fillMaxWidth().height(0.5.dp).background(drawerColors().hair))
                                Text(
                                    stringResource(R.string.topic_chats),
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(start = 12.dp, top = 14.dp, bottom = 6.dp).semantics { heading() },
                                )
                            }
                        }
                    }
                    if (query.isNotEmpty() && main == null && topics.isEmpty()) {
                        item(key = "none") {
                            Box(Modifier.fillParentMaxSize(), contentAlignment = Alignment.Center) {
                                Text(stringResource(R.string.no_matching_chats), fontSize = 17.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                    items(topics, key = { it.id }) { chat -> TargetRow(workspace, chat) { onPick(chat.id) } }
                }
            }
        }
    }
}

@Composable
private fun TargetRow(workspace: Workspace, chat: ConciergeChat, onClick: () -> Unit) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(ROW_SHAPE)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp),
    ) {
        TopicMark(workspace, chat, pinned = chat.pinnedAt != null)
        Text(
            topicTitle(chat),
            fontSize = 16.sp,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).padding(vertical = 10.dp),
        )
    }
}
