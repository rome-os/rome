package cc.romeos.mobile.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat

/**
 * A page over the whole app in a window of its own, as Material's full-screen dialog: what
 * iOS shows as a sheet (a chat's Settings, the working folder picker). It draws under the
 * system bars, whose icons follow the theme, and Back closes it unless its content handles
 * Back itself. On a wide window it is a card in the middle of the dimmed app instead, as an
 * iPad shows a sheet and Material a dialog on a large screen; a tap beside it closes it.
 */
@Composable
fun FullScreenDialog(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    val wide = LocalWide.current
    // The height the app's window leaves between its system bars, read outside the dialog's own window.
    val density = LocalDensity.current
    val bars = WindowInsets.systemBars
    val room = with(density) { (LocalWindowInfo.current.containerSize.height - bars.getTop(this) - bars.getBottom(this)).toDp() }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = wide),
    ) {
        if (wide) {
            Surface(
                shape = MaterialTheme.shapes.extraLarge,
                modifier = Modifier.widthIn(max = DIALOG_WIDTH).heightIn(max = room - DIALOG_MARGIN * 2).fillMaxSize(),
            ) { content() }
            return@Dialog
        }
        val view = LocalView.current
        val dark = isSystemInDarkTheme()
        SideEffect {
            (view.parent as? DialogWindowProvider)?.window?.let { window ->
                WindowCompat.getInsetsController(window, view).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
            }
        }
        content()
    }
}

/** Material's widest dialog. */
private val DIALOG_WIDTH = 560.dp

/** The room the dialog leaves above and below it. */
private val DIALOG_MARGIN = 24.dp
