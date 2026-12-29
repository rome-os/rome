package cc.romeos.mobile.ui

import android.os.SystemClock
import android.view.accessibility.AccessibilityManager
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.clickable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Matrix
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.keepScreenOn
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.unit.sp
import cc.romeos.mobile.R
import cc.romeos.mobile.voice.SoundSteps
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/** The room a hold makes under the message field. Read as it lays out, so the field moves frame by frame without composing again. */
internal fun Modifier.holdRoom(press: HoldPress): Modifier = onPlaced { press.base = it }.layout { measurable, constraints ->
    val room = (press.arc.room * press.area.value).dp.roundToPx()
    val placeable = measurable.measure(constraints.offset(vertical = -room))
    layout(placeable.width, placeable.height + room) { placeable.place(0, 0) }
}

/**
 * Takes the touches that start on the microphone while [takes]; its `clickable`, put before this,
 * keeps the others, TalkBack and the keyboard. [onDown] gets each touch's place in the window and
 * its time, and calls [HoldPress.begin]; [onTaken] a touch the system took.
 */
@Composable
internal fun Modifier.holdsMicrophone(
    press: HoldPress,
    interactions: MutableInteractionSource,
    takes: () -> Boolean,
    onDown: (Offset, Long) -> Unit,
    onRelease: (HoldPress.Release) -> Unit,
    onTaken: () -> Unit,
): Modifier {
    val place = remember { Place() }
    val may by rememberUpdatedState(takes)
    val down by rememberUpdatedState(onDown)
    val release by rememberUpdatedState(onRelease)
    val taken by rememberUpdatedState(onTaken)
    return onPlaced { place.at = it }.pointerInput(press) {
        awaitEachGesture {
            val first = awaitFirstDown()
            if (!may()) return@awaitEachGesture
            first.consume()
            val ripple = PressInteraction.Press(first.position)
            interactions.tryEmit(ripple)
            down(place.inWindow(first), first.uptimeMillis)
            try {
                follow(first, place, press, release, taken)
            } finally {
                interactions.tryEmit(PressInteraction.Release(ripple))
            }
        }
    }
}

/**
 * Lies over an empty message field and takes its touches: a tap opens the keyboard, and a finger
 * that stays talks. The text field never sees them, or its own long press would open the paste
 * menu under the finger. A swipe is left to the page.
 */
@Composable
internal fun HoldField(
    press: HoldPress,
    /** Asked again before a touch counts: a draft that came back under the finger would be sent with the words. */
    takes: () -> Boolean,
    onTap: () -> Unit,
    onHold: (Offset, Long) -> Unit,
    onRelease: (HoldPress.Release) -> Unit,
    onTaken: () -> Unit,
    /** The finger of a hold is gone. */
    onOver: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val place = remember { Place() }
    val may by rememberUpdatedState(takes)
    val tap by rememberUpdatedState(onTap)
    val hold by rememberUpdatedState(onHold)
    val release by rememberUpdatedState(onRelease)
    val taken by rememberUpdatedState(onTaken)
    val over by rememberUpdatedState(onOver)
    Box(
        modifier.testTag("hold-field").onPlaced { place.at = it }.pointerInput(press) {
            awaitEachGesture {
                val first = awaitFirstDown()
                var last = first
                var ended = false
                withTimeoutOrNull(HoldPress.DELAY_MS) {
                    while (!ended) {
                        last = awaitPointerEvent().changes.firstOrNull { it.id == first.id } ?: last
                        ended = !last.pressed || last.isConsumed || (last.position - first.position).getDistance() > viewConfiguration.touchSlop
                    }
                }
                if (!may()) return@awaitEachGesture
                if (ended) {
                    if (!last.pressed && !last.isConsumed) {
                        last.consume()
                        tap()
                    }
                    return@awaitEachGesture
                }
                try {
                    hold(place.inWindow(last), SystemClock.uptimeMillis())
                    follow(last, place, press, release, taken)
                } finally {
                    over()
                }
            }
        },
    )
}

private class Place {
    var at: LayoutCoordinates? = null

    /** The control moves up under the finger as the field makes room, so a finger is measured in the window. */
    fun inWindow(change: PointerInputChange): Offset = at?.takeIf { it.isAttached }?.localToWindow(change.position) ?: change.position
}

/** Takes the finger until it lifts. A change that comes consumed is the system's or the page's. */
private suspend fun AwaitPointerEventScope.follow(
    from: PointerInputChange,
    place: Place,
    press: HoldPress,
    onRelease: (HoldPress.Release) -> Unit,
    onTaken: () -> Unit,
) {
    val start = place.inWindow(from)
    var lifted = false
    try {
        while (!lifted) {
            val change = awaitPointerEvent().changes.firstOrNull { it.id == from.id } ?: break
            if (change.isConsumed) break
            change.consume()
            press.move((place.inWindow(change) - start) / density)
            if (!change.pressed) {
                lifted = true
                press.end(change.uptimeMillis)?.let(onRelease)
            }
        }
    } finally {
        if (!lifted && press.end(SystemClock.uptimeMillis()) != null) onTaken()
    }
}

/** Whether TalkBack explores by touch: the touches on the field are then the text field's. */
@Composable
internal fun exploresByTouch(): Boolean {
    val manager = LocalContext.current.getSystemService(AccessibilityManager::class.java)
    var explores by remember { mutableStateOf(manager.isTouchExplorationEnabled) }
    DisposableEffect(manager) {
        val listener = AccessibilityManager.TouchExplorationStateChangeListener { explores = it }
        manager.addTouchExplorationStateChangeListener(listener)
        onDispose { manager.removeTouchExplorationStateChangeListener(listener) }
    }
    return explores
}

/** The line above the field that says how to hold, with its ×. */
@Composable
internal fun HoldHintLine(text: String, onClose: () -> Unit) {
    val close = stringResource(R.string.close)
    Row(Modifier.padding(start = 18.dp, end = 8.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(40.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onClose).semantics { contentDescription = close },
        ) { Icon(RomeIcons.Close, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp)) }
    }
}

/**
 * What the finger holds: the bottom of the chat under a wide arc, which says what letting go
 * does, and around it Cancel and Edit, which grow and brighten as the finger comes near. Give it
 * the chat's whole area; it draws only during a hold, and takes no touches.
 */
@Composable
internal fun HoldArcView(press: HoldPress, modifier: Modifier = Modifier) {
    val held = press.target != null
    val shown = press.shown
    // A few springs, each keeping its speed when its target changes, so nothing ever jumps.
    val ring = animateFloatAsState(if (held) 1f else 0f, settle(if (held) 0.56f else 0.36f), label = "ring")
    // How far the finger has left the hold area, and which half of the ring it is nearer: 1 is Cancel.
    val out = animateFloatAsState(press.arc.left(press.travel), settle(0.2f), label = "out")
    val side = animateFloatAsState(HoldArc.ramp(24f, -24f, press.arc.rightOfLine(press.travel)), settle(0.2f), label = "side")
    val send = animateFloatAsState(if (shown == ReleaseTarget.Send) 1f else 0f, settle(0.24f), label = "send")
    val cancel = animateFloatAsState(if (shown == ReleaseTarget.Cancel) 1f else 0f, settle(0.24f), label = "cancel")
    val edit = animateFloatAsState(if (shown == ReleaseTarget.Edit) 1f else 0f, settle(0.24f), label = "edit")
    Box(modifier.onPlaced { press.pane = it }) {
        if (!press.visible) return@Box
        val colors = holdColors()
        val names = rememberHoldNames(colors)
        val status = stringResource(
            when (shown) {
                ReleaseTarget.Send -> R.string.release_to_send
                ReleaseTarget.Cancel -> R.string.release_to_cancel
                ReleaseTarget.Edit -> R.string.release_to_edit
            },
        )
        Canvas(Modifier.fillMaxSize().keepScreenOn().testTag("hold-status").semantics { contentDescription = status }) {
            val scale = density
            withTransform({
                translate(size.width / 2, size.height)
                scale(scale, scale, Offset.Zero)
            }) {
                val area = press.area.value
                val arc = press.arc
                // Down, the area and its light are clear of the screen.
                val center = Offset(0f, arc.radius - HoldArc.HEIGHT + (1 - area) * (HoldArc.HEIGHT + 26))
                // The ring comes out from behind the hold area.
                drawHalf(-1f, out.value * side.value, ring.value, arc, center, colors, names.cancel, names.cancelPicked)
                drawHalf(1f, out.value * (1 - side.value), ring.value, arc, center, colors, names.edit, names.editPicked)
                drawArea(1 - out.value, arc, center, colors)
                val middle = Offset(0f, center.y - arc.radius + HoldArc.HEIGHT * 0.47f)
                for ((line, shows) in listOf(names.toSend to send, names.toCancel to cancel, names.toEdit to edit)) {
                    // One line is gone before the next shows, and none crosses the navigation bar.
                    stamp(line, middle, min(shows.value * 2 - 1, area * 2.6f - 1.6f))
                }
            }
        }
    }
}

private class HoldNames(
    val toSend: TextLayoutResult,
    val toCancel: TextLayoutResult,
    val toEdit: TextLayoutResult,
    val cancel: TextLayoutResult,
    val cancelPicked: TextLayoutResult,
    val edit: TextLayoutResult,
    val editPicked: TextLayoutResult,
)

/** Laid out one pixel to a dp, as the arc is drawn. The arc does not grow with the text size, so what is in it stops early. */
@Composable
private fun rememberHoldNames(colors: HoldColors): HoldNames {
    val measurer = rememberTextMeasurer()
    val fontScale = min(LocalDensity.current.fontScale, 1.2f)
    val fg = MaterialTheme.colorScheme.onSurface
    val base = MaterialTheme.typography.bodyLarge
    val toSend = stringResource(R.string.release_to_send)
    val toCancel = stringResource(R.string.release_to_cancel)
    val toEdit = stringResource(R.string.release_to_edit)
    val cancel = stringResource(R.string.action_cancel)
    val edit = stringResource(R.string.hold_edit)
    return remember(measurer, fontScale, fg, base, colors, toSend, toCancel, toEdit, cancel, edit) {
        val line = { text: String, color: Color -> measurer.line(text, base.copy(fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = color), fontScale) }
        HoldNames(
            line(toSend, fg), line(toCancel, colors.muted), line(toEdit, colors.muted),
            line(cancel, colors.muted), line(cancel, colors.cancel), line(edit, colors.muted), line(edit, fg),
        )
    }
}

private fun TextMeasurer.line(text: String, style: TextStyle, fontScale: Float) = measure(text, style, maxLines = 1, density = Density(1f, fontScale))

/** The top of a circle, in degrees. */
private const val TOP = -90f
/** How much thicker the picked half of the ring is. */
private const val GROWTH = 7f
/** How far the parts run past the sides and the bottom, under the keyboard's round corners. */
private const val OVER = 40f

private fun circle(center: Offset, radius: Float) = Rect(center, radius)

/** How far round a circle of [radius] a point [across] from its top is, in degrees. */
private fun angle(across: Float, radius: Float): Float = degrees(asin(min(1f, across / radius)))

private fun degrees(radians: Float) = radians * 180 / PI.toFloat()

private fun DrawScope.drawArea(glow: Float, arc: HoldArc, center: Offset, colors: HoldColors) {
    val radius = arc.radius
    val reach = angle(arc.width / 2 + OVER, radius)
    val path = Path().apply {
        arcTo(circle(center, radius), TOP - reach, 2 * reach, forceMoveTo = true)
        lineTo(arc.width / 2 + OVER, OVER)
        lineTo(-arc.width / 2 - OVER, OVER)
        close()
    }
    if (glow > 0.01f) {
        // The area's shadow on the ring and the chat, a band around its edge.
        val shadow = Brush.radialGradient(
            radius / (radius + SHADOW) to colors.shadow, 1f to colors.shadow.copy(alpha = 0f), center = center, radius = radius + SHADOW,
        )
        drawArc(shadow, TOP - reach, 2 * reach, false, circle(center, radius + SHADOW / 2).topLeft, Size(2 * radius + SHADOW, 2 * radius + SHADOW), glow * 0.5f, Stroke(SHADOW))
    }
    fill(path, glow, 1f, center, radius - HoldArc.HEIGHT, radius, TOP - reach, 2 * reach, colors)
}

private const val SHADOW = 14f

/** One half of the ring: [side] is -1 for Cancel on the left, 1 for Edit. */
private fun DrawScope.drawHalf(
    side: Float,
    glow: Float,
    ring: Float,
    arc: HoldArc,
    center: Offset,
    colors: HoldColors,
    name: TextLayoutResult,
    picked: TextLayoutResult,
) {
    val alpha = (ring * 1.25f - 0.1f).coerceIn(0f, 1f)
    if (alpha == 0f) return
    val thickness = HoldArc.BAND + GROWTH * glow
    val inner = arc.radius + HoldArc.GAP - (1 - ring) * (HoldArc.BAND + HoldArc.GAP + 10)
    val outer = inner + thickness
    val middle = (inner + outer) / 2
    // Drawn on the right and mirrored for Cancel.
    val cut = HoldArc.SPLIT / 2 + thickness / 2 - 3 * glow
    val start = TOP + degrees(cut / middle)
    val sweep = TOP + angle(arc.width / 2 + OVER, middle) - start
    val turn = start * PI.toFloat() / 180
    val cap = Offset(middle * cos(turn), center.y + middle * sin(turn))
    val path = Path().apply {
        arcTo(circle(center, outer), start, sweep, forceMoveTo = true)
        arcTo(circle(center, inner), start + sweep, -sweep, forceMoveTo = false)
        arcTo(circle(cap, thickness / 2), start + 180, 180f, forceMoveTo = false)
        close()
        if (side < 0) transform(Matrix().apply { scale(x = -1f) })
    }
    fill(path, glow, alpha, center, inner, outer, if (side > 0) start else 2 * TOP - start - sweep, sweep, colors)

    // The name leans with the arc, in the middle of the half's width.
    val lean = side * ((arc.width + HoldArc.SPLIT) / 4 + 4) / middle
    withTransform({
        translate(middle * sin(lean), center.y - middle * cos(lean))
        rotate(degrees(lean), Offset.Zero)
        scale(1 + 0.07f * glow, 1 + 0.07f * glow, Offset.Zero)
    }) {
        if (glow < 0.99f) stamp(name, Offset.Zero, alpha)
        stamp(picked, Offset.Zero, alpha * glow)
    }
}

/** Fills one part, from its resting gray to bright at [glow] 1, with a thin light along its upper edge, which runs [sweep] degrees from [start]. */
private fun DrawScope.fill(path: Path, glow: Float, alpha: Float, center: Offset, inner: Float, outer: Float, start: Float, sweep: Float, colors: HoldColors) {
    drawPath(path, colors.rest, alpha)
    light(colors.restEdge, alpha, center, outer, start, sweep)
    if (glow <= 0.01f) return
    val bright = Brush.radialGradient(inner / outer to colors.low, 1f to colors.high, center = center, radius = outer)
    drawPath(path, bright, alpha * min(1f, glow))
    light(colors.edge, alpha * min(1f, glow), center, outer, start, sweep)
}

private fun DrawScope.light(color: Color, alpha: Float, center: Offset, outer: Float, start: Float, sweep: Float) {
    val width = 5f
    val from = (outer - width) / outer
    val fade = Brush.radialGradient(
        from to color.copy(alpha = 0f),
        from + (1 - from) * 0.72f to color.copy(alpha = color.alpha * 0.28f),
        1f to color,
        center = center,
        radius = outer,
    )
    val across = 2 * outer - width
    drawArc(fade, start, sweep, false, center - Offset(across / 2, across / 2), Size(across, across), alpha, Stroke(width))
}

private fun DrawScope.stamp(line: TextLayoutResult, at: Offset, alpha: Float) {
    if (alpha > 0f) drawText(line, topLeft = at - Offset(line.size.width / 2f, line.size.height / 2f), alpha = min(1f, alpha))
}

/** Bars on each side of the middle one. */
private const val BARS = 17

/**
 * The microphone's recent sound during a hold: the newest step in the middle, each older one a
 * step further out on both sides, lower and fainter, so the guardian sees that Rome hears them.
 */
@Composable
internal fun HeldWaveform(sound: SoundSteps, modifier: Modifier = Modifier) {
    val wave = remember(sound) { Wave(sound, keep = BARS + 2) }
    LaunchedEffect(wave) { while (true) withFrameMillis(wave::advance) }
    val color = MaterialTheme.colorScheme.primary
    Canvas(modifier) {
        val bar = 3.dp.toPx()
        for (index in -BARS..BARS) {
            val age = abs(index)
            val far = age / (BARS + 1f)
            val level = wave.steps.getOrElse(age) { 0f }
            val moving = level + (wave.steps.getOrElse(age + 1) { 0f } - level) * wave.slide
            // Uneven from bar to bar, as a voice looks.
            val uneven = 0.62f + 0.38f * sin(index * 1.9f + 0.6f) * cos(index * 0.7f)
            val height = max(bar, moving * uneven * size.height * (1 - far * far))
            drawRoundRect(
                color,
                topLeft = Offset(size.width / 2 + index * 2 * bar - bar / 2, (size.height - height) / 2),
                size = Size(bar, height),
                cornerRadius = CornerRadius(bar / 2),
                alpha = (if (height > bar) 1f else 0.35f) * (1 - far * far * far),
            )
        }
    }
}
