package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.foundation.gestures.AnchoredDraggableState
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.window.core.layout.WindowSizeClass
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalUriHandler
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.navigation3.rememberViewModelStoreNavEntryDecorator
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.BlankChat
import cc.romeos.mobile.chat.ChatState
import cc.romeos.mobile.chat.ChatSettingsRequest
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Quote
import cc.romeos.mobile.chat.ThreadView
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.chat.Screen
import cc.romeos.mobile.chat.ShareTurns
import cc.romeos.mobile.chat.TopicList
import cc.romeos.mobile.chat.LoadBar
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.chat.sendLink
import cc.romeos.mobile.agent.ActivityLine
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.apps.ChatApps
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstalledApp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth

/** The open Rome: a drawer of its chats beside the chat on screen, and a task chat over it once opened. */
@Composable
fun ChatShell(workspace: Workspace, app: AppModel, listShown: MutableState<Boolean>) {
    // A drawer action may finish with the drawer still covering the chat or after it closes.
    val drawerNotices = remember(workspace) { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    val actions = remember(workspace, resources) {
        TopicActions(workspace, scope) { message ->
            scope.launch { drawerNotices.showSnackbar(resources.getString(message)) }
        }
    }
    val calling = workspace.voiceCall().active
    KeepScreenOn(calling)
    Box(Modifier.fillMaxSize()) {
        ChatPanes(workspace, app, actions, listShown)
        TopicActionDialogs(actions)
        val page = LocalFold.current?.page ?: PaddingValues()
        SnackbarHost(drawerNotices, Modifier.align(Alignment.BottomCenter).inPane(page).navigationBarsPadding().imePadding().widthIn(max = Layout.ReadableWidth))
    }
}

@Composable
private fun ChatPanes(workspace: Workspace, app: AppModel, actions: TopicActions, listShownState: MutableState<Boolean>) {
    // What this phone kept, shown while the Rome opens: readable, its requests waiting for the open.
    val opening = app.preview.collectAsStateWithLifecycle().value === workspace
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val store by workspace.current.collectAsStateWithLifecycle()
    val sessions by workspace.sessions.collectAsStateWithLifecycle()
    val agentPage by workspace.agentPage.collectAsStateWithLifecycle()
    val search by workspace.search.collectAsStateWithLifecycle()
    val agentName by workspace.agentName.collectAsStateWithLifecycle()
    val activity by workspace.activity.collectAsStateWithLifecycle()
    val taskLinks by workspace.taskLinks.collectAsStateWithLifecycle()
    val archived by workspace.archived.collectAsStateWithLifecycle()
    val pages by workspace.pages.collectAsStateWithLifecycle()
    val apps by workspace.apps.collectAsStateWithLifecycle()
    val appsPage = Screen.Apps in pages
    val notices = remember { SnackbarHostState() }
    val callMotion = remember { CallCardMotion() }
    val links = rememberChatLinks(workspace.api, notices, workspace::openTask, workspace::openLinkedApp, workspace::openConnections, workspace::openPage)
    // The web views of the pages open full screen; a page's view outlives its screen while its app's chat covers it.
    val context = LocalContext.current
    val webs = remember(workspace, context) { AppWebs(context, workspace) }
    DisposableEffect(webs) { onDispose { webs.releaseAll() } }
    LaunchedEffect(webs, pages) { webs.sweep() }
    // A connect card's sign-in opens in a Custom Tab over the app, which the app takes back once the service works.
    val host = LocalActivity.current
    DisposableEffect(workspace, host) {
        workspace.cards.browser = host?.let(::tabBrowser)
        onDispose { workspace.cards.browser = null }
    }
    val fold = LocalFold.current
    val wide = fold != null || LocalWide.current
    val drawer = remember(wide) { AnchoredDraggableState(DrawerValue.Closed) }
    val scope = rememberCoroutineScope()
    // A chat's Settings, over everything while open; the workspace keeps them and their edits.
    val chatSettings by workspace.chatSettings.collectAsStateWithLifecycle()
    // The app's Settings, over everything while open; the workspace keeps their pages.
    val appSettings by workspace.settings.collectAsStateWithLifecycle()
    // A fold fixes the two panes. Keep the user's choice for when the window is flat again.
    var listShown by listShownState
    val pinnedShown = fold != null || (wide && listShown && agentPage == null && pages.none { it is Screen.AppAgent })
    // The list is on screen: pinned, or the drawer open. Showing reads it again.
    val listOpen = if (wide) pinnedShown else drawer.settledValue == DrawerValue.Open
    LaunchedEffect(workspace, listOpen) { if (listOpen) workspace.watchChatList() }
    // The stacking game over the whole app: the "updated" line waits for it to close.
    val game by app.stackGame.collectAsStateWithLifecycle()
    // The keyboard would stay up over the drawer, as iOS has it too.
    val focusManager = LocalFocusManager.current
    LaunchedEffect(drawer.targetValue) { if (drawer.targetValue == DrawerValue.Open) focusManager.clearFocus() }
    // The keyboard would stay up over the app, too.
    val openApp: (InstalledApp) -> Unit = {
        focusManager.clearFocus()
        workspace.openApp(it)
    }
    val closeDrawer: () -> Unit = { if (!wide) scope.launch { drawer.closeMenu() } }
    val onMenu: () -> Unit = {
        if (wide) {
            focusManager.clearFocus()
            listShown = !listShown
        } else {
            scope.launch { drawer.openMenu() }
        }
    }
    val chatList: @Composable () -> Unit = {
        ChatDrawer(
            workspace = workspace,
            actions = actions,
            currentId = store?.sessionId.takeIf { search == null && !appsPage },
            onOpen = { id ->
                workspace.open(id)
                closeDrawer()
            },
            onNewChat = {
                workspace.newChat()
                closeDrawer()
            },
            onSearch = {
                workspace.openSearch()
                closeDrawer()
            },
            // Settings rise over the open drawer, which is still there when they close, as on iOS.
            onAppSettings = workspace::openSettings,
            romeUpdate = app.romeUpdate,
            onApps = {
                workspace.openApps()
                closeDrawer()
            },
            appsSelected = pages.lastOrNull() == Screen.Apps,
        )
    }
    // How far the pinned list has slid in: the page gives up that much of its width.
    val reveal by animateFloatAsState(if (pinnedShown) 1f else 0f, MaterialTheme.motionScheme.defaultSpatialSpec(), label = "list")

    // One tree for both widths: the drawer, the pinned list's column and the page keep their
    // places, so a window resized across the two keeps the open page and its state.
    RevealDrawer(
        state = drawer,
        // The drawer opens by a swipe over the drawer's own pages only, not over what they opened.
        gesturesEnabled = !wide && agentPage == null && pages.all { it == Screen.Apps },
        drawerContent = { if (!wide) chatList() },
    ) { drawerVisible ->
        val listWidth = if (wide) Layout.ListWidth * reveal.coerceIn(0f, 1f) else 0.dp
        val pageInsets = fold?.page ?: PaddingValues(start = listWidth)
        Box(Modifier.fillMaxSize()) {
            if (fold != null || listWidth > 0.dp) {
                val listArea = if (fold != null) {
                    Modifier.fillMaxSize().inPane(fold.list)
                } else {
                    Modifier.fillMaxHeight().width(listWidth).clipToBounds()
                        .wrapContentWidth(Alignment.End, unbounded = true).requiredWidth(Layout.ListWidth)
                }
                Box(listArea) { chatList() }
            }
            Box(
                Modifier.fillMaxSize().inPane(pageInsets)
                    .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
            ) {
                // A link in a reply opens here: a file of this Rome on the phone, a task chat over the chat, anything else as
                // the system opens it. Task links show their task chat's live status as the Concierge chat reads it.
                CompositionLocalProvider(LocalUriHandler provides links, LocalNotices provides notices, LocalTaskLinks provides taskLinks) {
                    val screens = Screen.stack(store, agentPage = agentPage != null, search = search, pages = pages)
                    // One shared transition scope over the screens: the Agent page grows out of the header's avatar.
                    if (screens.isNotEmpty()) SharedTransitionLayout {
                        CompositionLocalProvider(LocalAgentZoom provides this) {
                            NavDisplay(
                                backStack = screens,
                                // A page pushed in, and the one it covers sliding out, stay in the chat's pane: never over the pinned list.
                                modifier = Modifier.clipToBounds(),
                                sharedTransitionScope = this,
                                onBack = workspace::back,
                                // Every screen names its own; nothing falls back to Navigation 3's cross-fade (ScreenMotion).
                                transitionSpec = { ScreenMotion.none },
                                popTransitionSpec = { ScreenMotion.none },
                                predictivePopTransitionSpec = { ScreenMotion.none },
                                entryDecorators = listOf(rememberSaveableStateHolderNavEntryDecorator(), rememberViewModelStoreNavEntryDecorator()),
                                entryProvider = entryProvider {
                                    entry<Screen.Chat>(metadata = ScreenMotion.chat) { (current) ->
                                        val chat = chats.firstOrNull { it.id == current.sessionId } ?: archived.firstOrNull { it.id == current.sessionId }
                                        val session = current.sessionDetails()
                                        val isArchived = chat?.archived ?: (session?.archivedAt != null)
                                        val connection = chat?.connection
                                        // An app chat goes by its app, whose page its avatar opens.
                                        val shownApp = chatApp(workspace, current)
                                        if (connection != null) RereadChannelChat(current)
                                        ChatScreen(
                                            store = current,
                                            workspace = workspace,
                                            mainChatApp = shownApp?.takeIf { chat?.appMain == true },
                                            drawerVisible = drawerVisible,
                                            header = { modifier, onCloseThread, onShare, onCall ->
                                                FloatingChatHeader(
                                                    name = shownApp?.name ?: agentDisplayName(agentName),
                                                    line = ActivityLine.of(activity[current.sessionId]),
                                                    topic = when {
                                                        chat == null -> session?.name?.takeIf { it.isNotBlank() }
                                                        chat.main -> null
                                                        else -> chatTitle(chat)
                                                    },
                                                    onMenu = onMenu,
                                                    onAgent = workspace::openAgentPage,
                                                    zoomSource = current,
                                                    onCloseThread = onCloseThread,
                                                    modifier = modifier,
                                                    menuDot = !listOpen && TopicList.hasUnread(chats, besides = current.sessionId),
                                                    blank = current.blank,
                                                    chat = chat,
                                                    actions = actions,
                                                    onSettings = if (isArchived) null else { { workspace.openChatSettings(ChatSettingsRequest(current.sessionId, main = chat?.main ?: (current.sessionId == chats.firstOrNull { it.main }?.id), appMain = chat?.appMain == true)) } },
                                                    // A chat on a connection is shared on its platform, not from here.
                                                    onShare = onShare.takeIf { connection == null },
                                                    onCall = onCall,
                                                    call = workspace.headerCall(current),
                                                    callMotion = callMotion,
                                                    opening = opening,
                                                    tile = shownApp?.let { { size -> AppIcon(workspace, it.id, it.name, size) } },
                                                    // A blank page's app has no chat with it yet: the Agent page.
                                                    onOpenApp = shownApp?.takeIf { !current.blank && ChatApps.opens(it, apps) }?.let { { openApp(it) } },
                                                )
                                            },
                                            // Once, over the composer of the chat in front: a background upgrade just landed.
                                            notice = {
                                                RomeUpdatedNotice(
                                                    updater = app.romeUpdate,
                                                    agentName = agentName,
                                                    visible = pages.isEmpty() && agentPage == null && search == null && chatSettings == null && appSettings.isEmpty() && !drawerVisible && game == null,
                                                )
                                            },
                                            // An archived chat reads only: a bar offers Unarchive in place of the composer.
                                            // A chat on a connection reads only too: its people speak on their platform.
                                            footer = when {
                                                isArchived -> {
                                                    { ArchivedBar(current.sessionId, actions) }
                                                }
                                                connection != null -> {
                                                    { ChannelChatNote(workspace, connection) }
                                                }
                                                else -> null
                                            },
                                        )
                                    }
                                    entry<Screen.Agent>(metadata = ScreenMotion.agent) {
                                        val tab by workspace.agentTab.collectAsStateWithLifecycle()
                                        // The page grows out of the avatar of the chat under it.
                                        val onGame: (String) -> Unit = { name -> app.openGame(StackGameLaunch(backTo = name)) }
                                        store?.let { chat -> AgentZoomPage(chat) { AgentPage(workspace, tab, onGame) } } ?: AgentPage(workspace, tab, onGame)
                                    }
                                    entry<Screen.Search>(metadata = ScreenMotion.drawerPage) { (open) ->
                                        SearchPage(
                                            search = open,
                                            workspace = workspace,
                                            drawerVisible = drawerVisible,
                                            mainId = chats.firstOrNull { it.main }?.id,
                                            onMenu = onMenu,
                                            menuDot = !listOpen && TopicList.hasUnread(chats, besides = null),
                                            onOpen = workspace::openSearchHit,
                                        )
                                    }
                                    entry<Screen.Apps>(metadata = ScreenMotion.drawerPage) {
                                        AppsPage(
                                            workspace = workspace,
                                            onMenu = onMenu,
                                            menuDot = !listOpen && TopicList.hasUnread(chats, besides = null),
                                        )
                                    }
                                    entry<Screen.Web>(metadata = ScreenMotion.page) { (page) ->
                                        DisposableEffect(page) {
                                            webs.shown(page, true)
                                            onDispose { webs.shown(page, false) }
                                        }
                                        AppWebScreen(workspace, webs.of(page))
                                    }
                                    entry<Screen.AppChat>(metadata = ScreenMotion.page) { page ->
                                        val chat = page.store
                                        val shownApp = chatApp(workspace, chat) ?: page.app
                                        // Archived from the list pinned beside it, or elsewhere.
                                        val listed = archived.firstOrNull { it.id == chat.sessionId } ?: chats.firstOrNull { it.id == chat.sessionId }
                                        val isArchived = listed?.archived == true
                                        ChatScreen(
                                            store = chat,
                                            footer = if (isArchived) {
                                                { ArchivedBar(chat.sessionId, actions) }
                                            } else null,
                                            workspace = workspace,
                                            mainChatApp = shownApp,
                                            // The same header as from the drawer, with Back; its avatar goes back to the app under it.
                                            header = { modifier, onCloseThread, onShare, onCall ->
                                                FloatingChatHeader(
                                                    name = shownApp.name,
                                                    line = ActivityLine.of(activity[chat.sessionId]),
                                                    topic = shownApp.name,
                                                    onMenu = workspace::back,
                                                    onAgent = { workspace.openAppAgent(page, it) },
                                                    onCloseThread = onCloseThread,
                                                    modifier = modifier,
                                                    zoomSource = chat,
                                                    chat = listed,
                                                    actions = actions,
                                                    onSettings = if (isArchived) null else { { workspace.openChatSettings(ChatSettingsRequest(chat.sessionId, appMain = true)) } },
                                                    onShare = onShare,
                                                    onCall = onCall,
                                                    call = workspace.headerCall(chat),
                                                    tile = { size -> AppIcon(workspace, shownApp.id, shownApp.name, size) },
                                                    onOpenApp = if (ChatApps.opens(shownApp, apps)) { { openApp(shownApp) } } else null,
                                                    backs = true,
                                                )
                                            },
                                        )
                                    }
                                    entry<Screen.AppAgent>(metadata = ScreenMotion.agent) { page ->
                                        val tab by workspace.agentTab.collectAsStateWithLifecycle()
                                        AgentZoomPage(page.over.store) { AgentPage(workspace, tab, appAgent = page) }
                                    }
                                    entry<Screen.Task>(metadata = ScreenMotion.page) { (openTask) ->
                                        val listed = sessions[openTask.sessionId]
                                        val session = openTask.sessionDetails() ?: listed
                                        val name = listed?.name?.takeIf { it.isNotBlank() } ?: session?.name?.takeIf { it.isNotBlank() }
                                        ChatScreen(
                                            store = openTask,
                                            footer = if (session?.archivedAt != null) {
                                                { Text(stringResource(R.string.chat_archived), Modifier.navigationBarsPadding().padding(16.dp)) }
                                            } else null,
                                            workspace = workspace,
                                            title = { Text(name ?: stringResource(R.string.task_chat), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                            navigation = {
                                                IconButton(onClick = workspace::back) { Icon(RomeIcons.ArrowBack, contentDescription = stringResource(R.string.back)) }
                                            },
                                            actions = { TaskChatMenu(actions, openTask.sessionId, name ?: stringResource(R.string.task_chat), session) },
                                        )
                                    }
                                },
                            )
                        }
                    }
                    // Sheets over the chat, which stays under them as it was; each lowers before it leaves.
                    ChatSettingsSheet(workspace, chatSettings)
                    AppSettings(workspace, app, appSettings)
                }
            }
        }
    }
}

@Composable
private fun ChatStore.sessionDetails(): ChatSession? {
    val current = state.collectAsStateWithLifecycle()
    return remember(current) { derivedStateOf { current.value.chat } }.value
}

@Composable
private fun chatTitle(chat: ConciergeChat): String = when {
    chat.main -> stringResource(R.string.chat)
    chat.name.isBlank() -> stringResource(R.string.new_chat)
    else -> chat.name
}

// A chat can finish loading and register its handler after the drawer has started opening.
@Composable
internal fun ThreadBackHandler(drawerVisible: Boolean, threadOpen: Boolean, onClose: () -> Unit) {
    BackHandler(enabled = threadOpen && !drawerVisible, onBack = onClose)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    store: ChatStore,
    workspace: Workspace,
    drawerVisible: Boolean = false,
    title: @Composable () -> Unit = {},
    navigation: @Composable () -> Unit = {},
    /** At the end of the top app bar: a task chat's menu. */
    actions: @Composable RowScope.() -> Unit = {},
    /**
     * A header floating over the transcript (a Concierge chat's), in place of the top app bar.
     * While a reply chain is in focus it gets the chain's close action, and once the chat has a
     * turn to share, the action that opens share mode. Last comes the action that starts a voice
     * conversation, while the chat offers one.
     */
    header: (@Composable (Modifier, (() -> Unit)?, (() -> Unit)?, (() -> Unit)?) -> Unit)? = null,
    /** Drawn in place of the composer, as an archived chat's Unarchive bar. */
    footer: (@Composable () -> Unit)? = null,
    /** A line just above the composer, part of its bar: the "updated" notice. */
    notice: (@Composable () -> Unit)? = null,
    /** The app whose main chat this is: its blank page names the app, with the app's icon. */
    mainChatApp: InstalledApp? = null,
) {
    val page = MaterialTheme.colorScheme.background
    val call = workspace.voiceCall()
    val state by store.state.collectAsStateWithLifecycle()
    // Where the transcript stands, kept by this screen's place on the back stack while it is covered.
    val place = rememberTranscriptPlace()
    val list = place.list
    val scope = rememberCoroutineScope()
    val scroll = rememberTranscriptScroll(place)
    // A reply or card that arrives while the guardian reads above the newest rows puts a dot on the button.
    LaunchedEffect(store, scroll) { store.state.map { it.arrivals }.distinctUntilChanged().collect(scroll::arrivals) }
    val jump: (String) -> Unit = { messageId ->
        scope.launch {
            if (store.reveal(messageId)) scrollTo(list, store.state.value, messageId)
        }
    }
    // A quote in a Chat opens its reply chain over the chat; a server without chains goes to the original instead.
    val onQuote: (String, String?, String) -> Unit = { row, from, original ->
        if (store.concierge && from != null) {
            scope.launch { store.openThread(from, row, original)?.let(jump) }
        } else {
            jump(original)
        }
    }
    val thread = state.thread
    // The chain drawn: kept while it hands its rows back to the chat after it closed. The
    // header's close, the composer's placeholder and the chat's own controls follow it.
    var layer by remember(store) { mutableStateOf<ThreadView?>(null) }
    if (thread != null) layer = thread
    ThreadBackHandler(drawerVisible, thread != null, store::closeThread)
    // Taps on the header's phone, which the composer answers. It has one only while it shows.
    val callTaps = remember(store) { MutableSharedFlow<Unit>(extraBufferCapacity = 1) }
    val offersCall = footer == null && layer == null && workspace.offersConversation(store)
    val share = remember(store) { ShareMode(store.shareLink(), store::shareTurns) }
    // Leaving the chat ends share mode, so a link still being made is revoked.
    DisposableEffect(share) { onDispose(share::cancel) }
    val turns = remember(state.rows) { store.shareTurns() }
    val sharing = share.selecting
    BackHandler(enabled = sharing && !drawerVisible, onBack = share::cancel)
    var unreadNotFound by remember(store) { mutableStateOf(false) }
    val account by workspace.account.collectAsStateWithLifecycle()
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val listed = chats.firstOrNull { it.id == store.sessionId }
    val main = listed?.main == true
    // A chat on a connection is shared on its platform, so its messages offer no Share.
    val offersShare = listed?.connection == null
    val focusManager = LocalFocusManager.current
    val density = LocalDensity.current
    // On a landscape cover screen the keyboard can push the editor under the header.
    val compact = compactHeight()
    val compactEditing = compact && WindowInsets.isImeVisible
    // Share mode: from a message's Share with its turn picked, from the header's with none yet.
    val onShare: (String?) -> Unit = { turn ->
        focusManager.clearFocus()
        TextSelection.current.end()
        store.closeThread()
        share.begin(turn)
    }
    val imageRows = remember(turns, share.picked) { turns.imageRows(state.rows, share.picked.orEmpty()) }
    // An older page on its way can hold the start of a picked turn, so the image waits for it.
    if (share.drawing && !state.loadingOlder) ChatImageStage(imageRows, onMade = share::made, onFailed = share::failed)
    share.image?.let { ChatImagePreview(it, onClose = { share.image = null }) }
    if (share.link.showingFiles) ShareFilesSheet(share.link)
    // The link made goes to the system's share sheet, and share mode ends.
    val context = LocalContext.current
    share.link.made?.let { link ->
        LaunchedEffect(link) {
            share.link.made = null
            share.cancel()
            sendLink(context, workspace.api.linkUrl(link.url), link.title)
        }
    }
    val shareAs by workspace.agentName.collectAsStateWithLifecycle()
    val body: @Composable (Modifier, Dp) -> Unit = { modifier, top ->
        // The composer floats over the transcript's foot, as on iOS: the transcript runs on under
        // it, seen blurred through its glass, and its last row rests above it.
        val backdrop = rememberBackdrop()
        var composerHeight by remember { mutableStateOf(0.dp) }
        // Share mode's footer can stand taller than the composer, so the rows get room to scroll
        // clear of it. The rows on screen hold still as that room comes and goes.
        var shareHeight by remember { mutableStateOf(0.dp) }
        val foot = maxOf(composerHeight, shareHeight)
        val makeRoom: (Dp) -> Unit = { height ->
            val more = with(density) { (maxOf(composerHeight, height) - maxOf(composerHeight, shareHeight)).roundToPx() }
            if (more != 0) {
                val offset = list.firstVisibleItemScrollOffset + more
                list.requestScrollToItem(list.firstVisibleItemIndex, offset)
                if (height == 0.dp && list.firstVisibleItemIndex == 0 && offset <= 0) scroll.follow(true)
            }
            shareHeight = height
        }
        // The load bar's height with its gap, while it shows: what is under the header starts below it.
        var barMeasured by remember { mutableStateOf(0.dp) }
        val barHeight = if (LoadBar.of(state) != null) barMeasured else 0.dp
        // The way back to a voice conversation in another chat, first under the header.
        var returnMeasured by remember { mutableStateOf(0.dp) }
        val underHeader = top + if (call.runsElsewhere(store.sessionId) && !compactEditing) returnMeasured else 0.dp
        val chatTop = underHeader + barHeight
        val chatTopPx = with(density) { chatTop.roundToPx() }
        val hold = rememberHoldPress()
        BoxWithConstraints(modifier.imePadding()) {
            // The conversation keeps one centered column of the readable width at most; the lists
            // still run the page's full width, so a drag anywhere on it scrolls them.
            val side = Layout.side(maxWidth)
            Box(Modifier.fillMaxSize().backdropSource(backdrop, page)) {
                when {
                    // Before its first message a Concierge chat shows its blank page, resting on the composer.
                    // A chat that reads only has no composer to rest on: none.
                    footer == null && BlankChat.shows(state, store.concierge) -> BlankChatGreeting(
                        headline = when {
                            mainChatApp != null -> stringResource(R.string.blank_app_headline, mainChatApp.name)
                            main -> stringResource(R.string.blank_main_headline)
                            else -> stringResource(R.string.blank_topic_headline)
                        },
                        account = account,
                        mark = mainChatApp?.let { { size -> AppIcon(workspace, it.id, it.name, size) } },
                        modifier = Modifier
                            .fillMaxSize()
                            .readableColumn()
                            .pointerInput(Unit) { detectTapGestures { focusManager.clearFocus() } }
                            .padding(top = underHeader, bottom = composerHeight),
                    ) {
                        // A new topic chat starts in the working folders, and with the app, picked here.
                        if (store.blank) NewTopicRow(workspace, state.startFailure)
                    }
                    // The gliding rows draw over both lists, clipped to the transcript as the lists are.
                    state.loaded -> SharedTransitionLayout(Modifier.fillMaxSize().clipToBounds()) {
                        val handoff = remember(store) { ThreadHandoff(this, list) }
                        LaunchedEffect(thread == null) {
                            if (thread == null && layer != null) {
                                handoff.move(toLayer = false)
                                layer = null
                            }
                        }
                        Transcript(
                            state = state,
                            list = list,
                            store = store,
                            workspace = workspace,
                            onReply = { store.composer.replyTo = it },
                            onQuote = onQuote,
                            scroll = scroll,
                            top = chatTop,
                            bottom = foot,
                            side = side,
                            handoff = handoff,
                            covered = layer != null,
                            share = share,
                            turns = turns,
                            onShare = onShare.takeIf { offersShare },
                        )
                        layer?.let { view ->
                            ThreadLayer(
                                view = view,
                                handoff = handoff,
                                main = list,
                                chatRows = state.rows,
                                // Below the load bar, so the chain's own failed read keeps its Try again.
                                top = chatTop,
                                bottom = composerHeight,
                                side = side,
                                onLoad = store::loadThread,
                                onRetry = store::retryThread,
                                onClose = store::closeThread,
                            ) { row -> TranscriptRowView(row, store, workspace, turns, onShare.takeIf { offersShare }, onReply = { store.composer.replyTo = it }, onQuote = null, inLayer = true) }
                        }
                    }
                    // Never read, and the bar above says why: nothing under it, as on iOS.
                    state.loadError != null -> Unit
                    else -> CircularProgressIndicator(Modifier.align(Alignment.Center).size(28.dp), strokeWidth = 3.dp)
                }
                if (state.loaded && layer == null) {
                    BackToBottomButton(scroll, list, Modifier.align(Alignment.BottomCenter).padding(bottom = foot + 8.dp))
                    TrackUnreadLine(list, store.unreadPill, UnreadLine.index(state), chatTopPx)
                    UnreadPillButton(
                        store = store,
                        unread = state.unread,
                        notFound = unreadNotFound,
                        onTap = {
                            store.unreadPill.tapped()
                            scope.launch {
                                when (store.revealUnread()) {
                                    true -> {
                                        scroll.follow(false)
                                        UnreadLine.reveal(list, UnreadLine.index(store.state.value), chatTopPx, with(density) { 8.dp.roundToPx() })
                                    }
                                    false -> {
                                        unreadNotFound = true
                                        delay(2_500)
                                        unreadNotFound = false
                                    }
                                    null -> Unit
                                }
                            }
                        },
                        modifier = Modifier.align(Alignment.TopEnd).padding(top = chatTop + 4.dp, end = side),
                    )
                }
                if (!compactEditing) VoiceReturnBanner(
                    workspace,
                    chat = store.sessionId,
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .padding(top = top + 8.dp, start = side, end = side)
                        .onSizeChanged { if (it.height > 0) returnMeasured = with(density) { it.height.toDp() } + 8.dp },
                )
                // Why the newest messages could not be read, under the header; the rows, the reply chain and the pill move below it.
                LoadBarView(
                    bar = LoadBar.of(state),
                    retryFailures = state.retryFailures,
                    onRetry = store::retryLoad,
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .padding(top = underHeader + 8.dp, start = side, end = side)
                        .onSizeChanged { if (it.height > 0) barMeasured = with(density) { it.height.toDp() } + 8.dp },
                )
                // A failed action's notice slides down under the header for a few seconds, below the load bar (iOS `TranscriptBanners`).
                ChatNoticeBanner(state.notice, Modifier.align(Alignment.TopCenter).padding(top = chatTop + 8.dp, start = side, end = side))
                // Notices sit over the composer, over the back-to-bottom button while one shows.
                SnackbarHost(LocalNotices.current, Modifier.align(Alignment.BottomCenter).padding(bottom = foot).widthIn(max = Layout.ReadableWidth))
            }
            // Measure the room below the header in this pane after the keyboard opens.
            // Keep the field and Send at the bottom and let long previews scroll above them.
            // A hold needs all of that room for its arc.
            val available = (maxHeight - chatTop).coerceAtLeast(0.dp)
            val room = if (hold.aloft) available else Layout.composerLimit(available, newTopic = store.blank)
            HoldArcView(hold, Modifier.matchParentSize())
            Box(
                Modifier.align(Alignment.BottomCenter).widthIn(max = Layout.ReadableWidth).heightIn(max = room)
                    .onSizeChanged { composerHeight = with(density) { it.height.toDp() } },
            ) {
                CompositionLocalProvider(LocalBackdrop provides backdrop) {
                    // Share mode covers the composer, which keeps its place and its draft, so the rows hold still.
                    val covered = if (sharing) Modifier.graphicsLayer { alpha = 0f }.clearAndSetSemantics { } else Modifier
                    Column(covered.verticalScroll(rememberScrollState(), reverseScrolling = true)) {
                        notice?.invoke()
                        if (footer != null) footer() else Composer(
                            store = store,
                            workspace = workspace,
                            running = state.running,
                            stopping = state.stopping,
                            inThread = layer != null,
                            suggestion = state.suggestion,
                            chatName = listed?.takeUnless { it.main }?.name?.trim()?.ifEmpty { null },
                            compactEditing = compactEditing,
                            hold = hold,
                            holdFits = available >= HoldArc.FITS.dp,
                            callTaps = callTaps,
                            onSent = {
                                // The guardian's own message brings the list to it. Under a reply chain the
                                // chat stays where it is; the chain shows the send at its end.
                                if (layer == null) {
                                    scroll.follow(true)
                                    scope.launch { list.animateScrollToItem(0) }
                                }
                            },
                        )
                    }
                    if (sharing) {
                        DisposableEffect(share) { onDispose { makeRoom(0.dp) } }
                        // As tall as the composer, which nothing reaches meanwhile. The footer may stand taller, over the rows.
                        Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures { } }) {
                            ShareFooter(
                                share,
                                drawable = imageRows.isNotEmpty(),
                                agentName = shareAs,
                                Modifier.wrapContentHeight(Alignment.Bottom, unbounded = true).onSizeChanged { makeRoom(with(density) { it.height.toDp() }) },
                            )
                        }
                    }
                }
            }
        }
    }
    // A reply's Report, from its long-press menu, in the chat or its reply chain.
    val reporting by store.reporting.collectAsStateWithLifecycle()
    reporting?.let { target ->
        key(target) { ReportSheet(target, send = { note -> store.sendReport(target, note) }, onDismiss = store::endReport) }
    }
    val content = if (compactEditing) Modifier.fillMaxSize().statusBarsPadding() else Modifier.fillMaxSize()
    if (header == null) {
        Scaffold(
            topBar = {
                if (!compactEditing) TopAppBar(
                    title = { if (sharing) Text(stringResource(R.string.selected_count, share.picked?.size ?: 0)) else title() },
                    navigationIcon = {
                        if (sharing) IconButton(onClick = share::cancel) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.action_cancel)) } else navigation()
                    },
                    actions = { if (!sharing) actions() },
                )
            },
            // The chat body and composer already account for the keyboard and navigation bar.
            contentWindowInsets = ScaffoldDefaults.contentWindowInsets.only(WindowInsetsSides.Horizontal),
        ) { padding ->
            body(content.padding(padding), 0.dp)
        }
        return
    }
    // The transcript runs the full height, under the header, which it starts below.
    var headerHeight by remember { mutableStateOf(0.dp) }
    Surface(color = page, contentColor = MaterialTheme.colorScheme.onBackground, modifier = Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize()) {
            body(content, if (compactEditing) 0.dp else headerHeight)
            if (sharing) {
                ShareBar(share)
            } else if (!compactEditing) {
                header(
                    Modifier.onSizeChanged { headerHeight = with(density) { it.height.toDp() } },
                    if (layer != null) store::closeThread else null,
                    if (turns.turnOfRow.isEmpty()) null else ({ onShare(null) }),
                    if (offersCall) ({ callTaps.tryEmit(Unit) }) else null,
                )
            }
        }
    }
}

/** The window is a phone on its side, or as low as one. */
@Composable
internal fun compactHeight(): Boolean = LocalWindowInfo.current.containerDpSize.height < WindowSizeClass.HEIGHT_DP_MEDIUM_LOWER_BOUND.dp

/** Scrolls the list (newest at the bottom, laid out upward) to a message's first row. */
private suspend fun scrollTo(list: LazyListState, state: ChatState, messageId: String) {
    val rows = state.rows.asReversed()
    val index = rows.indexOfLast { rowMessageId(it) == messageId }
    if (index >= 0) list.animateScrollToItem(index)
}

private fun rowMessageId(row: TranscriptRow): String? = when (row) {
    is TranscriptRow.UserText -> row.messageId
    is TranscriptRow.AgentText -> row.messageId
    is TranscriptRow.Widget -> row.messageId
    else -> row.key.substringBefore(':').takeIf { ':' in row.key }
}

/**
 * The transcript's list, for a row that opens in place: it runs upward from the composer, so a
 * row that grows would push its own top up; the row scrolls the list back to keep its top where
 * it was, as iOS's `rowTopHold` does. Null elsewhere, in lists that run downward.
 */
val LocalTranscriptList = staticCompositionLocalOf<LazyListState?> { null }

@Composable
private fun Transcript(
    state: ChatState,
    list: LazyListState,
    store: ChatStore,
    workspace: Workspace,
    onReply: (Quote) -> Unit,
    /** A quote's tap: the tapped row, its message (null while pending) and the quoted message. */
    onQuote: (String, String?, String) -> Unit,
    scroll: TranscriptScroll,
    /** How far down the transcript starts: under a floating header, which it scrolls beneath. */
    top: Dp = 0.dp,
    handoff: ThreadHandoff? = null,
    /** A reply chain covers the list: it stays where it is, hidden and still, until the chain closes. */
    covered: Boolean = false,
    /** How far up it ends: over the composer, which it scrolls beneath. */
    bottom: Dp = 0.dp,
    /** Its padding on each side, which keeps its rows in the readable column. */
    side: Dp = Layout.PagePadding,
    share: ShareMode,
    turns: ShareTurns,
    /** A message's Share, by its turn; null where messages offer none. */
    onShare: ((String) -> Unit)?,
) {
    // Newest at the bottom: the list runs upward from the composer.
    val rows = remember(state.rows) { state.rows.asReversed() }
    val nearTop by remember { derivedStateOf { (list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0) >= list.layoutInfo.totalItemsCount - 3 } }
    LaunchedEffect(nearTop, state.hasOlder, rows.size, state.olderPageResets) { if (nearTop && state.hasOlder) store.loadOlder() }
    // New rows at the bottom come into view while the list follows the newest row. The list
    // keeps its place on the row it showed, so a guardian reading above stays where they are.
    LaunchedEffect(rows.firstOrNull()?.key) { if (scroll.following && !covered) list.animateScrollToItem(0) }
    // The rows the chat opens on lay out whole in its first frame, as on iOS. Parsed a few
    // frames later, as rows that come in afterwards are, the replies would first draw empty
    // and short, with more rows squeezed in between, and then grow and push them away.
    val opening = remember { FirstFrame() }
    LaunchedEffect(opening) {
        withFrameNanos { }
        opening.passed = true
    }

    LazyColumn(
        state = list,
        reverseLayout = true,
        userScrollEnabled = !covered,
        modifier = Modifier.fillMaxSize().endsTextSelectionOnTap(),
        contentPadding = PaddingValues(start = side, end = side, top = 12.dp + top, bottom = 12.dp + bottom),
    ) {
        // Under a reply chain each row fades on its own, so a row that glides stays whole.
        val fade = Modifier.graphicsLayer { alpha = 1f - (handoff?.layerAlpha?.value ?: 0f) }
        items(rows, key = { it.key }) { row ->
            val parseNow = remember { !opening.passed }
            val glide = Modifier.graphicsLayer { alpha = handoff?.alpha(row.key, inLayer = false) ?: 1f }.handoff(handoff, row.key, inLayer = false)
            ShareRow(share, turns, row, gap = rowGap(row), side = side, modifier = glide) {
                CompositionLocalProvider(LocalTranscriptList provides list) {
                    TranscriptRowView(row, store, workspace, turns, onShare, onReply, onQuote, parseNow = parseNow)
                }
            }
        }
        if (state.loadingOlder) item(key = "older") {
            Box(Modifier.fillMaxWidth().then(fade), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
        }
    }
}

/** Whether a list's first frame has been drawn; read without recomposing anything when it has. */
private class FirstFrame {
    var passed = false
}

/**
 * One row of a chat or of a reply chain over it. `onQuote` null: quotes are plain text. In
 * the chain (`inLayer`), cards keep taps on blank space inside them from closing it. There,
 * and with `parseNow`, replies lay out whole in their first frame, so no empty bubble shows.
 */
@Composable
private fun TranscriptRowView(
    row: TranscriptRow,
    store: ChatStore,
    workspace: Workspace,
    turns: ShareTurns,
    onShare: ((String) -> Unit)?,
    onReply: (Quote) -> Unit,
    onQuote: ((String, String?, String) -> Unit)?,
    inLayer: Boolean = false,
    parseNow: Boolean = inLayer,
) {
    val sessions by workspace.sessions.collectAsStateWithLifecycle()
    // The chat's page on the dashboard, signed in, full screen.
    fun openOnWeb() {
        val main = workspace.chats.value.any { it.main && it.id == store.sessionId }
        workspace.openPage(approvalPage(workspace.api.originUrl, store.sessionId, main))
    }
    val card = if (inLayer) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier
    val share = onShare?.let { begin -> turns.turnOfRow[row.key]?.let { turn -> { begin(turn) } } }
    when (row) {
        is TranscriptRow.Time -> TimeLine(row.at)
        is TranscriptRow.UserText -> UserBubble(
            row = row,
            canReply = store.concierge && store.composer.canEdit,
            onReply = onReply,
            onJump = onQuote?.let { quote -> { original -> quote(row.key, row.messageId, original) } },
            onShare = share,
            onSendAgain = { store.retry(row.key) },
        )
        is TranscriptRow.AgentText -> AgentBubble(
            row,
            canReply = store.concierge && store.composer.canEdit,
            onReply = onReply,
            onJump = onQuote?.let { quote -> { original -> quote(row.key, row.messageId, original) } },
            onReport = { store.beginReport(row.messageId, row.text) },
            onShare = share,
            parseNow = parseNow,
        )
        is TranscriptRow.Error -> TurnErrorCard(row.error, onSeeUsage = workspace::openSettings)
        is TranscriptRow.Notice -> NoticeLine(row.text)
        is TranscriptRow.StatusLine -> NoticeLine(row.text)
        is TranscriptRow.ProviderFailure -> Box(card) { ProviderFailureCard(row.part, row.messageId, store, workspace) }
        is TranscriptRow.ProviderOutage -> ProviderOutageNotice(row.part)
        is TranscriptRow.WebOnly -> Line(stringResource(R.string.shown_only_on_web), onOpen = ::openOnWeb)
        is TranscriptRow.Connect -> Box(card) { ConnectCard(row, workspace) }
        is TranscriptRow.AiTools -> Box(card) { AiToolsCard(row, workspace, store) }
        is TranscriptRow.TaskCard -> Box(card) { TaskCard(row, sessions[row.chatId], store, ::openOnWeb, onOpen = { workspace.openTask(row.chatId) }) }
        is TranscriptRow.TaskAsk -> Box(card) { TaskAskRow(row, store, ::openOnWeb, onOpen = { workspace.openTask(row.chatId) }) }
        is TranscriptRow.Approval -> Box(card) { ApprovalCard(row.part, store, ::openOnWeb) }
        is TranscriptRow.Widget -> Box(card) { WidgetRow(row, store) }
        is TranscriptRow.RoutineDraft -> Box(card) { RoutineDraftCard(row.part, store, workspace.api, onOpenPage = workspace::openPage) }
        is TranscriptRow.Settled -> SettledLine(row.title, row.outcome)
        TranscriptRow.UnreadDivider -> UnreadDividerLine()
    }
}

/** Space above a row: bubbles of one run sit close, everything else apart. */
internal fun rowGap(row: TranscriptRow) = when (row) {
    TranscriptRow.UnreadDivider, is TranscriptRow.Notice, is TranscriptRow.StatusLine, is TranscriptRow.ProviderOutage -> 14.dp
    is TranscriptRow.AgentText -> if (row.position == cc.romeos.mobile.chat.Position.Middle || row.position == cc.romeos.mobile.chat.Position.Last) 3.dp else 12.dp
    else -> 12.dp
}
