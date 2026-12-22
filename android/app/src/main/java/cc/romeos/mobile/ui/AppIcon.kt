package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.apps.ChatApps
import cc.romeos.mobile.chat.AppChoice
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import coil3.compose.SubcomposeAsyncImage
import coil3.compose.SubcomposeAsyncImageContent
import coil3.request.ImageRequest
import coil3.svg.SvgDecoder
import kotlinx.coroutines.launch

/** An app's mark: its icon from its Rome, or, until it loads or when it has none, its first letter on the app's own color (AppIcon on iOS). */
@Composable
fun AppIcon(workspace: Workspace, appId: String, name: String, size: Dp) {
    val shape = RoundedCornerShape(size * 0.225f)
    val context = LocalContext.current
    // An app's icon is most often its `assets/icon.svg`.
    val request = remember(appId) {
        val url = workspace.api.url("/apps/${InstanceApi.seg(appId)}/icon").toString()
        ImageRequest.Builder(context)
            .data(url)
            // Drawn once at another size, the icon stands in while this size is made: no letter flashes first.
            .memoryCacheKey(url)
            .placeholderMemoryCacheKey(url)
            .decoderFactory(SvgDecoder.Factory())
            .build()
    }
    SubcomposeAsyncImage(
        model = request,
        contentDescription = null,
        contentScale = ContentScale.Crop,
        modifier = Modifier.size(size).clip(shape),
        loading = { if (it.painter != null) SubcomposeAsyncImageContent() else LetterTile(name, size) },
        error = { LetterTile(name, size) },
    )
}

/**
 * The app a Concierge chat goes by, its icon and name in place of the Agent's: an app chat's, or
 * on a new topic chat's blank page the app picked there. Null for any other chat.
 */
@Composable
fun chatApp(workspace: Workspace, store: ChatStore): InstalledApp? {
    val picked by workspace.newApp.collectAsStateWithLifecycle()
    val chats by workspace.chats.collectAsStateWithLifecycle()
    val archived by workspace.archived.collectAsStateWithLifecycle()
    val apps by workspace.apps.collectAsStateWithLifecycle()
    if (store.blank) return picked
    return ChatApps.of(chats.firstOrNull { it.id == store.sessionId } ?: archived.firstOrNull { it.id == store.sessionId }, apps)
}

@Composable
private fun LetterTile(name: String, size: Dp) {
    Box(Modifier.fillMaxSize().background(AppTile.color(name)), contentAlignment = Alignment.Center) {
        Text(name.take(1).uppercase(), color = Color.White, fontSize = (size.value * 0.45f).sp, fontWeight = FontWeight.SemiBold)
    }
}

/** The app tiles' colors, one per app by its name, as iOS `AppTile` picks them. */
internal object AppTile {
    private val light = listOf(0xFFD86F4C, 0xFF2E8F84, 0xFF3B74C9, 0xFF8460C8, 0xFF4E8B47, 0xFFC9506F)
    private val dark = listOf(0xFFC4603F, 0xFF2A8075, 0xFF3768B5, 0xFF7655B4, 0xFF467D40, 0xFFB44864)

    /** FNV-1a over the lower-cased name's code points, so a name has the same color on every phone and on iOS. */
    fun index(name: String, count: Int = light.size): Int {
        var hash = 2_166_136_261u
        name.lowercase().codePoints().forEach { hash = (hash xor it.toUInt()) * 16_777_619u }
        return (hash % count.toUInt()).toInt()
    }

    @Composable
    fun color(name: String): Color = Color((if (isSystemInDarkTheme()) dark else light)[index(name)])
}

/** The apps a new topic chat can be with, searchable (AppPickerSheet on iOS). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppPicker(workspace: Workspace, onDismiss: () -> Unit, onPick: (InstalledApp) -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var apps by remember { mutableStateOf<List<InstalledApp>?>(null) }
    var search by remember { mutableStateOf("") }
    LaunchedEffect(Unit) { apps = workspace.readApps() ?: emptyList() }
    val context = LocalContext.current
    val recent = remember(workspace) { cc.romeos.mobile.apps.RecentApps.of(context, workspace.api.originUrl.host).ids() }
    val close: () -> Unit = { scope.launch { sheet.hide() }.invokeOnCompletion { onDismiss() } }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        containerColor = surfaceColors().sheet,
        scrimColor = surfaceColors().sheetScrim,
    ) {
        Column(Modifier.fillMaxWidth().fillMaxSize(0.85f)) {
            SheetBar(title = stringResource(R.string.choose_app), onCancel = close)
            SearchField(search, { search = it }, stringResource(R.string.search_apps))
            val list = apps
            if (list == null) {
                Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.5.dp)
                }
            } else {
                val offered = AppChoice.offered(list, search, recent)
                LazyColumn(Modifier.fillMaxWidth()) {
                    if (offered.isEmpty()) item {
                        PickerNote(
                            if (search.isBlank()) stringResource(R.string.no_apps_with_page)
                            else stringResource(R.string.nothing_matches, search.trim()),
                        )
                    }
                    items(offered, key = { it.id }) { app ->
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable {
                                onPick(app)
                                close()
                            }.padding(horizontal = 20.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            AppIcon(workspace, app.id, app.name, 28.dp)
                            Text(app.name, fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}
