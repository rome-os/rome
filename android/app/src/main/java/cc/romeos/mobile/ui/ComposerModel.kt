package cc.romeos.mobile.ui

import android.view.WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM
import android.view.WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuGroup
import androidx.compose.material3.DropdownMenuPopup
import androidx.compose.material3.DropdownMenuPopupPositionProvider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.PopupProperties
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.ChatModelChoice
import cc.romeos.mobile.chat.ChatStore
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.AiAccount
import cc.romeos.mobile.net.ModelOptions

/** A Concierge chat's model in its composer, and whether the menu of the ones to pick is open. */
@Stable
class ComposerModel(private val store: ChatStore, private val workspace: Workspace) {
    var open by mutableStateOf(false)
        private set
    /** "More models" was opened, in this opening of the menu. */
    var more by mutableStateOf(false)
        private set

    /** Read again each time it opens: a login changes which models run, and another device may have picked one for this chat. */
    fun open() {
        workspace.readModels()
        store.readChat()
        more = false
        open = true
    }

    fun close() {
        open = false
    }

    fun showMore() {
        more = true
    }

    /** The marked row is sent too: another device may have changed the model since the mark was read. */
    fun pick(id: String) = store.pickModel(id)
}

@Composable
fun rememberComposerModel(store: ChatStore, workspace: Workspace): ComposerModel {
    // The list is read each time a chat comes on screen.
    LifecycleResumeEffect(store) {
        if (store.concierge && !store.blank) workspace.readModels()
        onPauseOrDispose { }
    }
    return remember(store) { ComposerModel(store, workspace) }
}

/** What the chat runs; null until it is read, since it would name the wrong model. */
@Composable
private fun modelChoice(store: ChatStore, options: ModelOptions?): ChatModelChoice? {
    val state by store.state.collectAsStateWithLifecycle()
    val session = state.chat ?: return null
    return remember(session, state.pickingModel, options) { ChatModelChoice.of(session, state.pickingModel, options) }
}

/**
 * The chat's model in the composer's row of controls, while the field is open: on Auto only the
 * logo of the provider that runs, else the model's name, cut when the row is short of room. It
 * opens [ComposerModelMenu].
 */
@Composable
fun ComposerModelButton(model: ComposerModel, store: ChatStore, workspace: Workspace, modifier: Modifier = Modifier) {
    val options by workspace.modelOptions.collectAsStateWithLifecycle()
    val choice = modelChoice(store, options) ?: return
    val label = stringResource(R.string.model)
    val auto = stringResource(R.string.model_auto)
    val name = choice.name?.let { argText(it) } ?: auto
    val value = if (choice.isAuto && choice.autoName != null) "$auto (${choice.autoName})" else name
    val open = { model.open() }
    val fade = MaterialTheme.motionScheme.fastEffectsSpec<Float>()
    // Null on Auto: only the provider's mark shows.
    AnimatedContent(
        targetState = if (choice.isAuto) null else name,
        transitionSpec = { fadeIn(fade) togetherWith fadeOut(fade) },
        contentAlignment = Alignment.CenterEnd,
        label = "model",
        modifier = modifier
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = open)
            .clearAndSetSemantics {
                role = Role.Button
                contentDescription = label
                stateDescription = value
                onClick { open(); true }
            },
    ) { picked ->
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
            modifier = Modifier.height(36.dp).widthIn(min = 44.dp).padding(horizontal = 10.dp),
        ) {
            val scheme = MaterialTheme.colorScheme
            if (picked == null) {
                Icon(providerMark(choice.autoProvider), contentDescription = null, tint = if (model.open) scheme.onSurface else scheme.outline, modifier = Modifier.size(16.dp))
            } else {
                Text(
                    picked,
                    style = MaterialTheme.typography.labelLarge,
                    color = if (model.open) scheme.onSurface else scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                val turn by animateFloatAsState(if (model.open) 0f else 180f, MaterialTheme.motionScheme.fastSpatialSpec(), label = "chevron")
                Icon(RomeIcons.ChevronDown, contentDescription = null, tint = scheme.outline, modifier = Modifier.padding(start = 2.dp).size(16.dp).rotate(turn))
            }
        }
    }
}

/** The logo of a provider; a plain sparkle for one with no logo here. */
@Composable
private fun providerMark(provider: String?): ImageVector = when (AiAccount.of(provider)) {
    AiAccount.ChatGpt -> ImageVector.vectorResource(R.drawable.chatgpt_mark)
    AiAccount.Claude -> ImageVector.vectorResource(R.drawable.claude_mark)
    null -> RomeIcons.Sparkles
}

/**
 * The models to pick, over the composer, at its end: Auto, then the common ones, with the rest
 * under "More models". Put it at the composer's top end corner, which it opens above.
 */
@Composable
fun ComposerModelMenu(model: ComposerModel, store: ChatStore, workspace: Workspace, shown: Boolean, modifier: Modifier = Modifier) {
    val options by workspace.modelOptions.collectAsStateWithLifecycle()
    val choice = modelChoice(store, options)
    // It goes with its button, and once the guardian types on.
    val text = store.composer.text
    val offered = shown && choice != null
    LaunchedEffect(offered, text) { model.close() }

    val density = LocalDensity.current
    val gap = with(density) { MENU_GAP.roundToPx() }
    val margin = with(density) { MENU_GAP.roundToPx() }
    val position = remember(gap, margin) { OverComposer(gap, margin) }
    var top by remember { mutableIntStateOf(0) }
    val statusBar = WindowInsets.statusBars.getTop(density)
    val room = with(density) { (top - statusBar - gap - margin).toDp() }
    Box(modifier.onGloballyPositioned { top = it.positionInWindow().y.toInt() }) {
        DropdownMenuPopup(
            expanded = offered && model.open,
            onDismissRequest = model::close,
            modifier = Modifier.width(MENU_WIDTH),
            popupPositionProvider = position,
            // Keep the composer as the keyboard's target, candidates and all, while the menu handles Back.
            properties = PopupProperties(flags = FLAG_WATCH_OUTSIDE_TOUCH or FLAG_ALT_FOCUSABLE_IM),
        ) {
            if (choice == null) return@DropdownMenuPopup
            val rows = options?.let(choice::rows)
            val listed = rows != null && options?.models.orEmpty().isNotEmpty()
            val auto = MenuAction(
                stringResource(R.string.model_auto),
                detail = choice.autoName?.let { "($it)" },
                checked = choice.isAuto,
            ) { model.pick(ModelOptions.AUTO) }
            DropdownMenuGroup(shapes = MenuDefaults.groupShape(0, if (listed) 2 else 1)) {
                MenuItem(auto, itemShape(0, 1, labelled = false), model::close)
            }
            if (rows == null || !listed) return@DropdownMenuPopup
            val (first, rest) = rows
            val actions = (if (model.more) first + rest else first).map { option ->
                MenuAction(option.name, checked = option.id == choice.selected) { model.pick(option.id) }
            } + if (rest.isEmpty() || model.more) emptyList() else listOf(MenuAction(stringResource(R.string.more_models), opensInPlace = true, onClick = model::showMore))
            Spacer(Modifier.height(MenuAnchorGap))
            DropdownMenuGroup(
                shapes = MenuDefaults.groupShape(1, 2),
                modifier = Modifier.heightIn(max = room.coerceIn(MENU_SHORTEST, MENU_TALLEST) - AUTO_GROUP).verticalScroll(rememberScrollState()),
            ) {
                actions.forEachIndexed { at, action -> MenuItem(action, itemShape(at, actions.size, labelled = false), model::close) }
            }
        }
    }
}

private val MENU_WIDTH = 264.dp
/** Space between the menu and the composer, and at least between it and the window's edge. */
internal val MENU_GAP = 8.dp
private val MENU_TALLEST = 340.dp
/** Auto, the first models and More models: what always shows. */
private val MENU_SHORTEST = 212.dp
/** The height Auto's own group takes, with the gap under it. */
private val AUTO_GROUP = 58.dp

/** Puts the menu [gap] over its anchor, its end on the anchor's end, or its start [atStart], at least [margin] from the window's edges. */
internal class OverComposer(private val gap: Int, private val margin: Int, private val atStart: Boolean = false) : DropdownMenuPopupPositionProvider {
    override val transformOrigin = TransformOrigin(if (atStart) 0f else 1f, 1f)

    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset {
        val x = if ((layoutDirection == LayoutDirection.Ltr) != atStart) anchorBounds.right - popupContentSize.width else anchorBounds.left
        return IntOffset(
            x.coerceIn(margin, maxOf(margin, windowSize.width - margin - popupContentSize.width)),
            (anchorBounds.top - gap - popupContentSize.height).coerceAtLeast(margin),
        )
    }
}
