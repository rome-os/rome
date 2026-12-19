package cc.romeos.mobile.ui

import android.text.format.Formatter
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.LinearWavyProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.BuildConfig
import cc.romeos.mobile.R
import cc.romeos.mobile.update.AppUpdater
import cc.romeos.mobile.update.UpdateFailure
import cc.romeos.mobile.update.UpdateState

/**
 * The app's update, offered over whatever is on screen: the new version, the one on this phone,
 * what changed (the release page), then Update. Downloading and installing go on in the same
 * place; Android may then ask to confirm, and replaces the app.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun UpdateSheet(updater: AppUpdater) {
    val open by updater.sheet.collectAsStateWithLifecycle()
    val state by updater.state.collectAsStateWithLifecycle()
    val offer = state.offer
    if (!open || offer == null) return
    val context = LocalContext.current
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(onDismissRequest = updater::dismiss, sheetState = sheet, containerColor = LocalRomeColors.current.sheet, scrimColor = LocalRomeColors.current.sheetScrim) {
        // Scrolls when the screen is short (landscape, split screen, large text), so the answers stay reachable.
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 24.dp, end = 24.dp, bottom = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Mascot(Modifier.width(64.dp), blinks = true)
            Spacer(Modifier.height(20.dp))
            Text(
                stringResource(R.string.update_title, offer.version),
                style = MaterialTheme.typography.headlineSmallEmphasized,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                stringResource(R.string.update_detail, BuildConfig.VERSION_NAME),
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
            RomeTextButton(onClick = { openInTab(context, updater.page(offer)) }) { Text(stringResource(R.string.update_whats_new)) }
            Spacer(Modifier.height(12.dp))
            AnimatedContent(
                targetState = state,
                contentKey = { it::class },
                transitionSpec = { fadeIn() togetherWith fadeOut() },
                label = "update",
            ) { now ->
                Column(
                    Modifier.fillMaxWidth().heightIn(min = 112.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    when (now) {
                        is UpdateState.Downloading -> {
                            val progress = if (now.total > 0) (now.done.toFloat() / now.total).coerceIn(0f, 1f) else null
                            Progress(progress)
                            val line = if (now.total > 0) {
                                stringResource(R.string.update_downloading_of, Formatter.formatShortFileSize(context, now.done), Formatter.formatShortFileSize(context, now.total))
                            } else {
                                stringResource(R.string.update_downloading)
                            }
                            Status(line)
                            RomeTextButton(onClick = updater::cancel) { Text(stringResource(R.string.action_cancel)) }
                        }
                        is UpdateState.Installing -> {
                            Progress(null)
                            Status(stringResource(R.string.update_installing))
                        }
                        is UpdateState.Failed -> {
                            Text(
                                stringResource(
                                    when (now.failure) {
                                        UpdateFailure.Download -> R.string.update_failed_download
                                        UpdateFailure.Damaged -> R.string.update_failed_damaged
                                        UpdateFailure.Install -> R.string.update_failed_install
                                    },
                                ),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.error,
                                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            )
                            Actions(stringResource(R.string.try_again), onPrimary = updater::update, onLater = updater::dismiss)
                        }
                        else -> Actions(stringResource(R.string.update_action), onPrimary = updater::update, onLater = updater::dismiss)
                    }
                }
            }
        }
    }
}

/** The sheet's two answers: the one that goes on, full width, and Later under it. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Actions(primary: String, onPrimary: () -> Unit, onLater: () -> Unit) {
    Button(
        onClick = onPrimary,
        shapes = ButtonDefaults.shapes(),
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
    ) {
        Text(primary, style = MaterialTheme.typography.titleMedium)
    }
    RomeTextButton(onClick = onLater) { Text(stringResource(R.string.update_later)) }
}

/** `fraction` null while the size or the end is not known. */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Progress(fraction: Float?) {
    val modifier = Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 4.dp)
    if (fraction == null) LinearWavyProgressIndicator(modifier, color = MaterialTheme.colorScheme.tertiary) else LinearWavyProgressIndicator(progress = { fraction }, modifier = modifier, color = MaterialTheme.colorScheme.tertiary)
}

@Composable
private fun Status(line: String) {
    Text(
        line,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** Settings' Version row's mark while an update waits: iOS's update green on its own soft tint. */
@Composable
internal fun UpdatePill() {
    val success = LocalStatusColors.current.success
    Text(
        stringResource(R.string.update_action),
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.SemiBold,
        color = success,
        modifier = Modifier.clip(CircleShape).background(success.copy(alpha = 0.14f)).padding(horizontal = 10.dp, vertical = 4.dp),
    )
}
