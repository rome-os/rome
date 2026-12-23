package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.FolderPicking
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatLocations
import cc.romeos.mobile.net.DeviceFolderListing
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.WorkingFolder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** A level of the working folder picker past its first one. */
private sealed interface FolderLevel {
    /** Rome Cloud's projects. */
    data object Rome : FolderLevel

    /** A folder on a computer; a null path is the computer's own start, its home folder. */
    data class Device(val device: ChatLocations.Device, val path: String?) : FolderLevel
}

/**
 * Picks one working folder, as iOS and the web do (WorkingFolderPicker on iOS): it starts at
 * Rome Cloud and each computer, then lists Rome Cloud's projects or a computer's folders a level
 * at a time. With no computer it lists the projects at once, and with no project either it asks
 * for a new project's name. The default project is no folder, so it is not offered.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkingFolderPicker(api: InstanceApi, onDismiss: () -> Unit, onPick: (WorkingFolder) -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var locations by remember { mutableStateOf<ChatLocations?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    var failed by remember { mutableStateOf(false) }
    var levels by remember { mutableStateOf(listOf<FolderLevel>()) }
    // Each level's search, and each computer folder as last read, so going back shows it at once.
    val searches = remember { mutableStateMapOf<FolderLevel?, String>() }
    val listings = remember { mutableStateMapOf<FolderLevel.Device, DeviceFolderListing>() }
    LaunchedEffect(attempt) {
        failed = false
        try {
            locations = api.chatLocations()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
        }
    }
    val close: () -> Unit = { scope.launch { sheet.hide() }.invokeOnCompletion { onDismiss() } }
    val pick: (WorkingFolder) -> Unit = {
        onPick(it)
        close()
    }
    val push: (FolderLevel) -> Unit = { levels = levels + it }
    val pop: () -> Unit = { levels = levels.dropLast(1) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        containerColor = surfaceColors().sheet,
        scrimColor = surfaceColors().sheetScrim,
    ) {
        BackHandler(enabled = levels.isNotEmpty(), onBack = pop)
        val level = levels.lastOrNull()
        val search = searches[level].orEmpty()
        val setSearch: (String) -> Unit = { searches[level] = it }
        Column(Modifier.fillMaxWidth().fillMaxSize(0.85f)) {
            val loaded = locations
            when {
                level is FolderLevel.Device -> DeviceLevel(api, level, listings, search, setSearch, onBack = pop, onOpen = push, onPick = pick)
                level == FolderLevel.Rome || (loaded != null && loaded.devices.isNullOrEmpty()) -> ProjectsLevel(
                    api = api,
                    title = stringResource(if (level == FolderLevel.Rome) R.string.rome_cloud else R.string.add_working_folder),
                    locations = loaded,
                    onAdded = { project -> locations = loaded?.let { it.copy(projects = ChatLocations.Catalog(it.projects.projects + project)) } },
                    // Nothing but Rome Cloud, with nothing in it: a new project's name is asked for at once.
                    startNaming = level == null && loaded?.hasPlaces == false,
                    search = search,
                    onSearch = setSearch,
                    onBack = if (level == null) null else pop,
                    onCancel = close,
                    onPick = pick,
                )
                else -> {
                    SheetBar(stringResource(R.string.add_working_folder), onCancel = close)
                    SearchField(search, setSearch, stringResource(R.string.search_places))
                    LazyColumn(Modifier.fillMaxWidth()) {
                        if (loaded != null) {
                            val devices = loaded.devices.orEmpty().filter { FolderPicking.matches(it.name, search) }
                            val romeShown = FolderPicking.matches("Rome Cloud", search)
                            if (romeShown) item { PickerRow(RomeIcons.Cloud, stringResource(R.string.rome_cloud), chevron = true) { push(FolderLevel.Rome) } }
                            items(devices, key = { it.id }) { device -> PickerRow(RomeIcons.Computer, device.name, chevron = true) { push(FolderLevel.Device(device, null)) } }
                            if (!romeShown && devices.isEmpty()) item { PickerNote(stringResource(R.string.nothing_matches, search.trim())) }
                        } else if (failed) {
                            item { RetryNotice(R.string.places_failed) { attempt++ } }
                        } else {
                            item { PickerSpinner() }
                        }
                    }
                }
            }
        }
    }
}

/** Rome Cloud's projects, searchable, with New project, which makes one and picks it. */
@Composable
private fun ProjectsLevel(
    api: InstanceApi,
    title: String,
    locations: ChatLocations?,
    onAdded: (ChatLocations.Project) -> Unit,
    startNaming: Boolean,
    search: String,
    onSearch: (String) -> Unit,
    onBack: (() -> Unit)?,
    onCancel: () -> Unit,
    onPick: (WorkingFolder) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var naming by remember { mutableStateOf(false) }
    var creating by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    val couldNotCreate = stringResource(R.string.project_create_failed)
    LaunchedEffect(startNaming) { if (startNaming) naming = true }
    SheetBar(title, onBack = onBack, onCancel = onCancel) {
        BarAction(RomeIcons.Add, stringResource(R.string.new_project), busy = creating, enabled = !creating) { naming = true }
    }
    SearchField(search, onSearch, stringResource(R.string.search_projects))
    LazyColumn(Modifier.fillMaxWidth()) {
        failure?.let { item { PickerNote(it, error = true) } }
        if (locations == null) {
            item { PickerSpinner() }
        } else {
            val projects = locations.pickableProjects.filter { FolderPicking.matches(it.label, search) }
            items(projects, key = { it.name }) { project -> PickerRow(RomeIcons.Folder, project.label) { onPick(WorkingFolder.project(project.name)) } }
            if (projects.isEmpty()) {
                item { PickerNote(if (search.isBlank()) stringResource(R.string.no_projects) else stringResource(R.string.no_projects_match, search.trim())) }
            }
        }
    }
    if (naming) {
        NameDialog(
            title = stringResource(R.string.new_project),
            label = stringResource(R.string.project_name),
            onDismiss = { naming = false },
        ) { name ->
            naming = false
            creating = true
            failure = null
            scope.launch {
                runCatching { api.createProject(name) }
                    .onSuccess { project ->
                        onAdded(project)
                        onPick(WorkingFolder.project(project.name))
                    }
                    .onFailure { error -> failure = (error as? ApiException)?.let { FolderPicking.errorText(it.body) } ?: couldNotCreate }
                creating = false
            }
        }
    }
}

/**
 * One folder on a computer: its parent, when it has one, then its subfolders, each opening the
 * next level. Hidden folders show only when a search matches them. Use this folder stays at the
 * bottom; New folder makes one here and opens it.
 */
@Composable
private fun ColumnScope.DeviceLevel(
    api: InstanceApi,
    level: FolderLevel.Device,
    listings: MutableMap<FolderLevel.Device, DeviceFolderListing>,
    search: String,
    onSearch: (String) -> Unit,
    onBack: () -> Unit,
    onOpen: (FolderLevel) -> Unit,
    onPick: (WorkingFolder) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val device = level.device
    val listing = listings[level]
    var failure by remember(level) { mutableStateOf<String?>(null) }
    var naming by remember(level) { mutableStateOf(false) }
    var creating by remember(level) { mutableStateOf(false) }
    var createFailure by remember(level) { mutableStateOf<String?>(null) }
    val offline = stringResource(R.string.computer_offline)
    val openFailed = stringResource(R.string.folder_open_failed)
    val createTexts = mapOf(
        "already_exists" to stringResource(R.string.folder_exists),
        "invalid_name" to stringResource(R.string.folder_invalid_name),
        "upgrade_required" to stringResource(R.string.folder_upgrade_node),
        "offline" to offline,
        "permission_denied" to stringResource(R.string.folder_permission_denied),
    )
    val createFailed = stringResource(R.string.folder_create_failed)
    LaunchedEffect(level) {
        if (listings[level] != null) return@LaunchedEffect
        runCatching { api.deviceFolder(device.id, level.path) }
            .onSuccess { listings[level] = it }
            .onFailure { failure = if (FolderPicking.code(it) == "offline") offline else openFailed }
    }
    SheetBar(listing?.let { FolderPicking.title(it.path) } ?: device.name, onBack = onBack) {
        BarAction(RomeIcons.NewFolder, stringResource(R.string.new_folder), busy = creating, enabled = listing != null && !creating) { naming = true }
    }
    SearchField(search, onSearch, stringResource(R.string.search_folder))
    Box(Modifier.weight(1f)) {
        LazyColumn(Modifier.fillMaxSize()) {
            when {
                listing != null -> {
                    createFailure?.let { item { PickerNote(it, error = true) } }
                    item {
                        Text(
                            listing.path,
                            fontSize = 13.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.StartEllipsis,
                            modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
                        )
                    }
                    val parent = listing.parent
                    if (parent != null && search.isBlank()) {
                        item { PickerRow(RomeIcons.ArrowUp, FolderPicking.title(parent), description = stringResource(R.string.parent_folder)) { onOpen(FolderLevel.Device(device, parent)) } }
                    }
                    val folders = listing.folders(search)
                    items(folders, key = { it }) { name ->
                        PickerRow(RomeIcons.Folder, name, chevron = true) { onOpen(FolderLevel.Device(device, FolderPicking.join(listing.path, name))) }
                    }
                    if (folders.isEmpty()) {
                        item { PickerNote(if (search.isBlank()) stringResource(R.string.no_folders) else stringResource(R.string.no_folders_match, search.trim())) }
                    }
                }
                failure != null -> item { PickerNote(failure!!) }
                else -> item { PickerSpinner() }
            }
        }
    }
    if (listing != null) {
        Button(
            onClick = { onPick(WorkingFolder.device(device.id, device.name, listing.path)) },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp).navigationBarsPadding().heightIn(min = 48.dp),
        ) { Text(stringResource(R.string.use_this_folder)) }
    }
    if (naming && listing != null) {
        NameDialog(title = stringResource(R.string.new_folder), label = stringResource(R.string.folder_name), onDismiss = { naming = false }) { name ->
            naming = false
            creating = true
            createFailure = null
            scope.launch {
                runCatching { api.createDeviceFolder(device.id, listing.path, name) }
                    .onSuccess { created ->
                        // Back here, the new folder is in the list.
                        listings.remove(level)
                        runCatching { api.deviceFolder(device.id, listing.path) }.onSuccess { listings[level] = it }
                        onOpen(FolderLevel.Device(device, created))
                    }
                    .onFailure { createFailure = createTexts[FolderPicking.code(it)] ?: createFailed }
                creating = false
            }
        }
    }
}

/** A picker sheet's top line: back or Cancel, the title, and the level's action. */
@Composable
internal fun SheetBar(title: String, onBack: (() -> Unit)? = null, onCancel: (() -> Unit)? = null, action: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.width(96.dp), contentAlignment = Alignment.CenterStart) {
            when {
                onBack != null -> IconButton(onClick = onBack) { Icon(RomeIcons.ArrowBack, contentDescription = stringResource(R.string.back)) }
                onCancel != null -> TextButton(onClick = onCancel) { Text(stringResource(R.string.action_cancel)) }
            }
        }
        Text(
            title,
            style = MaterialTheme.typography.titleMedium,
            textAlign = TextAlign.Center,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Box(Modifier.width(96.dp), contentAlignment = Alignment.CenterEnd) { action() }
    }
}

@Composable
private fun BarAction(icon: ImageVector, label: String, busy: Boolean, enabled: Boolean, onClick: () -> Unit) {
    IconButton(onClick = onClick, enabled = enabled) {
        if (busy) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        } else {
            Icon(icon, contentDescription = label)
        }
    }
}

/** A sheet's search line, always shown under its bar, as iOS shows its search field. */
@Composable
internal fun SearchField(value: String, onChange: (String) -> Unit, placeholder: String) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .background(surfaceColors().fill, RoundedCornerShape(12.dp))
            .heightIn(min = 40.dp)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(RomeIcons.Search, contentDescription = null, tint = sub, modifier = Modifier.size(18.dp))
        Box(Modifier.weight(1f)) {
            if (value.isEmpty()) Text(placeholder, color = sub, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                value = value,
                onValueChange = onChange,
                singleLine = true,
                textStyle = TextStyle(color = MaterialTheme.colorScheme.onSurface, fontSize = 16.sp),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (value.isNotEmpty()) {
            Icon(RomeIcons.Close, contentDescription = stringResource(R.string.clear_search), tint = sub, modifier = Modifier.size(18.dp).clickable { onChange("") })
        }
    }
}

@Composable
private fun PickerRow(icon: ImageVector, title: String, chevron: Boolean = false, description: String? = null, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(onClick = onClick).padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(icon, contentDescription = description, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
        Text(title, fontSize = 16.sp, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (chevron) Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.outline, modifier = Modifier.size(20.dp))
    }
}

@Composable
internal fun PickerNote(text: String, error: Boolean = false) {
    Text(
        text,
        fontSize = 15.sp,
        color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp),
    )
}

@Composable
private fun PickerSpinner() {
    Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.5.dp)
    }
}

/** Asks for a name, [initial] filled in and selected; [confirm] takes one that is not blank, trimmed. */
@Composable
internal fun NameDialog(
    title: String,
    label: String,
    onDismiss: () -> Unit,
    confirm: String = stringResource(R.string.action_create),
    initial: String = "",
    onConfirm: (String) -> Unit,
) {
    var name by remember { mutableStateOf(TextFieldValue(initial, TextRange(0, initial.length))) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val done = { name.text.trim().takeIf { it.isNotEmpty() }?.let(onConfirm) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                singleLine = true,
                label = { Text(label) },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { done() }),
                modifier = Modifier.focusRequester(focus),
            )
        },
        confirmButton = { TextButton(onClick = { done() }, enabled = name.text.isNotBlank()) { Text(confirm) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}
