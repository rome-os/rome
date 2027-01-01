package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Workspace

/**
 * The page a link to a connection opens, as iOS's `LinkedServiceScreen`. Only the Rome's list
 * tells whether `name` is a kind or an account, so all but a kind already listed wait for a fresh
 * read of it. A name the list does not hold shows the `list`.
 */
@Composable
internal fun LinkedConnectionPage(workspace: Workspace, name: String, list: @Composable () -> Unit) {
    val store = workspace.connections
    // Kept once found: the page stays on it as the list changes.
    var key by rememberSaveable { mutableStateOf(store.state.value.run { if (kind(name) != null) pageKey(name) else null }) }
    var found by rememberSaveable { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(attempt) {
        if (found) return@LaunchedEffect
        failed = false
        // An older list could name another account by now.
        if (store.load()) {
            key = store.state.value.pageKey(name)
            found = true
        } else {
            failed = true
        }
    }
    val shown = key
    when {
        shown != null -> ServicePage(workspace, shown, onGone = {
            key = null
            found = true
        })
        found -> list()
        else -> SettingsPageScaffold(title = "", onBack = workspace::settingsBack) {
            if (failed) {
                val sub = MaterialTheme.colorScheme.onSurfaceVariant
                Text(
                    stringResource(R.string.services_load_failed),
                    style = MaterialTheme.typography.titleMedium,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(top = 80.dp),
                )
                Text(
                    stringResource(R.string.check_network_hint),
                    style = MaterialTheme.typography.bodyMedium,
                    color = sub,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 16.dp),
                )
                TextButton(onClick = { attempt++ }, modifier = Modifier.align(Alignment.CenterHorizontally)) {
                    Text(stringResource(R.string.try_again))
                }
            } else {
                Box(Modifier.fillMaxWidth().padding(top = 80.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(22.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}
