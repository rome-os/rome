package cc.romeos.mobile.ui

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation3.runtime.NavEntry
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import androidx.navigationevent.NavigationEvent
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.BuildConfig
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.TopicFold
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.settings.Appearance
import cc.romeos.mobile.settings.ColorTheme
import cc.romeos.mobile.settings.ConnectBrowser
import cc.romeos.mobile.settings.SettingsPage
import cc.romeos.mobile.update.UpdateCheck
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * The app's Settings, as iOS's `SettingsScreen`: the account, which switches the Rome; General
 * (Appearance, Theme, Language); Data & privacy; About; then Sign out and Delete account. It rises over
 * the chat in a sheet of its own ([FullScreenSheet]), and the pages it opens come in on its own
 * back stack, which the workspace keeps ([Workspace.settings]), so turning the phone or a new
 * appearance keeps them. › opens a page here; ↗ leaves the app.
 */
@Composable
fun AppSettings(workspace: Workspace, app: AppModel, pages: List<SettingsPage>) {
    // A connect's sign-in opens in a Custom Tab over the app, which the app takes back once the account is in.
    val activity = LocalActivity.current
    if (pages.isNotEmpty()) DisposableEffect(workspace, activity) {
        workspace.connections.browser = activity?.let(::tabBrowser)
        onDispose { workspace.connections.browser = null }
    }
    // A drag down closes Settings from its first page only: a page it opened (Send feedback, a
    // sign-in) can hold what the guardian typed, and Back leaves it a page at a time.
    FullScreenSheet(
        shown = pages.takeIf { it.isNotEmpty() },
        onDismiss = workspace::closeSettings,
        canDrag = pages.size <= 1,
    ) { shownPages ->
        CompositionLocalProvider(LocalFormCard provides settingsColors().card) {
            SettingsPages(shownPages, onBack = workspace::settingsBack) { page ->
                when (page) {
                    SettingsPage.Main -> SettingsMain(workspace, app)
                    SettingsPage.Instances -> InstancesPage(workspace, app)
                    SettingsPage.Feedback -> FeedbackPage(workspace)
                    SettingsPage.AiTools -> AiToolsPage(workspace)
                    SettingsPage.ChatGptLogin -> ChatGptLoginPage(workspace)
                    SettingsPage.Connections -> ConnectionsPage(workspace)
                    is SettingsPage.Service -> ServicePage(workspace, page.key)
                    SettingsPage.Team -> TeamPage(workspace)
                    SettingsPage.AiData -> AiDataPage(workspace)
                    SettingsPage.ClaudeLogin -> ClaudeLoginPage(workspace)
                    SettingsPage.SharedLinks -> SharedLinksPage(workspace)
                }
            }
        }
    }
}

@Composable
internal fun SettingsPages(pages: List<SettingsPage>, onBack: () -> Unit, content: @Composable (SettingsPage) -> Unit) {
    val end = if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
    NavDisplay(
        backStack = pages,
        transitionSpec = { ScreenMotion.settings(forward = true, direction = end) },
        popTransitionSpec = { ScreenMotion.settings(forward = false, direction = end) },
        predictivePopTransitionSpec = { edge ->
            val direction = when (edge) {
                NavigationEvent.EDGE_LEFT -> 1
                NavigationEvent.EDGE_RIGHT -> -1
                else -> end
            }
            ScreenMotion.settings(forward = false, direction = direction, gesture = true)
        },
        modifier = Modifier.background(settingsColors().page),
        onBack = onBack,
        entryDecorators = listOf(rememberSaveableStateHolderNavEntryDecorator()),
        entryProvider = { page -> NavEntry(page, content = content) },
    )
}

@Composable
private fun SettingsMain(workspace: Workspace, app: AppModel) {
    val context = LocalContext.current
    val account by workspace.account.collectAsStateWithLifecycle()
    val release by workspace.release.collectAsStateWithLifecycle()
    val name by workspace.name.collectAsStateWithLifecycle()
    var confirmSignOut by rememberSaveable { mutableStateOf(false) }
    SettingsPageScaffold(title = stringResource(R.string.settings), onClose = workspace::closeSettings) {
        AccountCard(
            name = account?.name ?: name,
            avatarUrl = account?.avatarUrl,
            line = listOfNotNull(release?.let { if (it.startsWith("v")) it else "v$it" }, workspace.api.originUrl.host).joinToString(" · "),
            onClick = { workspace.openSettingsPage(SettingsPage.Instances) },
        )
        FormSection(header = stringResource(R.string.settings_rome)) {
            AiToolsRow(workspace) { workspace.openSettingsPage(SettingsPage.AiTools) }
            FormDivider(start = RowTextStart)
            SettingsRow(RomeIcons.Connections, stringResource(R.string.settings_connections)) { workspace.openSettingsPage(SettingsPage.Connections) }
            FormDivider(start = RowTextStart)
            // Who else uses this Rome, and removing them.
            SettingsRow(RomeIcons.Team, stringResource(R.string.settings_team)) { workspace.openSettingsPage(SettingsPage.Team) }
        }
        FormSection(header = stringResource(R.string.settings_general)) {
            AppearanceRow()
            FormDivider(start = RowTextStart)
            ThemeRow()
            FormDivider(start = RowTextStart)
            val language = LocalConfiguration.current.locales[0]?.language
            SettingsRow(RomeIcons.Language, stringResource(R.string.settings_language), value = languageName(language), outside = true) {
                openLanguageSettings(context)
            }
        }
        FormSection(header = stringResource(R.string.settings_data_privacy)) {
            // Every link the guardian shared, from all their chats: no chat screen lists them.
            SettingsRow(RomeIcons.Link, stringResource(R.string.shared_links)) { workspace.openSettingsPage(SettingsPage.SharedLinks) }
            FormDivider(start = RowTextStart)
            // What goes to the AI companies, as iOS's consent page says it.
            SettingsRow(RomeIcons.Shield, stringResource(R.string.settings_ai_data)) { workspace.openSettingsPage(SettingsPage.AiData) }
            FormDivider(start = RowTextStart)
            SettingsRow(RomeIcons.Lock, stringResource(R.string.privacy_policy), outside = true) {
                openCloudPage(context, "privacy")
            }
        }
        FormSection(header = stringResource(R.string.settings_about)) {
            SettingsRow(RomeIcons.Feedback, stringResource(R.string.send_feedback)) { workspace.openSettingsPage(SettingsPage.Feedback) }
            FormDivider(start = RowTextStart)
            SettingsRow(RomeIcons.Document, stringResource(R.string.terms_of_service), outside = true) {
                openCloudPage(context, "terms")
            }
            FormDivider(start = RowTextStart)
            VersionRow(app)
        }
        FormSection {
            DestructiveRow(stringResource(R.string.sign_out)) { confirmSignOut = true }
            FormDivider(start = RowTextStart)
            DestructiveRow(stringResource(R.string.delete_account)) {
                // Rome Cloud's account page deletes the account; coming back checks it is still there.
                app.accountPageOpened()
                openCloudPage(context, "dashboard/account")
            }
        }
        Spacer(Modifier.height(24.dp))
    }
    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text(stringResource(R.string.sign_out_question)) },
            confirmButton = {
                TextButton(onClick = {
                    confirmSignOut = false
                    TopicFold.removeAll(context)
                    workspace.closeSettings()
                    app.signOut()
                }) { Text(stringResource(R.string.sign_out), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

/**
 * The page frame of Settings and its pages: a title bar with Close (Settings) or Back (a page),
 * the rows scrolling under it. A page that [fills] the screen can push its last rows to the bottom
 * with a weighted spacer.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsPageScaffold(
    title: String,
    onClose: (() -> Unit)? = null,
    onBack: (() -> Unit)? = null,
    fills: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    Scaffold(
        containerColor = settingsColors().page,
        topBar = {
            TopAppBar(
                title = { Text(title) },
                navigationIcon = {
                    when {
                        onClose != null -> IconButton(onClick = onClose) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.close)) }
                        onBack != null -> IconButton(onClick = onBack) { Icon(RomeIcons.ArrowBack, contentDescription = stringResource(R.string.back)) }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = settingsColors().page),
            )
        },
    ) { padding ->
        BoxWithConstraints(Modifier.fillMaxSize().padding(padding).imePadding()) {
            // A page that fills the screen (`fills`) keeps its buttons at the bottom, and still
            // scrolls when the screen is shorter than it, as in landscape.
            val page = maxHeight
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .let { if (fills) it.heightIn(min = page) else it }
                    .padding(horizontal = 16.dp),
                content = content,
            )
        }
    }
}

/** Who is signed in to which Rome, with its release and address: it opens Switch instance. */
@Composable
private fun AccountCard(name: String, avatarUrl: String?, line: String, onClick: () -> Unit) {
    val label = stringResource(R.string.switch_instance)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        modifier = Modifier
            .padding(top = 8.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(settingsColors().card)
            .clickable(role = Role.Button, onClickLabel = label, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 14.dp),
    ) {
        AccountAvatar(name, avatarUrl, 44.dp, 17.sp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(name, style = RowTitle, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(LocalStatusColors.current.success))
                Text(line, style = RowLine, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
    }
}

/** Where a row's title starts, after its icon: the hairlines between rows start there, as on iOS. */
internal val RowTextStart = 54.dp

/**
 * One row of a Settings group: an icon, the title, and at its end a value and › (a page of
 * Settings) or ↗ (leaves the app); none for a row that only shows its value.
 */
@Composable
private fun SettingsRow(
    icon: ImageVector,
    title: String,
    value: String? = null,
    outside: Boolean = false,
    trailing: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .let { if (onClick != null) it.clickable(role = Role.Button, onClick = onClick) else it.semantics(mergeDescendants = true) {} }
            .padding(start = 16.dp, end = 14.dp, top = 8.dp, bottom = 8.dp),
    ) {
        Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(22.dp))
        Text(title, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
        value?.let { Text(it, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1) }
        when {
            trailing != null -> trailing()
            outside -> Icon(RomeIcons.OpenOutside, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
            onClick != null -> Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
        }
    }
}

/**
 * The app's version. With updates (a release build), a tap looks for a newer one: the row says
 * it is looking, then opens the update sheet, or says the app is up to date for a moment. A
 * known update marks the row.
 */
@Composable
private fun VersionRow(app: AppModel) {
    val version = "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"
    val updater = app.update
    if (updater == null) {
        SettingsRow(RomeIcons.Info, stringResource(R.string.settings_version), value = version)
        return
    }
    val state by updater.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var note by remember { mutableStateOf<Int?>(null) }
    var checking by remember { mutableStateOf(false) }
    SettingsRow(
        RomeIcons.Info,
        stringResource(R.string.settings_version),
        value = note?.let { stringResource(it) } ?: version,
        trailing = { if (state.offer != null && note == null) UpdatePill() },
        onClick = {
            if (!checking) {
                checking = true
                note = R.string.update_checking
                scope.launch {
                    note = when (updater.check()) {
                        UpdateCheck.Offered -> null
                        UpdateCheck.UpToDate -> R.string.update_up_to_date
                        UpdateCheck.Failed -> R.string.update_check_failed
                    }
                    if (note != null) delay(3_000)
                    note = null
                    checking = false
                }
            }
        },
    )
}

/** Automatic, Light or Dark from a menu at the row's end. A new one starts the screen again in it, as a new system theme does. */
@Composable
private fun AppearanceRow() {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val current = remember { Appearance.read(context) }
    var menu by remember { mutableStateOf(false) }
    val names = mapOf(
        Appearance.Automatic to stringResource(R.string.appearance_automatic),
        Appearance.Light to stringResource(R.string.appearance_light),
        Appearance.Dark to stringResource(R.string.appearance_dark),
    )
    Box {
        SettingsRow(
            RomeIcons.Appearance,
            stringResource(R.string.settings_appearance),
            value = names.getValue(current),
            trailing = { Icon(RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp)) },
            onClick = { menu = true },
        )
        Box(Modifier.align(Alignment.BottomEnd)) {
            RomeMenu(
                expanded = menu,
                onDismiss = { menu = false },
                actions = Appearance.entries.map { option ->
                    MenuAction(names.getValue(option), checked = option == current) {
                        if (option != current) {
                            Appearance.save(context, option)
                            activity?.recreate()
                        }
                    }
                },
            )
        }
    }
}

/** The dashboard's themes by name, each beside its accent, from a menu at the row's end. A new one starts the screen again in it, as a new appearance does. */
@Composable
private fun ThemeRow() {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val resources = LocalResources.current
    val current = remember { ColorTheme.read(context) }
    val themes = remember(resources) { ColorTheme.all(resources) }
    var menu by remember { mutableStateOf(false) }
    val accent = colorResource(R.color.primary)
    Box {
        SettingsRow(
            RomeIcons.Palette,
            stringResource(R.string.settings_theme),
            value = current.name,
            trailing = { Icon(RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp)) },
            onClick = { menu = true },
        )
        Box(Modifier.align(Alignment.BottomEnd)) {
            RomeMenu(
                expanded = menu,
                onDismiss = { menu = false },
                actions = themes.map { option ->
                    MenuAction(option.name, icon = RomeIcons.CircleFilled, iconTint = option.color(R.color.primary)?.let(::Color) ?: accent, checked = option.id == current.id) {
                        if (option.id != current.id) {
                            ColorTheme.save(context, option)
                            activity?.recreate()
                        }
                    }
                },
            )
        }
    }
}

@Composable
private fun DestructiveRow(title: String, onClick: () -> Unit) {
    Text(
        title,
        style = MaterialTheme.typography.bodyLarge,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.colorScheme.error,
        textAlign = TextAlign.Center,
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 15.dp),
    )
}

/** The language the app speaks, in its own words, as iOS names it. */
private fun languageName(language: String?): String = if (language == "zh") "简体中文" else "English"

/**
 * Android 13 and later keep the app's own language on its page in the system's Settings, as iOS
 * does; earlier ones speak the phone's language, so the row opens that.
 */
private fun openLanguageSettings(context: Context) {
    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        Intent(Settings.ACTION_APP_LOCALE_SETTINGS, Uri.fromParts("package", context.packageName, null))
    } else {
        Intent(Settings.ACTION_LOCALE_SETTINGS)
    }
    runCatching { context.startActivity(intent) }
}

/** A page of Rome Cloud (`privacy`, `terms`, the account page) in a Custom Tab, which shares the sign-in's browser. */
internal fun openCloudPage(context: Context, path: String) {
    val url = BuildConfig.CLOUD_ORIGIN.toHttpUrlOrNull()?.newBuilder()?.addPathSegments(path)?.build() ?: return
    openInTab(context, url.toString())
}

/** Custom Tabs over `host` for a connect's pages; closing brings the app back over them. */
internal fun tabBrowser(host: Activity): ConnectBrowser = object : ConnectBrowser {
    override fun open(url: String) = openInTab(host, url)

    override fun close() {
        host.startActivity(Intent(host, host::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
    }
}

/** A web page in a Custom Tab, in the app's appearance. */
internal fun openInTab(context: Context, url: String) {
    val scheme = when (Appearance.read(context)) {
        Appearance.Automatic -> CustomTabsIntent.COLOR_SCHEME_SYSTEM
        Appearance.Light -> CustomTabsIntent.COLOR_SCHEME_LIGHT
        Appearance.Dark -> CustomTabsIntent.COLOR_SCHEME_DARK
    }
    runCatching { CustomTabsIntent.Builder().setShowTitle(true).setColorScheme(scheme).build().launchUrl(context, url.toUri()) }
}

/** Switch instance: every Rome of the account, the open one ticked. A stopped one says so and stays. */
@Composable
private fun InstancesPage(workspace: Workspace, app: AppModel) {
    var instances by remember { mutableStateOf<List<CloudInstance>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    var stopped by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(attempt) {
        failed = false
        try {
            instances = app.instances()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
        }
    }
    SettingsPageScaffold(title = stringResource(R.string.switch_instance), onBack = workspace::settingsBack) {
        Spacer(Modifier.height(8.dp))
        val list = instances
        when {
            list != null -> FormSection {
                list.forEachIndexed { at, instance ->
                    if (at > 0) FormDivider()
                    InstanceRow(instance, current = instance.id == app.currentInstanceId) {
                        if (!instance.isRunning) {
                            stopped = instance.name
                        } else if (instance.id != app.currentInstanceId) {
                            workspace.closeSettings()
                            app.open(instance)
                        }
                    }
                }
            }
            failed -> {
                FormFooter(stringResource(R.string.instances_load_failed))
                TextButton(onClick = { attempt++ }) { Text(stringResource(R.string.try_again)) }
            }
            else -> FormSection { repeat(3) { at -> if (at > 0) FormDivider(); SkeletonRow() } }
        }
        stopped?.let { Text(stringResource(R.string.instance_stopped_notice, it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) }
        FormFooter(stringResource(R.string.instances_managed_in_cloud))
    }
}

@Composable
internal fun InstanceRow(instance: CloudInstance, current: Boolean, onClick: () -> Unit) {
    val host = instance.origin.toHttpUrlOrNull()?.host ?: instance.origin
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { selected = current }
            .alpha(if (instance.isRunning) 1f else 0.55f)
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(instance.name, style = RowTitle, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(host, style = RowLine, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        }
        // Running is the normal case and says nothing; only a stopped one is named.
        if (!instance.isRunning) Text(stringResource(R.string.rome_stopped), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
            if (current) Icon(RomeIcons.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
        }
    }
}

/** A row's place while the list loads. */
@Composable
private fun SkeletonRow() {
    val pulse by rememberInfiniteTransition(label = "skeleton").animateFloat(1f, 0.5f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "pulse")
    val fill = settingsColors().fill
    Column(
        verticalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier.fillMaxWidth().height(60.dp).alpha(pulse).padding(horizontal = 16.dp, vertical = 14.dp),
    ) {
        Box(Modifier.size(96.dp, 14.dp).clip(RoundedCornerShape(4.dp)).background(fill))
        Box(Modifier.size(140.dp, 11.dp).clip(RoundedCornerShape(4.dp)).background(fill))
    }
}

/** Send feedback: what the guardian writes goes to the Rome, which sends it on. Once sent, it says thank you and goes back. */
@Composable
private fun FeedbackPage(workspace: Workspace) {
    var text by rememberSaveable { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    SettingsPageScaffold(title = stringResource(R.string.send_feedback), onBack = workspace::settingsBack, fills = true) {
        if (sent) {
            Column(
                Modifier.fillMaxWidth().weight(1f).semantics(mergeDescendants = true) {},
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Icon(RomeIcons.CheckCircle, contentDescription = null, tint = LocalStatusColors.current.success, modifier = Modifier.size(40.dp))
                Spacer(Modifier.height(10.dp))
                Text(stringResource(R.string.feedback_sent), style = MaterialTheme.typography.titleMedium)
            }
        } else {
            FeedbackForm(text, onText = { text = it }, failed = failed, sending = sending) {
                sending = true
                failed = false
                scope.launch {
                    try {
                        workspace.api.sendFeedback(text.trim(), BuildConfig.VERSION_NAME)
                        sent = true
                        delay(1200)
                        workspace.settingsBack()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        failed = true
                    } finally {
                        sending = false
                    }
                }
            }
        }
    }
}

@Composable
private fun ColumnScope.FeedbackForm(text: String, onText: (String) -> Unit, failed: Boolean, sending: Boolean, onSend: () -> Unit) {
    Spacer(Modifier.height(8.dp))
    Box(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(settingsColors().card),
    ) {
        val focus = remember { FocusRequester() }
        FormField(value = text, onValueChange = onText, placeholder = stringResource(R.string.feedback_placeholder), minLines = 5, modifier = Modifier.focusRequester(focus))
        // The keyboard comes up with the page, as on iOS.
        LaunchedEffect(Unit) { focus.requestFocus() }
    }
    if (failed) {
        Text(
            stringResource(R.string.feedback_failed),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
        )
    }
    Spacer(Modifier.weight(1f))
    Button(
        onClick = onSend,
        enabled = !sending && text.isNotBlank(),
        modifier = Modifier.fillMaxWidth().padding(bottom = 16.dp).height(52.dp),
    ) { Text(stringResource(R.string.send)) }
}
