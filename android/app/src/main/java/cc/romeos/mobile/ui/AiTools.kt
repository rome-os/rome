package cc.romeos.mobile.ui

import android.content.ClipData
import android.icu.text.MeasureFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.ROME_CREDITS
import cc.romeos.mobile.settings.AiAccountLine
import cc.romeos.mobile.settings.AiDefaultDialog
import cc.romeos.mobile.settings.AiSummary
import cc.romeos.mobile.settings.AiTimeLeft
import cc.romeos.mobile.settings.AiTone
import cc.romeos.mobile.settings.AiUsageBar
import cc.romeos.mobile.settings.AiUsed
import cc.romeos.mobile.settings.ChatGptLogin
import cc.romeos.mobile.settings.ClaudeLogin
import cc.romeos.mobile.settings.SettingsPage
import java.text.NumberFormat
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// Settings' AI Tools, as iOS's AIModel.swift and AILogin.swift draw them: the row on Settings,
// the page of accounts with the default, and ChatGPT's device-code login.

/** Settings' AI Tools row: the default model and its state. With nothing set up it offers Connect too. */
@Composable
internal fun AiToolsRow(workspace: Workspace, onClick: () -> Unit) {
    val state by workspace.aiModel.state.collectAsStateWithLifecycle()
    val summary = state.summary
    val text = summaryText(summary)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {}
            .padding(start = 16.dp, end = 14.dp, top = 6.dp, bottom = 6.dp),
    ) {
        Icon(RomeIcons.Brain, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(22.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(R.string.ai_tools), style = RowTitle, color = MaterialTheme.colorScheme.onSurface)
            // One line: a long state loses its tail, never wraps.
            if (summary != AiSummary.Loading) Text(text, style = RowLine, color = toneColor(summary.tone), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (summary == AiSummary.NotSetUp) {
            // The same page as the row: the guardian connects there.
            Pill(stringResource(R.string.ai_connect), primary = true, onClick = onClick)
        } else {
            Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
        }
    }
}

/**
 * Settings › AI Tools: one list of what chats can run on, each account with its login and the
 * default tagged, and Set as default on the others. Rome credits show while they are the
 * default, or while no account is logged in and they could run chats.
 */
@Composable
internal fun AiToolsPage(workspace: Workspace) {
    val store = workspace.aiModel
    val state by store.state.collectAsStateWithLifecycle()
    var dialog by remember { mutableStateOf<AiDefaultDialog?>(null) }
    LaunchedEffect(Unit) { store.refresh() }
    val summary = state.summary
    // The time left and the time mark move while the page is open.
    val now by produceState(Instant.now(), state) {
        while (true) {
            value = Instant.now()
            delay(60_000)
        }
    }
    SettingsPageScaffold(title = stringResource(R.string.ai_tools), onBack = workspace::settingsBack) {
        Spacer(Modifier.height(8.dp))
        // No default: why the guardian is here.
        if (summary == AiSummary.NotSetUp) FormFooter(stringResource(R.string.ai_log_in_so_chat_replies))
        FormSection {
            if (state.showsCredits) {
                val onCredits = state.defaultProvider == ROME_CREDITS
                val left = state.credits?.availableDollars
                AccountRow(
                    mark = RomeIcons.Paid,
                    name = stringResource(R.string.ai_rome_credits),
                    line = left?.let { stringResource(R.string.ai_dollars_left, dollars(it)) } ?: stringResource(R.string.ai_in_use),
                    tone = AiTone.Plain,
                    action = AiAccountLine.Action.None,
                    isDefault = onCredits,
                    busy = state.settingDefault == ROME_CREDITS,
                    defaultLabel = if (onCredits) null else stringResource(R.string.ai_use_rome_credits),
                    onSetDefault = { dialog = state.setDefaultDialog(ROME_CREDITS) },
                )
                FormDivider(start = AccountTextStart)
            }
            AiAccount.entries.forEachIndexed { at, account ->
                if (at > 0) FormDivider(start = AccountTextStart)
                val line = state.line(account)
                AccountRow(
                    mark = ImageVector.vectorResource(if (account == AiAccount.ChatGpt) R.drawable.chatgpt_mark else R.drawable.claude_mark),
                    name = account.brand,
                    line = lineText(line),
                    usage = state.usageBars(account, now),
                    tone = line.tone,
                    action = line.action,
                    isDefault = summary.named == account.wire,
                    busy = state.loggingOut == account || state.settingDefault == account.wire,
                    defaultLabel = if (state.offersDefault(account)) stringResource(R.string.ai_set_as_default) else null,
                    onLogIn = { workspace.openSettingsPage(if (account == AiAccount.ChatGpt) SettingsPage.ChatGptLogin else SettingsPage.ClaudeLogin) },
                    onLogOut = { dialog = state.logOutDialog(account) },
                    onSetDefault = { dialog = state.setDefaultDialog(account.wire) },
                )
            }
        }
        if (summary.named != null) FormFooter(stringResource(R.string.ai_default_footer))
        if (state.setDefaultFailed) ErrorLine(stringResource(R.string.ai_set_default_failed))
        state.logoutFailed?.let { ErrorLine(stringResource(R.string.ai_log_out_failed, it.brand)) }
        Spacer(Modifier.height(24.dp))
    }
    dialog?.let { asked ->
        DefaultDialog(asked, onDismiss = { dialog = null }) { choice ->
            dialog = null
            when (val subject = asked.subject) {
                is AiDefaultDialog.Subject.SetDefault -> store.setDefault(subject.provider, choice.moveExisting)
                is AiDefaultDialog.Subject.LogOut -> store.logOut(subject.account, choice.moveExisting)
            }
        }
    }
}

/** Where an account row's name starts, after its mark: the hairlines between rows start there. */
private val AccountTextStart = 58.dp

/** One row of the AI Tools page: an account with its state and Log in or Log out, or Rome credits. */
@Composable
private fun AccountRow(
    mark: ImageVector,
    name: String,
    line: String,
    tone: AiTone,
    action: AiAccountLine.Action,
    isDefault: Boolean,
    busy: Boolean,
    /** "Set as default" or "Use Rome credits", when the row can become the default. */
    defaultLabel: String?,
    onSetDefault: () -> Unit,
    onLogIn: (() -> Unit)? = null,
    onLogOut: () -> Unit = {},
    usage: List<AiUsageBar> = emptyList(),
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)).background(settingsColors().fill),
        ) {
            Icon(mark, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(18.dp))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(name, style = RowTitle, color = MaterialTheme.colorScheme.onSurface)
                // Tinted as the web's badge: the default is the state to notice.
                if (isDefault) {
                    Text(
                        stringResource(R.string.ai_default),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.tertiary,
                        modifier = Modifier.clip(RoundedCornerShape(50)).background(surfaceColors().primarySoft).padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
            Text(line, style = RowLine, color = toneColor(tone))
            // Beside Log out the row has no room for a second button: quiet, as on the web.
            if (defaultLabel != null && action != AiAccountLine.Action.None) {
                Text(
                    defaultLabel,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .heightIn(min = 32.dp)
                        .clickable(enabled = !busy, role = Role.Button, onClick = onSetDefault)
                        .padding(vertical = 6.dp),
                )
            }
        }
        if (defaultLabel != null && action == AiAccountLine.Action.None) Pill(defaultLabel, primary = true, busy = busy, onClick = onSetDefault)
        val logIn = onLogIn
        when (action) {
            AiAccountLine.Action.LogIn -> if (logIn != null) Pill(stringResource(R.string.ai_log_in), primary = true, onClick = logIn)
            AiAccountLine.Action.LogOut -> Pill(stringResource(R.string.ai_log_out), primary = false, busy = busy, onClick = onLogOut)
            AiAccountLine.Action.LogInOrOut -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // Log out the same way as a signed-in account; Log in leads.
                Pill(stringResource(R.string.ai_log_out), primary = false, busy = busy, onClick = onLogOut)
                if (logIn != null) Pill(stringResource(R.string.ai_log_in), primary = true, onClick = logIn)
            }
            AiAccountLine.Action.None -> Unit
        }
    }
    if (usage.isNotEmpty()) {
        Column(
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.fillMaxWidth().padding(start = AccountTextStart, end = 14.dp, bottom = 14.dp),
        ) {
            usage.forEach { UsageBar(it) }
        }
    }
}

/**
 * A usage window: its name, when it resets and its share used, over a bar with a mark at the
 * share of its time that has passed. The bar's color compares the two, so the mark explains it.
 */
@Composable
private fun UsageBar(bar: AiUsageBar) {
    val status = LocalStatusColors.current
    val scheme = MaterialTheme.colorScheme
    val color = when (bar.tone) {
        AiUsageBar.Tone.Success -> status.success
        AiUsageBar.Tone.Warning -> status.warning
        AiUsageBar.Tone.Destructive -> scheme.error
        AiUsageBar.Tone.Muted -> scheme.outline
    }
    val percentColor = when (bar.tone) {
        AiUsageBar.Tone.Warning -> status.warningText
        AiUsageBar.Tone.Destructive -> scheme.error
        AiUsageBar.Tone.Success, AiUsageBar.Tone.Muted -> scheme.onSurface
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.semantics(mergeDescendants = true) {}) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            // On one line where they fit, wrapped at a large text size.
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.weight(1f)) {
                Text(
                    stringResource(if (bar.window == AiUsageBar.Window.FiveHour) R.string.ai_window_5h else R.string.ai_window_7d),
                    style = RowLine,
                    color = scheme.onSurface,
                    modifier = Modifier.alignByBaseline(),
                )
                bar.resetsIn?.let {
                    Text(
                        stringResource(R.string.ai_resets_in, timeLeft(it)),
                        style = RowLine,
                        fontSize = 12.sp,
                        color = scheme.onSurfaceVariant,
                        modifier = Modifier.alignByBaseline(),
                    )
                }
            }
            val locale = LocalConfiguration.current.locales[0]
            Text(NumberFormat.getPercentInstance(locale).format(bar.usedPercent / 100), style = RowLine, color = percentColor)
        }
        BoxWithConstraints(contentAlignment = Alignment.CenterStart, modifier = Modifier.fillMaxWidth().height(10.dp)) {
            Box(Modifier.fillMaxWidth().height(6.dp).clip(CircleShape).background(settingsColors().fill)) {
                Box(Modifier.fillMaxWidth((bar.usedPercent / 100).toFloat()).height(6.dp).clip(CircleShape).background(color))
            }
            bar.elapsedPercent?.let {
                // Kept off the rounded ends, as on the web.
                Box(
                    Modifier
                        .offset(x = maxWidth * (it.coerceIn(2.0, 98.0) / 100).toFloat())
                        .width(1.5.dp)
                        .height(10.dp)
                        .background(scheme.onSurfaceVariant),
                )
            }
        }
    }
}

/** "4d 6h", "2h 10m" or "5m", in the app's language. */
@Composable
private fun timeLeft(left: Duration): String {
    val time = AiTimeLeft.of(left)
    val measures = listOf(time.days to MeasureUnit.DAY, time.hours to MeasureUnit.HOUR, time.minutes to MeasureUnit.MINUTE)
        .filter { it.first > 0 }
        .map { Measure(it.first, it.second) }
    return MeasureFormat.getInstance(LocalConfiguration.current.locales[0], MeasureFormat.FormatWidth.NARROW).formatMeasures(*measures.toTypedArray())
}

/** A row's action, as iOS's capsules: filled for the step the page asks for, quiet otherwise. */
@Composable
private fun Pill(text: String, primary: Boolean, busy: Boolean = false, onClick: () -> Unit) {
    val colors = if (primary) {
        ButtonDefaults.buttonColors()
    } else {
        ButtonDefaults.buttonColors(containerColor = settingsColors().fill, contentColor = MaterialTheme.colorScheme.onSurface)
    }
    Button(
        onClick = onClick,
        enabled = !busy,
        colors = colors,
        contentPadding = PaddingValues(horizontal = 14.dp),
        modifier = Modifier.height(34.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
        } else {
            Text(text, fontSize = 14.sp, fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Medium)
        }
    }
}

/** The question before the default changes: its choices stacked, the first leading, then Cancel. */
@Composable
private fun DefaultDialog(dialog: AiDefaultDialog, onDismiss: () -> Unit, onChoice: (AiDefaultDialog.Choice) -> Unit) {
    val title = when (val subject = dialog.subject) {
        is AiDefaultDialog.Subject.SetDefault -> stringResource(R.string.ai_make_default_question, providerName(subject.provider))
        is AiDefaultDialog.Subject.LogOut -> stringResource(R.string.ai_log_out_question, subject.account.brand)
    }
    val message = buildString {
        append(dialogMessage(dialog))
        if (dialog.ownerPicksKeep) append("\n\n").append(stringResource(R.string.ai_owner_picks_keep))
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = {
            Column(horizontalAlignment = Alignment.End) {
                dialog.choices.forEach { choice ->
                    TextButton(onClick = { onChoice(choice) }) {
                        Text(
                            choiceLabel(dialog.subject, choice),
                            color = if (choice == AiDefaultDialog.Choice.OnlyDestructive) MaterialTheme.colorScheme.error else Color.Unspecified,
                        )
                    }
                }
                TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
            }
        },
    )
}

/**
 * Log in to ChatGPT, over AI Tools: the device code, large, to copy and enter on OpenAI's page,
 * while Rome watches for the account to come in. Once in, it says so and goes back.
 */
@Composable
internal fun ChatGptLoginPage(workspace: Workspace) {
    val login by workspace.chatGptLogin.collectAsStateWithLifecycle()
    val phase = login?.phase?.collectAsStateWithLifecycle()?.value ?: ChatGptLogin.Phase.Starting
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by rememberSaveable { mutableStateOf(false) }
    SettingsPageScaffold(title = stringResource(R.string.chatgpt_log_in_title), onBack = workspace::settingsBack, fills = true) {
        when (phase) {
            ChatGptLogin.Phase.Connected -> Done(stringResource(R.string.chatgpt_logged_in))
            is ChatGptLogin.Phase.Failed -> {
                Spacer(Modifier.height(8.dp))
                Problem(phase.reason?.let { stringResource(R.string.ai_login_failed_because, it) } ?: stringResource(R.string.ai_login_failed))
                Spacer(Modifier.weight(1f))
                WideButton(stringResource(R.string.chatgpt_new_code), primary = true) {
                    copied = false
                    login?.start()
                }
            }
            ChatGptLogin.Phase.Starting, is ChatGptLogin.Phase.Code -> {
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.chatgpt_enter_code), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(16.dp))
                CodeBox((phase as? ChatGptLogin.Phase.Code)?.code)
                Spacer(Modifier.height(16.dp))
                Text(stringResource(R.string.chatgpt_device_code_note), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.weight(1f))
                if (phase is ChatGptLogin.Phase.Code) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                        modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
                    ) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(14.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(stringResource(R.string.ai_waiting_for_you), fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    WideButton(stringResource(if (copied) R.string.ai_copied else R.string.ai_copy_code), primary = false) {
                        scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("code", phase.code))) }
                        copied = true
                    }
                    Spacer(Modifier.height(8.dp))
                    WideButton(stringResource(R.string.chatgpt_open_login_page), primary = true, enabled = phase.url != null) {
                        phase.url?.let { openInTab(context, it) }
                    }
                }
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}

/**
 * Log in to Claude, over AI Tools, in two steps as iOS: open the sign-in page and approve, then
 * paste the code it shows. The login runs on the Rome's terminal socket, which the workspace
 * holds, so a trip to the browser keeps it. Once in, it says so and goes back.
 */
@Composable
internal fun ClaudeLoginPage(workspace: Workspace) {
    val login by workspace.claudeLogin.collectAsStateWithLifecycle()
    val state = login?.state?.collectAsStateWithLifecycle()?.value ?: ClaudeLogin.State()
    val phase = state.phase
    val context = LocalContext.current
    var code by rememberSaveable { mutableStateOf("") }
    SettingsPageScaffold(title = stringResource(R.string.claude_log_in_title), onBack = workspace::settingsBack, fills = true) {
        when (phase) {
            ClaudeLogin.Phase.Connected -> Done(stringResource(R.string.claude_logged_in))
            is ClaudeLogin.Phase.Failed -> {
                Spacer(Modifier.height(8.dp))
                Problem(
                    when (val failure = phase.failure) {
                        ClaudeLogin.Failure.TimedOut -> stringResource(R.string.claude_timed_out)
                        ClaudeLogin.Failure.Closed -> stringResource(R.string.claude_closed)
                        is ClaudeLogin.Failure.Server -> failure.message.ifEmpty { stringResource(R.string.claude_closed) }
                    },
                )
                Spacer(Modifier.weight(1f))
                WideButton(stringResource(R.string.try_again), primary = true) {
                    code = ""
                    login?.start()
                }
                Spacer(Modifier.height(16.dp))
            }
            else -> {
                val url = state.url
                Spacer(Modifier.height(8.dp))
                Step(1, stringResource(R.string.claude_step_open))
                Spacer(Modifier.height(12.dp))
                OutlinedButton(
                    onClick = { url?.let { openInTab(context, it) } },
                    enabled = url != null,
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                ) {
                    if (url == null) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(14.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    } else {
                        Icon(RomeIcons.OpenOutside, contentDescription = null, modifier = Modifier.size(16.dp))
                    }
                    Spacer(Modifier.size(8.dp))
                    Text(stringResource(if (url == null) R.string.claude_preparing else R.string.claude_open_sign_in))
                }
                Spacer(Modifier.height(20.dp))
                Step(2, stringResource(R.string.claude_step_paste))
                Spacer(Modifier.height(12.dp))
                Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(surfaceColors().elevated)) {
                    TextField(
                        value = code,
                        onValueChange = { code = it },
                        placeholder = { Text(stringResource(R.string.claude_code)) },
                        enabled = phase != ClaudeLogin.Phase.Preparing,
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Go),
                        keyboardActions = KeyboardActions(onGo = { login?.submit(code) }),
                        colors = TextFieldDefaults.colors(
                            focusedContainerColor = Color.Transparent,
                            unfocusedContainerColor = Color.Transparent,
                            disabledContainerColor = Color.Transparent,
                            focusedIndicatorColor = Color.Transparent,
                            unfocusedIndicatorColor = Color.Transparent,
                            disabledIndicatorColor = Color.Transparent,
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (state.codeRejected) ErrorLine(stringResource(R.string.claude_code_rejected))
                Spacer(Modifier.weight(1f))
                val submitting = phase is ClaudeLogin.Phase.Submitting
                Button(
                    onClick = { login?.submit(code) },
                    enabled = !submitting && code.isNotBlank() && phase != ClaudeLogin.Phase.Preparing,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                ) {
                    if (submitting) {
                        CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(18.dp), color = MaterialTheme.colorScheme.onPrimary)
                    } else {
                        Text(stringResource(R.string.connection_connect))
                    }
                }
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}

/** One numbered step of a login, its number in a small disc. */
@Composable
private fun Step(number: Int, text: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(22.dp).clip(CircleShape).background(surfaceColors().fill),
        ) {
            Text("$number", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Text(text, style = MaterialTheme.typography.bodyLarge.copy(fontSize = 15.sp, lineHeight = 20.sp), color = MaterialTheme.colorScheme.onSurface)
    }
}

/** The device code, large and selectable, or a spinner while Rome asks for one. */
@Composable
private fun CodeBox(code: String?) {
    val label = stringResource(R.string.chatgpt_device_code)
    val getting = stringResource(R.string.chatgpt_getting_code)
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 88.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(surfaceColors().elevated)
            .semantics { contentDescription = code?.let { "$label $it" } ?: getting },
    ) {
        if (code != null) {
            SelectionContainer {
                Text(code, fontSize = 34.sp, fontWeight = FontWeight.SemiBold, fontFamily = FontFamily.Monospace, letterSpacing = 2.sp, color = MaterialTheme.colorScheme.onSurface)
            }
        } else {
            CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(22.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun ColumnScope.Done(title: String) {
    Column(
        Modifier.fillMaxWidth().weight(1f).semantics(mergeDescendants = true) {},
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(RomeIcons.CheckCircle, contentDescription = null, tint = LocalStatusColors.current.success, modifier = Modifier.size(40.dp))
        Spacer(Modifier.height(10.dp))
        Text(title, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
    }
}

/** A login's failure, as iOS's red strip. */
@Composable
private fun Problem(text: String) {
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(surfaceColors().dangerSoft)
            .padding(horizontal = 12.dp, vertical = 9.dp),
    ) {
        Icon(RomeIcons.Error, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(18.dp))
        Text(text, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error)
    }
}

@Composable
private fun WideButton(text: String, primary: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    val modifier = Modifier.fillMaxWidth().height(52.dp)
    if (primary) {
        Button(onClick = onClick, enabled = enabled, modifier = modifier) { Text(text) }
    } else {
        OutlinedButton(onClick = onClick, enabled = enabled, modifier = modifier) { Text(text) }
    }
}

@Composable
private fun ErrorLine(text: String) {
    Text(text, fontSize = 13.sp, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
}

// Words

@Composable
private fun toneColor(tone: AiTone): Color = when (tone) {
    AiTone.Plain -> MaterialTheme.colorScheme.onSurfaceVariant
    AiTone.Warning -> LocalStatusColors.current.warningText
    AiTone.Danger -> MaterialTheme.colorScheme.error
}

/** A default provider by the name the guardian reads, as the web names it. */
@Composable
private fun providerName(wire: String): String = when (wire) {
    ROME_CREDITS -> stringResource(R.string.ai_rome_credits)
    else -> AiAccount.of(wire)?.brand ?: wire
}

@Composable
private fun summaryText(summary: AiSummary): String = when (summary) {
    AiSummary.Loading -> ""
    is AiSummary.Ready -> summary.used?.let { "${providerName(summary.provider)} · ${usedText(it)}" } ?: providerName(summary.provider)
    is AiSummary.Paused -> "${providerName(summary.provider)} · ${quotaText(summary.until)}"
    is AiSummary.NeedsLogin -> "${providerName(summary.provider)} · ${stringResource(if (summary.expired) R.string.ai_log_in_again else R.string.ai_not_logged_in)}"
    AiSummary.NotSetUp -> stringResource(R.string.ai_not_set_up)
    is AiSummary.Credits -> summary.dollars?.let { "${providerName(ROME_CREDITS)} · ${stringResource(R.string.ai_dollars_left, dollars(it))}" } ?: providerName(ROME_CREDITS)
}

@Composable
private fun lineText(line: AiAccountLine): String {
    val loggedIn = stringResource(R.string.ai_logged_in)
    return when (line.state) {
        AiAccountLine.State.Loading -> stringResource(R.string.ai_loading)
        AiAccountLine.State.ApiKey -> stringResource(R.string.ai_api_key)
        AiAccountLine.State.ApiKeyNeedsUpdate -> stringResource(R.string.ai_api_key_needs_update)
        AiAccountLine.State.Expired -> stringResource(R.string.ai_login_expired)
        AiAccountLine.State.NotLoggedIn -> stringResource(R.string.ai_not_logged_in)
        AiAccountLine.State.QuotaUsedUp -> "$loggedIn · ${quotaText(line.quotaUntil)}"
        AiAccountLine.State.LoggedIn -> loggedIn
    }
}

@Composable
private fun usedText(used: AiUsed): String =
    stringResource(if (used.fiveHour) R.string.ai_used_5h else R.string.ai_used_7d, used.percent)

/** "Quota used up until 14:20", with the date when it is not today. */
@Composable
private fun quotaText(until: String?): String {
    val date = until?.let { runCatching { Instant.parse(it) }.getOrNull() }?.takeIf { it.isAfter(Instant.now()) }
        ?: return stringResource(R.string.ai_quota_used_up)
    val locale = LocalConfiguration.current.locales[0]
    val zone = ZoneId.systemDefault()
    val time = date.atZone(zone)
    val text = if (time.toLocalDate() == Instant.now().atZone(zone).toLocalDate()) {
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(time)
    } else {
        DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, "MMMdjmm"), locale).format(time)
    }
    return stringResource(R.string.ai_quota_used_up_until, text)
}

/** "$2.00", as iOS writes Rome credits. */
private fun dollars(amount: Double): String = NumberFormat.getCurrencyInstance(Locale.US).format(amount)

@Composable
private fun dialogMessage(dialog: AiDefaultDialog): String {
    val subject = dialog.subject
    return when (dialog.message) {
        AiDefaultDialog.Message.NewChatsUse -> stringResource(R.string.ai_new_chats_use, providerName((subject as AiDefaultDialog.Subject.SetDefault).provider))
        AiDefaultDialog.Message.LogsOutHereOnly -> stringResource(R.string.ai_logs_out_here_only)
        AiDefaultDialog.Message.ChatsAskToLogIn -> stringResource(R.string.ai_chats_ask_log_in, (subject as AiDefaultDialog.Subject.LogOut).account.brand)
        AiDefaultDialog.Message.OtherBecomesDefault -> {
            val other = (subject as AiDefaultDialog.Subject.LogOut).account.other.brand
            val becomes = stringResource(R.string.ai_becomes_default, other)
            if (dialog.otherExpired) "$becomes ${stringResource(R.string.ai_other_expired, other)}" else becomes
        }
        AiDefaultDialog.Message.CreditsBecomeDefault -> stringResource(R.string.ai_credits_become_default)
        AiDefaultDialog.Message.ChatsPause -> stringResource(R.string.ai_chats_pause)
    }
}

@Composable
private fun choiceLabel(subject: AiDefaultDialog.Subject, choice: AiDefaultDialog.Choice): String {
    val setting = subject is AiDefaultDialog.Subject.SetDefault
    return stringResource(
        when (choice) {
            AiDefaultDialog.Choice.MoveAll -> if (setting) R.string.ai_switch_all_chats else R.string.ai_log_out_switch_all
            AiDefaultDialog.Choice.KeepChats -> if (setting) R.string.ai_only_new_chats else R.string.ai_log_out_keep_chats
            AiDefaultDialog.Choice.Only, AiDefaultDialog.Choice.OnlyDestructive -> if (setting) R.string.ai_make_default else R.string.ai_log_out
        },
    )
}
