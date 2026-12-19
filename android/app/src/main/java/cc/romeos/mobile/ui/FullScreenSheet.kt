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
    val dragCloses by rememberUpdatedState(canDrag)
    val last = remember { Last<T>() }
    val state = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        // Closed from inside, it always lowers; a drag down only when nothing would be lost.
        confirmValueChange = { it != SheetValue.Hidden || dragCloses || last.closing },
    )
    if (shown != null) last.value = shown
    var lowered by remember { mutableStateOf(shown == null) }
    val latest by rememberUpdatedState(shown)
    LaunchedEffect(shown == null) {
        if (shown != null) {
            lowered = false
        } else if (!lowered) {
            try {
                last.closing = true
                state.hide()
            } finally {
                last.closing = false
                // However the lowering ends (a finger that caught it too), the sheet leaves, unless
                // it was opened again meanwhile: then the branch above raises it.
                if (latest == null) {
                    lowered = true
                    last.value = null
                } else {
                    last.reopened = true
                }
            }
        }
    }
    // Opened again before it was down: it rises from where the lowering stopped. Its own effect,
    // as the cut-short lowering may end after the opening's effect has run.
    LaunchedEffect(last.reopened) {
        if (!last.reopened) return@LaunchedEffect
        state.show()
        last.reopened = false
    }
    val current = shown ?: last.value.takeUnless { lowered } ?: return
    // Below the status bar, with a gap that shows the dimmed chat: plainly a sheet over it.
    val top = with(LocalDensity.current) { WindowInsets.statusBars.getTop(this).toDp() } + SHEET_GAP
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        modifier = Modifier.padding(top = top),
        sheetState = state,
        containerColor = MaterialTheme.colorScheme.background,
        dragHandle = null,
        // The pages inside pad themselves, as full-screen pages do; the sheet is below the status bar already.
        contentWindowInsets = { WindowInsets(0) },
    ) {
        // Back still closes it while a drag may not: as the close button does, it lowers it.
        BackHandler(enabled = !canDrag, onBack = onDismiss)
        Box(Modifier.fillMaxSize().consumeWindowInsets(WindowInsets.statusBars)) { content(current) }
    }
}

/** The room above the sheet, under the status bar. */
private val SHEET_GAP = 12.dp

/** What the sheet showed last, for it to draw while it lowers. */
private class Last<T : Any> {
    var value: T? = null
    var closing = false
    var reopened by mutableStateOf(false)
}
