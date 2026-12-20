package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive

/**
 * A sheet over the whole app, as iOS presents a page sheet: it rises from the bottom over the
 * dimmed chat, which stays as it was under it, and a drag down or Back closes it. What it shows
 * keeps its own back stack. On a wide window it is Material's widest sheet, centered. Closed
 * from inside ([shown] going null), it lowers before it leaves, still drawing what it showed.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun <T : Any> FullScreenSheet(
    /** What the sheet shows; null closes it. */
    shown: T?,
    onDismiss: () -> Unit,
    /** Whether a drag down may close it: false while it holds edits a drag would drop. */
    canDrag: Boolean = true,
    content: @Composable (T) -> Unit,
) {
    // What it showed, for it to draw while it lowers. Once it is down it leaves composition, so
    // the next opening is a sheet of its own and rises from the bottom whatever this one did.
    var last by remember { mutableStateOf<T?>(null) }
    if (shown != null && shown != last) last = shown
    val value = shown ?: last ?: return
    Sheet(shown, value, onDismiss, canDrag, content) { last = null }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T : Any> Sheet(
    shown: T?,
    value: T,
    onDismiss: () -> Unit,
    canDrag: Boolean,
    content: @Composable (T) -> Unit,
    onLowered: () -> Unit,
) {
    val dragCloses by rememberUpdatedState(canDrag)
    var closing by remember { mutableStateOf(false) }
    // Whether it began to lower: an opening after that raises it again itself.
    val lowering = remember { booleanArrayOf(false) }
    val state = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        // Closed from inside, it always lowers; a drag down only when nothing would be lost.
        confirmValueChange = { it != SheetValue.Hidden || dragCloses || closing },
    )
    LaunchedEffect(shown == null) {
        if (shown != null) {
            // Opened again while it lowered: it rises from where it stopped. A first opening is
            // the sheet's own to raise; a show() asked here too makes it appear without rising.
            if (lowering[0]) {
                lowering[0] = false
                state.show()
            }
            return@LaunchedEffect
        }
        lowering[0] = true
        closing = true
        try {
            // Lowered to the end: a second dismissal as it goes (a tap on the scrim, Back) starts
            // a hide of its own that cuts this one short, and the sheet must still leave.
            while (true) {
                try {
                    state.hide()
                    break
                } catch (e: CancellationException) {
                    // Opened again: this effect ends, and the branch above raises the sheet.
                    ensureActive()
                }
            }
        } finally {
            closing = false
        }
        onLowered()
    }
    // Below the status bar, with a gap that shows the dimmed chat: plainly a sheet over it.
    val top = with(LocalDensity.current) { WindowInsets.statusBars.getTop(this).toDp() } + SHEET_GAP
    val pane = LocalFold.current?.let { Modifier.inPane(it.page) } ?: Modifier
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = pane.padding(top = top),
        sheetState = state,
        // Lowering, it is gone already: nothing to catch on its way down.
        sheetGesturesEnabled = shown != null,
        containerColor = MaterialTheme.colorScheme.background,
        dragHandle = null,
        // The pages inside pad themselves, as full-screen pages do; the sheet is below the status bar already.
        contentWindowInsets = { WindowInsets(0) },
    ) {
        // Back still closes it while a drag may not: as the close button does, it lowers it.
        BackHandler(enabled = !canDrag, onBack = onDismiss)
        Box(Modifier.fillMaxSize().consumeWindowInsets(WindowInsets.statusBars)) {
            // Lowering, it is closed: what it shows takes no more taps (a Save after Cancel), nor
            // offers its controls to accessibility services.
            val lowering = shown == null
            Box(if (lowering) Modifier.clearAndSetSemantics {} else Modifier) { content(value) }
            if (lowering) {
                Box(
                    Modifier.matchParentSize().pointerInput(Unit) {
                        awaitPointerEventScope {
                            while (true) awaitPointerEvent().changes.forEach { it.consume() }
                        }
                    },
                )
            }
        }
    }
}

/** The room above the sheet, under the status bar. */
private val SHEET_GAP = 12.dp
