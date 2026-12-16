package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatSettingsChanges
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.ChatDecision
import cc.romeos.mobile.net.ChatSettings
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.net.adding
import cc.romeos.mobile.net.serverError
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Settings asked for a Concierge chat: a topic chat's, from its header's ⋮ or its row in the
 * drawer, or the main Chat's, from its header's ⋮. The main Chat and an app's main chat keep
 * their names.
 */
data class ChatSettingsRequest(val chatId: String, val main: Boolean = false, val appMain: Boolean = false)

/**
 * A Concierge chat's Settings, as iOS's `ChatSettingsSheet`: its name, its working folders,
 * and its instructions, the guardian's own notes and the decisions the Concierge recorded
 * (docs/domains/chats.md#chat-instructions). The main Chat keeps its name. Changes wait for
 * Save, which sends only what changed; when the folders or the notes changed elsewhere
 * meanwhile, they are read again and the guardian is told. Only the chat's own person changes
 * its instructions: anyone else reads them.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatSettingsPage(workspace: Workspace, request: ChatSettingsRequest, onClose: () -> Unit) {
    val main = request.main
    // An app's main chat keeps the app's name: shown, never changed here.
    val keepsName = main || request.appMain
    val chatId = request.chatId
    var loaded by remember { mutableStateOf<ChatSettings?>(null) }
    var loadFailed by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var folders by remember { mutableStateOf(emptyList<WorkingFolder>()) }
    var notes by remember { mutableStateOf("") }
    // Decisions taken out here, which go on Save.
    val removed = remember { mutableStateListOf<String>() }
    var picking by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current

    fun show(settings: ChatSettings) {
        loaded = settings
        name = settings.name
        folders = settings.workingFolders
        notes = settings.notes.orEmpty()
    }

    LaunchedEffect(chatId) {
        try {
            show(workspace.api.chatSettings(chatId))
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            loadFailed = true
        }
    }

    val settings = loaded
    // The caller changes the instructions: only the chat's own person does.
    val canChange = settings?.canChangeInstructions != false
    val trimmedName = name.trim()
    val update = settings?.let { ChatSettingsChanges.update(it, keepsName = keepsName, name = trimmedName, folders = folders, notes = notes, removed = removed.toList()) }
    val canSave = update != null && !saving && (keepsName || trimmedName.isNotEmpty()) && !update.isEmpty &&
        ChatSettingsChanges.length(notes) <= ChatSettingsChanges.NOTES_MAX

    fun save() {
        val sending = update ?: return
        val baseline = settings
        saving = true
        notice = null
        scope.launch {
            try {
                workspace.api.updateChatSettings(chatId, sending)
                // A new name shows in the drawer and the header.
                workspace.refreshChats()
                onClose()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                notice = if (e.status == 409) {
                    // The folders or the notes changed elsewhere, as the Concierge may change them, or the chat
                    // cannot change now (archived): read them again to tell which.
                    val fresh = runCatching { workspace.api.chatSettings(chatId) }.getOrNull()
                    val merged = fresh?.let { ChatSettingsChanges.afterConflict(baseline, it, folders, notes) }
                    if (merged != null) {
                        loaded = merged.loaded
                        folders = merged.folders
                        notes = merged.notes
                        resources.getString(R.string.settings_changed_meanwhile)
                    } else {
                        e.serverError ?: resources.getString(R.string.settings_save_failed)
                    }
                } else {
                    e.serverError ?: resources.getString(R.string.settings_save_failed)
                }
            } catch (_: Exception) {
                notice = resources.getString(R.string.settings_save_failed)
            } finally {
                saving = false
            }
        }
    }

    FullScreenDialog(onDismiss = onClose) {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.background,
            topBar = {
                TopAppBar(
                    title = { Text(stringResource(R.string.settings)) },
                    navigationIcon = {
                        IconButton(onClick = onClose) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.action_cancel)) }
                    },
                    actions = {
                        if (saving) {
                            CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.padding(horizontal = 20.dp).size(20.dp))
                        } else {
                            TextButton(onClick = ::save, enabled = canSave) { Text(stringResource(R.string.save)) }
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
                )
            },
        ) { padding ->
            Column(
                Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .imePadding()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 24.dp),
            ) {
                when {
                    settings != null -> {
                        FormSection(header = stringResource(R.string.settings_name)) {
                            if (main) {
                                // The main Chat keeps its name: shown, never changed.
                                FormText(stringResource(R.string.main_chat), muted = true)
                            } else if (request.appMain) {
                                FormText(name, muted = true)
                            } else {
                                FormField(
                                    value = name,
                                    onValueChange = { name = it },
                                    placeholder = stringResource(R.string.settings_name),
                                    singleLine = true,
                                )
                            }
                        }
                        FoldersSection(folders, onRemove = { gone -> folders = folders.filter { it.id != gone.id } }, onAdd = { picking = true })
                        NotesSection(notes, onChange = { notes = it }, canChange = canChange)
                        DecisionsSection(
                            shown = ChatSettingsChanges.shown(settings.decisions.orEmpty(), removed),
                            canChange = canChange,
                            onRemove = { removed.add(it.id) },
                        )
                        notice?.let {
                            FormSection {
                                FormText(it, color = MaterialTheme.colorScheme.error)
                            }
                        }
                    }
                    loadFailed -> Text(
                        stringResource(R.string.settings_load_failed),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 24.dp).fillMaxWidth(),
                    )
                    else -> Box(Modifier.fillMaxWidth().padding(top = 32.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(24.dp))
                    }
                }
            }
        }
        if (picking) {
            WorkingFolderPicker(workspace.api, onDismiss = { picking = false }) { folders = folders.adding(it) }
        }
    }
}

@Composable
private fun FoldersSection(folders: List<WorkingFolder>, onRemove: (WorkingFolder) -> Unit, onAdd: () -> Unit) {
    FormSection(
        header = stringResource(R.string.working_folders),
        footer = { FormFooter(stringResource(R.string.working_folders_footer)) },
    ) {
        folders.forEach { folder ->
            FormRow {
                Icon(RomeIcons.Folder, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
                Column(Modifier.weight(1f)) {
                    Text(folder.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        if (folder.isDevice) "${folder.deviceName.orEmpty()} · ${folder.path}" else folder.path,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.MiddleEllipsis,
                    )
                }
                RemoveButton(workingFolderRemoveLabel(folder)) { onRemove(folder) }
            }
            FormDivider()
        }
        FormRow(onClick = onAdd) {
            Icon(RomeIcons.Add, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
            Text(stringResource(R.string.add_working_folder), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.primary)
        }
    }
}

@Composable
private fun NotesSection(notes: String, onChange: (String) -> Unit, canChange: Boolean) {
    val length = ChatSettingsChanges.length(notes)
    // The Instructions group, as on iOS and the web: the guardian's own notes here, and what the chat saved in
    // the section below. Instructions takes the same header as Name and Working folders; its two parts sit
    // under it a size smaller.
    SectionHeader(stringResource(R.string.instructions))
    FormSection(
        header = stringResource(R.string.your_instructions),
        part = true,
        footer = {
            when {
                !canChange -> FormFooter(stringResource(R.string.instructions_owner_only))
                length > ChatSettingsChanges.COUNT_FROM -> Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
                    if (length > ChatSettingsChanges.NOTES_MAX) {
                        Text(stringResource(R.string.instructions_too_long), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    }
                    Spacer(Modifier.weight(1f))
                    val format = NumberFormat.getIntegerInstance(LocalConfiguration.current.locales[0])
                    Text(
                        "${format.format(length)} / ${format.format(ChatSettingsChanges.NOTES_MAX)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
    ) {
        FormField(
            value = notes,
            onValueChange = onChange,
            placeholder = stringResource(R.string.instructions_placeholder),
            minLines = 4,
            enabled = canChange,
        )
    }
}

@Composable
private fun DecisionsSection(shown: List<ChatDecision>, canChange: Boolean, onRemove: (ChatDecision) -> Unit) {
    FormSection(
        header = stringResource(R.string.saved_from_chat),
        part = true,
        // With none, the section is only its header and this footer: no empty card that reads as a decision.
        empty = shown.isEmpty(),
        footer = {
            when {
                shown.isEmpty() -> FormFooter(stringResource(R.string.decisions_none))
                shown.size >= ChatSettingsChanges.DECISIONS_MAX -> FormFooter(stringResource(R.string.decisions_full))
            }
        },
    ) {
        shown.forEachIndexed { index, decision ->
            if (index > 0) FormDivider()
            FormRow(top = true) {
                Column(Modifier.weight(1f)) {
                    Text(decision.text, style = MaterialTheme.typography.bodyLarge)
                    Text(
                        "“${decision.source}” · ${decisionDate(decision.at)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (canChange) RemoveButton(stringResource(R.string.remove_quoted, decision.text)) { onRemove(decision) }
            }
        }
    }
}

/** When a decision was recorded: "Dec 3" this year, "Dec 3, 2025" before, in the app's language. */
@Composable
private fun decisionDate(at: String): String {
    val locale = LocalConfiguration.current.locales[0]
    val day = runCatching { Instant.parse(at).atZone(ZoneId.systemDefault()).toLocalDate() }.getOrNull() ?: return ""
    val sameYear = day.year == java.time.LocalDate.now().year
    val pattern = android.text.format.DateFormat.getBestDateTimePattern(locale, if (sameYear) "MMMd" else "yMMMd")
    return DateTimeFormatter.ofPattern(pattern, locale).format(day)
}

@Composable
internal fun workingFolderRemoveLabel(folder: WorkingFolder): String =
    if (folder.isDevice && folder.deviceName != null) {
        stringResource(R.string.remove_folder_on, folder.name, folder.deviceName)
    } else {
        stringResource(R.string.remove_folder, folder.name)
    }

/** The red minus that takes a row out, as iOS's `minus.circle.fill`. */
@Composable
private fun RemoveButton(label: String, onClick: () -> Unit) {
    IconButton(onClick = onClick, modifier = Modifier.size(40.dp)) {
        Icon(RomeIcons.RemoveCircle, contentDescription = label, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(22.dp))
    }
}

/** A header over a section, as a grouped list has it; [part] is a part of a group, a size smaller. */
@Composable
private fun SectionHeader(text: String, part: Boolean = false) {
    Text(
        text,
        style = if (part) MaterialTheme.typography.labelLarge else MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier
            .padding(start = 16.dp, end = 16.dp, top = if (part) 8.dp else 24.dp, bottom = 8.dp)
            .semantics { heading() },
    )
}

/** One group of the page: its header, a rounded card of rows (none when [empty]), and a footer under it. */
@Composable
private fun FormSection(
    header: String? = null,
    part: Boolean = false,
    empty: Boolean = false,
    footer: @Composable () -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    header?.let { SectionHeader(it, part) }
    if (header == null) Spacer(Modifier.size(16.dp))
    if (!empty) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(16.dp))
                .background(MaterialTheme.colorScheme.surfaceContainerLowest),
            content = content,
        )
    }
    footer()
}

@Composable
private fun FormFooter(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
    )
}

@Composable
private fun FormRow(onClick: (() -> Unit)? = null, top: Boolean = false, content: @Composable () -> Unit) {
    Row(
        verticalAlignment = if (top) Alignment.Top else Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .let { if (onClick != null) it.clickable(onClick = onClick) else it }
            .padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
    ) { content() }
}

@Composable
private fun FormText(text: String, muted: Boolean = false, color: Color? = null) {
    Text(
        text,
        style = MaterialTheme.typography.bodyLarge,
        color = color ?: if (muted) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 15.dp),
    )
}

@Composable
private fun FormDivider() {
    HorizontalDivider(Modifier.padding(start = 16.dp), color = MaterialTheme.colorScheme.outlineVariant)
}

/** A text field drawn as a row of the card: no box or underline of its own. */
@Composable
private fun FormField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    singleLine: Boolean = false,
    minLines: Int = 1,
    enabled: Boolean = true,
) {
    val clear = Color.Transparent
    TextField(
        value = value,
        onValueChange = onValueChange,
        placeholder = { Text(placeholder) },
        singleLine = singleLine,
        minLines = minLines,
        enabled = enabled,
        textStyle = MaterialTheme.typography.bodyLarge,
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.Sentences,
            imeAction = if (singleLine) ImeAction.Done else ImeAction.Default,
        ),
        colors = TextFieldDefaults.colors(
            focusedContainerColor = clear,
            unfocusedContainerColor = clear,
            disabledContainerColor = clear,
            focusedIndicatorColor = clear,
            unfocusedIndicatorColor = clear,
            disabledIndicatorColor = clear,
            disabledTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
        ),
        modifier = Modifier.fillMaxWidth(),
    )
}
