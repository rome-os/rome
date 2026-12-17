package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.foundation.text.selection.rememberSelectionState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.pointerInput
import kotlinx.coroutines.flow.first

/**
 * Which message is in select mode, if any: the one picked with Select text in its menu, whose text
 * is drawn selectable in place ([SelectableMessage]) until something ends it. One message at a time
 * per list: the chat's ([TextSelection.current]), or a reply chain's over it ([LocalTextSelection]).
 *
 * Select mode ends on a tap on the transcript ([endsTextSelectionOnTap]), Back, Copy or anything
 * else that clears the selection (the composer taking focus does), Select text on another message,
 * the message scrolling out of the list, or its text changing (a reply that streams on).
 */
@Stable
class TextSelection {
    private class Target(val key: String, val text: String)

    private var target by mutableStateOf<Target?>(null)

    val isActive: Boolean get() = target != null

    /** Puts the message of row `key`, reading `text`, in select mode; any other leaves it. */
    fun begin(key: String, text: String) {
        target = Target(key, text)
    }

    fun end() {
        target = null
    }

    /** Ends select mode if the message of row `key` is in it. */
    fun end(key: String) {
        if (target?.key == key) target = null
    }

    /** Whether the message of row `key`, now reading `text`, is in select mode. One whose text changed since is not. */
    fun isSelecting(key: String, text: String): Boolean = target?.let { it.key == key && it.text == text } ?: false

    companion object {
        /** The chat's select mode: one chat is on screen at a time. */
        val current = TextSelection()
    }
}

/** The select mode of the list a bubble is in. */
val LocalTextSelection = staticCompositionLocalOf { TextSelection.current }

/**
 * A message's text: drawn as it is, so a long press opens the message's menu, and selectable in
 * place while the message is in select mode. Select mode opens with the whole text selected, its
 * handles and the text toolbar up; a long press in it then selects a word.
 */
@Composable
fun SelectableMessage(
    key: String,
    text: String,
    colors: TextSelectionColors = LocalTextSelectionColors.current,
    selection: TextSelection = LocalTextSelection.current,
    content: @Composable () -> Unit,
) {
    // The text moves in and out of the selection container without being composed again, so a
    // reply's Markdown keeps its height and its pictures as select mode starts and ends.
    val movable = remember { movableContentOf { inner: @Composable () -> Unit -> inner() } }
    if (!selection.isSelecting(key, text)) {
        movable(content)
        return
    }
    val state = rememberSelectionState()
    CompositionLocalProvider(LocalTextSelectionColors provides colors) {
        SelectionContainer(state) { movable(content) }
    }
    BackHandler { selection.end(key) }
    // Leaving select mode, or the list, ends it: a text that changed is no longer the one picked.
    DisposableEffect(Unit) { onDispose { selection.end(key) } }
    LaunchedEffect(Unit) {
        // The text takes part in the selection once it is laid out in the container, a frame on.
        // Selecting focuses the container, so focus moving on (to the composer) clears it.
        var frames = 0
        while (state.selectedTexts.isEmpty() && frames++ < 10) {
            withFrameNanos {}
            // It throws while the container is not laid out yet.
            runCatching { state.selectAll() }
        }
        if (state.selectedTexts.isNotEmpty()) {
            // Copy, a tap in the text or focus moving on clears the selection.
            snapshotFlow { state.selectedTexts.isEmpty() }.first { it }
        }
        selection.end(key)
    }
}

/**
 * A tap anywhere on the transcript ends select mode. A scroll, a long press (which selects a word
 * in the message) and a handle's drag do not; the handles and the text toolbar are windows of their
 * own, out of the transcript's reach.
 */
fun Modifier.endsTextSelectionOnTap(selection: TextSelection = TextSelection.current): Modifier = pointerInput(selection) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        if (!selection.isActive) return@awaitEachGesture
        val tapped = withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) { isTap(down) }
        if (tapped == true) selection.end()
    }
}

/** Whether the press from `down` lifts before it moves past the touch slop. */
private suspend fun AwaitPointerEventScope.isTap(down: PointerInputChange): Boolean {
    while (true) {
        val change = awaitPointerEvent(PointerEventPass.Initial).changes.firstOrNull { it.id == down.id } ?: return false
        if (!change.pressed) return true
        if ((change.position - down.position).getDistance() > viewConfiguration.touchSlop) return false
    }
}
