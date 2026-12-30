package cc.romeos.mobile.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuGroup
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenuPopup
import androidx.compose.material3.DropdownMenuPopupPositionProvider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.PopupProperties
import kotlin.math.roundToInt

/** One choice of a menu. A destructive one is drawn in the error color; a [checked] one, the current of a few, has a check after it. */
class MenuAction(
    val label: String,
    val icon: ImageVector? = null,
    val destructive: Boolean = false,
    val checked: Boolean? = null,
    /** Off when it cannot be done now, such as a photo when four are picked: shown dimmed. */
    val enabled: Boolean = true,
    /** Smaller and muted after the label: the model behind Auto. */
    val detail: String? = null,
    /** Opens more choices in the menu itself, which stays. */
    val opensInPlace: Boolean = false,
    val onClick: () -> Unit,
)

/**
 * The app's menu, as Material 3 Expressive draws a vertical menu: one rounded surface, an optional
 * label on top, the choices with rounded corners of their own. [apart] choices, when there are
 * any, go in a second group under the first, [MenuAnchorGap] below it (a reply's Report). It opens
 * [MenuAnchorGap] off its parent, below it when it fits, else above, so put it in a `Box` with
 * what opens it. A choice closes the menu, then runs.
 */
@Composable
fun RomeMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    actions: List<MenuAction>,
    label: String? = null,
    apart: List<MenuAction> = emptyList(),
    properties: PopupProperties = MenuDefaults.DefaultMenuProperties,
) = RomeMenu(expanded, onDismiss, listOf(actions, apart), label, properties)

/** [RomeMenu] with any number of groups, each apart from the one above it, as an app's menu groups its entries. Empty groups are left out. */
@Composable
fun RomeMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    groups: List<List<MenuAction>>,
    label: String? = null,
    properties: PopupProperties = MenuDefaults.DefaultMenuProperties,
) {
    val density = LocalDensity.current
    val position = remember(density) {
        AnchoredMenuPosition(gap = with(density) { MenuAnchorGap.roundToPx() }, margin = with(density) { MenuWindowMargin.roundToPx() })
    }
    val groups = groups.filter { it.isNotEmpty() }
    // Taller than the window, as a chat's on a phone held sideways, it scrolls: Material's popup does not.
    val tallest = LocalWindowInfo.current.containerDpSize.height - MenuWindowMargin * 2
    val scrolling = Modifier.heightIn(max = tallest).verticalScroll(rememberScrollState())
    DropdownMenuPopup(expanded = expanded, onDismissRequest = onDismiss, modifier = scrolling, popupPositionProvider = position, properties = properties) {
        groups.forEachIndexed { index, group ->
            if (index > 0) Spacer(Modifier.height(MenuAnchorGap))
            DropdownMenuGroup(shapes = MenuDefaults.groupShape(index, groups.size)) {
                val labelled = index == 0 && label != null
                if (labelled) {
                    MenuDefaults.DropdownMenuGroupLabel {
                        Text(
                            label.orEmpty(),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 220.dp).padding(end = 12.dp),
                        )
                    }
                }
                group.forEachIndexed { at, action -> MenuItem(action, itemShape(at, group.size, labelled), onDismiss) }
            }
        }
    }
}

/** One choice: a destructive one in the error color, a checked one with a check after it. */
@Composable
internal fun MenuItem(action: MenuAction, shape: Shape, onDismiss: () -> Unit) {
    val activate = {
        if (!action.opensInPlace) onDismiss()
        action.onClick()
    }
    DropdownMenuItem(
        onClick = activate,
        text = {
            if (action.detail == null) {
                Text(action.label)
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text(action.label, maxLines = 1, modifier = Modifier.alignByBaseline())
                    Text(
                        action.detail,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false).alignByBaseline(),
                    )
                }
            }
        },
        shape = shape,
        enabled = action.enabled,
        // Material's grouped menu exposes even a plain action as an unchecked choice.
        modifier = Modifier.clearAndSetSemantics {
            role = Role.Button
            contentDescription = listOfNotNull(action.label, action.detail).joinToString(" ")
            action.checked?.let { selected = it }
            if (!action.enabled) disabled()
            onClick {
                if (action.enabled) activate()
                action.enabled
            }
        },
        // No tint of its own: the item's colors dim it with the label when the item is off.
        leadingIcon = action.icon?.let { icon -> { Icon(icon, contentDescription = null) } },
        trailingContent = when {
            action.checked == true -> {
                { Icon(RomeIcons.Check, contentDescription = null, tint = MaterialTheme.colorScheme.primary) }
            }
            action.opensInPlace -> {
                { Icon(RomeIcons.ChevronDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
            else -> null
        },
        colors = if (action.destructive) {
            MenuDefaults.itemColors(textColor = MaterialTheme.colorScheme.error, leadingIconColor = MaterialTheme.colorScheme.error)
        } else {
            MenuDefaults.itemColors(leadingIconColor = MaterialTheme.colorScheme.onSurfaceVariant)
        },
    )
}

/**
 * Space between a menu and what opened it. Material 3 states no number for it; its vertical menu
 * figures draw the menu 2 dp off the button, the same as the gap between a menu's groups.
 */
internal val MenuAnchorGap = 2.dp

/** The least space between a menu and the window's edge. */
private val MenuWindowMargin = 8.dp

/**
 * Puts a menu [gap] below its anchor, or [gap] above it when it does not fit below; its start edge
 * on the anchor's start edge, or its end on the anchor's end when that does not fit. Material's own
 * placement keeps 48 dp from the window's top and bottom, which pushed a menu opened from the
 * composer well above its button.
 */
internal class AnchoredMenuPosition(private val gap: Int, private val margin: Int) : DropdownMenuPopupPositionProvider {
    override var transformOrigin by mutableStateOf(TransformOrigin.Center)
        private set

    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset {
        val width = popupContentSize.width
        val height = popupContentSize.height
        val below = anchorBounds.bottom + gap
        val above = anchorBounds.top - gap - height
        val y = when {
            below + height <= windowSize.height - margin -> below
            above >= margin -> above
            else -> (windowSize.height - margin - height).coerceAtLeast(margin)
        }
        val ltr = layoutDirection == LayoutDirection.Ltr
        val startAligned = if (ltr) anchorBounds.left else anchorBounds.right - width
        val endAligned = if (ltr) anchorBounds.right - width else anchorBounds.left
        val fits = { x: Int -> x >= margin && x + width <= windowSize.width - margin }
        val x = when {
            fits(startAligned) -> startAligned
            fits(endAligned) -> endAligned
            else -> startAligned.coerceIn(margin, maxOf(margin, windowSize.width - margin - width))
        }
        transformOrigin = TransformOrigin(
            pivotFractionX = if (width == 0) 0.5f else ((anchorBounds.center.x - x).toFloat() / width).coerceIn(0f, 1f),
            pivotFractionY = if (y >= anchorBounds.bottom) 0f else 1f,
        )
        return IntOffset(x, y)
    }
}

/** An item's corners by where it sits in its group: a label above it takes the group's top corners. */
@Composable
internal fun itemShape(index: Int, count: Int, labelled: Boolean): Shape {
    val first = index == 0 && !labelled
    val last = index == count - 1
    return when {
        first && last -> MenuDefaults.standaloneItemShape
        first -> MenuDefaults.leadingItemShape
        last -> MenuDefaults.trailingItemShape
        else -> MenuDefaults.middleItemShape
    }
}

/** Where the finger last went down on an element, so a long-press menu opens there. */
@Stable
class PressPoint {
    var at by mutableStateOf(Offset.Zero)
        internal set
}

@Composable
fun rememberPressPoint() = remember { PressPoint() }

/** Notes where each press starts, without taking the press from what handles it. */
fun Modifier.notePress(point: PressPoint): Modifier = pointerInput(point) {
    awaitEachGesture {
        point.at = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial).position
    }
}

/** A menu that opens where the element was pressed. Put it in the element's `Box`. */
@Composable
fun PressMenu(point: PressPoint, expanded: Boolean, onDismiss: () -> Unit, actions: List<MenuAction>, apart: List<MenuAction> = emptyList()) =
    PressMenu(point, expanded, onDismiss, listOf(actions, apart))

/** [PressMenu] with any number of groups. */
@Composable
fun PressMenu(point: PressPoint, expanded: Boolean, onDismiss: () -> Unit, groups: List<List<MenuAction>>) {
    Box(Modifier.offset { IntOffset(point.at.x.roundToInt(), point.at.y.roundToInt()) }) {
        RomeMenu(expanded, onDismiss, groups)
    }
}
