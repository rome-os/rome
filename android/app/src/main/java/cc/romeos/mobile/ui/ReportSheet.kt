package cc.romeos.mobile.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ReportTarget
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The Report sheet (`ReportSheet` on iOS): the reply, an optional note, and Report. It opens at
 * full height, so the keyboard never covers the note or the button. Once sent it says thank you
 * and closes.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun ReportSheet(target: ReportTarget, send: suspend (String) -> Unit, onDismiss: () -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val keyboard = LocalSoftwareKeyboardController.current
    var note by rememberSaveable(target.messageId) { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val close: () -> Unit = { scope.launch { sheet.hide() }.invokeOnCompletion { onDismiss() } }
    val report: () -> Unit = report@{
        if (sending) return@report
        sending = true
        failed = false
        scope.launch {
            try {
                send(note)
                // The thanks shows on the whole sheet, the keyboard down.
                keyboard?.hide()
                sent = true
                delay(1_200)
                close()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                failed = true
            } finally {
                sending = false
            }
        }
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        containerColor = surfaceColors().sheet,
        scrimColor = surfaceColors().sheetScrim,
    ) {
        Column(Modifier.fillMaxSize().imePadding().padding(start = 24.dp, end = 24.dp, bottom = 16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(R.string.report_reply),
                    style = MaterialTheme.typography.headlineSmallEmphasized,
                    modifier = Modifier.weight(1f).semantics { heading() },
                )
                IconButton(onClick = close) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.close)) }
            }
            Spacer(Modifier.height(12.dp))
            AnimatedContent(
                targetState = sent,
                transitionSpec = { (fadeIn() + scaleIn(initialScale = 0.95f)) togetherWith fadeOut() },
                modifier = Modifier.weight(1f),
                label = "report",
            ) { done ->
                if (done) {
                    Column(
                        Modifier.fillMaxSize().semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Icon(RomeIcons.CheckCircle, contentDescription = null, tint = LocalStatusColors.current.success, modifier = Modifier.size(40.dp))
                        Spacer(Modifier.height(10.dp))
                        Text(stringResource(R.string.report_sent), style = MaterialTheme.typography.titleMedium)
                    }
                } else {
                    // Scrolls when the screen is short (landscape, the keyboard up, large text); Report stays under it.
                    Column(Modifier.fillMaxSize()) {
                        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                            Text(
                                target.text,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(FieldShape)
                                    .background(MaterialTheme.colorScheme.surfaceContainerHigh)
                                    .padding(14.dp),
                            )
                            Box(Modifier.fillMaxWidth().clip(FieldShape).background(MaterialTheme.colorScheme.surfaceContainerHigh)) {
                                FormField(
                                    value = note,
                                    onValueChange = { note = it },
                                    placeholder = stringResource(R.string.report_note_placeholder),
                                    minLines = 2,
                                    maxLines = 5,
                                    modifier = Modifier.testTag("report-note"),
                                )
                            }
                            Text(
                                stringResource(R.string.report_who_gets_it),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (failed) {
                                Text(
                                    stringResource(R.string.feedback_failed),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.error,
                                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                                )
                            }
                        }
                        Spacer(Modifier.height(12.dp))
                        Button(
                            onClick = report,
                            shapes = ButtonDefaults.shapes(),
                            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("report-send"),
                        ) {
                            if (sending) {
                                LoadingIndicator(Modifier.size(28.dp), color = LocalContentColor.current)
                            } else {
                                Text(stringResource(R.string.report), style = MaterialTheme.typography.titleMedium)
                            }
                        }
                    }
                }
            }
        }
    }
}

private val FieldShape = RoundedCornerShape(16.dp)
