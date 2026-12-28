package cc.romeos.mobile.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ButtonGroupDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.ToggleButton
import androidx.compose.material3.ToggleButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.voice.ConversationVoice
import cc.romeos.mobile.voice.MicrophoneChoice
import cc.romeos.mobile.voice.MicrophoneOption
import cc.romeos.mobile.voice.VoiceSpeaking

/**
 * Settings, Voice, as iOS's `VoiceScreen`: the microphone the phone records from; then, where the
 * Rome offers a voice conversation, the voice it speaks with, each with a sample to hear, and its speed.
 */
@Composable
internal fun VoiceSettingsPage(workspace: Workspace) {
    val listens by workspace.voiceInput.collectAsStateWithLifecycle()
    val speaks by workspace.voiceConversation.collectAsStateWithLifecycle()
    val problem by workspace.voiceProblem.collectAsStateWithLifecycle()
    val voice = workspace.conversationVoice
    LaunchedEffect(voice, speaks) { if (speaks) voice?.load() }
    SettingsPageScaffold(title = stringResource(R.string.settings_voice), onBack = workspace::settingsBack) {
        if (listens) FormSection(header = stringResource(R.string.voice_input_group)) {
            problem?.let {
                VoiceInputProblem(it)
                FormDivider(start = RowTextStart)
            }
            MicrophoneRow()
        }
        if (speaks && voice != null) {
            val state by voice.state.collectAsStateWithLifecycle()
            FormSection(
                header = stringResource(R.string.conversation_voice),
                footer = {
                    FormFooter(stringResource(R.string.conversation_voice_hint))
                    VoiceFailure(state)
                },
            ) {
                Column(Modifier.selectableGroup()) {
                    for ((index, name) in VoiceSpeaking.VOICES.withIndex()) {
                        if (index > 0) FormDivider(start = VoiceTextStart)
                        VoiceRow(name, state, voice)
                    }
                }
            }
            SectionHeader(stringResource(R.string.conversation_speed))
            SpeedPicker(state) { voice.pick(speed = it) }
        }
        Spacer(Modifier.height(32.dp))
    }
}

/** Why Rome Cloud cannot serve voice input now. */
@Composable
private fun VoiceInputProblem(problem: String) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        Icon(RomeIcons.Mic, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface, modifier = Modifier.size(22.dp))
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(R.string.voice_input), style = RowTitle, color = MaterialTheme.colorScheme.onSurface)
            Text(
                stringResource(
                    when (problem) {
                        "rome-cloud-not-configured" -> R.string.voice_input_not_configured
                        "rome-cloud-signed-out" -> R.string.voice_input_signed_out
                        else -> R.string.voice_input_unreachable
                    },
                ),
                style = RowLine,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** The microphone dictation and voice conversations record from, picked from those connected now. */
@Composable
private fun MicrophoneRow() {
    val context = LocalContext.current
    val choice = remember(context) { MicrophoneChoice(context) }
    var picked by remember { mutableStateOf(choice.settle()) }
    var options by remember { mutableStateOf(choice.options()) }
    DisposableEffect(choice) {
        val stop = choice.watch {
            picked = choice.settle()
            options = choice.options()
        }
        onDispose(stop)
    }
    var menu by remember { mutableStateOf(false) }
    val default = stringResource(R.string.microphone_default)
    Box {
        SettingsRow(
            RomeIcons.Mic,
            stringResource(R.string.microphone),
            value = picked?.let { microphoneName(it) } ?: default,
            trailing = { Icon(RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp)) },
            onClick = { menu = true },
        )
        Box(Modifier.align(Alignment.BottomEnd)) {
            RomeMenu(
                expanded = menu,
                onDismiss = { menu = false },
                actions = listOf(
                    MenuAction(default, checked = picked == null) {
                        choice.chosen = null
                        picked = null
                    },
                ) + options.map { option ->
                    MenuAction(microphoneName(option), checked = option.id == picked?.id) {
                        choice.chosen = option.id
                        picked = option
                    }
                },
            )
        }
    }
}

@Composable
private fun microphoneName(option: MicrophoneOption): String =
    option.name ?: stringResource(if (option.id == MicrophoneChoice.PHONE) R.string.microphone_phone else R.string.microphone_headset)

/** Where a voice's name starts, after its sample button. */
private val VoiceTextStart = 68.dp

/**
 * One voice: its sample button, its name and how it sounds, and a check on the one picked. A tap
 * on the row picks it, and plays its sample; the button only plays it.
 */
@Composable
private fun VoiceRow(name: String, state: ConversationVoice.State, voice: ConversationVoice) {
    val picked = state.speaking?.voice == name
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .selectable(selected = picked, enabled = state.speaking != null && !state.saving, role = Role.RadioButton) { voice.pick(voice = name) }
            .padding(start = 10.dp, end = 16.dp)
            .testTag("conversation-voice-$name"),
    ) {
        SampleButton(name, state.sample.takeIf { state.sampleVoice == name }, enabled = state.speaking != null) { voice.toggleSample(name) }
        Column(Modifier.weight(1f).padding(start = 10.dp, top = 8.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = RowTitle, color = MaterialTheme.colorScheme.onSurface)
            Text(stringResource(describe(name)), style = RowLine, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        // Its place stays, so the names wrap at the same width whichever is picked.
        Box(Modifier.size(22.dp)) {
            if (picked) Icon(RomeIcons.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
        }
    }
}

/** Play, a spinner while the sample comes, then Stop while it plays. */
@Composable
private fun SampleButton(name: String, sample: ConversationVoice.Playing?, enabled: Boolean, onClick: () -> Unit) {
    val label = when (sample) {
        ConversationVoice.Playing.Loading -> stringResource(R.string.conversation_sample_loading)
        ConversationVoice.Playing.Playing -> stringResource(R.string.conversation_sample_stop)
        else -> stringResource(R.string.conversation_sample_play, name)
    }
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(48.dp)
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics {
                contentDescription = label
                role = Role.Button
            },
    ) {
        Box(Modifier.size(36.dp).background(surfaceColors().fill, CircleShape), contentAlignment = Alignment.Center) {
            when (sample) {
                ConversationVoice.Playing.Loading -> CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                else -> Icon(
                    if (sample == ConversationVoice.Playing.Playing) RomeIcons.Stop else RomeIcons.PlayFilled,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}

@Composable
private fun VoiceFailure(state: ConversationVoice.State) {
    val text = when {
        state.failed -> R.string.conversation_voice_failed
        state.sample == ConversationVoice.Playing.Failed -> R.string.conversation_sample_failed
        else -> return
    }
    Text(
        stringResource(text),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.padding(horizontal = 16.dp).semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** The speed, as Expressive's connected buttons: one picked. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun SpeedPicker(state: ConversationVoice.State, onPick: (Double) -> Unit) {
    val speeds = VoiceSpeaking.SPEEDS
    Row(
        horizontalArrangement = Arrangement.spacedBy(ButtonGroupDefaults.ConnectedSpaceBetween),
        modifier = Modifier.fillMaxWidth().selectableGroup().testTag("conversation-speed"),
    ) {
        for ((index, speed) in speeds.withIndex()) {
            ToggleButton(
                checked = state.speaking?.speed == speed,
                onCheckedChange = { onPick(speed) },
                enabled = state.speaking != null && !state.saving,
                shapes = when (index) {
                    0 -> ButtonGroupDefaults.connectedLeadingButtonShapes()
                    speeds.lastIndex -> ButtonGroupDefaults.connectedTrailingButtonShapes()
                    else -> ButtonGroupDefaults.connectedMiddleButtonShapes()
                },
                colors = ToggleButtonDefaults.colors(containerColor = settingsColors().card, contentColor = MaterialTheme.colorScheme.onSurface),
                contentPadding = PaddingValues(horizontal = 4.dp),
                modifier = Modifier.weight(1f).semantics { role = Role.RadioButton },
            ) { Text(VoiceSpeaking.speedText(speed), maxLines = 1, overflow = TextOverflow.Visible, softWrap = false) }
        }
    }
}

@StringRes
private fun describe(voice: String): Int = when (voice) {
    "Iris" -> R.string.voice_iris
    "Grace" -> R.string.voice_grace
    "Nina" -> R.string.voice_nina
    "Adrian" -> R.string.voice_adrian
    "Daniel" -> R.string.voice_daniel
    else -> R.string.voice_reid
}
