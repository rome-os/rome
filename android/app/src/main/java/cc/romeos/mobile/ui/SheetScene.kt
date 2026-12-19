package cc.romeos.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.rememberLifecycleOwner
import androidx.navigation3.runtime.NavEntry
import androidx.navigation3.runtime.NavMetadataKey
import androidx.navigation3.runtime.contains
import androidx.navigation3.runtime.metadata
import androidx.navigation3.scene.Scene
import androidx.navigation3.scene.SceneStrategy
import androidx.navigation3.scene.SceneStrategyScope
import androidx.navigation3.ui.NavDisplay

/**
 * What iOS shows as a sheet (a chat's Settings, the app's Settings and their pages): on a phone a
 * page of the shell's back stack like any other, pushed in as [ScreenMotion.page] moves it. On a
 * wide window the same entries show as a card in the middle of the dimmed app instead, as an iPad
 * shows a sheet and Material a dialog on a large screen ([SheetSceneStrategy]).
 */
object Sheet {
    /** Marks an entry as a sheet's page. */
    object Key : NavMetadataKey<Boolean>

    /** A sheet's page: pushed on a phone, in the card on a wide window. */
    val page = ScreenMotion.page + metadata { put(Key, true) }

    /** The card comes and goes as a window does; the screen under it stays still. */
    internal val still = metadata {
        put(NavDisplay.TransitionKey) { EnterTransition.None togetherWith ExitTransition.None }
        put(NavDisplay.PopTransitionKey) { EnterTransition.None togetherWith ExitTransition.None }
        put(NavDisplay.PredictivePopTransitionKey) { EnterTransition.None togetherWith ExitTransition.None }
    }
}

/**
 * On a wide window, the sheet's pages on top of the back stack ([Sheet.page]) show in one card in
 * the middle of the app, over the screen under them, which stays where it is. A page the card
 * opens comes in inside the card as a page does on a phone. Back goes back a page; a tap beside
 * the card calls [onDismiss], which closes the sheet.
 */
class SheetSceneStrategy<T : Any>(private val onDismiss: () -> Unit) : SceneStrategy<T> {
    override fun SceneStrategyScope<T>.calculateScene(entries: List<NavEntry<T>>): Scene<T>? {
        val pages = entries.takeLastWhile { Sheet.Key in it.metadata }
        if (pages.isEmpty() || pages.size == entries.size) return null
        return SheetScene(under = entries[entries.size - pages.size - 1], pages = pages, previousEntries = entries.dropLast(1), onBack = onBack, onDismiss = onDismiss)
    }
}

/**
 * One scene for every page of the sheet, so the card stays open while its pages change: the
 * back stack moves one page at a time, and each scene before it is this one with a page less.
 */
private class SheetScene<T : Any>(
    private val under: NavEntry<T>,
    private val pages: List<NavEntry<T>>,
    override val previousEntries: List<NavEntry<T>>,
    private val onBack: () -> Unit,
    private val onDismiss: () -> Unit,
) : Scene<T> {
    override val key: Any = SheetScene::class

    override val entries: List<NavEntry<T>> = listOf(under) + pages

    override val metadata: Map<String, Any> = Sheet.still

    override val content: @Composable () -> Unit = {
        // The page under the card is not in front: it holds at STARTED, as under a page on a phone,
        // so what waits for it to show (a card's link) waits for the card to close.
        CompositionLocalProvider(LocalLifecycleOwner provides rememberLifecycleOwner(maxLifecycle = Lifecycle.State.STARTED)) {
            under.Content()
        }
        SheetCard(pages, onBack, onDismiss)
    }

    override fun equals(other: Any?): Boolean =
        other is SheetScene<*> && under == other.under && pages == other.pages && previousEntries == other.previousEntries

    override fun hashCode(): Int = (under.hashCode() * 31 + pages.hashCode()) * 31 + previousEntries.hashCode()
}

/** The card, in a window of its own over the app. */
@Composable
private fun <T : Any> SheetCard(pages: List<NavEntry<T>>, onBack: () -> Unit, onDismiss: () -> Unit) {
    // The height the app's window leaves between its system bars, read outside the dialog's own window.
    val density = LocalDensity.current
    val bars = WindowInsets.systemBars
    val room = with(density) { (LocalWindowInfo.current.containerSize.height - bars.getTop(this) - bars.getBottom(this)).toDp() }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnBackPress = false),
    ) {
        // Back in the card's window goes back a page, as on a phone; the last page closes the card.
        BackHandler(onBack = onBack)
        Surface(
            shape = MaterialTheme.shapes.extraLarge,
            modifier = Modifier
                .widthIn(max = DIALOG_WIDTH)
                .heightIn(max = room - DIALOG_MARGIN * 2)
                .fillMaxSize(),
        ) {
            CompositionLocalProvider(LocalInSheetCard provides true) {
                AnimatedContent(
                    targetState = pages.last(),
                    contentKey = { it.contentKey },
                    transitionSpec = {
                        // Forward while the page it leaves is still open under it. A deeper page draws
                        // above a shallower one, however many pages came and went before.
                        val forward = pages.any { it.contentKey == initialState.contentKey }
                        ScreenMotion.push(forward).apply { targetContentZIndex = pages.size.toFloat() }
                    },
                    label = "sheet",
                ) { page -> page.Content() }
            }
        }
    }
}

/**
 * Whether a sheet's page draws in the wide window's card, which stays clear of the system bars,
 * rather than in the app's window. A page keeps its place when the window crosses the width and
 * moves between the two; reading this, it draws again for the window it is in.
 */
val LocalInSheetCard = compositionLocalOf { false }

/** What a sheet's page leaves room for: the app window's system bars and cutout, as a scaffold does, or nothing in the card. */
@Composable
fun sheetInsets(): WindowInsets = if (LocalInSheetCard.current) WindowInsets(0) else ScaffoldDefaults.contentWindowInsets

/** Material's widest dialog. */
private val DIALOG_WIDTH = 560.dp

/** The room the dialog leaves above and below it. */
private val DIALOG_MARGIN = 24.dp
