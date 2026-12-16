package cc.romeos.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.BlankChat
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.AccountIdentity
import cc.romeos.mobile.net.WorkingFolder
import cc.romeos.mobile.net.adding

/**
 * What the main Chat and a topic chat show before their first message, the web's blank page on a
 * phone (BlankChatGreeting on iOS): the mascot, a hello and the chat's headline, resting on the
 * composer. `below` holds a new topic chat's working folders and app.
 */
@Composable
fun BlankChatGreeting(headline: String, account: AccountIdentity?, modifier: Modifier = Modifier, below: @Composable () -> Unit = {}) {
    // Rests on the composer; when the keyboard leaves too little room, it scrolls, starting at its foot.
    Box(modifier.fillMaxWidth(), contentAlignment = Alignment.BottomStart) {
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState(), reverseScrolling = true).padding(start = 24.dp, end = 24.dp, bottom = 12.dp)) {
        Mascot(Modifier.width(36.dp))
        Text(
            greeting(account),
            fontFamily = FontFamily.Serif,
            fontSize = 26.sp,
            lineHeight = 32.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(top = 18.dp),
        )
        Text(
            headline,
            fontFamily = FontFamily.Serif,
            fontSize = 34.sp,
            lineHeight = 40.sp,
            letterSpacing = (-0.6).sp,
            color = MaterialTheme.colorScheme.onBackground,
            modifier = Modifier.semantics { heading() },
        )
        Box(Modifier.padding(top = 20.dp)) { below() }
    }
    }
}

/** "Hi Ada," by the first word of the account's name; a guardian with none is "Guardian", and an email or no name "Welcome,". */
@Composable
private fun greeting(account: AccountIdentity?): String {
    val name = account?.name ?: if (account?.guardian == true) stringResource(R.string.guardian) else null
    return BlankChat.firstName(name)?.let { stringResource(R.string.blank_hi, it) } ?: stringResource(R.string.blank_welcome)
}

/**
 * A new topic chat's working folders and app on its blank page: quiet chips, each with its remove
 * button, a dashed Add working folder and a dashed Choose app (NewTopicFolderRow on iOS).
 */
@Composable
fun NewTopicRow(workspace: Workspace, failure: String? = null) {
    val folders by workspace.newFolders.collectAsStateWithLifecycle()
    val app by workspace.newApp.collectAsStateWithLifecycle()
    var pickingFolder by remember { mutableStateOf(false) }
    var pickingApp by remember { mutableStateOf(false) }
    Column {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (folder in folders) {
            FolderChip(folder) { workspace.pickNewFolders(folders.filter { it.id != folder.id }) }
        }
        DashedChip(stringResource(R.string.add_working_folder)) { pickingFolder = true }
        // The app it is with, beside its folders, as on the web.
        val picked = app
        if (picked != null) {
            QuietChip(
                leading = { AppIcon(workspace, picked.id, picked.name, 16.dp) },
                text = picked.name,
                removeLabel = stringResource(R.string.remove_item, picked.name),
                onRemove = { workspace.pickNewApp(null) },
            )
        } else {
            DashedChip(stringResource(R.string.choose_app)) { pickingApp = true }
        }
    }
    // The last first message could not start the chat: why, so the picks can be changed before the next send.
    if (failure != null) {
        Text(
            if (failure.isEmpty()) stringResource(R.string.start_failed) else stringResource(R.string.start_failed_reason, failure),
            fontSize = 13.sp,
            lineHeight = 18.sp,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.padding(top = 10.dp),
        )
    }
    }
    if (pickingFolder) {
        WorkingFolderPicker(workspace.api, onDismiss = { pickingFolder = false }) { folder ->
            workspace.pickNewFolders(workspace.newFolders.value.adding(folder))
        }
    }
    if (pickingApp) {
        AppPicker(workspace, onDismiss = { pickingApp = false }) { workspace.pickNewApp(it) }
    }
}

/** One working folder as a quiet chip: a folder icon, its name, the computer as a small tag, and a remove button. */
@Composable
private fun FolderChip(folder: WorkingFolder, onRemove: () -> Unit) {
    val device = folder.deviceName?.takeIf { folder.isDevice }
    QuietChip(
        leading = { Icon(RomeIcons.Folder, contentDescription = null, modifier = Modifier.size(15.dp)) },
        text = folder.name,
        removeLabel = if (device != null) stringResource(R.string.remove_folder_on, folder.name, device) else stringResource(R.string.remove_item, folder.name),
        onRemove = onRemove,
        tag = device?.let { name ->
            {
                Row(
                    Modifier
                        .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.12f), RoundedCornerShape(4.dp))
                        .padding(horizontal = 5.dp, vertical = 1.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Icon(RomeIcons.Computer, contentDescription = null, modifier = Modifier.size(12.dp))
                    Text(name, fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        },
    )
}

@Composable
private fun QuietChip(
    leading: @Composable () -> Unit,
    text: String,
    removeLabel: String,
    onRemove: () -> Unit,
    tag: (@Composable () -> Unit)? = null,
) {
    val shape = RoundedCornerShape(8.dp)
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    androidx.compose.runtime.CompositionLocalProvider(androidx.compose.material3.LocalContentColor provides sub) {
        Row(
            Modifier
                .heightIn(min = 30.dp)
                .clip(shape)
                .background(elevated().copy(alpha = 0.7f), shape)
                .border(BorderStroke(0.5.dp, hair()), shape)
                .padding(start = 10.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            leading()
            Text(text, fontSize = 13.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.weight(1f, fill = false))
            tag?.invoke()
            Box(
                Modifier.size(30.dp).clip(RoundedCornerShape(6.dp)).clickable(onClick = onRemove).semantics { contentDescription = removeLabel },
                contentAlignment = Alignment.Center,
            ) {
                Icon(RomeIcons.Close, contentDescription = null, modifier = Modifier.size(14.dp))
            }
        }
    }
}

/** A dashed chip with a plus: Add working folder, Choose app. */
@Composable
private fun DashedChip(text: String, onClick: () -> Unit) {
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        Modifier
            .heightIn(min = 30.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick)
            .drawBehind {
                val stroke = 1.dp.toPx()
                drawRoundRect(
                    color = sub.copy(alpha = 0.4f),
                    topLeft = androidx.compose.ui.geometry.Offset(stroke / 2, stroke / 2),
                    size = androidx.compose.ui.geometry.Size(size.width - stroke, size.height - stroke),
                    cornerRadius = CornerRadius(8.dp.toPx()),
                    style = Stroke(width = stroke, pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))),
                )
            }
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(RomeIcons.Add, contentDescription = null, tint = sub, modifier = Modifier.size(15.dp))
        Text(text, fontSize = 13.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, color = sub)
    }
}

/** iOS `Palette.elevated`: white on a light page, a step above the page in the dark. */
@Composable
private fun elevated() = if (isSystemInDarkTheme()) MaterialTheme.colorScheme.surfaceContainer else MaterialTheme.colorScheme.surfaceContainerLowest

/** iOS `Palette.hair`: a hairline around a quiet surface. */
@Composable
private fun hair() = if (isSystemInDarkTheme()) Color.White.copy(alpha = 0.08f) else MaterialTheme.colorScheme.onBackground.copy(alpha = 0.09f)
