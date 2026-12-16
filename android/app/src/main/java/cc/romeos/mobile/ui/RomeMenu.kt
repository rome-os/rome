package cc.romeos.mobile.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.DropdownMenuGroup
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenuPopup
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/** One choice of a menu. A destructive one is drawn in the error color. */
class MenuAction(
    val label: String,
    val icon: ImageVector? = null,
    val destructive: Boolean = false,
    val onClick: () -> Unit,
)

/** A run of choices under an optional label; groups stand apart with a gap between them. */
class MenuSection(val label: String? = null, val actions: List<MenuAction>)

/**
 * The app's menu, as Material 3 Expressive draws one: each section a rounded group, the groups
 * apart, the choices with rounded corners of their own. It opens at its parent, so put it in a
 * `Box` with what opens it. A choice closes the menu, then runs.
 */
@Composable
fun RomeMenu(expanded: Boolean, onDismiss: () -> Unit, sections: List<MenuSection>) {
    val shown = sections.filter { it.actions.isNotEmpty() || it.label != null }
    DropdownMenuPopup(expanded = expanded, onDismissRequest = onDismiss) {
        shown.forEachIndexed { index, section ->
            if (index > 0) Spacer(Modifier.height(MenuDefaults.GroupSpacing))
            DropdownMenuGroup(shapes = MenuDefaults.groupShape(index, shown.size)) {
                section.label?.let { label ->
                    MenuDefaults.DropdownMenuGroupLabel {
                        Text(
                            label,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 220.dp).padding(end = 12.dp),
                        )
                    }
                }
                section.actions.forEachIndexed { at, action ->
                    val tint = if (action.destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant
                    DropdownMenuItem(
                        onClick = {
                            onDismiss()
                            action.onClick()
                        },
                        text = { Text(action.label) },
                        shape = itemShape(at, section.actions.size, labelled = section.label != null),
                        leadingIcon = action.icon?.let { icon -> { Icon(icon, contentDescription = null, tint = tint) } },
                        colors = if (action.destructive) {
                            MenuDefaults.itemColors(textColor = MaterialTheme.colorScheme.error, leadingIconColor = MaterialTheme.colorScheme.error)
                        } else {
                            MenuDefaults.itemColors()
                        },
                    )
                }
            }
        }
    }
}

/** An item's corners by where it sits in its group: a label above it takes the group's top corners. */
@Composable
private fun itemShape(index: Int, count: Int, labelled: Boolean): Shape {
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
fun PressMenu(point: PressPoint, expanded: Boolean, onDismiss: () -> Unit, sections: List<MenuSection>) {
    Box(Modifier.offset { IntOffset(point.at.x.roundToInt(), point.at.y.roundToInt()) }) {
        RomeMenu(expanded, onDismiss, sections)
    }
}
