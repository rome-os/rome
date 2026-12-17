package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Button
import androidx.compose.material3.CircularWavyProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import kotlinx.coroutines.delay

/** How often a Rome being set up is looked up again, while its page shows. */
private const val SETUP_CHECK_MILLIS = 5_000L

/**
 * Signed in with no Rome to open: none yet, stopped, updating, being set up, or its setup failed.
 * The mascot sits as on the sign-in page. Settings is out of reach here, so the account can be
 * deleted from this page, as on iOS.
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
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Mascot(Modifier.width(96.dp), alive = wait == Wait.SettingUp, blinks = true)
        Spacer(Modifier.height(28.dp))
        Text(
            stringResource(
                when (wait) {
                    Wait.None -> R.string.no_rome_title
                    Wait.Stopped -> R.string.stopped_title
                    Wait.Updating -> R.string.rome_update_rome_updating
                    Wait.SettingUp -> R.string.setting_up_title
                    Wait.SetupFailed -> R.string.setup_failed_title
                },
            ),
            style = MaterialTheme.typography.headlineSmall,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            stringResource(
                when (wait) {
                    Wait.None -> R.string.no_rome_hint
                    Wait.Stopped -> R.string.stopped_hint
                    Wait.Updating -> R.string.rome_update_rome_updating_hint
                    Wait.SettingUp -> R.string.setting_up_hint
                    Wait.SetupFailed -> R.string.setup_failed_hint
                },
            ),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.widthIn(max = 360.dp),
        )
        Spacer(Modifier.height(32.dp))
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
        Spacer(Modifier.height(12.dp))
        // Side by side when they fit, one under the other at large text sizes.
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
            TextButton(onClick = model::signOut) { Text(stringResource(R.string.sign_out)) }
            TextButton(onClick = {
                // Rome Cloud's account page deletes the account; coming back checks it is still there.
                model.accountPageOpened()
                openCloudPage(context, "dashboard/account")
            }) { Text(stringResource(R.string.delete_account), color = MaterialTheme.colorScheme.error) }
        }
    }
}
