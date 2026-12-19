package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.SharedTransitionLayout
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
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
import cc.romeos.mobile.chat.TopicList
import cc.romeos.mobile.chat.LoadBar
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.agent.ActivityLine
import cc.romeos.mobile.agent.AgentTab
import cc.romeos.mobile.net.ConciergeChat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.runtime.saveable.rememberSaveable

/**
 * The open Rome: a drawer of its chats beside the chat on screen, and over it the screens the
 * chat opens (the Agent page, a task chat, Settings), each a page of one back stack.
 */
@Composable
fun ChatShell(workspace: Workspace, app: AppModel) {
    // What this phone kept, shown while the Rome opens: readable, its requests waiting for the open.
    val opening = app.preview.collectAsStateWithLifecycle().value === workspace
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val store by workspace.current.collectAsStateWithLifecycle()
    val task by workspace.task.collectAsStateWithLifecycle()
    val sessions by workspace.sessions.collectAsStateWithLifecycle()
    val agentPage by workspace.agentPage.collectAsStateWithLifecycle()
    val agentName by workspace.agentName.collectAsStateWithLifecycle()
    val activity by workspace.activity.collectAsStateWithLifecycle()
    val taskList by workspace.tasks.collectAsStateWithLifecycle()
    val taskLinks by workspace.taskLinks.collectAsStateWithLifecycle()
    val archived by workspace.archived.collectAsStateWithLifecycle()
    val notices = remember { SnackbarHostState() }
    val links = rememberChatLinks(workspace.api, notices, workspace::openTask)
    val wide = LocalWide.current
    // A new drawer, closed, each time the window crosses the width: the drawer measures its
    // closed place from its sheet, which a wide window leaves empty.
    val drawer = remember(wide) { DrawerState(DrawerValue.Closed) }
    // The drawer is drawn inside the chat's screen, which a newly opened chat replaces: where its
    // list stands lives here, so the next chat's drawer opens where the last one was, and is saved,
    // so it stays there when the activity is recreated (an appearance change).
    val drawerList = rememberSaveable(workspace, saver = LazyListState.Saver) { LazyListState() }
    val drawerHold = remember(workspace) { OpenHold() }
    val drawerRetire = remember(workspace) { Retire(workspace) }
    val scope = rememberCoroutineScope()
    // A chat's Settings, over the chat while open; the workspace keeps them and their edits.
    val chatSettings by workspace.chatSettings.collectAsStateWithLifecycle()
    // The app's Settings, over everything while open; the workspace keeps their pages.
    val appSettings by workspace.settings.collectAsStateWithLifecycle()
    // The screens over each other, as the workspace stands: the chat, the Agent page, a task
    // chat, a chat's Settings, the app's Settings and their pages.
    val screens = Screen.stack(store, agentPage = agentPage != null, task = task, chatSettings = chatSettings, settings = appSettings)
    // A wide window (an unfolded foldable, a tablet) pins the chat list beside the page, as the
    // iPad does; the header's menu button slides it away and back. The Agent page takes the
    // whole window, as iOS covers it, so the list steps aside while it is open.
    var listShown by rememberSaveable { mutableStateOf(true) }
    val pinnedShown = wide && listShown && agentPage == null
    // The list is on screen: pinned, or the drawer open. Showing reads it again.
    val listOpen = if (wide) pinnedShown else drawer.isOpen
    LaunchedEffect(listOpen) { if (listOpen) workspace.refreshChats() }
    // The stacking game over the whole app: the "updated" line waits for it to close.
    val game by app.stackGame.collectAsStateWithLifecycle()
    // The keyboard would stay up over the drawer, as iOS has it too.
    val focusManager = LocalFocusManager.current
    LaunchedEffect(drawer.targetValue) { if (drawer.targetValue == DrawerValue.Open) focusManager.clearFocus() }
    // The drawer is part of the chat's screen: a screen over it (Settings opened from it) goes
    // back first, and the drawer is still open under it.
    BackHandler(enabled = drawer.isOpen && screens.size == 1) { scope.launch { drawer.close() } }
    // A connect's sign-in leaves for the browser and comes back while Settings are open.
    if (appSettings.isNotEmpty()) ConnectBrowserHost(workspace)
    val closeDrawer: () -> Unit = { if (!wide) scope.launch { drawer.close() } }
    val onMenu: () -> Unit = {
        if (wide) {
            focusManager.clearFocus()
            listShown = !listShown
        } else {
            scope.launch { drawer.open() }
        }
    }
    val chatList: @Composable (Boolean) -> Unit = { pinned ->
        ChatDrawer(
            workspace = workspace,
            open = listOpen,
            currentId = store?.sessionId,
            pinned = pinned,
            onOpen = { id ->
                workspace.open(id)
                closeDrawer()
            },
            onNewChat = {
                workspace.newChat()
                closeDrawer()
            },
            // Settings come in over the open drawer, which is still there when they close, as on iOS.
            onAppSettings = workspace::openSettings,
            onSettings = { chat ->
                workspace.openChatSettings(ChatSettingsRequest(chat.id, appMain = chat.appMain))
                closeDrawer()
            },
            romeUpdate = app.romeUpdate,
            // An archive or delete the guardian confirmed finishes after the chat it was made over leaves.
            scope = scope,
            list = drawerList,
            hold = drawerHold,
            retire = drawerRetire,
        )
    }
    // On a phone the chat list slides out over the page at the foot of the stack (the chat, or the blank page
    // before one opens), inside that page's screen, so a screen the drawer opens (Settings) comes in over it.
    val phoneDrawer: @Composable (@Composable () -> Unit) -> Unit = { content ->
        ModalNavigationDrawer(drawerState = drawer, gesturesEnabled = !wide, drawerContent = { if (!wide) chatList(false) }) { content() }
    }
    // How far the pinned list has slid in: the page gives up that much of its width.
    val reveal by animateFloatAsState(if (pinnedShown) 1f else 0f, MaterialTheme.motionScheme.defaultSpatialSpec(), label = "list")
    // On a wide window Settings show as a card in the middle of the app; a tap beside it closes them.
    val sheets = remember(wide, workspace) {
        if (wide) {
            listOf(
                SheetSceneStrategy<Screen> {
                    workspace.closeSettings()
                    workspace.closeChatSettings()
                },
            )
        } else {
            emptyList()
        }
    }

    // One tree for both widths: the pinned list's column and the page keep their places, so a
    // window resized across the two keeps the open page and its state.
    Row(Modifier.fillMaxSize()) {
        Box(
            Modifier.fillMaxHeight().width(if (wide) Layout.ListWidth * reveal else 0.dp).clipToBounds(),
            contentAlignment = Alignment.CenterEnd,
        ) {
            if (wide && reveal > 0f) {
                Box(Modifier.fillMaxHeight().wrapContentWidth(Alignment.End, unbounded = true).requiredWidth(Layout.ListWidth)) { chatList(true) }
            }
        }
        Box(Modifier.weight(1f).fillMaxHeight()) {
            // A link in a reply opens here: a file of this Rome on the phone, a task chat over the chat, anything else as
            // the system opens it. Task links show their task chat's live status as the Concierge chat reads it.
            CompositionLocalProvider(LocalUriHandler provides links, LocalNotices provides notices, LocalTaskLinks provides taskLinks) {
                // Each screen keeps its saved state and its ViewModel while covered.
                // One shared transition scope over the screens: the Agent page grows out of the header's avatar.
                // NavDisplay does not get it: it would make each screen a shared element, and a Settings page
                // that moves into the wide window's card, a window of its own, cannot be measured against the app.
                SharedTransitionLayout {
                    CompositionLocalProvider(LocalAgentZoom provides this) {
                        NavDisplay(
                            backStack = screens,
                            onBack = workspace::back,
                            sceneStrategies = sheets,
                            entryDecorators = listOf(rememberSaveableStateHolderNavEntryDecorator(), rememberViewModelStoreNavEntryDecorator()),
                            entryProvider = entryProvider {
                                entry<Screen.Chat>(metadata = ScreenMotion.chat) { (current) ->
                                    val chat = chats.firstOrNull { it.id == current.sessionId } ?: archived.firstOrNull { it.id == current.sessionId }
                                    val needsYou = taskList?.state?.collectAsStateWithLifecycle()?.value?.needsYou == true
                                    phoneDrawer {
                                        ChatScreen(
                                            store = current,
                                            workspace = workspace,
                                            header = { modifier, onCloseThread ->
                                                FloatingChatHeader(
                                                    name = agentDisplayName(agentName),
                                                    line = ActivityLine.of(activity[current.sessionId]),
                                                    topic = if (current.blank) stringResource(R.string.new_chat) else chat?.takeIf { !it.main }?.let { chatTitle(it) },
                                                    needsYou = needsYou,
                                                    onMenu = onMenu,
                                                    onAgent = workspace::openAgentPage,
                                                    zoomSource = current,
                                                    onCloseThread = onCloseThread,
                                                    modifier = modifier,
                                                    menuDot = !listOpen && TopicList.hasUnread(chats, besides = current.sessionId),
                                                    onSettings = if (current.blank || chat?.archived == true) null else { { workspace.openChatSettings(ChatSettingsRequest(current.sessionId, main = chat?.main ?: (current.sessionId == chats.firstOrNull { it.main }?.id), appMain = chat?.appMain == true)) } },
                                                    opening = opening,
                                                )
                                            },
                                            // Once, over the composer of the chat in front: a background upgrade just landed.
                                            notice = {
                                                RomeUpdatedNotice(
                                                    updater = app.romeUpdate,
                                                    agentName = agentName,
                                                    visible = task == null && agentPage == null && chatSettings == null && appSettings.isEmpty() && !drawer.isOpen && game == null,
                                                )
                                            },
                                            // An archived chat reads only: a bar offers Unarchive in place of the composer.
                                            footer = if (chat?.archived == true) {
                                                { ArchivedBar(onUnarchive = { scope.launch { workspace.restoreTopic(chat.id, movingFollowsBack = false) } }) }
                                            } else {
                                                null
                                            },
                                        )
                                    }
                                }
                                entry<Screen.Agent>(metadata = ScreenMotion.agent) {
                                    val tab by workspace.agentTab.collectAsStateWithLifecycle()
                                    // The page grows out of the avatar of the chat under it.
                                    val onGame: (String) -> Unit = { name -> app.openGame(StackGameLaunch(backTo = name)) }
                                    store?.let { chat -> AgentZoomPage(chat) { AgentPage(workspace, tab, onGame) } } ?: AgentPage(workspace, tab, onGame)
                                }
                                entry<Screen.Task>(metadata = ScreenMotion.page) { (openTask) ->
                                    ChatScreen(
                                        store = openTask,
                                        workspace = workspace,
                                        title = { Text(sessions[openTask.sessionId]?.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.task_chat), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                        navigation = {
                                            IconButton(onClick = workspace::closeTask) { Icon(RomeIcons.ArrowBack, contentDescription = stringResource(R.string.back)) }
                                        },
                                    )
                                }
                                entry<Screen.ChatSettings>(metadata = Sheet.page) { (session) ->
                                    ChatSettingsPage(workspace, session, onClose = workspace::closeChatSettings)
                                }
                                entry<Screen.Settings>(metadata = Sheet.page) { (page) ->
                                    AppSettingsPage(workspace, app, page)
                                }
                                entry<Screen.Empty>(metadata = ScreenMotion.chat) {
                                    phoneDrawer { Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {} }
                                }
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun chatTitle(chat: ConciergeChat): String = when {
    chat.main -> stringResource(R.string.chat)
    chat.name.isBlank() -> stringResource(R.string.new_chat)
    else -> chat.name
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    store: ChatStore,
    workspace: Workspace,
    title: @Composable () -> Unit = {},
    navigation: @Composable () -> Unit = {},
    /**
     * A header floating over the transcript (a Concierge chat's), in place of the top app bar.
     * While a reply chain is in focus it gets the chain's close action.
     */
    header: (@Composable (Modifier, (() -> Unit)?) -> Unit)? = null,
    /** Drawn in place of the composer, as an archived chat's Unarchive bar. */
    footer: (@Composable () -> Unit)? = null,
    /** A line just above the composer, part of its bar: the "updated" notice. */
    notice: (@Composable () -> Unit)? = null,
) {
    val state by store.state.collectAsStateWithLifecycle()
    // Where the transcript stands, kept by this screen's place on the back stack while it is covered.
    val place = rememberTranscriptPlace()
    val list = place.list
    val scope = rememberCoroutineScope()
    // The message a reply goes to, kept by this screen's place on the back stack while a screen over
    // it (Settings, a task chat) takes it out of composition: a quote alone is no draft to keep.
    val kept = viewModel { ChatScreenModel() }
    var replyTo by kept::replyTo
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
    // No chain on screen: a place kept for one (closed while a screen covered the chat, or as it handed back) goes.
    if (thread == null && layer == null) kept.chainClosed()
    BackHandler(enabled = thread != null) { store.closeThread() }
    var unreadNotFound by remember(store) { mutableStateOf(false) }
    val account by workspace.account.collectAsStateWithLifecycle()
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val main = chats.any { it.main && it.id == store.sessionId }
    val focusManager = LocalFocusManager.current
    val density = LocalDensity.current
    val body: @Composable (Modifier, Dp) -> Unit = { modifier, top ->
        // The composer floats over the transcript's foot, as on iOS: the transcript runs on under
        // it, seen blurred through its glass, and its last row rests above it.
        val backdrop = rememberBackdrop()
        var composerHeight by remember { mutableStateOf(0.dp) }
        // The load bar's height with its gap, while it shows: what is under the header starts below it.
        var barMeasured by remember { mutableStateOf(0.dp) }
        val barHeight = if (LoadBar.of(state) != null) barMeasured else 0.dp
        val chatTop = top + barHeight
        val chatTopPx = with(density) { chatTop.roundToPx() }
        BoxWithConstraints(modifier.imePadding()) {
            // The conversation keeps one centered column of the readable width at most; the lists
            // still run the page's full width, so a drag anywhere on it scrolls them.
            val side = Layout.side(maxWidth)
            Box(Modifier.fillMaxSize().backdropSource(backdrop, MaterialTheme.colorScheme.background)) {
                when {
                    // Before its first message a Concierge chat shows its blank page, resting on the composer.
                    BlankChat.shows(state, store.concierge) -> BlankChatGreeting(
                        headline = stringResource(if (main) R.string.blank_main_headline else R.string.blank_topic_headline),
                        account = account,
                        modifier = Modifier
                            .fillMaxSize()
                            .readableColumn()
                            .pointerInput(Unit) { detectTapGestures { focusManager.clearFocus() } }
                            .padding(top = top, bottom = composerHeight),
                    ) {
                        // A new topic chat starts in the working folders, and with the app, picked here.
                        if (store.blank) NewTopicRow(workspace, state.startFailure)
                        // A pinned chat always says so, an empty one too: its last row, as the transcript would have it.
                        state.rows.firstNotNullOfOrNull { it as? TranscriptRow.PinnedHint }?.let { PinnedHintLine(it.hint, store, workspace) }
                    }
                    // The gliding rows draw over both lists, clipped to the transcript as the lists are.
                    state.loaded -> SharedTransitionLayout(Modifier.fillMaxSize().clipToBounds()) {
                        val handoff = remember(store) { ThreadHandoff(this, list) }
                        LaunchedEffect(thread == null) {
                            if (thread == null && layer != null) {
                                handoff.move(toLayer = false)
                                layer = null
                                kept.chainClosed()
                            }
                        }
                        Transcript(
                            state = state,
                            list = list,
                            store = store,
                            workspace = workspace,
                            onReply = { replyTo = it },
                            onQuote = onQuote,
                            scroll = scroll,
                            top = chatTop,
                            bottom = composerHeight,
                            side = side,
                            handoff = handoff,
                            covered = layer != null,
                            showsHint = footer == null,
                        )
                        layer?.let { view ->
                            ThreadLayer(
                                view = view,
                                place = kept.chain(view.anchor),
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
                            ) { row -> TranscriptRowView(row, store, workspace, onReply = { replyTo = it }, onQuote = null, inLayer = true) }
                        }
                    }
                    // Never read, and the bar above says why: nothing under it, as on iOS.
                    state.loadError != null -> Unit
                    else -> CircularProgressIndicator(Modifier.align(Alignment.Center).size(28.dp), strokeWidth = 3.dp)
                }
                if (state.loaded && layer == null) {
                    BackToBottomButton(scroll, list, Modifier.align(Alignment.BottomCenter).padding(bottom = composerHeight + 8.dp))
                    // Back from under a screen over the chat, the floating header is measured a frame late:
                    // before then, a line behind it would read as seen and end the pill.
                    val measured = header == null || top > 0.dp
                    if (measured) TrackUnreadLine(list, store.unreadPill, UnreadLine.index(state), chatTopPx)
                    // The pill's jump is kept by the screen until the list has moved: a screen over the chat
                    // (Settings) that cut it short leaves it to finish when the chat shows again, once the
                    // floating header is measured: the line goes below it, where it is at the jump's end.
                    val revealTop by rememberUpdatedState(chatTopPx)
                    LaunchedEffect(kept.unreadJump, measured) {
                        if (!kept.unreadJump || !measured) return@LaunchedEffect
                        when (store.revealUnread()) {
                            true -> {
                                scroll.follow(false)
                                try {
                                    UnreadLine.reveal(list, UnreadLine.index(store.state.value), revealTop, with(density) { 8.dp.roundToPx() })
                                } catch (e: CancellationException) {
                                    // A drag took the list from the jump: the jump is over. Only a screen over
                                    // the chat, which ends this effect, leaves it to finish later.
                                    if (!currentCoroutineContext().isActive) throw e
                                }
                                kept.unreadJump = false
                            }
                            false -> {
                                unreadNotFound = true
                                kept.unreadJump = false
                            }
                            null -> kept.unreadJump = false
                        }
                    }
                    // Its own effect, so clearing the jump does not cut the notice short.
                    LaunchedEffect(unreadNotFound) {
                        if (!unreadNotFound) return@LaunchedEffect
                        delay(2_500)
                        unreadNotFound = false
                    }
                    UnreadPillButton(
                        store = store,
                        unread = state.unread,
                        notFound = unreadNotFound,
                        onTap = {
                            store.unreadPill.tapped()
                            kept.unreadJump = true
                        },
                        modifier = Modifier.align(Alignment.TopEnd).padding(top = chatTop + 4.dp, end = side),
                    )
                }
                // Why the newest messages could not be read, under the header; the rows, the reply chain and the pill move below it.
                LoadBarView(
                    bar = LoadBar.of(state),
                    retryFailures = state.retryFailures,
                    onRetry = store::retryLoad,
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .padding(top = top + 8.dp, start = side, end = side)
                        .onSizeChanged { if (it.height > 0) barMeasured = with(density) { it.height.toDp() } + 8.dp },
                )
                // A failed action's notice slides down under the header for a few seconds, below the load bar (iOS `TranscriptBanners`).
                ChatNoticeBanner(state.notice, Modifier.align(Alignment.TopCenter).padding(top = top + 8.dp + barHeight, start = side, end = side))
                // Notices sit over the composer, over the back-to-bottom button while one shows.
                SnackbarHost(LocalNotices.current, Modifier.align(Alignment.BottomCenter).padding(bottom = composerHeight).widthIn(max = Layout.ReadableWidth))
            }
            Box(Modifier.align(Alignment.BottomCenter).widthIn(max = Layout.ReadableWidth).onSizeChanged { composerHeight = with(density) { it.height.toDp() } }) {
                CompositionLocalProvider(LocalBackdrop provides backdrop) {
                    Column {
                        notice?.invoke()
                        if (footer != null) footer() else Composer(
                            store = store,
                            workspace = workspace,
                            running = state.running,
                            stopping = state.stopping,
                            loaded = state.readOnce,
                            replyTo = replyTo,
                            inThread = layer != null,
                            onCancelReply = { replyTo = null },
                            onRestoreReply = { replyTo = it },
                            onSent = {
                                replyTo = null
                                // The guardian's own message brings the list to it. Under a reply chain the
                                // chat stays where it is; the chain shows the send at its end.
                                if (layer == null) {
                                    scroll.follow(true)
                                    scope.launch { list.animateScrollToItem(0) }
                                }
                            },
                        )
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
    if (header == null) {
        Scaffold(topBar = { TopAppBar(title = title, navigationIcon = navigation) }) { padding ->
            body(Modifier.fillMaxSize().padding(padding), 0.dp)
        }
        return
    }
    // The transcript runs the full height, under the header, which it starts below.
    var headerHeight by remember { mutableStateOf(0.dp) }
    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize()) {
            body(Modifier.fillMaxSize(), headerHeight)
            header(Modifier.onSizeChanged { headerHeight = with(density) { it.height.toDp() } }, if (layer != null) store::closeThread else null)
        }
    }
}

/** What a chat's screen keeps while it is on the back stack but out of composition. */
class ChatScreenModel : ViewModel() {
    var replyTo by mutableStateOf<Quote?>(null)

    /** The unread pill was tapped and the list has not reached the line yet. */
    var unreadJump by mutableStateOf(false)

    private var chain: ChainPlace? = null

    /** The open reply chain's place, the same one while the chain on `anchor` stays open. */
    fun chain(anchor: String): ChainPlace = chain?.takeIf { it.anchor == anchor } ?: ChainPlace(anchor).also { chain = it }

    fun chainClosed() {
        chain = null
    }
}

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
    /** Whether the pinned-model hint shows: not over an archived chat's bar. */
    showsHint: Boolean = true,
) {
    // Newest at the bottom: the list runs upward from the composer.
    val rows = remember(state.rows) { state.rows.asReversed() }
    val nearTop by remember { derivedStateOf { (list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0) >= list.layoutInfo.totalItemsCount - 3 } }
    LaunchedEffect(nearTop, state.hasOlder, rows.size, state.olderPageResets) { if (nearTop && state.hasOlder) store.loadOlder() }
    // New rows at the bottom come into view while the list follows the newest row. The list
    // keeps its place on the row it showed, so a guardian reading above stays where they are.
    // The pinned-model hint stays the last row: the newest row above it is what came, and the hint
    // coming or going is followed too.
    val bottomKey = rows.firstOrNull { it !is TranscriptRow.PinnedHint }?.key
    val hinted = rows.firstOrNull() is TranscriptRow.PinnedHint
    LaunchedEffect(bottomKey, hinted) { if (scroll.following && !covered) list.animateScrollToItem(0) }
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
            Box(Modifier.padding(top = rowGap(row)).graphicsLayer { alpha = handoff?.alpha(row.key, inLayer = false) ?: 1f }.handoff(handoff, row.key, inLayer = false)) {
                CompositionLocalProvider(LocalTranscriptList provides list) {
                    TranscriptRowView(row, store, workspace, onReply, onQuote, parseNow = parseNow, showsHint = showsHint)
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
    onReply: (Quote) -> Unit,
    onQuote: ((String, String?, String) -> Unit)?,
    inLayer: Boolean = false,
    parseNow: Boolean = inLayer,
    /** Whether the pinned-model hint shows: not in an archived chat, which reads only. */
    showsHint: Boolean = true,
) {
    val sessions by workspace.sessions.collectAsStateWithLifecycle()
    val context = LocalContext.current
    fun openOnWeb() {
        val main = workspace.chats.value.any { it.main && it.id == store.sessionId }
        openInTab(context, approvalPage(workspace.api.originUrl, store.sessionId, main))
    }
    val card = if (inLayer) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier
    when (row) {
        is TranscriptRow.Time -> TimeLine(row.at)
        is TranscriptRow.UserText -> UserBubble(
            row = row,
            canReply = store.concierge,
            onReply = onReply,
            onJump = onQuote?.let { quote -> { original -> quote(row.key, row.messageId, original) } },
            onSendAgain = { store.retry(row.key) },
        )
        is TranscriptRow.AgentText -> AgentBubble(
            row,
            canReply = store.concierge,
            onReply = onReply,
            onJump = onQuote?.let { quote -> { original -> quote(row.key, row.messageId, original) } },
            onReport = { store.beginReport(row.messageId, row.text) },
            parseNow = parseNow,
        )
        is TranscriptRow.Error -> TurnErrorCard(row.error, onSeeUsage = workspace::openSettings)
        is TranscriptRow.Notice -> NoticeLine(row.text)
        is TranscriptRow.ProviderFailure -> Box(card) { ProviderFailureCard(row.part, row.messageId, store, workspace) }
        is TranscriptRow.ProviderOutage -> ProviderOutageNotice(row.part)
        // An archived chat reads only: no Back to default.
        is TranscriptRow.PinnedHint -> if (showsHint) PinnedHintLine(row.hint, store, workspace)
        is TranscriptRow.WebOnly -> Line(stringResource(R.string.shown_only_on_web))
        is TranscriptRow.TaskCard -> Box(card) { TaskCard(row, sessions[row.chatId], store, ::openOnWeb, onOpen = { workspace.openTask(row.chatId) }) }
        is TranscriptRow.TaskAsk -> Box(card) { TaskAskRow(row, store, ::openOnWeb, onOpen = { workspace.openTask(row.chatId) }) }
        is TranscriptRow.Approval -> Box(card) { ApprovalCard(row.part, store, ::openOnWeb) }
        is TranscriptRow.Widget -> Box(card) { WidgetRow(row, store) }
        is TranscriptRow.RoutineDraft -> Box(card) { RoutineDraftCard(row.part, store, workspace.api) }
        is TranscriptRow.Settled -> SettledLine(row.title, row.outcome)
        TranscriptRow.UnreadDivider -> UnreadDividerLine()
    }
}

/** Space above a row: bubbles of one run sit close, everything else apart. */
internal fun rowGap(row: TranscriptRow) = when (row) {
    TranscriptRow.UnreadDivider, is TranscriptRow.Notice, is TranscriptRow.ProviderOutage -> 14.dp
    // Its own 48 dp target makes the room above it.
    is TranscriptRow.PinnedHint -> 0.dp
    is TranscriptRow.AgentText -> if (row.position == cc.romeos.mobile.chat.Position.Middle || row.position == cc.romeos.mobile.chat.Position.Last) 3.dp else 12.dp
    else -> 12.dp
}
