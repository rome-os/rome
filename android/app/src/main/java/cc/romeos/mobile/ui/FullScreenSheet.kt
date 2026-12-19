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
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp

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
    // What it showed, kept while it lowers; each opening after it left is a sheet of its own,
    // so it rises from the bottom whatever the last one did.
    var kept by remember { mutableStateOf<Kept<T>?>(null) }
    if (shown != null) {
        val now = kept
        if (now == null) kept = Kept(shown) else now.value = shown
    }
    val sheet = kept ?: return
    key(sheet) {
        Sheet(shown, sheet, onDismiss, canDrag, content) { if (kept === sheet) kept = null }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T : Any> Sheet(
    shown: T?,
    sheet: Kept<T>,
    onDismiss: () -> Unit,
    canDrag: Boolean,
    content: @Composable (T) -> Unit,
    onLowered: () -> Unit,
) {
    val dragCloses by rememberUpdatedState(canDrag)
    var closing by remember { mutableStateOf(false) }
    val state = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        // Closed from inside, it always lowers; a drag down only when nothing would be lost.
        confirmValueChange = { it != SheetValue.Hidden || dragCloses || closing },
    )
    LaunchedEffect(shown == null) {
        if (shown != null) {
            // Opened again while it lowered: it rises from where it stopped. (On the first
            // opening the sheet rises by itself; asking again changes nothing.)
            state.show()
            return@LaunchedEffect
        }
        closing = true
        try {
            state.hide()
        } finally {
            closing = false
        }
        onLowered()
    }
    // Below the status bar, with a gap that shows the dimmed chat: plainly a sheet over it.
    val top = with(LocalDensity.current) { WindowInsets.statusBars.getTop(this).toDp() } + SHEET_GAP
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = Modifier.padding(top = top),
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
        Box(Modifier.fillMaxSize().consumeWindowInsets(WindowInsets.statusBars)) { content(sheet.value) }
    }
}

/** The room above the sheet, under the status bar. */
private val SHEET_GAP = 12.dp

/** What one opening of the sheet shows, kept for it to draw while it lowers. */
private class Kept<T : Any>(first: T) {
    var value by mutableStateOf(first)
}
