package cc.romeos.mobile.ui

import androidx.annotation.StringRes
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.Row as TranscriptRow
import cc.romeos.mobile.chat.ShareLink
import cc.romeos.mobile.chat.ShareTurns

/**
 * Share mode of one chat: the guardian picks whole turns, as on iOS (`ChatShareFlow`), and makes
 * a public link of them ([ShareLink]) or an image on this phone (docs/domains/chats.md#share-image).
 * `turns` are the chat's as it shows them now.
 */
@Stable
class ShareMode(val link: ShareLink, private val turns: () -> ShareTurns) {
    /** The turns picked; null outside share mode. */
    var picked by mutableStateOf<Set<String>?>(null)
        private set

    /** The image is being drawn. Any change to the picks stops it. */
    var drawing by mutableStateOf(false)
        private set

    private var imageError by mutableStateOf<Int?>(null)

    /** Why the last link or image was not made, over the buttons. */
    val error: Int? get() = imageError ?: link.error

    /** The image made, up in its preview over share mode. */
    var image by mutableStateOf<ChatImage?>(null)

    val selecting: Boolean get() = picked != null

    /** Share mode with `turn` picked, or none yet. */
    fun begin(turn: String?) {
        link.begin()
        pick(setOfNotNull(turn))
    }

    fun toggle(turn: String) {
        val now = picked ?: return
        pick(if (turn in now) now - turn else now + turn)
    }

    fun cancel() {
        if (selecting) pick(null)
    }

    private fun pick(turns: Set<String>?) {
        picked = turns
        drawing = false
        imageError = null
        link.pick(if (turns.isNullOrEmpty()) emptyList() else this.turns().inOrder(turns))
    }

    fun createLink(agentName: String?) {
        imageError = null
        link.create(agentName)
    }

    fun createImage() {
        imageError = null
        link.clearError()
        drawing = true
    }

    fun made(image: ChatImage) {
        drawing = false
        this.image = image
    }

    fun failed(@StringRes why: Int) {
        drawing = false
        imageError = why
    }
}

/** Where a turn's check circle goes: beside the guardian's bubble, left of a reply that moves over, or on a card's corner. */
private enum class CirclePlace { Beside, Shift, Corner }

private fun circlePlace(row: TranscriptRow) = when (row) {
    is TranscriptRow.UserText -> CirclePlace.Beside
    is TranscriptRow.AgentText -> CirclePlace.Shift
    else -> CirclePlace.Corner
}

/**
 * A transcript row in share mode: its turn's check circle on the first row, a soft tint while
 * picked, and a tap anywhere on it toggles the turn. Nothing inside the row acts meanwhile, and
 * the row keeps its size, so the transcript holds still. `gap` is the space above the row and
 * `side` the list's padding, which the tint runs over.
 */
@Composable
fun ShareRow(share: ShareMode, turns: ShareTurns, row: TranscriptRow, gap: Dp, side: Dp, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val selecting = share.selecting
    val turn = if (selecting) turns.turnOfRow[row.key] else null
    val lead = turn != null && row.key in turns.leadRows
    val on = turn != null && share.picked?.contains(turn) == true
    val place = circlePlace(row)
    val shift by animateDpAsState(if (lead && place == CirclePlace.Shift) 34.dp else 0.dp, label = "share")
    val soft = surfaceColors().primarySoft
    val tint = soft.copy(alpha = soft.alpha * 0.6f)
    Box(
        Modifier
            .fillMaxWidth()
            .drawBehind {
                if (!on) return@drawBehind
                // The first row's tint starts at its own top; later rows reach up over their gap, so a turn reads as one block.
                val top = if (lead) gap.toPx() else 0f
                drawRect(tint, Offset(-side.toPx(), top), Size(size.width + 2 * side.toPx(), size.height - top))
            }
            .padding(top = gap)
            .then(modifier),
    ) {
        Box(Modifier.offset { IntOffset(shift.roundToPx(), 0) }.then(if (selecting) Modifier.clearAndSetSemantics { } else Modifier)) { content() }
        if (selecting) {
            if (lead) CheckCircle(on, place)
            val label = stringResource(R.string.select_turn)
            Box(
                Modifier
                    .matchParentSize()
                    // One element per turn for TalkBack, on its first row: the others lose their click's too.
                    .then(if (lead) Modifier else Modifier.clearAndSetSemantics { })
                    .clickable(interactionSource = null, indication = null) { if (turn != null) share.toggle(turn) }
                    .semantics {
                        if (lead) {
                            contentDescription = label
                            role = Role.Checkbox
                            selected = on
                        }
                    },
            )
        }
    }
}

@Composable
private fun BoxScope.CheckCircle(on: Boolean, place: CirclePlace) {
    val at = if (place == CirclePlace.Corner) Modifier.align(Alignment.TopStart).offset((-8).dp, (-8).dp) else Modifier.align(Alignment.CenterStart).offset(x = 4.dp)
    ShareCheck(on, at, solid = place == CirclePlace.Corner)
}

/** Share mode's check: an empty ring, or filled with a check. `solid` hides what lies under the ring. */
@Composable
internal fun ShareCheck(on: Boolean, modifier: Modifier = Modifier, solid: Boolean = false) {
    val colors = MaterialTheme.colorScheme
    Box(
        modifier.size(22.dp)
            .background(if (on) colors.primary else if (solid) colors.background else Color.Transparent, CircleShape)
            .then(if (on) Modifier else Modifier.border(1.5.dp, colors.outline, CircleShape)),
        contentAlignment = Alignment.Center,
    ) {
        if (on) Icon(RomeIcons.Check, contentDescription = null, tint = colors.onPrimary, modifier = Modifier.size(16.dp))
    }
}

/** Over the chat's header in share mode: Cancel, and how many turns are picked. */
@Composable
fun ShareBar(share: ShareMode, modifier: Modifier = Modifier) {
    val page = MaterialTheme.colorScheme.background
    Box(
        modifier
            .fillMaxWidth()
            .background(Brush.verticalGradient(0f to page.copy(alpha = 0.98f), 0.6f to page.copy(alpha = 0.9f), 1f to page.copy(alpha = 0f)))
            .statusBarsPadding()
            .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 20.dp),
    ) {
        Capsule(onClick = share::cancel) { Text(stringResource(R.string.action_cancel), style = MaterialTheme.typography.titleSmall) }
        Capsule(Modifier.align(Alignment.Center).semantics { heading() }) {
            Text(stringResource(R.string.selected_count, share.picked?.size ?: 0), style = MaterialTheme.typography.titleSmall)
        }
    }
}

@Composable
private fun Capsule(modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, content: @Composable () -> Unit) {
    val tap = if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier
    Surface(shape = CircleShape, color = surfaceColors().glass, border = BorderStroke(0.5.dp, surfaceColors().hair), shadowElevation = 2.dp, modifier = modifier) {
        Box(tap.heightIn(min = 44.dp).padding(horizontal = 16.dp), contentAlignment = Alignment.Center) { content() }
    }
}

/** Over the composer in share mode: the files that go with a link, then Create link and Create image, which is off while nothing picked can be drawn (`drawable`). */
@Composable
fun ShareFooter(share: ShareMode, drawable: Boolean, agentName: String?, modifier: Modifier = Modifier) {
    val link = share.link
    val page = MaterialTheme.colorScheme
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        share.error?.let {
            Surface(shape = CircleShape, color = surfaceColors().elevated, shadowElevation = 2.dp) {
                Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp))
            }
        }
        ShareFilesRow(link, enabled = !link.creating && !share.drawing, Modifier.widthIn(max = ACTIONS_WIDTH))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.widthIn(max = ACTIONS_WIDTH)) {
            val size = Modifier.weight(1f).heightIn(min = 52.dp)
            // Off, Material's buttons let the rows under them show through.
            val off = page.onSurface.copy(alpha = 0.12f).compositeOver(page.background)
            FilledTonalButton(
                onClick = { share.createLink(agentName) },
                enabled = !share.picked.isNullOrEmpty() && !link.listing && !link.creating && !share.drawing,
                shapes = ButtonDefaults.shapes(),
                colors = ButtonDefaults.filledTonalButtonColors(disabledContainerColor = off),
                contentPadding = ACTION_PADDING,
                modifier = size.testTag("share-link"),
            ) {
                if (link.creating) ActionSpinner()
                Text(stringResource(R.string.create_link), style = MaterialTheme.typography.titleMedium)
            }
            Button(
                onClick = share::createImage,
                enabled = drawable && !link.creating && !share.drawing,
                shapes = ButtonDefaults.shapes(),
                colors = ButtonDefaults.buttonColors(disabledContainerColor = off),
                contentPadding = ACTION_PADDING,
                modifier = size.testTag("share-image"),
            ) {
                if (share.drawing) ActionSpinner()
                Text(stringResource(if (share.drawing) R.string.creating_image else R.string.create_image), style = MaterialTheme.typography.titleMedium)
            }
        }
    }
}

private val ACTIONS_WIDTH = 480.dp
private val ACTION_PADDING = PaddingValues(horizontal = 12.dp, vertical = 8.dp)

@Composable
private fun ActionSpinner() = CircularProgressIndicator(Modifier.padding(end = 10.dp).size(18.dp), strokeWidth = 2.dp)
