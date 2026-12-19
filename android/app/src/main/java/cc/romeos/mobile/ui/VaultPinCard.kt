package cc.romeos.mobile.ui

import android.view.WindowManager
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ApprovalDecision
import cc.romeos.mobile.net.VaultFailure
import cc.romeos.mobile.net.VaultGrant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.delay

@Composable
internal fun VaultPinCard(
    request: VaultGrant,
    reason: String?,
    decision: ApprovalDecision,
    failure: VaultFailure?,
    reject: () -> Unit,
    submit: (String) -> Unit,
) {
    // Deliberately absent from saved state, including when Android recreates this activity.
    val pin = remember(request) { TextFieldState() }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { pin.clearText() }
    val busy = decision == ApprovalDecision.Sending || decision == ApprovalDecision.AlreadyAnswered
    var focused by remember(request) { mutableStateOf(false) }
    val window = LocalActivity.current?.window
    if (window != null && focused && pin.text.isNotEmpty()) {
        DisposableEffect(window) {
            val flag = WindowManager.LayoutParams.FLAG_SECURE
            val inherited = window.attributes.flags and flag != 0
            if (!inherited) window.addFlags(flag)
            onDispose { if (!inherited) window.clearFlags(flag) }
        }
    }
    LaunchedEffect(busy) { if (busy) pin.clearText() }
    var expired by remember(failure) { mutableStateOf(false) }
    LaunchedEffect(failure) {
        if (failure is VaultFailure.Locked && failure.until != null) {
            delay((failure.until.toEpochMilli() - System.currentTimeMillis()).coerceAtLeast(0))
            expired = true
        }
    }
    val blocked = when (failure) {
        is VaultFailure.Locked -> !expired
        VaultFailure.Stale, VaultFailure.Forbidden -> true
        else -> false
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(RomeIcons.Lock, contentDescription = null, modifier = Modifier.size(18.dp), tint = LocalRomeColors.current.primaryIcon)
            Text(stringResource(R.string.vault_access), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.tertiary)
        }
        Text(request.names.joinToString("\n"), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleMedium)
        if (!reason.isNullOrBlank()) Text(reason, style = MaterialTheme.typography.bodyMedium)
        Text(stringResource(R.string.vault_scope, request.ttlMinutes), style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (decision == ApprovalDecision.AlreadyAnswered) {
            Text(stringResource(R.string.approval_answered), style = MaterialTheme.typography.bodySmall)
            return@Column
        }
        val label = stringResource(R.string.vault_pin)
        Text(label, style = MaterialTheme.typography.labelLarge)
        BasicSecureTextField(
            state = pin,
            inputTransformation = InputTransformation {
                if (length > 6 || asCharSequence().any { it !in '0'..'9' }) revertAllChanges()
            },
            modifier = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }.semantics { contentDescription = label },
            enabled = !busy && !blocked,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
            textObfuscationMode = TextObfuscationMode.Hidden,
            decorator = { field ->
                Box {
                    Box(Modifier.matchParentSize().alpha(0f)) { field() }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        repeat(6) { index ->
                            val active = focused && index == pin.text.length && !busy && !blocked
                            val shape = RoundedCornerShape(10.dp)
                            val colors = MaterialTheme.colorScheme
                            Box(
                                Modifier.weight(1f).height(46.dp).background(colors.surface, shape)
                                    .border(if (active) 2.dp else 1.dp, if (active) colors.primary else colors.outlineVariant, shape),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (index < pin.text.length) Box(Modifier.size(9.dp).background(colors.onSurface, CircleShape))
                            }
                        }
                    }
                }
            },
        )
        val error = when {
            failure != null && !expired -> failure.message()
            decision == ApprovalDecision.Forbidden -> stringResource(R.string.approval_forbidden)
            decision == ApprovalDecision.Failed -> stringResource(R.string.approval_failed)
            else -> null
        }
        if (error != null) Text(error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            OutlinedButton(enabled = !busy, onClick = {
                pin.clearText()
                reject()
            }) { Text(stringResource(R.string.reject)) }
            Button(enabled = !busy && !blocked && pin.text.length == 6, onClick = {
                submit(pin.text.toString())
                pin.clearText()
            }) { Text(stringResource(R.string.vault_allow, request.ttlMinutes)) }
        }
    }
}

@Composable
private fun VaultFailure.message(): String = when (this) {
    is VaultFailure.Wrong -> if (attemptsLeft != null) stringResource(R.string.vault_wrong, attemptsLeft) else stringResource(R.string.vault_invalid)
    is VaultFailure.Locked -> if (until == null) stringResource(R.string.vault_locked) else {
        val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withZone(ZoneId.systemDefault()).format(until)
        stringResource(R.string.vault_locked_until, time)
    }
    VaultFailure.NotSet -> stringResource(R.string.vault_not_set)
    VaultFailure.Stale -> stringResource(R.string.vault_stale)
    VaultFailure.Forbidden -> stringResource(R.string.approval_forbidden)
    VaultFailure.Unconfirmed -> stringResource(R.string.vault_unconfirmed)
    VaultFailure.Unavailable -> stringResource(R.string.vault_unavailable)
}
