package cc.romeos.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatNotice
import cc.romeos.mobile.chat.ModelSwitch
import cc.romeos.mobile.chat.TurnError
import cc.romeos.mobile.chat.providerName

/**
 * An error the guardian can act on, as a compact card (iOS `ErrorLine`): a soft warning, the
 * cause, the next step, and See usage, which opens Settings, where each AI tool's usage shows.
 */
@Composable
fun TurnErrorCard(error: TurnError, onSeeUsage: () -> Unit) {
    val hint = turnErrorHint(error)
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLowest),
    ) {
        Row(Modifier.padding(start = 16.dp, top = 14.dp, end = 16.dp, bottom = if (error.offersUsage) 4.dp else 14.dp)) {
            Icon(
                RomeIcons.ErrorFilled,
                contentDescription = null,
                tint = LocalStatusColors.current.warning,
                modifier = Modifier.padding(top = 2.dp).size(18.dp),
            )
            Column(Modifier.padding(start = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(turnErrorTitle(error), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                if (hint != null) {
                    Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (error.offersUsage) {
                    TextButton(onClick = onSeeUsage, contentPadding = PaddingValues(horizontal = 0.dp)) {
                        Text(stringResource(R.string.see_usage), style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }
    }
}

@Composable
private fun turnErrorTitle(error: TurnError): String {
    val name = providerName(error.provider) ?: stringResource(R.string.ai_tool)
    return when (error.kind) {
        TurnError.Kind.NotSignedIn -> stringResource(R.string.turn_error_not_signed_in, name)
        TurnError.Kind.Limit -> if (error.provider == null) stringResource(R.string.turn_error_limit) else stringResource(R.string.turn_error_limit_of, name)
        TurnError.Kind.AllAtLimit -> stringResource(R.string.turn_error_all_at_limit)
        TurnError.Kind.ModelDenied -> stringResource(R.string.turn_error_model_denied)
        TurnError.Kind.NoProvider -> stringResource(R.string.turn_error_no_provider)
        TurnError.Kind.Other -> when {
            error.didntFinish && error.text.isBlank() -> stringResource(R.string.didnt_finish)
            error.didntFinish -> stringResource(R.string.didnt_finish_reason, error.text)
            error.text.isBlank() -> stringResource(R.string.turn_error_did_not_finish)
            else -> error.text
        }
    }
}

@Composable
private fun turnErrorHint(error: TurnError): String? = when (error.kind) {
    TurnError.Kind.NotSignedIn -> stringResource(R.string.turn_error_not_signed_in_hint)
    TurnError.Kind.Limit -> stringResource(R.string.turn_error_limit_hint)
    TurnError.Kind.AllAtLimit -> stringResource(R.string.turn_error_all_at_limit_hint)
    TurnError.Kind.ModelDenied -> stringResource(R.string.turn_error_model_denied_hint)
    TurnError.Kind.NoProvider -> stringResource(R.string.turn_error_no_provider_hint)
    TurnError.Kind.Other -> null
}

/** The one faint centered line of the transcript: the chat moving to another model (iOS `NoticeLine`). */
@Composable
fun NoticeLine(switch: ModelSwitch) {
    val text = when (switch) {
        is ModelSwitch.OneTurn -> stringResource(R.string.switch_one_turn, switch.model)
        is ModelSwitch.ModelLimit -> stringResource(R.string.switch_model_limit, switch.fromModel, switch.model)
        is ModelSwitch.SignInFailed -> stringResource(R.string.switch_sign_in_failed, switch.from, switch.to)
        is ModelSwitch.Unavailable -> stringResource(R.string.switch_unavailable, switch.from, switch.to)
        is ModelSwitch.QuotaRanOut -> stringResource(R.string.switch_quota, switch.from, switch.to)
        is ModelSwitch.Switched -> stringResource(R.string.switch_to, switch.model)
    }
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp),
    )
}

/**
 * A short notice at the top of a chat for a few seconds, about an action that failed (iOS
 * `TopBanner` with `.error`): a pill that slides down under the header and back up.
 */
@Composable
fun ChatNoticeBanner(notice: ChatNotice?, modifier: Modifier = Modifier) {
    // Kept while the pill slides away, so its words stay until it is gone.
    var shown by remember { mutableStateOf(notice) }
    if (notice != null) shown = notice
    val spatial = MaterialTheme.motionScheme.defaultSpatialSpec<IntOffset>()
    AnimatedVisibility(
        visible = notice != null,
        modifier = modifier,
        enter = slideInVertically(spatial) { -it } + fadeIn(MaterialTheme.motionScheme.defaultEffectsSpec()),
        exit = slideOutVertically(spatial) { -it } + fadeOut(MaterialTheme.motionScheme.defaultEffectsSpec()),
    ) {
        val text = when (shown) {
            ChatNotice.StopFailed, null -> stringResource(R.string.stop_failed)
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .semantics { liveRegion = LiveRegionMode.Polite }
                .heightIn(min = 36.dp)
                .background(MaterialTheme.colorScheme.errorContainer, CircleShape)
                .padding(start = 12.dp, end = 16.dp),
        ) {
            Icon(RomeIcons.ErrorFilled, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(16.dp))
            Text(
                text,
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onErrorContainer,
                modifier = Modifier.padding(start = 8.dp),
            )
        }
    }
}
