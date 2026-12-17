package cc.romeos.mobile.ui

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.Phase
import cc.romeos.mobile.R
import cc.romeos.mobile.auth.AuthError
import cc.romeos.mobile.auth.LoginProvider
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

@Composable
fun RomeApp(model: AppModel, onSignIn: (LoginProvider) -> Unit) {
    val phase by model.phase.collectAsStateWithLifecycle()
    val romeUpdate by model.romeUpdate.status.collectAsStateWithLifecycle()
    // How wide the window is, read once here for every screen and dialog of the app.
    CompositionLocalProvider(LocalWide provides windowIsWide()) {
        Box(Modifier.fillMaxSize()) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                when (val current = phase) {
                    Phase.Starting, Phase.Connecting -> Opening()
                    is Phase.SignedOut -> SignIn(error = current.error, busy = false, onSignIn = onSignIn)
                    Phase.SigningIn -> SignIn(error = null, busy = true, onSignIn = onSignIn)
                    is Phase.Choosing -> Instances(current, onOpen = model::open, onSignOut = model::signOut)
                    is Phase.NoRome -> Notice(
                        title = when {
                            current.updating -> R.string.rome_update_rome_updating
                            current.stopped -> R.string.stopped_title
                            else -> R.string.no_rome_title
                        },
                        detail = when {
                            current.updating -> R.string.rome_update_rome_updating_hint
                            current.stopped -> R.string.stopped_hint
                            else -> R.string.no_rome_hint
                        },
                        onRetry = model::retry,
                        onSignOut = model::signOut,
                    )
                    is Phase.Failed -> Notice(title = errorText(current.error), detail = null, onRetry = model::retry, onSignOut = model::signOut)
                    is Phase.Ready -> {
                        // Before Chat, once per account: nothing reaches the AI companies until the guardian agrees.
                        val agreed by model.aiConsent.given.collectAsStateWithLifecycle()
                        AnimatedContent(targetState = agreed, transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "ai-consent") { shown ->
                            if (shown) PictureViewerHost { ChatShell(current.workspace, app = model) } else AiConsentPage(current.workspace, model)
                        }
                    }
                }
            }
            // The Rome's update page: over everything, with no way past it but updating (or switching Rome, or signing out).
            AnimatedVisibility(visible = romeUpdate.blocking, enter = fadeIn(), exit = fadeOut()) {
                // Back closes a page that may close; otherwise it leaves the app, never reaching the chat under it.
                val activity = LocalActivity.current
                BackHandler(enabled = romeUpdate.blocking) { if (romeUpdate.canClose) model.romeUpdate.closePage() else activity?.moveTaskToBack(true) }
                RomeUpdatePage(model)
            }
            // Over the app and the update page: an upgrade that ends while it is open leaves it open.
            val game by model.stackGame.collectAsStateWithLifecycle()
            AnimatedVisibility(visible = game != null, enter = fadeIn(), exit = fadeOut()) {
                // Kept while it fades out.
                val shown = remember { arrayOfNulls<StackGameLaunch>(1) }
                game?.let { shown[0] = it }
                val agentName = (phase as? Phase.Ready)?.workspace?.agentName?.collectAsStateWithLifecycle()?.value
                shown[0]?.let { StackGameScreen(it, model.romeUpdate, agentName, onClose = model::closeGame) }
            }
        }
        model.update?.let { UpdateSheet(it) }
    }
}

@StringRes
fun errorText(error: AuthError?): Int = when (error) {
    null -> R.string.error_instance_unreachable
    AuthError.Cancelled -> R.string.error_cancelled
    AuthError.CloudUnauthorized -> R.string.error_cloud_unauthorized
    AuthError.InstanceNotReady -> R.string.error_not_ready
    AuthError.AccessDenied -> R.string.error_access_denied
    AuthError.NotOwner -> R.string.error_not_owner
    AuthError.SessionRejected -> R.string.error_session_rejected
    AuthError.Network -> R.string.error_network
    AuthError.InvalidResponse -> R.string.error_invalid_response
}

@Composable
private fun Opening() {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Mascot(Modifier.width(72.dp), alive = true)
        Spacer(Modifier.height(32.dp))
        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
        Spacer(Modifier.height(16.dp))
        Text(stringResource(R.string.opening_your_rome), color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun SignIn(error: AuthError?, busy: Boolean, onSignIn: (LoginProvider) -> Unit) {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Mascot(Modifier.width(96.dp), blinks = true)
        Spacer(Modifier.height(28.dp))
        Text(stringResource(R.string.sign_in_title), style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Spacer(Modifier.height(32.dp))
        Column(Modifier.widthIn(max = 360.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            ProviderButton(R.string.continue_with_google, R.drawable.google_mark, enabled = !busy) { onSignIn(LoginProvider.Google) }
            ProviderButton(R.string.continue_with_microsoft, R.drawable.microsoft_mark, enabled = !busy) { onSignIn(LoginProvider.Microsoft) }
        }
        Box(Modifier.height(56.dp), contentAlignment = Alignment.Center) {
            when {
                busy -> CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 3.dp)
                error != null -> Text(stringResource(errorText(error)), color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
            }
        }
    }
}

@Composable
private fun ProviderButton(@StringRes title: Int, @DrawableRes mark: Int, enabled: Boolean, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().height(52.dp),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLowest),
    ) {
        Image(painterResource(mark), contentDescription = null, modifier = Modifier.size(18.dp))
        Spacer(Modifier.size(12.dp))
        Text(stringResource(title), style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurface)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Instances(phase: Phase.Choosing, onOpen: (cc.romeos.mobile.net.CloudInstance) -> Unit, onSignOut: () -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(stringResource(R.string.choose_a_rome)) },
                actions = { TextButton(onClick = onSignOut) { Text(stringResource(R.string.sign_out)) } },
            )
        },
    ) { padding ->
        LazyColumn(Modifier.fillMaxSize().padding(padding).readableColumn()) {
            items(phase.instances, key = { it.id }) { instance ->
                ListItem(
                    onClick = { onOpen(instance) },
                    enabled = instance.isRunning,
                    supportingContent = { Text(instance.origin.toHttpUrlOrNull()?.host ?: instance.origin) },
                    trailingContent = { if (!instance.isRunning) Text(stringResource(R.string.rome_stopped)) },
                ) { Text(instance.name) }
            }
        }
    }
}

@Composable
private fun Notice(@StringRes title: Int, @StringRes detail: Int?, onRetry: () -> Unit, onSignOut: () -> Unit) {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(stringResource(title), style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
        if (detail != null) {
            Spacer(Modifier.height(8.dp))
            Text(stringResource(detail), color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        }
        Spacer(Modifier.height(24.dp))
        Button(onClick = onRetry) { Text(stringResource(R.string.try_again)) }
        TextButton(onClick = onSignOut) { Text(stringResource(R.string.sign_out)) }
    }
}
