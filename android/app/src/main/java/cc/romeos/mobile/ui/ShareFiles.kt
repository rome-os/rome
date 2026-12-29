package cc.romeos.mobile.ui

import android.icu.text.ListFormatter
import android.text.format.Formatter
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.agent.OutputType
import cc.romeos.mobile.chat.ShareLink
import cc.romeos.mobile.net.ChatShareFile
import kotlinx.coroutines.launch

/**
 * The picked turns' files in one row over Create link, as on iOS: how many go with the link, their
 * names, and how many cannot. A tap opens the list. Nothing shows when the turns link to no file.
 */
@Composable
internal fun ShareFilesRow(link: ShareLink, enabled: Boolean, modifier: Modifier = Modifier) {
    val included = link.included
    when {
        link.filesFailed -> FilesRow(
            icon = RomeIcons.Warning,
            title = stringResource(R.string.share_files_failed),
            detail = stringResource(R.string.share_files_failed_note),
            enabled = enabled,
            onClick = link::listFiles,
            modifier = modifier,
        ) { Text(stringResource(R.string.try_again), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary) }
        link.files.isNotEmpty() -> FilesRow(
            icon = RomeIcons.Document,
            title = pluralStringResource(R.plurals.share_files_included, included.size, included.size),
            detail = when {
                link.refused > 0 -> stringResource(R.string.share_files_refused, link.refused)
                included.isEmpty() -> null
                else -> ListFormatter.getInstance(LocalConfiguration.current.locales[0]).format(included.map { it.name })
            },
            enabled = enabled,
            onClick = { link.showingFiles = true },
            modifier = modifier.testTag("share-files"),
        ) { Icon(RomeIcons.ChevronUp, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp)) }
    }
}

@Composable
private fun FilesRow(
    icon: ImageVector,
    title: String,
    detail: String?,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    trailing: @Composable () -> Unit,
) {
    GlassSurface(RoundedCornerShape(22.dp), modifier) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.fillMaxWidth().clickable(enabled = enabled, role = Role.Button, onClick = onClick).heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 8.dp),
        ) {
            Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (detail != null) {
                    Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            trailing()
        }
    }
}

/** The picked turns' files: the ones that can go with the link, each with its check, then the ones that cannot, with why. */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun ShareFilesSheet(link: ShareLink) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val gone = { link.showingFiles = false }
    val files = link.files.sortedBy { it.reason != null }
    ModalBottomSheet(onDismissRequest = gone, sheetState = sheet, containerColor = surfaceColors().sheet, scrimColor = surfaceColors().sheetScrim) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 24.dp, end = 12.dp)) {
            Text(stringResource(R.string.files), style = MaterialTheme.typography.headlineSmallEmphasized, modifier = Modifier.weight(1f).semantics { heading() })
            IconButton(onClick = { scope.launch { sheet.hide() }.invokeOnCompletion { gone() } }) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.close)) }
        }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
            FormSection(footer = { FormFooter(stringResource(R.string.share_files_note)) }) {
                files.forEachIndexed { at, file ->
                    if (at > 0) FormDivider(start = 50.dp)
                    FileRow(file, ShareLink.sameNameHint(files = link.files, file = file), on = link.carries(file)) { link.toggle(file) }
                }
            }
            Spacer(Modifier.size(16.dp))
        }
    }
}

@Composable
private fun FileRow(file: ChatShareFile, sameName: ShareLink.SameName?, on: Boolean, onToggle: () -> Unit) {
    val reason = file.reason
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val hint = when (sameName) {
        is ShareLink.SameName.Folder -> sameName.path
        is ShareLink.SameName.Place -> stringResource(R.string.share_file_place, sameName.number)
        null -> null
    }
    val about = if (reason != null) stringResource(ShareLink.refusal(reason)) else file.size?.let { Formatter.formatShortFileSize(LocalContext.current, it) }
    val tap = if (reason == null) Modifier.toggleable(on, role = Role.Checkbox) { onToggle() } else Modifier.semantics(mergeDescendants = true) { }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier.fillMaxWidth().then(tap).heightIn(min = 60.dp).padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 10.dp),
    ) {
        Icon(outputIcon(OutputType.of(file.name, file.fileKind)), contentDescription = null, tint = muted, modifier = Modifier.size(22.dp))
        Column(Modifier.weight(1f)) {
            Text(file.name, style = MaterialTheme.typography.bodyLarge, color = if (reason == null) MaterialTheme.colorScheme.onSurface else muted, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            listOfNotNull(hint, about).takeIf { it.isNotEmpty() }?.let {
                Text(it.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = muted)
            }
        }
        if (reason == null) ShareCheck(on)
    }
}
