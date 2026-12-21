package cc.romeos.mobile.ui

import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.AnchoredDraggableDefaults
import androidx.compose.foundation.gestures.AnchoredDraggableState
import androidx.compose.foundation.gestures.DraggableAnchors
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.anchoredDraggable
import androidx.compose.foundation.gestures.animateTo
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DrawerValue.Closed
import androidx.compose.material3.DrawerValue.Open
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.produceIn
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

private val slide = CubicBezierEasing(0.2f, 0f, 0f, 1f)
internal suspend fun AnchoredDraggableState<DrawerValue>.openMenu() = animateTo(Open, tween(300, easing = slide))
internal suspend fun AnchoredDraggableState<DrawerValue>.closeMenu() = animateTo(Closed, tween(260, easing = slide))

@Composable
internal fun RevealDrawer(
    state: AnchoredDraggableState<DrawerValue>,
    gesturesEnabled: Boolean,
    drawerContent: @Composable () -> Unit,
    content: @Composable (drawerVisible: Boolean) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val visible by remember(state) {
        derivedStateOf { state.targetValue == Open || state.settledValue == Open || state.offset > 0f }
    }
    val close: () -> Unit = { scope.launch { state.closeMenu() } }
    val fling = AnchoredDraggableDefaults.flingBehavior(state, animationSpec = tween(210, easing = slide))
    BoxWithConstraints(
        Modifier.fillMaxSize().clipToBounds()
            .anchoredDraggable(state, Orientation.Horizontal, enabled = gesturesEnabled, flingBehavior = fling),
    ) {
        val width = (maxWidth - 72.dp).coerceIn(0.dp, 340.dp)
        val title = stringResource(R.string.chat_menu)
        val covered = Modifier.focusProperties { canFocus = false }.clearAndSetSemantics {}
        val menu = if (visible) Modifier.semantics {
            paneTitle = title
            dismiss {
                close()
                true
            }
        } else covered
        // Keep the list composed for its scroll position and read tracking, but a covered row
        // must never receive a tap or keyboard focus through the chat.
        Box(
            Modifier.width(width).fillMaxHeight()
                .onSizeChanged { size ->
                    val anchors = DraggableAnchors {
                        Closed at 0f
                        Open at size.width.toFloat()
                    }
                    state.updateAnchors(anchors, state.targetValue)
                }
                .layout { measurable, constraints ->
                    val list = measurable.measure(constraints)
                    layout(list.width, list.height) { if (visible) list.place(0, 0) }
                }
                .then(menu),
        ) { drawerContent() }

        Box(
            Modifier.fillMaxSize()
                .offset { IntOffset(state.requireOffset().roundToInt(), 0) }
                .graphicsLayer { shadowElevation = 12.dp.toPx() * state.progress(Closed, Open) },
        ) {
            Box(Modifier.fillMaxSize().then(if (visible) covered else Modifier)) { content(visible) }
            if (visible) {
                val label = stringResource(R.string.close_menu)
                Box(
                    Modifier.fillMaxSize().semantics { contentDescription = label }.clickable(
                        interactionSource = null,
                        indication = null,
                        onClick = close,
                    ),
                )
            }
        }
        // Register after the page so Back dismisses the drawer before popping Search.
        PredictiveBackHandler(enabled = visible) { progress ->
            try {
                // A resize can restart the drag. The gesture's flow can only be collected once.
                coroutineScope {
                    val events = progress.produceIn(this).receiveAsFlow()
                    val start = state.progress(Closed, Open)
                    var remaining = start
                    state.anchoredDrag { anchors ->
                        val width = anchors.positionOf(Open)
                        dragTo(width * remaining)
                        events.collect { event ->
                            remaining = start * (1f - event.progress)
                            dragTo(width * remaining)
                        }
                    }
                }
            } catch (_: CancellationException) {
                scope.launch { state.openMenu() }
                return@PredictiveBackHandler
            }
            close()
        }
    }
}
