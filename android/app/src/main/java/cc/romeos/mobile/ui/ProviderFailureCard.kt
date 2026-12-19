package cc.romeos.mobile.ui

import android.text.format.DateFormat
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.FailureAction
import cc.romeos.mobile.chat.FailureCopy
import cc.romeos.mobile.chat.PinnedHint
import cc.romeos.mobile.chat.ProviderFailurePart
import cc.romeos.mobile.chat.ProviderOutagePart
import cc.romeos.mobile.chat.TaskLinks
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.chat.Words
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.ROME_CREDITS
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.markdownTypography
import com.mikepenz.markdown.model.markdownAnnotator
import com.mikepenz.markdown.model.markdownExtendedSpans
import com.mikepenz.markdown.model.markdownInlineContent
import com.mikepenz.markdown.model.rememberMarkdownState
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.delay

// A turn whose provider could not run, as iOS's ProviderFailureCard.swift and PinnedHint.swift
// draw it (docs/domains/agents.md#provider-failure, #pinned-chat).

/** Words resolved for the screen: a provider by the name the guardian reads, a time in the phone's locale. */
@Composable
fun wordsText(words: Words): String {
    val locale = LocalConfiguration.current.locales[0]
    val credits = stringResource(R.string.ai_rome_credits)
    val args = words.args.map { arg ->
        when (arg) {
            is Words.Arg.Text -> arg.text
            is Words.Arg.Provider -> when (arg.wire) {
                ROME_CREDITS -> credits
                else -> AiAccount.of(arg.wire)?.brand ?: arg.wire
            }
            is Words.Arg.Time -> DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(arg.at.atZone(ZoneId.systemDefault()))
            is Words.Arg.Day -> DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, "MMMd"), locale).format(arg.at.atZone(ZoneId.systemDefault()))
        }
    }
    return stringResource(words.res, *args.toTypedArray())
}

/**
 * The card Rome writes into a chat whose turn could not run on its provider: what stopped, and
 * the ways forward the server offers. A press shows "Continuing…" with the buttons off until the
 * server settles the card, which then reads as one line. A wait or an account stands out with an
 * amber edge; a model change does not. Never red: red is for what cannot recover.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun ProviderFailureCard(part: ProviderFailurePart, messageId: String, store: ChatStore, workspace: Workspace) {
    val state by store.state.collectAsStateWithLifecycle()
    val pending = messageId in state.failurePending
    val failed = state.failureErrors[messageId]
    // Read again when a quota's reset passes, so Continue comes then: one wait, no timer.
    var now by remember { mutableStateOf(Instant.now()) }
    LaunchedEffect(part.until) {
        val until = FailureCopy.instant(part.until) ?: return@LaunchedEffect
        val wait = Duration.between(Instant.now(), until).toMillis()
        if (wait <= 0) return@LaunchedEffect
        delay(wait + 1_000)
        now = Instant.now()
    }
    var confirming by remember { mutableStateOf<FailureAction?>(null) }
    val kind = part.kind
    val accented = kind != ProviderFailurePart.Kind.Model
    val actions = FailureAction.of(part, now)
    val statusColor = if (accented) LocalStatusColors.current.warningText else MaterialTheme.colorScheme.onSurfaceVariant
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.outlinedCardColors(
            containerColor = surfaceColors().elevated,
            contentColor = MaterialTheme.colorScheme.onSurface,
        ),
    ) {
        // The amber edge is drawn behind the card's content: measuring the content's height first
        // (an intrinsic row) would cut off a second line of buttons.
        val edge = LocalStatusColors.current.warning
        Box(Modifier.drawBehind { if (accented) drawRect(edge, size = Size(3.dp.toPx(), size.height)) }) {
            // Details' own touch target makes the room under it.
            Column(Modifier.padding(start = 16.dp, top = 16.dp, end = 16.dp, bottom = if (part.detail.isNullOrEmpty()) 16.dp else 6.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        when (kind) {
                            ProviderFailurePart.Kind.Wait -> RomeIcons.PauseCircle
                            ProviderFailurePart.Kind.Account -> RomeIcons.Warning
                            ProviderFailurePart.Kind.Model -> RomeIcons.Info
                        },
                        contentDescription = null,
                        tint = statusColor,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        wordsText(FailureCopy.status(part, now)),
                        style = MaterialTheme.typography.labelLarge,
                        color = statusColor,
                        modifier = Modifier.padding(start = 6.dp),
                    )
                }
                Text(
                    wordsText(FailureCopy.reason(part, now)),
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(top = 6.dp),
                )
                val fade = MaterialTheme.motionScheme.defaultEffectsSpec<Float>()
                AnimatedContent(
                    targetState = pending,
                    transitionSpec = { fadeIn(fade) togetherWith fadeOut(fade) },
                    label = "failure-actions",
                ) { busy ->
                    if (busy) {
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 12.dp).heightIn(min = 32.dp)) {
                            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(
                                stringResource(R.string.failure_continuing),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(start = 8.dp),
                            )
                        }
                    } else if (actions.isNotEmpty()) {
                        // Each button's 48 dp touch target already sets a second line apart.
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.padding(top = 4.dp),
                        ) {
                            actions.forEachIndexed { index, action ->
                                val press = {
                                    when {
                                        action == FailureAction.LogIn -> workspace.openAiLogin(part.provider)
                                        action.confirms -> confirming = action
                                        else -> store.pressFailure(action, messageId)
                                    }
                                }
                                val label: @Composable () -> Unit = {
                                    Text(wordsText(action.title(part)), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                if (index == 0) {
                                    Button(onClick = press, shapes = ButtonDefaults.shapes(), contentPadding = ButtonDefaults.ExtraSmallContentPadding, modifier = Modifier.heightIn(min = ButtonDefaults.ExtraSmallContainerHeight)) { label() }
                                } else {
                                    FilledTonalButton(onClick = press, shapes = ButtonDefaults.shapes(), contentPadding = ButtonDefaults.ExtraSmallContentPadding, modifier = Modifier.heightIn(min = ButtonDefaults.ExtraSmallContainerHeight)) { label() }
                                }
                            }
                        }
                    }
                }
                if (failed != null && !pending) {
                    Text(
                        stringResource(if (failed.switchBody == null) R.string.failure_could_not_continue else R.string.failure_could_not_switch),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                }
                part.detail?.takeIf { it.isNotEmpty() }?.let { FailureDetails(it) }
            }
        }
    }
    confirming?.let { action ->
        SwitchConfirm(action, onDismiss = { confirming = null }) { chosen ->
            confirming = null
            store.pressFailure(chosen, messageId)
        }
    }
}

/** The provider's own error, behind Details. */
@Composable
private fun FailureDetails(detail: String) {
    var open by rememberSaveable { mutableStateOf(false) }
    val turn by animateFloatAsState(if (open) 90f else 0f, MaterialTheme.motionScheme.defaultEffectsSpec(), label = "details-chevron")
    val word = stringResource(if (open) R.string.expanded else R.string.collapsed)
    Column(Modifier.padding(top = 4.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .heightIn(min = 40.dp)
                .clickable(role = Role.Button) { open = !open }
                .semantics { stateDescription = word },
        ) {
            Icon(RomeIcons.ChevronRight, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp).rotate(turn))
            Text(stringResource(R.string.failure_details), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 4.dp))
        }
        AnimatedVisibility(open, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
            SelectionContainer {
                Text(
                    detail,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 10.dp)
                        .background(surfaceColors().fill, RoundedCornerShape(10.dp))
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                )
            }
        }
    }
}

/**
 * The question before a move to another provider. A move to an account asks whether it becomes
 * the default too; Rome credits always do.
 */
@Composable
private fun SwitchConfirm(action: FailureAction, onDismiss: () -> Unit, onConfirm: (FailureAction) -> Unit) {
    val credits = action == FailureAction.UseCredits
    val provider = (action as? FailureAction.SwitchTo)?.provider ?: ROME_CREDITS
    val name = wordsText(Words(R.string.failure_switch_question, Words.Arg.Provider(provider)))
    val body = if (credits) {
        stringResource(R.string.failure_credits_body)
    } else {
        val to = wordsText(Words(R.string.failure_others_move, Words.Arg.Provider(provider)))
        wordsText(Words(R.string.failure_switch_body, Words.Arg.Provider(provider))) + "\n\n" + to + " " + stringResource(R.string.ai_owner_picks_keep)
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(name) },
        text = { Text(body) },
        confirmButton = {
            Column(horizontalAlignment = Alignment.End) {
                if (credits) {
                    TextButton(onClick = { onConfirm(action) }) { Text(stringResource(R.string.failure_switch)) }
                } else {
                    TextButton(onClick = { onConfirm(action) }) { Text(stringResource(R.string.failure_switch_this_chat)) }
                    TextButton(onClick = { onConfirm(FailureAction.SwitchAndMakeDefault(provider)) }) { Text(stringResource(R.string.failure_switch_all)) }
                }
                TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
            }
        },
    )
}

/**
 * The main Chat's notice of the unattended chats one provider failure stopped: what stopped, how
 * many wait, and a link to each, drawn as a reply's task links. It informs only; each task's own
 * card acts.
 */
@Composable
fun ProviderOutageNotice(part: ProviderOutagePart) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.fillMaxWidth()) {
        NoticeLine(FailureCopy.outage(part))
        Text(
            pluralStringResource(R.plurals.failure_tasks_waiting, part.chatIds.size, part.chatIds.size),
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp),
        )
        if (part.chatIds.isNotEmpty()) {
            val task = stringResource(R.string.task)
            val content = remember(part.chatIds, task) { part.chatIds.joinToString("  ") { "[$task](${TaskLinks.href(it)})" } }
            val links = rememberTaskLinkMarkdown(content)
            val small = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Box(Modifier.padding(horizontal = 24.dp)) {
                Markdown(
                    markdownState = rememberMarkdownState(content, immediate = true),
                    colors = chatMarkdownColors(),
                    // The links at the notice's 13 sp, as iOS sets them, not a reply's size.
                    typography = markdownTypography(text = small, paragraph = small),
                    padding = chatMarkdownPadding(),
                    dimens = chatMarkdownDimens(),
                    components = remember { chatMarkdownComponents() },
                    success = ChatMarkdownBlocks,
                    annotator = links?.annotator ?: markdownAnnotator(),
                    inlineContent = links?.inlineContent ?: markdownInlineContent(),
                    extendedSpans = links?.extendedSpans ?: markdownExtendedSpans(),
                )
            }
        }
    }
}

/**
 * The chat's last row while it does not follow the default: "On ChatGPT · Back to default", or
 * "You picked Haiku 5.5 · Back to default". Back to default asks first, naming where the chat
 * goes; the default it names is read as the question opens.
 */
@Composable
fun PinnedHintLine(hint: PinnedHint, store: ChatStore, workspace: Workspace) {
    val state by store.state.collectAsStateWithLifecycle()
    var asking by remember { mutableStateOf(false) }
    val faint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f)
    Row(
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp),
    ) {
        Text(
            wordsText(hint.text) + " ·",
            style = MaterialTheme.typography.labelMedium,
            color = faint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        Text(
            stringResource(R.string.pinned_back_to_default),
            style = MaterialTheme.typography.labelMedium,
            color = faint,
            textDecoration = TextDecoration.Underline,
            maxLines = 1,
            modifier = Modifier
                // A 48 dp target that takes no more room than the words.
                .clickable(enabled = !state.followingDefault, role = Role.Button) { asking = true }
                .padding(horizontal = 4.dp, vertical = 14.dp),
        )
    }
    if (asking) {
        val ai by workspace.aiModel.state.collectAsStateWithLifecycle()
        LaunchedEffect(Unit) { workspace.aiModel.refresh() }
        AlertDialog(
            onDismissRequest = { asking = false },
            title = { Text(stringResource(R.string.pinned_back_question)) },
            text = { Text(wordsText(PinnedHint.confirm(state.chat, ai.defaultProvider))) },
            confirmButton = {
                TextButton(onClick = {
                    asking = false
                    store.followDefault()
                }) { Text(stringResource(R.string.pinned_back_to_default)) }
            },
            dismissButton = { TextButton(onClick = { asking = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}
