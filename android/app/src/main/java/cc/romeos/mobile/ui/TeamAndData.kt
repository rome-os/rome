package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.VoiceInputInfo
import cc.romeos.mobile.settings.AiDataSharing
import cc.romeos.mobile.settings.TeamMember
import cc.romeos.mobile.settings.TeamStore
import kotlinx.coroutines.launch

// Settings › Team and Settings › AI and your data, as iOS's TeamScreen.swift and
// AIDataSharing.swift draw them.

/** Settings › Team: every member, each with Remove behind a confirmation, as on the web. Inviting stays on the web. */
@Composable
internal fun TeamPage(workspace: Workspace) {
    val store = remember(workspace) { TeamStore(workspace.api) }
    val state by store.state.collectAsStateWithLifecycle()
    var confirming by remember { mutableStateOf<TeamMember?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(store) { store.load() }
    val members = state.members
    SettingsPageScaffold(title = stringResource(R.string.settings_team), onBack = workspace::settingsBack, fills = true) {
        when {
            members == null && state.failed -> Middle {
                Text(stringResource(R.string.team_load_failed), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                TextButton(onClick = { scope.launch { store.load() } }) { Text(stringResource(R.string.try_again)) }
            }
            members == null -> Middle {
                CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(22.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            members.isEmpty() -> Middle {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier.size(52.dp).clip(RoundedCornerShape(16.dp)).background(MaterialTheme.colorScheme.secondaryContainer),
                ) {
                    Icon(RomeIcons.Team, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(26.dp))
                }
                Spacer(Modifier.height(14.dp))
                Text(stringResource(R.string.team_empty_title), style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.team_empty_text), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            else -> {
                state.removeFailed?.let {
                    Text(stringResource(R.string.team_remove_failed, it), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                }
                FormSection(header = stringResource(R.string.team_members), footer = { FormFooter(stringResource(R.string.team_footer)) }) {
                    members.forEachIndexed { at, member ->
                        if (at > 0) FormDivider(start = 60.dp)
                        MemberRow(member, removing = state.removing == member.email, busy = state.removing != null) { confirming = member }
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }
    confirming?.let { member ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text(stringResource(R.string.team_remove_question, member.email)) },
            text = { Text(stringResource(R.string.team_remove_message)) },
            confirmButton = {
                TextButton(onClick = {
                    confirming = null
                    scope.launch { store.remove(member) }
                }) { Text(stringResource(R.string.team_remove), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

/** A state that stands alone in the page's middle: loading, failed, or empty. */
@Composable
private fun ColumnScope.Middle(content: @Composable ColumnScope.() -> Unit) {
    Spacer(Modifier.weight(1f))
    Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth().padding(horizontal = 32.dp), content = content)
    Spacer(Modifier.weight(2f))
}

/** One member: their initial, their email, a line when they have not signed in yet, and a menu with Remove. */
@Composable
private fun MemberRow(member: TeamMember, removing: Boolean, busy: Boolean, onRemove: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(32.dp).clip(CircleShape).background(surfaceColors().primarySoft),
        ) {
            Text(member.email.take(1).uppercase(), fontSize = 14.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.tertiary)
        }
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
            // An email keeps its start and its domain.
            Text(member.email, style = MaterialTheme.typography.bodyLarge.copy(lineHeight = 20.sp), fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            // Only who has not signed in yet is marked, as the web's pill marks them.
            if (!member.signedIn) {
                Text(stringResource(R.string.team_not_signed_in), style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 16.sp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Box {
            if (removing) {
                Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } else {
                IconButton(onClick = { menu = true }, enabled = !busy) {
                    Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.team_actions_for, member.email), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            RomeMenu(menu, { menu = false }, listOf(MenuAction(stringResource(R.string.team_remove), RomeIcons.PersonRemove, destructive = true, onClick = onRemove)))
        }
    }
}

/**
 * Settings › AI and your data: the consent page's text ([AiDataSharingBody]), to read again, as
 * iOS's `AIDataSharingScreen`.
 */
@Composable
internal fun AiDataPage(workspace: Workspace) {
    SettingsPageScaffold(title = stringResource(R.string.settings_ai_data), onBack = workspace::settingsBack) {
        AiDataSharingBody(workspace)
        Spacer(Modifier.height(24.dp))
    }
}

/**
 * What the app sends to the AI companies behind Rome, and to whom, as iOS's page says it: the
 * intro, the card, then the terms. The consent page before Chat and Settings › AI and your data
 * both show it. The AI model is the one the Rome runs; speech goes through Rome Cloud to its
 * speech provider. The Android app sends no health, calendar or location data, so that row of
 * iOS's card is not here.
 */
@Composable
internal fun AiDataSharingBody(workspace: Workspace, voice: Boolean = workspace.voiceInput.collectAsStateWithLifecycle().value) {
    val ai by workspace.aiModel.state.collectAsStateWithLifecycle()
    var voiceInfo by remember { mutableStateOf<VoiceInputInfo?>(null) }
    val context = LocalContext.current
    LaunchedEffect(Unit) { workspace.aiModel.refresh() }
    LaunchedEffect(Unit) { voiceInfo = runCatching { workspace.api.voiceInput() }.getOrNull() }
    val sharing = AiDataSharing.of(ai.status, voiceInfo)
    val anthropic = stringResource(R.string.ai_data_anthropic)
    val openai = stringResource(R.string.ai_data_openai)
    val companies = sharing.models.map { if (it == AiAccount.Claude) anthropic else openai }
    val models = when (companies.size) {
        0 -> stringResource(R.string.ai_data_either, anthropic, openai)
        1 -> companies[0]
        else -> stringResource(R.string.ai_data_both, companies[0], companies[1])
    }
    Column {
        Text(
            stringResource(R.string.ai_data_intro),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
        FormSection(header = stringResource(R.string.ai_data_card)) {
            DataRow(RomeIcons.Messages, stringResource(R.string.ai_data_messages), stringResource(R.string.ai_data_messages_line, models))
            // Settings shows voice only where this Rome takes dictation (`voice`). The consent page
            // always does: the consent holds for every Rome of the account, dictation included.
            if (voice) {
                FormDivider(start = 58.dp)
                DataRow(
                    RomeIcons.Voice,
                    stringResource(R.string.ai_data_voice),
                    sharing.speech?.let { stringResource(R.string.ai_data_voice_line_named, it, models) } ?: stringResource(R.string.ai_data_voice_line, models),
                )
            }
            FormDivider(start = 58.dp)
            DataRow(RomeIcons.CalendarMonth, stringResource(R.string.ai_data_calendar), stringResource(R.string.ai_data_calendar_line, models))
        }
        Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
            Text(stringResource(R.string.ai_data_terms, anthropic, openai), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(
                stringResource(R.string.privacy_policy),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.tertiary,
                modifier = Modifier.padding(top = 4.dp).clickable(role = Role.Button) { openCloudPage(context, "privacy") },
            )
        }
    }
}

@Composable
private fun DataRow(icon: ImageVector, title: String, detail: String) {
    Row(
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)).background(settingsColors().fill),
        ) {
            Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(18.dp))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge.copy(lineHeight = 20.sp), color = MaterialTheme.colorScheme.onSurface)
            Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
