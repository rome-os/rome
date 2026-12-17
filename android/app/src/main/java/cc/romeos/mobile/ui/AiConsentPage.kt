package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.AppModel
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.TopicFold
import cc.romeos.mobile.chat.Workspace

/**
 * Shown once after sign-in, before Chat, as iOS's `AIConsentScreen` (App Review 5.1.2(i); Google
 * Play's User Data policy asks the same of third-party AI): Chat sends messages, photos and voice
 * to the AI companies, so nothing goes until the guardian agrees. The only other way on is to sign
 * out. Back leaves the app: going away never counts as agreeing.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun AiConsentPage(workspace: Workspace, app: AppModel) {
    var confirmSignOut by rememberSaveable { mutableStateOf(false) }
    val activity = LocalActivity.current
    val context = LocalContext.current
    BackHandler { activity?.moveTaskToBack(true) }
    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().safeDrawingPadding()) {
            Box(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())) {
                Column(
                    // iOS's readable width for this page (560), centred on a wide window.
                    Modifier
                        .fillMaxWidth()
                        .wrapContentWidth(Alignment.CenterHorizontally)
                        .widthIn(max = 560.dp)
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp)
                        .padding(top = 32.dp, bottom = 16.dp),
                ) {
                    Text(
                        stringResource(R.string.settings_ai_data),
                        fontSize = 28.sp,
                        lineHeight = 34.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.6).sp,
                        color = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.padding(horizontal = 16.dp).padding(bottom = 10.dp).semantics { heading() },
                    )
                    // Settings' cards, a step above the page in both themes.
                    CompositionLocalProvider(LocalFormCard provides settingsColors().card) { AiDataSharingBody(workspace, voice = true) }
                }
            }
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp)
                    .padding(top = 12.dp, bottom = 12.dp)
                    .wrapContentWidth(Alignment.CenterHorizontally)
                    .widthIn(max = 400.dp),
            ) {
                Button(
                    onClick = app.aiConsent::give,
                    shapes = ButtonDefaults.shapes(),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("ai-consent-agree"),
                ) {
                    Text(stringResource(R.string.ai_consent_agree), style = MaterialTheme.typography.titleMedium)
                }
                TextButton(onClick = { confirmSignOut = true }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.sign_out), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
    // The same confirmation as Settings'.
    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text(stringResource(R.string.sign_out_question)) },
            confirmButton = {
                TextButton(onClick = {
                    confirmSignOut = false
                    TopicFold.removeAll(context)
                    app.signOut()
                }) { Text(stringResource(R.string.sign_out), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

