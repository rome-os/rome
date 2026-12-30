package cc.romeos.mobile.ui

import androidx.compose.animation.core.animateFloatAsState
import cc.romeos.mobile.romeupdate.InstanceUpdater
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.DrawerDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.TopicFold
import cc.romeos.mobile.chat.TopicList
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.AccountIdentity
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.ConciergeChatWork
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch

/** The icon column of every row, as wide as the Chat row's icon, so every name starts on one line. */
internal val ICON_COLUMN = 22.dp
internal val ROW_SHAPE = RoundedCornerShape(14.dp)

/**
 * The drawer, as iOS draws it (`DrawerView`): the Search field, Chat, then the topic chats under a header that
 * folds them, with "+" for a new chat; each row has its mark in an icon column (`#`, a pin, the
 * app's icon or a chat on a connection's platform mark, those two with a small pin on their
 * corner) and its unread count at its end. Channels, Older and Archived open in place under the
 * list. A long press on a row offers Pin or Unpin, Rename, Archive and Delete (an app's main
 * chat only Pin and Archive, a chat on a connection only Pin); on an archived one Unarchive and
 * Delete (an app's main chat only Unarchive). On a
 * pinned one the finger can move on from there, which moves the chat among the pinned ones ([PinDrag]).
 * The account row is last.
 */
@Composable
internal fun ChatDrawer(
    workspace: Workspace,
    actions: TopicActions,
    /** The chat on screen. */
    currentId: String?,
    onOpen: (String) -> Unit,
    onNewChat: () -> Unit,
    /** The Search field at the top: opens the Search page. */
    onSearch: () -> Unit,
    /** The account row: the app's Settings. */
    onAppSettings: () -> Unit,
    /** The open Rome's release: its row offers a newer one, and shows a background upgrade. */
    romeUpdate: InstanceUpdater? = null,
    /** The Apps row, the guardian's only: opens the Apps page. */
    onApps: () -> Unit = {},
    /** The Apps page is the page on screen. */
    appsSelected: Boolean = false,
) {
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val archived by workspace.archived.collectAsStateWithLifecycle()
    val colors = drawerColors()
    val context = LocalContext.current
    val fold = remember(workspace) { TopicFold.of(context, workspace.api.originUrl.host) }
    var folded by remember(fold) { mutableStateOf(fold.folded) }
    var channelsOpen by remember(fold) { mutableStateOf(fold.channelsOpen) }
    var olderOpen by remember(fold) { mutableStateOf(fold.olderOpen) }
    var archivedOpen by remember(fold) { mutableStateOf(fold.archivedOpen) }
    val hold = remember(workspace) { OpenHold() }

    val main = chats.firstOrNull { it.main }
    val topics = chats.filter { !it.main }
    hold.decide(currentId, topics)
    val (current, channels, older) = TopicList.groups(topics, hold.held, hold.heldChannel)
    // A group holding the open chat opens, so the selection shows.
    val inChannels = channels.any { it.id == currentId }
    val inOlder = older.any { it.id == currentId }
    val inArchived = archived.any { it.id == currentId }
    LaunchedEffect(inChannels, inOlder, inArchived) {
        if (inChannels && !channelsOpen) channelsOpen = true.also { fold.channelsOpen = true }
        if (inOlder && !olderOpen) olderOpen = true.also { fold.olderOpen = true }
        if (inArchived && !archivedOpen) archivedOpen = true.also { fold.archivedOpen = true }
    }
    val unread = topics.sumOf { if (it.id == currentId) 0 else (it.unread ?: 0).coerceAtLeast(0) }

    DrawerContainer(colors) { short ->
        Column(Modifier.fillMaxSize().padding(start = 14.dp, end = 14.dp, top = 12.dp, bottom = 14.dp)) {
            // On short screens scroll Chat and the heading with the topics. Settings stays
            // reachable even with a long list and an update offered.
            val header: @Composable () -> Unit = {
                SearchRow(onSearch)
                Spacer(Modifier.height(14.dp))
                DrawerItem(
                    title = stringResource(R.string.chat),
                    selected = main != null && main.id == currentId,
                    unread = if (main == null || main.id == currentId) 0 else main.unread ?: 0,
                    onClick = { main?.let { onOpen(it.id) } },
                ) { tint -> Icon(RomeIcons.Chat, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp)) }
                // The guardian has the whole dashboard, its apps included.
                if (workspace.account.collectAsStateWithLifecycle().value?.guardian == true) {
                    DrawerItem(
                        title = stringResource(R.string.apps),
                        selected = appsSelected,
                        unread = 0,
                        onClick = onApps,
                    ) { tint -> Icon(RomeIcons.Apps, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp)) }
                }
                Box(Modifier.padding(start = 12.dp, end = 12.dp, top = 14.dp).fillMaxWidth().height(0.5.dp).background(colors.hair))
                TopicsHeader(
                    folded = folded,
                    unread = unread,
                    onToggle = {
                        folded = !folded
                        fold.folded = folded
                    },
                    onNewChat = onNewChat,
                )
            }
            if (!short) header()
            Refreshable(
                onRefresh = workspace::refreshChats,
                modifier = Modifier.weight(1f),
            ) {
                // Keep the top visible when rotation adds the heading or a chat moves up.
                // Further down, let the list keep the first visible topic in place.
                val list = rememberLazyListState()
                val top = short to (if (folded) null else current.firstOrNull()?.id)
                val lastTop = remember { arrayOfNulls<Pair<Boolean, String?>>(1) }
                if (top != lastTop[0]) {
                    if (lastTop[0] != null && list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0) list.requestScrollToItem(0)
                    lastTop[0] = top
                }
                val movable = if (folded) emptyList() else current.filter { it.pinnedAt != null }.map { it.id }
                val drag = rememberPinDrag(list, movable, actions::movePin)
                LazyColumn(with(drag) { Modifier.fillMaxSize().pinDrag() }, state = list, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (short) item(key = "header") { Column { header() } }
                    val pins = drag.arrange(current).filter { it.pinnedAt != null }
                    val row: LazyListScope.(List<ConciergeChat>, Boolean) -> Unit = { list, isArchived ->
                        items(list, key = { if (isArchived) "a:${it.id}" else topicKey(it.id) }) { chat ->
                            val lifted = !isArchived && drag.lifted == chat.id
                            TopicRow(
                                chat = chat,
                                selected = chat.id == currentId,
                                archived = isArchived,
                                workspace = workspace,
                                onOpen = { onOpen(chat.id) },
                                actions = actions,
                                pins = if (isArchived || folded) emptyList() else pins,
                                lifted = lifted,
                                onHold = { drag.hold(chat.id) },
                                modifier = if (lifted) with(drag) { Modifier.liftedRow(chat.id) } else Modifier.animateItem(),
                            )
                        }
                    }
                    if (folded) {
                        // Folded, only the open chat stays, wherever it is.
                        row(TopicList.foldedRows(topics, currentId), false)
                        row(TopicList.foldedRows(archived, currentId), true)
                    } else {
                        row(drag.arrange(current), false)
                        // No unread or running state on the group's row: its chats show theirs once it opens.
                        if (channels.isNotEmpty()) {
                            item(key = "channels") {
                                GroupRow(stringResource(R.string.channels), channels.size, channelsOpen, Modifier.animateItem()) {
                                    channelsOpen = !channelsOpen
                                    fold.channelsOpen = channelsOpen
                                }
                            }
                            if (channelsOpen) row(channels, false)
                        }
                        if (older.isNotEmpty()) {
                            item(key = "older") {
                                GroupRow(stringResource(R.string.older), older.size, olderOpen, Modifier.animateItem()) {
                                    olderOpen = !olderOpen
                                    fold.olderOpen = olderOpen
                                }
                            }
                            if (olderOpen) row(older, false)
                        }
                        if (archived.isNotEmpty()) {
                            item(key = "archived") {
                                GroupRow(stringResource(R.string.archived), archived.size, archivedOpen, Modifier.animateItem()) {
                                    archivedOpen = !archivedOpen
                                    fold.archivedOpen = archivedOpen
                                }
                            }
                            if (archivedOpen) row(archived, true)
                        }
                    }
                }
            }
            // The open Rome behind its latest release, or updating in the background.
            romeUpdate?.let { updater ->
                val updateRow = updater.status.collectAsStateWithLifecycle().value.rowState
                val agentName by workspace.agentName.collectAsStateWithLifecycle()
                updateRow?.let { DrawerUpdateRow(updater, it, agentName) }
            }
            AccountRow(
                account = workspace.account.collectAsStateWithLifecycle().value,
                name = workspace.name.collectAsStateWithLifecycle().value,
                host = workspace.api.originUrl.host,
                onClick = onAppSettings,
            )
        }
    }
}

@Composable
private fun DrawerContainer(colors: DrawerColors, content: @Composable (short: Boolean) -> Unit) {
    val border = if (LocalWide.current) Modifier.border(0.5.dp, colors.hair) else Modifier
    Surface(color = colors.board, modifier = Modifier.fillMaxSize().then(border)) {
        BoxWithConstraints(Modifier.fillMaxSize().windowInsetsPadding(DrawerDefaults.windowInsets).readableColumn()) {
            content(maxHeight < 418.dp)
        }
    }
}

/**
 * The open chat stays in the group it was in when it opened, as on iOS: one outside Channels and
 * Older stays out of them, so reading it never drops it into Older under the finger, and one in
 * Channels stays there once it is older. Decided once, when the chat is first found in the list.
 */
private class OpenHold {
    private var decidedFor: String? = null
    /** The open chat, kept out of Channels and Older. */
    var held: String? = null
        private set
    /** The open chat, kept in Channels. */
    var heldChannel: String? = null
        private set

    fun decide(openId: String?, topics: List<ConciergeChat>) {
        if (openId == decidedFor) return
        val chat = topics.firstOrNull { it.id == openId }
        decidedFor = chat?.id
        held = chat?.id?.takeIf { !chat.older && !chat.channels }
        heldChannel = chat?.id?.takeIf { chat.channels }
    }
}

/** The Search field atop the drawer, as iOS draws it: a capsule in the drawer's field color that opens the Search page. */
@Composable
private fun SearchRow(onClick: () -> Unit) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .height(44.dp)
            .clip(CircleShape)
            .background(drawerColors().field)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp),
    ) {
        Icon(RomeIcons.Search, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp))
        Text(stringResource(R.string.search), fontSize = 17.sp, color = sub, maxLines = 1)
    }
}

/** Chat and the drawer's other first-level items: a bigger row whose icon takes Rome's color when selected. */
@Composable
internal fun DrawerItem(title: String, selected: Boolean, unread: Int, onClick: () -> Unit, icon: @Composable (Color) -> Unit) {
    val unreadText = if (unread > 0) pluralStringResource(R.plurals.unread_count, unread, unread) else null
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .padding(top = 8.dp)
            .fillMaxWidth()
            .height(48.dp)
            .rowCard(selected)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {
                this.selected = selected
                unreadText?.let { stateDescription = it }
            }
            .padding(horizontal = 12.dp),
    ) {
        Box(Modifier.width(ICON_COLUMN), contentAlignment = Alignment.Center) {
            icon(if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
        }
        Text(
            title,
            fontSize = 17.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.weight(1f),
        )
        if (unread > 0) UnreadBadge(unread)
    }
}

/** "Topic chats" with its chevron folds the list; the light "+" beside it starts a new chat. Folded, the list's unread count shows on it. */
@Composable
private fun TopicsHeader(folded: Boolean, unread: Int, onToggle: () -> Unit, onNewChat: () -> Unit) {
    val turn by animateFloatAsState(if (folded) 0f else 90f, label = "fold")
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val state = stringResource(if (folded) R.string.collapsed else R.string.expanded)
    val unreadText = if (folded && unread > 0) pluralStringResource(R.plurals.unread_count, unread, unread) else null
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 12.dp, top = 6.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 44.dp)
                .clickable(role = Role.Button, interactionSource = null, indication = null, onClick = onToggle)
                .semantics(mergeDescendants = true) {
                    heading()
                    stateDescription = listOfNotNull(state, unreadText).joinToString(", ")
                },
        ) {
            Text(stringResource(R.string.topic_chats), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = sub)
            Icon(RomeIcons.ChevronRight, contentDescription = null, tint = sub, modifier = Modifier.size(14.dp).rotate(turn))
            if (folded && unread > 0) UnreadBadge(unread)
        }
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(44.dp)
                .clip(CircleShape)
                .clickable(role = Role.Button, onClick = onNewChat),
        ) {
            Icon(
                RomeIcons.Add,
                contentDescription = stringResource(R.string.new_topic_chat),
                tint = sub.copy(alpha = 0.75f),
                modifier = Modifier.size(20.dp),
            )
        }
    }
}

/**
 * One topic chat: its mark in the icon column, its name, and how many replies wait unread.
 * An archived chat's name is in the muted text color. A long press opens its menu where the
 * finger went down.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TopicRow(
    chat: ConciergeChat,
    selected: Boolean,
    archived: Boolean,
    workspace: Workspace,
    onOpen: () -> Unit,
    actions: TopicActions,
    /** The pinned chats in list order, which this one moves among when it is one of them. */
    pins: List<ConciergeChat>,
    /** The finger moves the row: it is a card over the others, with its menu closed. */
    lifted: Boolean,
    /** The long press that opened the menu may go on as a drag. */
    onHold: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val pinned = !archived && chat.pinnedAt != null
    val unread = (chat.unread ?: 0).takeIf { it > 0 && !selected } ?: 0
    val press = rememberPressPoint()
    var menu by remember { mutableStateOf(false) }
    if (lifted) SideEffect { menu = false }
    val place = pins.indexOfFirst { it.id == chat.id }
    val moves = pinMoves(chat, pins, place, actions)
    val states = listOfNotNull(
        when {
            place >= 0 && pins.size > 1 -> stringResource(R.string.pinned_place, place + 1, pins.size)
            pinned -> stringResource(R.string.pinned)
            else -> null
        },
        if (unread > 0) pluralStringResource(R.plurals.unread_count, unread, unread) else null,
    )
    Box(modifier.notePress(press)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .rowCard(selected || lifted)
                .combinedClickable(role = Role.Button, onClick = onOpen, onLongClick = {
                    menu = true
                    onHold()
                })
                .semantics(mergeDescendants = true) {
                    this.selected = selected
                    if (states.isNotEmpty()) stateDescription = states.joinToString(", ")
                    if (moves.isNotEmpty()) customActions = moves
                }
                .padding(horizontal = 12.dp),
        ) {
            TopicMark(workspace, chat, pinned, selected)
            Text(
                topicTitle(chat),
                fontSize = 16.sp,
                // An archived chat, or one on a connection no longer connected, in the muted text color.
                color = if (archived || chat.connection?.reachable == false) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(vertical = 10.dp),
            )
            if (unread > 0) UnreadBadge(unread)
        }
        PressMenu(press, menu, { menu = false }, rowActions(chat, archived, pinned, actions))
    }
}

/** A drag's moves for a screen reader, one place at a time; the menu leaves them out. */
@Composable
private fun pinMoves(chat: ConciergeChat, pins: List<ConciergeChat>, place: Int, actions: TopicActions): List<CustomAccessibilityAction> {
    if (place < 0) return emptyList()
    val up = stringResource(R.string.move_up)
    val down = stringResource(R.string.move_down)
    fun move(label: String, after: String?) = CustomAccessibilityAction(label) {
        actions.movePin(chat.id, after)
        true
    }
    return listOfNotNull(
        if (place > 0) move(up, pins.getOrNull(place - 2)?.id) else null,
        if (place < pins.lastIndex) move(down, pins[place + 1].id) else null,
    )
}

/**
 * An app's main chat, which keeps its app's name and is never deleted, Pin and Archive; a chat on a
 * connection, which keeps its platform's name and stays while its platform has it, only Pin; an
 * archived chat Unarchive and, but for an app's main chat, Delete. A chat's header has these in its
 * own menu, with [share] among them. Its Settings are there only.
 */
@Composable
internal fun rowActions(
    chat: ConciergeChat,
    archived: Boolean,
    pinned: Boolean,
    actions: TopicActions,
    share: MenuAction? = null,
): List<MenuAction> {
    val enabled = actions.enabled
    val delete = MenuAction(stringResource(R.string.delete), RomeIcons.Delete, destructive = true, enabled = enabled) { actions.delete(chat) }
    if (archived) {
        val unarchive = MenuAction(stringResource(R.string.unarchive), RomeIcons.Unarchive, enabled = enabled) { actions.restore(chat) }
        return listOfNotNull(share, unarchive, delete.takeUnless { chat.appMain })
    }
    val pin = if (pinned) {
        MenuAction(stringResource(R.string.unpin), RomeIcons.PinOff, enabled = enabled) { actions.pin(chat) }
    } else {
        MenuAction(stringResource(R.string.pin), RomeIcons.Pin, enabled = enabled) { actions.pin(chat) }
    }
    if (chat.connection != null) return listOfNotNull(pin, share)
    val archive = MenuAction(stringResource(R.string.archive), RomeIcons.Archive, enabled = enabled) { actions.archive(chat) }
    if (chat.appMain) return listOfNotNull(pin, share, archive)
    return listOfNotNull(
        pin,
        MenuAction(stringResource(R.string.rename), RomeIcons.Edit, enabled = enabled) { actions.rename(chat) },
        share,
        archive,
        delete,
    )
}

/** A topic chat's mark in the icon column: `#`, a pin, or its app's or platform's icon, with a small pin on its corner. */
@Composable
internal fun TopicMark(workspace: Workspace, chat: ConciergeChat, pinned: Boolean, selected: Boolean = false) {
    Box(Modifier.width(ICON_COLUMN), contentAlignment = Alignment.Center) {
        val sub = MaterialTheme.colorScheme.onSurfaceVariant
        when {
            chat.connection != null -> Box {
                ChannelMark(workspace, chat.connection, tinted = true)
                if (pinned) PinCorner(selected, Modifier.align(Alignment.TopEnd).offset(5.dp, (-5).dp))
            }
            chat.appId != null -> Box {
                AppIcon(workspace, chat.appId, if (chat.appMain) chat.name else chat.appId, 20.dp)
                if (pinned) PinCorner(selected, Modifier.align(Alignment.TopEnd).offset(5.dp, (-5).dp))
            }
            pinned -> Icon(RomeIcons.Pin, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp))
            else -> Icon(RomeIcons.Tag, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp))
        }
    }
}

/** A topic chat's name in the drawer; one with none yet is "New chat". */
@Composable
internal fun topicTitle(chat: ConciergeChat): String = chat.name.trim().ifEmpty { stringResource(R.string.new_chat) }

/** Channels, Older and Archived: a chevron in the icon column that turns as the group opens in place, then the name and how many chats it holds, muted. */
@Composable
private fun GroupRow(title: String, count: Int, open: Boolean, modifier: Modifier = Modifier, onToggle: () -> Unit) {
    val turn by animateFloatAsState(if (open) 90f else 0f, label = "group")
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val state = stringResource(if (open) R.string.expanded else R.string.collapsed)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(ROW_SHAPE)
            .clickable(role = Role.Button, onClick = onToggle)
            .semantics(mergeDescendants = true) {
                heading()
                stateDescription = state
            }
            .padding(horizontal = 12.dp),
    ) {
        Box(Modifier.width(ICON_COLUMN), contentAlignment = Alignment.Center) {
            Icon(RomeIcons.ChevronRight, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp).rotate(turn))
        }
        Text("$title · $count", fontSize = 16.sp, color = sub, maxLines = 1)
    }
}

/** The open Rome's name and address, with a gear: the row opens Settings, as on iOS. */
@Composable
private fun AccountRow(account: AccountIdentity?, name: String, host: String, onClick: () -> Unit) {
    val colors = drawerColors()
    val label = stringResource(R.string.account_row_label, name)
    Box(Modifier.padding(top = 8.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 60.dp)
                .clip(RoundedCornerShape(18.dp))
                .clickable(role = Role.Button, onClick = onClick)
                .semantics(mergeDescendants = true) { contentDescription = label }
                .padding(horizontal = 10.dp, vertical = 8.dp),
        ) {
            AccountAvatar(account?.name ?: name, account?.avatarUrl, 40.dp, 16.sp)
            Column(Modifier.weight(1f)) {
                Text(name, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(host, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Box(contentAlignment = Alignment.Center, modifier = Modifier.size(36.dp).clip(CircleShape).background(colors.field)) {
                Icon(RomeIcons.Settings, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(20.dp))
            }
        }
    }
}

/** The pin on a pinned app chat's icon: a filled pin on a disc in the row's fill, apart from the icon. */
@Composable
private fun PinCorner(selected: Boolean, modifier: Modifier = Modifier) {
    val colors = drawerColors()
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier.size(12.dp).clip(CircleShape).background(if (selected) colors.selected else colors.board),
    ) {
        Icon(RomeIcons.PinFilled, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(9.dp))
    }
}

/** How many replies wait unread, in the web sidebar's unread red. */
@Composable
private fun UnreadBadge(count: Int) {
    // 20 dp tall whatever the text's line height (the theme's body style has 24 sp lines), and at
    // least as wide: one digit makes a circle, more a capsule, as on iOS and the web.
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier.height(20.dp).widthIn(min = 20.dp).clip(CircleShape).background(drawerColors().unread)
            .padding(horizontal = 6.dp).clearAndSetSemantics { },
    ) {
        Text(
            "$count",
            color = Color.White,
            style = TextStyle(fontSize = 12.sp, lineHeight = 14.sp, fontWeight = FontWeight.Bold, fontFeatureSettings = "tnum"),
            maxLines = 1,
        )
    }
}

/** A selected row is a card: the elevated fill with a hairline and a soft shadow. Every row clips its press ripple to the card's shape. */
@Composable
private fun Modifier.rowCard(selected: Boolean): Modifier {
    if (!selected) return clip(ROW_SHAPE)
    val colors = drawerColors()
    return dropShadow(ROW_SHAPE, Shadow(radius = 10.dp, color = colors.shadow, offset = DpOffset(0.dp, 4.dp)))
        .background(colors.selected, ROW_SHAPE)
        .border(0.5.dp, colors.hair, ROW_SHAPE)
        .clip(ROW_SHAPE)
}

/**
 * A delete always asks. An archive asks when there is work to move or stop,
 * and an unarchive when follows moved to Chat are still there.
 */
internal class TopicActions(
    val workspace: Workspace,
    private val scope: CoroutineScope,
    private val failed: (Int) -> Unit,
) {
    sealed interface Ask {
        val chat: ConciergeChat
        data class Delete(override val chat: ConciergeChat, val work: ConciergeChatWork?) : Ask
        data class Archive(override val chat: ConciergeChat, val work: ConciergeChatWork) : Ask
        data class Restore(override val chat: ConciergeChat, val moved: List<ConciergeChatWork.Follow>) : Ask
        data class Rename(override val chat: ConciergeChat) : Ask
    }

    var asking by mutableStateOf<Ask?>(null)
    private var busy by mutableStateOf(false)
    val enabled: Boolean get() = !busy && asking == null

    fun pin(chat: ConciergeChat) = run {
        val pinning = chat.pinnedAt == null
        if (!workspace.pinTopic(chat.id, pinning)) failed(if (pinning) R.string.pin_failed else R.string.unpin_failed)
    }

    fun rename(chat: ConciergeChat) {
        if (enabled) asking = Ask.Rename(chat)
    }

    /** Not held back while another action runs: a drop always takes, and the row is in its new place at once. */
    fun movePin(chatId: String, after: String?) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            if (!workspace.movePin(chatId, after)) failed(R.string.move_failed)
        }
    }

    fun archive(chat: ConciergeChat) = run {
        val work = workspace.topicWork(chat.id)
        if (work != null && !work.isEmpty) asking = Ask.Archive(chat, work)
        else if (!workspace.archiveTopic(chat.id, stoppingWork = false)) failed(R.string.archive_failed)
    }

    fun delete(chat: ConciergeChat) = run {
        asking = Ask.Delete(chat, workspace.topicWork(chat.id))
    }

    fun restore(chat: ConciergeChat) = run {
        val moved = workspace.topicWork(chat.id)?.movedFollows.orEmpty()
        if (moved.isNotEmpty()) asking = Ask.Restore(chat, moved)
        else if (!workspace.restoreTopic(chat.id, movingFollowsBack = false)) failed(R.string.unarchive_failed)
    }

    /** Unarchive from the chat's own bar: it asks what the drawer's does. */
    fun restoreFromBar(chatId: String, onFailure: () -> Unit) = run {
        val moved = workspace.topicWork(chatId)?.movedFollows.orEmpty()
        if (moved.isNotEmpty()) asking = Ask.Restore(workspace.archived.value.firstOrNull { it.id == chatId } ?: ConciergeChat(chatId), moved)
        else if (!workspace.restoreTopic(chatId, movingFollowsBack = false)) onFailure()
    }

    /** A task chat's, from its own menu: held here, so a failure is still said once the guardian has left the chat. */
    fun archiveTask(chatId: String) = run { if (!workspace.archiveTask(chatId)) failed(R.string.archive_failed) }

    fun deleteTask(chatId: String) = run { if (!workspace.deleteTask(chatId)) failed(R.string.delete_chat_failed) }

    fun confirm(action: suspend () -> Boolean) {
        val message = when (asking) {
            null -> return
            is Ask.Delete -> R.string.delete_chat_failed
            is Ask.Archive -> R.string.archive_failed
            is Ask.Restore -> R.string.unarchive_failed
            is Ask.Rename -> R.string.rename_failed
        }
        asking = null
        run { if (!action()) failed(message) }
    }

    private fun run(work: suspend () -> Unit) {
        if (!enabled) return
        busy = true
        scope.launch {
            try {
                work()
            } finally {
                busy = false
            }
        }
    }
}

/** How many follows and tasks a question lists before "and N more". */
private const val LISTED = 5

@Composable
internal fun TopicActionDialogs(actions: TopicActions) {
    val ask = actions.asking ?: return
    val workspace = actions.workspace
    val name = topicTitle(ask.chat)
    val close = { actions.asking = null }
    fun act(block: suspend () -> Boolean): () -> Unit = {
        actions.confirm(block)
    }
    val error = MaterialTheme.colorScheme.error
    when (ask) {
        is TopicActions.Ask.Delete -> {
            val work = ask.work
            val message = when {
                work == null -> stringResource(R.string.delete_chat_moves)
                work.isEmpty -> stringResource(R.string.delete_chat_body)
                else -> asking(stringResource(R.string.delete_chat_has), workItems(work))
            }
            RetireDialog(stringResource(R.string.delete_chat_title, name), message, close) {
                if (work != null && !work.isEmpty) {
                    TextButton(onClick = act { workspace.deleteTopic(ask.chat.id, stoppingWork = false) }) { Text(stringResource(R.string.move_to_chat), color = error) }
                    TextButton(onClick = act { workspace.deleteTopic(ask.chat.id, stoppingWork = true) }) { Text(stringResource(R.string.stop_them), color = error) }
                } else {
                    TextButton(onClick = act { workspace.deleteTopic(ask.chat.id, stoppingWork = false) }) { Text(stringResource(R.string.delete), color = error) }
                }
            }
        }
        is TopicActions.Ask.Archive -> RetireDialog(
            stringResource(R.string.archive_chat_title, name),
            asking(stringResource(R.string.archive_chat_has), workItems(ask.work)),
            close,
        ) {
            TextButton(onClick = act { workspace.archiveTopic(ask.chat.id, stoppingWork = false) }) { Text(stringResource(R.string.move_to_chat)) }
            TextButton(onClick = act { workspace.archiveTopic(ask.chat.id, stoppingWork = true) }) { Text(stringResource(R.string.stop_them), color = error) }
        }
        is TopicActions.Ask.Restore -> RetireDialog(
            stringResource(R.string.unarchive_chat_title, name),
            asking(stringResource(R.string.unarchive_chat_moved), ask.moved.map { stringResource(R.string.following_item, it.name) }),
            close,
        ) {
            TextButton(onClick = act { workspace.restoreTopic(ask.chat.id, movingFollowsBack = false) }) { Text(stringResource(R.string.keep_in_chat)) }
            TextButton(onClick = act { workspace.restoreTopic(ask.chat.id, movingFollowsBack = true) }) { Text(stringResource(R.string.move_them_back)) }
        }
        is TopicActions.Ask.Rename -> NameDialog(
            title = stringResource(R.string.rename_chat_title),
            label = stringResource(R.string.settings_name),
            confirm = stringResource(R.string.rename),
            initial = ask.chat.name,
            onDismiss = close,
        ) { name ->
            // An unchanged name changes nothing.
            if (name == ask.chat.name) close() else actions.confirm { workspace.renameTopic(ask.chat.id, name) }
        }
    }
}

@Composable
private fun workItems(work: ConciergeChatWork): List<String> =
    work.follows.map { stringResource(R.string.following_item, it.name) } +
        work.openTasks.map { stringResource(R.string.open_task_item, it.title) }

/** `lead`, the items (five, then "and N more"), and the question. */
@Composable
private fun asking(lead: String, items: List<String>): String {
    val more = items.size - LISTED
    val lines = buildList {
        add(lead)
        items.take(LISTED).forEach { add("• $it") }
        if (more > 0) add(pluralStringResource(R.plurals.and_more, more, more))
        add("")
        add(stringResource(R.string.what_happens_to_them))
    }
    return lines.joinToString("\n")
}

@Composable
private fun RetireDialog(title: String, message: String, onDismiss: () -> Unit, actions: @Composable () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = { Row { actions() } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

/** An archived chat reads only: this bar, in place of the composer, says so and offers Unarchive. */
@Composable
internal fun ArchivedBar(chatId: String, actions: TopicActions) {
    val scope = rememberCoroutineScope()
    val notices = LocalNotices.current
    val failure = stringResource(R.string.unarchive_failed)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .navigationBarsPadding()
            .padding(start = 20.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
    ) {
        Text(stringResource(R.string.chat_archived), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
        TextButton(
            enabled = actions.enabled,
            onClick = {
                actions.restoreFromBar(chatId) { scope.launch { notices.showSnackbar(failure) } }
            },
        ) { Text(stringResource(R.string.unarchive)) }
    }
}
