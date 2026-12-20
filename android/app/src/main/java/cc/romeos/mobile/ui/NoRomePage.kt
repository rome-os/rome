package cc.romeos.mobile.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularWavyProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.Phase
import cc.romeos.mobile.Phase.NoRome.Wait
import cc.romeos.mobile.R
import cc.romeos.mobile.auth.AuthError
import kotlinx.coroutines.delay

/** How often a Rome being set up is looked up again, while its page shows. */
private const val SETUP_CHECK_MILLIS = 5_000L

/**
 * Signed in with no Rome to open: none yet, stopped, updating, being set up, or its setup failed.
 * The mascot sits as on the sign-in page. Settings is out of reach here, so the top corner's menu
 * signs out or deletes the account, as on iOS.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun NoRomePage(phase: Phase.NoRome, model: AppModel) {
    val context = LocalContext.current
    val wait = phase.wait
    if (wait == Wait.SettingUp) {
        // Only on this page, and only in the foreground: Rome Cloud's list again every few
        // seconds, with no opening screen. A Rome that runs now opens.
        val lifecycle = LocalLifecycleOwner.current.lifecycle
        LaunchedEffect(lifecycle) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    delay(SETUP_CHECK_MILLIS)
                    model.checkQuietly()
                }
            }
        }
    }
    RomePage(
        model = model,
        alive = wait == Wait.SettingUp,
        title = when (wait) {
            Wait.None -> R.string.no_rome_title
            Wait.Stopped -> R.string.stopped_title
            Wait.Updating -> R.string.rome_update_rome_updating
            Wait.SettingUp -> R.string.setting_up_title
            Wait.SetupFailed -> R.string.setup_failed_title
        },
        hint = when (wait) {
            Wait.None -> R.string.no_rome_hint
            Wait.Stopped -> R.string.stopped_hint
            Wait.Updating -> R.string.rome_update_rome_updating_hint
            Wait.SettingUp -> R.string.setting_up_hint
            Wait.SetupFailed -> R.string.setup_failed_hint
        },
    ) {
        when (wait) {
            // It opens by itself: nothing to try again.
            Wait.SettingUp -> Box(Modifier.height(48.dp), contentAlignment = Alignment.Center) { CircularWavyProgressIndicator() }
            Wait.SetupFailed -> Button(onClick = {
                // Coming back from the dashboard looks the Rome up again.
                model.cloudPageOpened()
                openCloudPage(context, "dashboard")
            }) { Text(stringResource(R.string.open_rome_cloud)) }
            else -> Button(onClick = model::retry) { Text(stringResource(R.string.try_again)) }
        }
    }
}

/**
 * Opening the Rome failed: it did not answer, Rome Cloud did not, or the sign-in was refused.
 * Drawn as the pages above, with Try again and the account menu; a failure the network may
 * explain says to check it, as iOS's "Could not reach your Rome" does.
 */
@Composable
internal fun FailedPage(phase: Phase.Failed, model: AppModel) {
    val recovery = phase.error == AuthError.StorageUnavailable
    var confirmReset by remember { mutableStateOf(false) }
    RomePage(
        model = if (recovery || phase.error == AuthError.ResetFailed) null else model,
        alive = false,
        title = errorText(phase.error),
        hint = when (phase.error) {
            AuthError.Network, AuthError.Offline, AuthError.TimedOut -> R.string.check_network_hint
            AuthError.ServiceUnavailable -> R.string.try_again_later
            AuthError.StorageUnavailable -> R.string.sign_in_storage_hint
            else -> null
        },
    ) {
        Button(onClick = model::retry) { Text(stringResource(R.string.try_again)) }
        if (recovery) {
            Spacer(Modifier.height(8.dp))
            TextButton(onClick = { confirmReset = true }) { Text(stringResource(R.string.reset_sign_in)) }
        }
    }
    if (confirmReset) {
        AlertDialog(
            onDismissRequest = { confirmReset = false },
            title = { Text(stringResource(R.string.reset_sign_in_title)) },
            text = { Text(stringResource(R.string.reset_sign_in_body)) },
            confirmButton = {
                TextButton(onClick = {
                    confirmReset = false
                    model.resetSignIn()
                }) { Text(stringResource(R.string.reset_sign_in), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = {
                TextButton(onClick = { confirmReset = false }) { Text(stringResource(R.string.action_cancel)) }
            },
        )
    }
}

/** A page with no Rome open: the mascot, a title, a hint, its action, and the account menu in the corner. */
@Composable
private fun RomePage(model: AppModel?, alive: Boolean, @StringRes title: Int, @StringRes hint: Int?, action: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().safeDrawingPadding()) {
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Mascot(Modifier.width(96.dp), alive = alive, blinks = true)
            Spacer(Modifier.height(28.dp))
            Text(stringResource(title), style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
            if (hint != null) {
                Spacer(Modifier.height(8.dp))
                Text(
                    stringResource(hint),
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.widthIn(max = 360.dp),
                )
            }
            Spacer(Modifier.height(32.dp))
            action()
        }
        if (model != null) AccountMenu(model, Modifier.align(Alignment.TopEnd).padding(top = 4.dp, end = 4.dp))
    }
}

/** Sign out and Delete account, kept out of the page's way. */
@Composable
private fun AccountMenu(model: AppModel, modifier: Modifier) {
    val context = LocalContext.current
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        IconButton(onClick = { open = true }) {
            Icon(RomeIcons.MoreVert, contentDescription = stringResource(R.string.more_options), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = RoundedCornerShape(16.dp)) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.sign_out)) },
                leadingIcon = { Icon(RomeIcons.Logout, contentDescription = null) },
                onClick = {
                    open = false
                    model.signOut()
                },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.delete_account), color = MaterialTheme.colorScheme.error) },
                leadingIcon = { Icon(RomeIcons.Delete, contentDescription = null, tint = MaterialTheme.colorScheme.error) },
                onClick = {
                    open = false
                    // Rome Cloud's account page deletes the account; coming back checks it is still there.
                    model.accountPageOpened()
                    openCloudPage(context, "dashboard/account")
                },
            )
        }
    }
}
