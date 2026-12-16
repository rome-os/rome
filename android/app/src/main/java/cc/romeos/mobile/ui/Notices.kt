package cc.romeos.mobile.ui

import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.staticCompositionLocalOf

/**
 * The open Rome's short notices ("Couldn't open this file", "Loading file…"), shown as a Snackbar
 * by the screen on top: the chat above its composer, the Agent page at its foot.
 */
val LocalNotices = staticCompositionLocalOf { SnackbarHostState() }
