package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ExitToApp
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Badge
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.ImageAuth
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatState
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.chat.SendState
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ConciergeChat
import coil3.ImageLoader
import coil3.compose.setSingletonImageLoaderFactory
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.mikepenz.markdown.coil3.Coil3ImageTransformerImpl
import com.mikepenz.markdown.m3.Markdown
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient

/** The open Rome: a drawer of its chats beside the chat on screen. */
@Composable
fun ChatShell(workspace: Workspace, onSignOut: () -> Unit) {
    // Pictures in replies load with the open Rome's session (ImageAuth).
    setSingletonImageLoaderFactory { context ->
        ImageLoader.Builder(context)
            .components { add(OkHttpNetworkFetcherFactory(callFactory = { OkHttpClient.Builder().addInterceptor(ImageAuth).build() })) }
            .build()
    }
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val store by workspace.current.collectAsStateWithLifecycle()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    LaunchedEffect(drawer.isOpen) { if (drawer.isOpen) workspace.refreshChats() }
    BackHandler(enabled = drawer.isOpen) { scope.launch { drawer.close() } }

    ModalNavigationDrawer(
        drawerState = drawer,
        drawerContent = {
            ChatDrawer(
                name = workspace.name,
                chats = chats,
                currentId = store?.sessionId,
                onOpen = { id ->
                    workspace.open(id)
                    scope.launch { drawer.close() }
                },
                onNewChat = {
                    workspace.newChat()
                    scope.launch { drawer.close() }
                },
                onSignOut = onSignOut,
            )
        },
    ) {
        val current = store
        val title = chats.firstOrNull { it.id == current?.sessionId }?.let { chatTitle(it) } ?: stringResource(R.string.chat)
        if (current != null) {
            ChatScreen(current, title = title, onMenu = { scope.launch { drawer.open() } })
        }
    }
}

@Composable
private fun chatTitle(chat: ConciergeChat): String = when {
    chat.main -> stringResource(R.string.chat)
    chat.name.isBlank() -> stringResource(R.string.new_chat)
    else -> chat.name
}

@Composable
private fun ChatDrawer(
    name: String,
    chats: List<ConciergeChat>,
    currentId: String?,
    onOpen: (String) -> Unit,
    onNewChat: () -> Unit,
    onSignOut: () -> Unit,
) {
    ModalDrawerSheet {
        Text(name, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(horizontal = 28.dp, vertical = 20.dp))
        LazyColumn(Modifier.weight(1f).padding(horizontal = 12.dp)) {
            item {
                NavigationDrawerItem(
                    label = { Text(stringResource(R.string.new_chat)) },
                    icon = { Icon(Icons.Filled.Add, contentDescription = null) },
                    selected = false,
                    onClick = onNewChat,
                )
            }
            chats.firstOrNull { it.main }?.let { main ->
                item { DrawerChat(main, selected = main.id == currentId, onOpen) }
            }
            val topics = chats.filter { !it.main }
            if (topics.isNotEmpty()) {
                item {
                    Text(
                        stringResource(R.string.topic_chats),
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 16.dp, top = 20.dp, bottom = 8.dp),
                    )
                }
            }
            items(topics, key = { it.id }) { chat -> DrawerChat(chat, selected = chat.id == currentId, onOpen) }
        }
        HorizontalDivider(Modifier.padding(horizontal = 28.dp))
        NavigationDrawerItem(
            label = { Text(stringResource(R.string.sign_out)) },
            icon = { Icon(Icons.AutoMirrored.Filled.ExitToApp, contentDescription = null) },
            selected = false,
            onClick = onSignOut,
            modifier = Modifier.padding(12.dp).navigationBarsPadding(),
        )
    }
}

@Composable
private fun DrawerChat(chat: ConciergeChat, selected: Boolean, onOpen: (String) -> Unit) {
    NavigationDrawerItem(
        label = { Text(chatTitle(chat), maxLines = 1, overflow = TextOverflow.Ellipsis) },
        badge = { chat.unread?.takeIf { it > 0 && !selected }?.let { Badge { Text("$it") } } },
        selected = selected,
        onClick = { onOpen(chat.id) },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(store: ChatStore, title: String, onMenu: () -> Unit) {
    val state by store.state.collectAsStateWithLifecycle()
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = {
                    IconButton(onClick = onMenu) { Icon(Icons.Filled.Menu, contentDescription = stringResource(R.string.open_menu)) }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    state.loaded -> Transcript(state, onOlder = store::loadOlder, onSendAgain = { text, id -> store.send(text, retryOf = id) })
                    state.failed -> Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(stringResource(R.string.load_failed), color = MaterialTheme.colorScheme.onSurfaceVariant)
                        TextButton(onClick = store::refresh) { Text(stringResource(R.string.try_again)) }
                    }
                    else -> CircularProgressIndicator(Modifier.align(Alignment.Center).size(28.dp), strokeWidth = 3.dp)
                }
            }
            Composer(running = state.running, onSend = store::send, onStop = store::stopTurn)
        }
    }
}

@Composable
private fun Transcript(state: ChatState, onOlder: () -> Unit, onSendAgain: (String, String?) -> Unit) {
    val list = rememberLazyListState()
    // Newest at the bottom: the list runs upward from the composer.
    val rows = remember(state.rows) { state.rows.asReversed() }
    val nearTop by remember { derivedStateOf { (list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0) >= list.layoutInfo.totalItemsCount - 3 } }
    LaunchedEffect(nearTop, state.hasOlder, rows.size) { if (nearTop && state.hasOlder) onOlder() }
    // A new row at the bottom scrolls into view when the bottom was showing.
    LaunchedEffect(rows.firstOrNull()?.key) { if (list.firstVisibleItemIndex <= 1) list.animateScrollToItem(0) }

    LazyColumn(
        state = list,
        reverseLayout = true,
        modifier = Modifier.fillMaxSize(),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (state.running) item(key = "working") { Working() }
        items(rows, key = { it.key }) { row ->
            when (row) {
                is TranscriptRow.UserText -> UserBubble(row, onSendAgain = { onSendAgain(row.text, row.key.removePrefix("pending-").takeIf { row.key.startsWith("pending-") }) })
                is TranscriptRow.AgentText -> SelectionContainer { Markdown(content = ImageAuth.absolute(row.text), imageTransformer = Coil3ImageTransformerImpl) }
                is TranscriptRow.Error -> Line(
                    text = if (row.text.isBlank()) stringResource(R.string.didnt_finish) else stringResource(R.string.didnt_finish_reason, row.text),
                    warning = true,
                )
                is TranscriptRow.WebOnly -> Line(stringResource(R.string.shown_only_on_web), warning = false)
            }
        }
        if (state.loadingOlder) item(key = "older") {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
        }
    }
}

@Composable
private fun UserBubble(row: TranscriptRow.UserText, onSendAgain: () -> Unit) {
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Surface(
            color = MaterialTheme.colorScheme.surfaceVariant,
            shape = RoundedCornerShape(20.dp),
            modifier = Modifier.widthIn(max = 320.dp),
        ) {
            SelectionContainer {
                Text(
                    row.text,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                    color = MaterialTheme.colorScheme.onSurface.copy(alpha = if (row.state == SendState.Sending) 0.6f else 1f),
                )
            }
        }
        when (row.state) {
            SendState.Failed, SendState.Unknown -> Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(if (row.state == SendState.Failed) R.string.not_sent else R.string.not_sure_sent),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
                TextButton(onClick = onSendAgain) { Text(stringResource(R.string.send_again)) }
            }
            else -> Unit
        }
    }
}

@Composable
private fun Line(text: String, warning: Boolean) {
    val color = if (warning) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(if (warning) Icons.Filled.Warning else Icons.Filled.Info, contentDescription = null, tint = color, modifier = Modifier.size(16.dp))
        Spacer(Modifier.size(8.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = color)
    }
}

@Composable
private fun Working() {
    Row(verticalAlignment = Alignment.CenterVertically) {
        CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
        Spacer(Modifier.size(10.dp))
        Text(stringResource(R.string.working_on_it), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Composer(running: Boolean, onSend: (String) -> Unit, onStop: () -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).navigationBarsPadding(),
        verticalAlignment = Alignment.Bottom,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TextField(
            value = text,
            onValueChange = { text = it },
            placeholder = { Text(stringResource(R.string.message)) },
            maxLines = 6,
            shape = RoundedCornerShape(24.dp),
            colors = TextFieldDefaults.colors(
                focusedIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                unfocusedIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                focusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainerHighest,
            ),
            modifier = Modifier.weight(1f),
        )
        if (running && text.isBlank()) {
            val stop = stringResource(R.string.stop)
            FilledIconButton(onClick = onStop, modifier = Modifier.size(56.dp).semantics { contentDescription = stop }) {
                Box(Modifier.size(14.dp).background(MaterialTheme.colorScheme.onPrimary, RoundedCornerShape(3.dp)))
            }
        } else {
            FilledIconButton(
                onClick = {
                    onSend(text)
                    text = ""
                },
                enabled = text.isNotBlank(),
                modifier = Modifier.size(56.dp),
            ) {
                Icon(Icons.AutoMirrored.Filled.Send, contentDescription = stringResource(R.string.send))
            }
        }
    }
}
