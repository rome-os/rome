package cc.romeos.mobile.ui

import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.MessageSearch
import cc.romeos.mobile.chat.SearchSnippet
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.SearchHit
import java.time.Instant

/**
 * The drawer's Search page, as iOS draws it (`SearchScreen`): the drawer button and the title,
 * then the search field, which takes the keyboard as the page opens. The words search once they
 * rest ([MessageSearch]); each chat with a match is one row in one card: its name (and
 * "Archived"), when the line was written, and the line with the words picked out. A row opens
 * its chat; a task chat opens over this page, which back returns to.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun SearchPage(
    search: MessageSearch,
    workspace: Workspace,
    /** The main Chat's id: its hits are named "Chat". */
    mainId: String?,
    drawerVisible: Boolean,
    onMenu: () -> Unit,
    /** A reply waits unread in a chat of the drawer: the drawer button's dot, as a chat's header has it. */
    menuDot: Boolean,
    onOpen: (ChatSession) -> Unit,
) {
    val state by search.state.collectAsStateWithLifecycle()
    val field = remember(search) { TextFieldState(search.state.value.query) }
    LaunchedEffect(field) { snapshotFlow { field.text.toString() }.collect(search::type) }
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val focusManager = LocalFocusManager.current
    // RevealDrawer blocks focus until its closing animation ends.
    var requested by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(drawerVisible) {
        if (!drawerVisible && !requested) requested = focus.requestFocus()
    }
    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding()
            .imePadding(),
    ) {
        PageHeader(onMenu, menuDot)
        VoiceReturnBanner(workspace, chat = null, Modifier.align(Alignment.CenterHorizontally).padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 8.dp))
        // A wide window keeps the field and the hits in the chat's readable column.
        Column(Modifier.fillMaxSize().readableColumn()) {
            SearchCapsule(
                field = field,
                label = stringResource(R.string.search_messages),
                onSearch = {
                    search.type(field.text.toString())
                    search.submit()
                    keyboard?.hide()
                },
                modifier = Modifier.focusRequester(focus),
            )
            val sub = MaterialTheme.colorScheme.onSurfaceVariant
            val resultQuery = state.resultQuery
            when {
                state.searching -> Centered { LoadingIndicator(Modifier.size(36.dp)) }
                resultQuery == null -> Centered {
                    Text(stringResource(R.string.search_hint), fontSize = 15.sp, color = sub, textAlign = TextAlign.Center)
                }
                else -> Refreshable(onRefresh = search::submit) {
                    when {
                        state.failed -> Centered { RetryNotice(R.string.search_failed) { search.submit() } }
                        state.hits.isEmpty() -> Centered {
                            Text(stringResource(R.string.search_none), fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurface, textAlign = TextAlign.Center)
                            Text(stringResource(R.string.search_none_hint), fontSize = 15.sp, color = sub, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 4.dp))
                        }
                        else -> {
                            val list = key(resultQuery) { rememberLazyListState() }
                            LaunchedEffect(list) {
                                snapshotFlow { list.isScrollInProgress }.collect { if (it) focusManager.clearFocus() }
                            }
                            LazyColumn(
                                state = list,
                                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 24.dp),
                                modifier = Modifier.fillMaxSize().navigationBarsPadding(),
                            ) {
                                itemsIndexed(state.hits, key = { _, hit -> hit.session.id }) { index, hit ->
                                    HitRow(hit, resultQuery, mainId, first = index == 0, last = index == state.hits.lastIndex, onClick = { onOpen(hit.session) })
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/** The drawer button at the left and the page's title in the middle, as iOS's `DrawerPageHeader`. */
@Composable
internal fun PageHeader(onMenu: () -> Unit, menuDot: Boolean, title: String = stringResource(R.string.search)) {
    TitleBar(title) {
        val label = stringResource(R.string.open_menu)
        val unread = stringResource(R.string.unread_elsewhere)
        GlassCircleButton(onClick = onMenu, label = if (menuDot) "$label, $unread" else label) {
            BadgedBox(badge = { if (menuDot) Badge(containerColor = MaterialTheme.colorScheme.primary) }) {
                Icon(RomeIcons.Menu, contentDescription = null)
            }
        }
    }
}

/** A page's round button at the left and its title in the middle. */
@Composable
internal fun TitleBar(title: String, button: @Composable () -> Unit) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().height(56.dp).padding(start = 12.dp, end = 12.dp, top = 4.dp),
    ) {
        button()
        Text(
            title,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
            modifier = Modifier.weight(1f).padding(horizontal = 8.dp).semantics { heading() },
        )
        // Balances the button, so the title sits in the middle.
        Spacer(Modifier.width(44.dp))
    }
}

/** The search field: a raised capsule with the magnifier, the words, and a clear button while it holds any. */
@Composable
internal fun SearchCapsule(field: TextFieldState, label: String, onSearch: () -> Unit, modifier: Modifier = Modifier) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val colors = drawerColors()
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 10.dp)
            .fillMaxWidth()
            .height(48.dp)
            .dropShadow(CircleShape, Shadow(radius = 12.dp, color = colors.shadow, offset = DpOffset(0.dp, 4.dp)))
            .background(colors.selected, CircleShape)
            .padding(start = 16.dp, end = 6.dp),
    ) {
        Icon(RomeIcons.Search, contentDescription = null, tint = sub, modifier = Modifier.size(20.dp))
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (field.text.isEmpty()) Text(label, color = sub, fontSize = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                state = field,
                lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = TextStyle(color = MaterialTheme.colorScheme.onSurface, fontSize = 17.sp),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                onKeyboardAction = { onSearch() },
                modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
            )
        }
        if (field.text.isNotEmpty()) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(40.dp).clip(CircleShape).clickable(role = Role.Button) { field.clearText() },
            ) {
                Icon(RomeIcons.Close, contentDescription = stringResource(R.string.clear_search), tint = sub, modifier = Modifier.size(18.dp))
            }
        }
    }
}

/** A note or the spinner in the middle of the page under the field, scrollable so an empty list can refresh. */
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

/** One chat's hit, a piece of the one card all the hits make, with a hairline under each but the last. */
@Composable
private fun HitRow(hit: SearchHit, query: String, mainId: String?, first: Boolean, last: Boolean, onClick: () -> Unit) {
    val colors = drawerColors()
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val corner = 20.dp
    val shape = RoundedCornerShape(
        topStart = if (first) corner else 0.dp,
        topEnd = if (first) corner else 0.dp,
        bottomStart = if (last) corner else 0.dp,
        bottomEnd = if (last) corner else 0.dp,
    )
    val session = hit.session
    val name = when {
        session.chatKind(mainId) == "main" -> stringResource(R.string.chat)
        session.name.isNotBlank() -> session.name
        session.chatKind(mainId) == "topic" -> stringResource(R.string.new_chat)
        else -> stringResource(R.string.task_chat)
    }
    val line = remember(hit.message.snippet) { SearchSnippet.plain(hit.message.snippet) }
    val accent = MaterialTheme.colorScheme.tertiary
    val text = remember(line, query, accent) { highlighted(line, query, accent) }
    Box(
        Modifier
            .fillMaxWidth()
            .background(colors.selected, shape)
            .clip(shape)
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // The name gives way first; the time keeps the end.
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(name, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = sub, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    if (session.archivedAt != null) {
                        Text(
                            stringResource(R.string.archived),
                            // Its own line height: the theme's 24 sp lines would make the capsule tall.
                            style = TextStyle(fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.Medium),
                            color = sub,
                            maxLines = 1,
                            modifier = Modifier.background(MaterialTheme.colorScheme.secondaryContainer, CircleShape).padding(horizontal = 6.dp, vertical = 1.dp),
                        )
                    }
                }
                hit.message.createdAt?.let { at -> ago(at)?.let { Text(it, fontSize = 12.sp, color = sub, maxLines = 1) } }
            }
            Text(text, fontSize = 16.sp, lineHeight = 22.sp, color = MaterialTheme.colorScheme.onSurface, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
        if (!last) Box(Modifier.align(Alignment.BottomStart).padding(start = 16.dp).fillMaxWidth().height(0.5.dp).background(colors.hair))
    }
}

/** The line with the search's words in Rome's link color, semibold, as iOS picks them out. */
private fun highlighted(line: String, query: String, accent: Color): AnnotatedString = buildAnnotatedString {
    append(line)
    for (range in SearchSnippet.matches(line, query)) {
        addStyle(SpanStyle(color = accent, fontWeight = FontWeight.SemiBold), range.first, range.last + 1)
    }
}

/** "now", "5 min. ago", "Yesterday": the phone's own words for when the line was written. */
@Composable
private fun ago(iso: String): String? {
    val millis = runCatching { Instant.parse(iso).toEpochMilli() }.getOrNull() ?: return null
    val now = System.currentTimeMillis()
    if (kotlin.math.abs(now - millis) < DateUtils.MINUTE_IN_MILLIS) return stringResource(R.string.just_now)
    return DateUtils.getRelativeTimeSpanString(millis, now, DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE).toString()
}
