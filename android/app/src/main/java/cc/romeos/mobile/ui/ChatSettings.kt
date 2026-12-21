package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatSettingsChanges
import cc.romeos.mobile.chat.ChatSettingsSession
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ChatDecision
import cc.romeos.mobile.net.WorkingFolder
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * A Concierge chat's Settings, as iOS's `ChatSettingsSheet`: its name, its working folders,
 * and its instructions, the guardian's own notes and the decisions the Concierge recorded
 * (docs/domains/chats.md#chat-instructions). The main Chat keeps its name. Changes wait for
 * Save, which sends only what changed; when the folders or the notes changed elsewhere
 * meanwhile, they are read again and the guardian is told. The instructions are read-only when
 * the instance says the caller may not change them, which an older instance says to anyone but
 * the chat's own person. What it shows and the edits live in [session],
 * which the workspace keeps, so turning the phone keeps them.
 */
@Composable
fun ChatSettingsSheet(workspace: Workspace, session: ChatSettingsSession?) {
    // A drag down would drop edits, even ones Save cannot send yet: only the close button and Back drop them.
    val edited = session?.let { it.edited(it.state.collectAsStateWithLifecycle().value) } == true
    FullScreenSheet(shown = session, onDismiss = workspace::closeChatSettings, canDrag = !edited) { shown ->
        ChatSettingsPage(workspace, shown, onClose = workspace::closeChatSettings)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatSettingsPage(workspace: Workspace, session: ChatSettingsSession, onClose: () -> Unit) {
    val request = session.request
    val main = request.main
    val state by session.state.collectAsStateWithLifecycle()
    val settings = state.loaded
    val loadFailed = state.loadFailed
    val name = state.name
    val folders = state.folders
    val notes = state.notes
    val saving = state.saving
    // The caller changes the instructions, as the instance says.
    val canChange = settings?.canChangeInstructions != false
    val canSave = session.canSave(state)
    val notice = when (val n = state.notice) {
        null -> null
        ChatSettingsSession.Notice.ChangedMeanwhile -> stringResource(R.string.settings_changed_meanwhile)
        ChatSettingsSession.Notice.Failed -> stringResource(R.string.settings_save_failed)
        is ChatSettingsSession.Notice.Server -> n.message
    }
    // Only the open Settings save: closed, they may still show as the sheet lowers, and a key
    // on the focused Save (a hardware keyboard) still reaches it there.
    val save = { if (workspace.chatSettings.value === session) session.save() }

    Box(Modifier.fillMaxSize()) {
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
                            TextButton(onClick = save, enabled = canSave) { Text(stringResource(R.string.save)) }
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
                                FormText(stringResource(R.string.chat), muted = true)
                            } else if (session.keepsName(state)) {
                                // An app's main chat and a chat on a connection keep their names.
                                FormText(name, muted = true)
                            } else {
                                FormField(
                                    value = name,
                                    onValueChange = session::setName,
                                    placeholder = stringResource(R.string.settings_name),
                                    singleLine = true,
                                )
                            }
                        }
                        FoldersSection(folders, onRemove = session::removeFolder, onAdd = { session.setPicking(true) })
                        NotesSection(notes, onChange = session::setNotes, canChange = canChange)
                        DecisionsSection(
                            shown = ChatSettingsChanges.shown(settings.decisions.orEmpty(), state.removed),
                            canChange = canChange,
                            onRemove = { session.removeDecision(it.id) },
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
        if (state.picking) {
            WorkingFolderPicker(workspace.api, onDismiss = { session.setPicking(false) }, onPick = session::addFolder)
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
