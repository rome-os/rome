package cc.romeos.mobile.ui

import android.animation.ValueAnimator
import android.content.Context
import android.icu.text.BreakIterator
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.edit
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import cc.romeos.mobile.R
import cc.romeos.mobile.game.EndLine
import cc.romeos.mobile.game.StackEffects
import cc.romeos.mobile.game.StackFace
import cc.romeos.mobile.game.StackGame
import cc.romeos.mobile.game.UpdateStripTracker
import cc.romeos.mobile.romeupdate.InstanceUpdater
import kotlin.math.PI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

/** How the game was opened: from the update page, which keeps its status in a strip, or from the Agent page's mascot. */
data class StackGameLaunch(val fromUpdate: Boolean = false, /** Opened from the Agent page: its name, which the way back names. */ val backTo: String? = null)

/** The best score, on this phone: kept across sign-out and accounts, never sent anywhere. */
object StackGameBest {
    private const val FILE = "game"
    private const val KEY = "stackGame.best"

    fun load(context: Context): Int = context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getInt(KEY, 0)

    fun save(context: Context, score: Int) {
        if (score > load(context)) context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit { putInt(KEY, score) }
    }
}

/** The game's own colors, as iOS's `Palette.stack*`: its three block tiers from light to deep, the stone base, the ground. */
private class StackColors(
    val action: Color,
    val skill: Color,
    val app: Color,
    val stone: Color,
    val ground: Color,
    val dusk: Color,
    val wordmark: Color,
    val horizon: Color,
) {
    fun of(tier: StackGame.Tier) = when (tier) {
        StackGame.Tier.Action -> action
        StackGame.Tier.Skill -> skill
        StackGame.Tier.App -> app
    }
}

@Composable
private fun stackColors() = StackColors(
    action = colorResource(R.color.stackAction),
    skill = colorResource(R.color.stackSkill),
    app = MaterialTheme.colorScheme.primary,
    stone = colorResource(R.color.stackStone),
    ground = colorResource(R.color.stackGround),
    dusk = colorResource(R.color.stackDusk),
    wordmark = colorResource(R.color.stackWordmark),
    horizon = colorResource(R.color.stackHorizon),
)

/** The widest the blocks travel, so a tablet's slide stays a phone's length. */
private const val MAX_FIELD_WIDTH = 520f
/** The tower's foot, as a share of the screen's height. */
private const val GROUND_SHARE = 0.78f
/** The sliding block stays at about this share from the top. */
private const val FOLLOW_SHARE = 0.33f
private const val MASCOT_WIDTH = 38f
private const val MASCOT_HEIGHT = MASCOT_WIDTH * 47.53f / 51f
/** The sliding block runs this far above its slot, clear of the mascot. */
private const val HOVER = 46f
private const val BLOCK_RADIUS = 7f
/** Between two blocks of a merged slab. */
private const val SLAB_RADIUS = 2f
/** The darker band along a block's bottom. */
private const val LIP = 4f
/** The page reaches its dusk tone at this many blocks. */
private const val DUSK_AT = 45f
private const val DOT_SPACING = 24f
private const val DOT_PARALLAX = 0.35f
/** At the end: the mascot's tumble, the camera easing out to the whole tower. */
private const val TUMBLE_TIME = 0.9
private const val FIT_DELAY = 0.5
private const val FIT_TIME = 0.9
/** Below the HUD: the fitted tower keeps under this share until the HUD has been measured. */
private const val FIT_TOP_SHARE = 0.3f
/** Between the HUD and the fitted tower: room for the end line. */
private const val END_LABEL_ROOM = 60f

/** One game on screen: the model, its effects, and the clock the frames move on. */
private class Play(var game: StackGame, var effects: StackEffects = StackEffects()) {
    /** Seconds since the game began; the frames move it. */
    var now by mutableDoubleStateOf(0.0)
    /** Goes up on every change to the game, so the screen redraws what it shows. */
    var version by mutableIntStateOf(0)
    var epoch = -1L
    var hudBottom: Float? = null
    /** The mascot's bubble on screen while it shows, in dp: part of the tap target. */
    var bubble: StackGame.Area? = null
}

/** The game on screen; Play again puts a fresh one in. */
private class PlaySlot {
    var play by mutableStateOf<Play?>(null)
}

/** Where the field's world (heights from the ground up, in dp) lands on screen, in px. */
private data class FieldLayout(val left: Float, val groundY: Float, val camera: Float, val width: Float, val d: Float, val scale: Float = 1f) {
    fun x(world: Float) = width / 2 + (left + world * d - width / 2) * scale
    fun y(height: Float) = groundY - height * d * scale + camera
    fun rect(block: StackGame.Block, level: Int, height: Float = StackGame.BLOCK_HEIGHT): Rect {
        val top = y((level + 1) * StackGame.BLOCK_HEIGHT)
        return Rect(x(block.x), top, x(block.x) + block.width * d * scale, top + height * d * scale)
    }
}

/** Where and how the mascot is drawn, in px: the point it turns about, its angle, its width and face. */
private data class MascotPlacement(val anchor: Offset, val angle: Float = 0f, val width: Float, val face: MascotPose = MascotPose.REST) {
    val height get() = width * 47.53f / 51f
    val lying get() = angle % 360f == 90f
    val center get() = if (lying) Offset(anchor.x + height / 2, anchor.y) else Offset(anchor.x, anchor.y - height / 2)
    val top get() = if (lying) anchor.y - width / 2 else anchor.y - height
}

/**
 * "Build Rome", full screen over the app, as iOS has it (`StackGameScreen.swift`). The tower is drawn
 * on a [Canvas]; every moving part is a function of the game's clock, so the frames only read the
 * game and taps are the only writes.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun StackGameScreen(launch: StackGameLaunch, update: InstanceUpdater, agentName: String?, onClose: () -> Unit) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val reduceMotion = !ValueAnimator.areAnimatorsEnabled()
    val dark = isSystemInDarkTheme()
    val colors = stackColors()
    val ink = MaterialTheme.colorScheme.onBackground
    val page = MaterialTheme.colorScheme.background
    val sub = MaterialTheme.colorScheme.onSurfaceVariant
    val coral = MaterialTheme.colorScheme.tertiary
    val primary = MaterialTheme.colorScheme.primary
    val measurer = rememberTextMeasurer()
    val status by update.status.collectAsStateWithLifecycle()
    val slot = remember { PlaySlot() }

    BackHandler(onBack = onClose)
    // A run left part way still counts toward the best: closed, or the app sent away.
    fun saveBest() {
        val game = slot.play?.game ?: return
        if (game.phase != StackGame.Phase.Ready) StackGameBest.save(context, game.score)
    }
    DisposableEffect(Unit) { onDispose { saveBest() } }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { saveBest() }

    // The game draws on its own page, not a Surface: its words take the page's ink, in light and dark.
    CompositionLocalProvider(LocalContentColor provides ink) {
    Box(Modifier.fillMaxSize().background(page)) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val d = density.density
            val widthPx = constraints.maxWidth.toFloat()
            val heightPx = constraints.maxHeight.toFloat()
            val fieldWidth = min(widthPx / d, MAX_FIELD_WIDTH)
            val bottomInset = WindowInsets.navigationBars.getBottom(density).toFloat()
            val current = slot.play ?: Play(StackGame(fieldWidth, StackGameBest.load(context))).also { slot.play = it }
            // A window resized or turned: the game follows its width.
            val resized = current.game.resize(fieldWidth)
            if (resized !== current.game) {
                current.game = resized
                current.effects = StackEffects()
            }
            val horizon = remember(widthPx) { val w = min(widthPx, 640 * d) - 32 * d; w to Horizon.path(w) }

            // Frames: the clock moves on every display frame while the screen shows.
            LaunchedEffect(current) {
                while (true) withFrameNanos { nanos ->
                    if (current.epoch < 0) current.epoch = nanos
                    current.now = (nanos - current.epoch) / 1e9
                }
            }
            val now = current.now
            val game = current.game
            val effects = current.effects
            val shown = effects.shownLevel(now, reduceMotion)
            val layout = fieldLayout(game, effects, current.hudBottom, widthPx, heightPx, fieldWidth, d, shown, now, reduceMotion)
            val pose = mascotPose(game, effects, layout, shown, now, reduceMotion, d)

            fun tap(point: Offset?) {
                val t = current.now
                if (game.phase == StackGame.Phase.Over) {
                    val ended = effects.ended ?: return
                    if (t - ended < EndLine.AGAIN_AFTER) return
                }
                if (point != null) {
                    val center = pose.center
                    val area = StackGame.startArea(center.x / d, center.y / d, if (game.phase == StackGame.Phase.Playing) null else current.bubble)
                    if (!game.tapCounts(point.x / d, point.y / d, area)) return
                }
                when (game.phase) {
                    StackGame.Phase.Ready -> {
                        game.start(t)
                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                    }
                    StackGame.Phase.Playing -> {
                        val level = game.tower.size
                        val drop = game.drop(t) ?: return
                        effects.record(drop, level, game, t)
                        when (drop) {
                            is StackGame.Drop.Perfect -> haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                            is StackGame.Drop.Cut -> haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                            is StackGame.Drop.Miss -> {
                                haptics.performHapticFeedback(HapticFeedbackType.Reject)
                                StackGameBest.save(context, game.best)
                            }
                        }
                    }
                    StackGame.Phase.Over -> {
                        haptics.performHapticFeedback(HapticFeedbackType.VirtualKey)
                        // Play again: a fresh tower and clock, keeping the best.
                        slot.play = Play(game.restarted())
                        return
                    }
                }
                current.version += 1
            }

            val label = stringResource(R.string.game_title)
            val hint = stringResource(R.string.game_hint)
            val score = game.score.toString()
            Canvas(
                Modifier
                    .fillMaxSize()
                    .pointerInput(current) { detectTapGestures { tap(it) } }
                    .semantics {
                        contentDescription = label
                        stateDescription = score
                        onClick(label = hint) { tap(null); true }
                    },
            ) {
                drawField(game, effects, layout, shown, now, pose, colors, ink, page, primary, horizon, measurer, reduceMotion, dark, d)
                drawGroundArt(measurer, density, size.width / 2, layout.y(0f), horizon.first, heightPx * (1 - GROUND_SHARE) - bottomInset, colors.wordmark, colors.ground, sub)
            }

            // The mascot's bubble: before the start, and once the end has had its say.
            val ended = effects.ended
            val bubbleText = when {
                game.phase == StackGame.Phase.Ready -> stringResource(R.string.game_tap_to_start)
                game.phase == StackGame.Phase.Over && ended != null && now - ended >= EndLine.AGAIN_AFTER -> stringResource(R.string.game_play_again)
                else -> null
            }
            if (bubbleText == null) current.bubble = null
            bubbleText?.let { text ->
                Bubble(
                    text = text,
                    tipX = pose.center.x,
                    bottom = pose.top - 6 * d,
                    // After the end it runs right from the mascot, lying beside the base; kept on screen.
                    leading = game.phase == StackGame.Phase.Over,
                    screenWidth = widthPx,
                    modifier = Modifier
                        .onGloballyPositioned {
                            val box = it.boundsInParentCompat()
                            current.bubble = StackGame.Area(box.left / d, box.top / d, box.right / d, box.bottom / d)
                        },
                )
            }
            // The end line stays, midway between the HUD and the tower's top: part of the frame worth a screenshot.
            if (game.phase == StackGame.Phase.Over && ended != null && now - ended >= EndLine.FROM) {
                val towerTop = layout.y(game.tower.size * StackGame.BLOCK_HEIGHT)
                val above = current.hudBottom ?: (heightPx * FIT_TOP_SHARE - 24 * d)
                EndLineView(
                    age = now - ended - EndLine.FROM,
                    still = reduceMotion,
                    onLand = { if (!reduceMotion) haptics.performHapticFeedback(HapticFeedbackType.SegmentTick) },
                    modifier = Modifier.anchored(widthPx / 2, (above + towerTop) / 2, 0.5f, 0.5f).widthIn(max = min(widthPx / d - 48, 360f).dp),
                )
            }
            // Lines rising from the tower: "Perfect", and a merge.
            for (rising in effects.floats) {
                val age = now - rising.start
                if (age < 0 || age >= StackEffects.FLOAT_LIFE) continue
                val progress = (age / StackEffects.FLOAT_LIFE).toFloat()
                val y = layout.y((rising.level + 1) * StackGame.BLOCK_HEIGHT) - (HOVER + 18 + rising.row * 36 + if (reduceMotion) 0f else 36 * progress) * d
                RisingText(rising, Modifier.anchored(layout.left + fieldWidth * d / 2, y, 0.5f, 0.5f).alpha(1 - progress * progress), coral)
            }
        }

        // The score, and under it the combo and best while playing; at the end the blocks placed and the best.
        slot.play?.let { current ->
            Hud(current, current.version, Modifier.safeDrawingPadding().padding(top = 60.dp).align(Alignment.TopCenter), sub, coral)
        }
        TopBar(launch, status.blocking, update, agentName, onClose, Modifier.safeDrawingPadding().padding(horizontal = 16.dp).padding(top = 4.dp).align(Alignment.TopCenter))
    }
    }
}

private fun androidx.compose.ui.layout.LayoutCoordinates.boundsInParentCompat(): Rect {
    val position = parentLayoutCoordinates?.localPositionOf(this, Offset.Zero) ?: Offset.Zero
    return Rect(position, Size(size.width.toFloat(), size.height.toFloat()))
}

/** Places the content so its point at (`fx`, `fy`) of its own size sits at (`x`, `y`) px. */
private fun Modifier.anchored(x: Float, y: Float, fx: Float, fy: Float): Modifier = layout { measurable, constraints ->
    val placeable = measurable.measure(constraints.copy(minWidth = 0, minHeight = 0))
    layout(placeable.width, placeable.height) {
        placeable.place((x - placeable.width * fx).roundToInt(), (y - placeable.height * fy).roundToInt())
    }
}

/**
 * The field's layout with the tower shown `shown` levels high: the camera keeps the sliding block in
 * the upper third. After the end it eases out until the whole tower fits under the score.
 */
private fun fieldLayout(game: StackGame, effects: StackEffects, hudBottom: Float?, width: Float, height: Float, fieldWidth: Float, d: Float, shown: Float, now: Double, reduceMotion: Boolean): FieldLayout {
    val groundY = height * GROUND_SHARE
    val base = FieldLayout(left = (width - fieldWidth * d) / 2, groundY = groundY, camera = 0f, width = width, d = d)
    val camera = max(0f, ((shown + 2) * StackGame.BLOCK_HEIGHT + HOVER) * d - (groundY - height * FOLLOW_SHARE))
    val ended = effects.ended
    if (game.phase != StackGame.Phase.Over || ended == null) return base.copy(camera = camera)
    val towerHeight = (game.tower.size * StackGame.BLOCK_HEIGHT + 8) * d
    val room = groundY - (hudBottom?.let { it + END_LABEL_ROOM * d } ?: (height * FIT_TOP_SHARE))
    val fit = min(1f, room / towerHeight)
    val progress = if (reduceMotion) 1.0 else ((now - ended - FIT_DELAY) / FIT_TIME).coerceIn(0.0, 1.0)
    val eased = (if (progress < 0.5) 4 * progress.pow(3) else 1 - (-2 * progress + 2).pow(3) / 2).toFloat()
    return base.copy(camera = camera * (1 - eased), scale = 1 + (fit - 1) * eased)
}

/**
 * Standing on the tower's middle and riding up as it grows; hopping on a perfect and shaking on a
 * cut. After the end it tumbles off the top and lands lying on the ground beside the base.
 */
private fun mascotPose(game: StackGame, effects: StackEffects, layout: FieldLayout, shown: Float, now: Double, reduceMotion: Boolean, d: Float): MascotPlacement {
    // It shrinks with a fitted tower, but stays easy to see and tap.
    val width = MASCOT_WIDTH * d * max(layout.scale, 0.8f)
    val moves = !reduceMotion
    var face = MascotPose.REST
    if (moves) {
        face = face.copy(eyeScale = StackFace.eyes(now))
        // Waiting for a tap, it looks about too.
        if (game.phase != StackGame.Phase.Playing) face = face.copy(glance = StackFace.glance(now))
    }
    val top = game.top
    val standX = top.x + top.width / 2
    val standY = (shown + 1) * StackGame.BLOCK_HEIGHT
    val ended = effects.ended
    if (game.phase == StackGame.Phase.Over && ended != null) {
        // Its back on the ground, just right of the base, head away from it.
        val from = Offset(layout.x(standX), layout.y(standY))
        val to = Offset(layout.x(game.tower[0].right) + 8 * d, layout.y(0f) - width / 2)
        val progress = if (moves) ((now - ended) / TUMBLE_TIME).coerceIn(0.0, 1.0).toFloat() else 1f
        val anchor = Offset(from.x + (to.x - from.x) * progress, from.y + (to.y - from.y) * progress * progress - 60 * d * sin(PI.toFloat() * progress))
        return MascotPlacement(anchor, angle = 450f * progress, width = width, face = face)
    }
    var anchor = Offset(layout.x(standX), layout.y(standY))
    val event = effects.mascot
    if (moves && event != null) {
        val age = now - event.start
        when {
            event.kind == StackEffects.MascotKind.Hop && age < 0.4 -> anchor = anchor.copy(y = anchor.y - 18 * d * sin(PI * age / 0.4).toFloat())
            event.kind == StackEffects.MascotKind.Shake && age < 0.35 -> anchor = anchor.copy(x = anchor.x + 3 * d * (sin(age / 0.35 * 6 * PI) * (1 - age / 0.35)).toFloat())
        }
    }
    return MascotPlacement(anchor, width = width, face = face)
}

private fun DrawScope.drawField(
    game: StackGame,
    effects: StackEffects,
    layout: FieldLayout,
    shown: Float,
    now: Double,
    mascot: MascotPlacement,
    colors: StackColors,
    ink: Color,
    page: Color,
    primary: Color,
    horizon: Pair<Float, Path>,
    measurer: androidx.compose.ui.text.TextMeasurer,
    reduceMotion: Boolean,
    dark: Boolean,
    d: Float,
) {
    val h = StackGame.BLOCK_HEIGHT
    // The page: warm, toward dusk as the tower rises.
    drawRect(lerp(page, colors.dusk, min(shown / DUSK_AT, 1f)))
    // A faint dot grid, climbing slower than the tower.
    val spacing = DOT_SPACING * d
    val drift = (layout.camera * DOT_PARALLAX) % spacing
    val dot = ink.copy(alpha = if (dark) 0.06f else 0.05f)
    var row = drift - spacing
    while (row < size.height) {
        var column = spacing / 2
        while (column < size.width) {
            drawCircle(dot, radius = d, center = Offset(column, row))
            column += spacing
        }
        row += spacing
    }
    // The Colosseum on the horizon, standing on the ground's edge behind the tower.
    val groundTop = layout.y(0f)
    val horizonHeight = Horizon.height(horizon.first)
    if (groundTop - horizonHeight < size.height) {
        translate((size.width - horizon.first) / 2, groundTop - horizonHeight) { drawPath(horizon.second, colors.horizon) }
    }
    // The ground under the base.
    if (groundTop < size.height) drawRect(colors.ground, Offset(0f, groundTop), Size(size.width, size.height - groundTop))

    val landing = effects.landing(now, reduceMotion)
    val labelStyle = TextStyle(fontSize = 10.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.4.sp, color = Color.White.copy(alpha = 0.92f))
    val flash = effects.flash
    game.tower.forEachIndexed { level, block ->
        val slab = Slab(level, block.tier)
        // A slab's blocks touch; other blocks keep a gap below.
        var frame = layout.rect(block, level, if (level == 0) h else if (slab.joinsBelow) h + 0.5f else h - 2)
        if (level == game.tower.size - 1 && landing > 0) frame = frame.translate(0f, -HOVER * d * layout.scale * landing)
        if (frame.bottom <= -h * d || frame.top >= size.height) return@forEachIndexed
        val color = if (level == 0) colors.stone else colors.of(block.tier)
        drawBlock(
            frame, color,
            top = (if (slab.joinsAbove) SLAB_RADIUS else BLOCK_RADIUS) * d,
            bottom = (if (slab.joinsBelow) SLAB_RADIUS else BLOCK_RADIUS) * d,
            lip = !slab.joinsBelow, highlight = !slab.joinsAbove, dark = dark, d = d,
        )
        if (slab.isMiddle && frame.width >= 56 * d) {
            val text = measurer.measure(if (block.tier == StackGame.Tier.Skill) "skill" else "app", labelStyle)
            drawText(text, topLeft = Offset(frame.center.x - text.size.width / 2, frame.center.y - d - text.size.height / 2))
        }
        if (flash != null && level in flash.levels) {
            val progress = ((now - flash.start) / StackEffects.FLASH_LIFE).toFloat()
            if (progress in 0f..1f) drawRoundRect(Color.White.copy(alpha = 0.85f * (1 - progress)), frame.topLeft, frame.size, CornerRadius(SLAB_RADIUS * d))
        }
    }

    if (game.phase == StackGame.Phase.Playing) {
        val block = StackGame.Block(game.movingX(now), game.slide.width)
        val frame = layout.rect(block, game.tower.size, h - 2).translate(0f, -HOVER * d)
        // The aiming aid: the top block's edges, up to the sliding block. A thin top fades them out.
        val top = game.top
        val guideOpacity = ((top.width - 4) / 8).coerceIn(0f, 1f)
        if (guideOpacity > 0) {
            val topY = layout.y(game.tower.size * h)
            val dash = PathEffect.dashPathEffect(floatArrayOf(3 * d, 4 * d))
            for (x in listOf(layout.x(top.x), layout.x(top.right))) {
                drawLine(ink.copy(alpha = 0.2f * guideOpacity), Offset(x, topY), Offset(x, frame.bottom), strokeWidth = d, pathEffect = dash)
            }
        }
        drawBlock(frame, colors.action, BLOCK_RADIUS * d, BLOCK_RADIUS * d, lip = true, highlight = true, dark = dark, d = d)
    }

    val ring = effects.ring
    if (!reduceMotion && ring != null && ring.level < game.tower.size) {
        val p = ((now - ring.start) / StackEffects.RING_LIFE).toFloat()
        if (p in 0f..1f) {
            val frame = layout.rect(game.tower[ring.level], ring.level, h - 2)
            val grown = frame.inflate(0f).let { Rect(it.left - 14 * d * p, it.top - 10 * d * p, it.right + 14 * d * p, it.bottom + 10 * d * p) }
            drawRoundRect(primary.copy(alpha = 1 - p), grown.topLeft, grown.size, CornerRadius((BLOCK_RADIUS + 6 * p) * d), style = Stroke((2.5f - 1.5f * p) * d))
            // A few sparks off the top edge.
            for (spark in 0 until 6) {
                val share = spark / 5f
                val x = frame.left + frame.width * share + (share - 0.5f) * 60 * d * p
                val y = frame.top - 70 * d * p + 120 * d * p * p
                drawCircle(primary, radius = 2.4f * d * (1 - p), center = Offset(x, y))
            }
        }
    }

    // Overhangs tumbling away, from where they slid.
    for (piece in effects.falling) {
        val age = now - piece.start
        if (age < 0 || age >= StackEffects.FALL_LIFE) continue
        val t = age.toFloat()
        val frame = layout.rect(piece.block, piece.level, h - 2).translate(piece.drift * 40 * d * t, -HOVER * d * layout.scale + 0.5f * 1800 * d * t * t)
        withTransform({
            translate(frame.center.x, frame.center.y)
            rotate(piece.drift * 160 * t, pivot = Offset.Zero)
        }) {
            val local = Rect(-frame.width / 2, -frame.height / 2, frame.width / 2, frame.height / 2)
            drawBlock(local, colors.of(piece.block.tier).copy(alpha = 1 - t / StackEffects.FALL_LIFE.toFloat()), BLOCK_RADIUS * d, BLOCK_RADIUS * d, lip = true, highlight = true, dark = dark, d = d)
        }
    }

    withTransform({
        translate(mascot.anchor.x, mascot.anchor.y)
        rotate(mascot.angle, pivot = Offset.Zero)
    }) { drawMascotFigure(mascot.width, mascot.face, ink, page) }
}

/** A block: rounded, with a darker lip along its bottom and a hairline highlight along its top. */
private fun DrawScope.drawBlock(drawn: Rect, color: Color, top: Float, bottom: Float, lip: Boolean, highlight: Boolean, dark: Boolean, d: Float) {
    // A sliver still reads as a block, not a hairline.
    val frame = if (drawn.width >= 2 * d) drawn else Rect(drawn.center.x - d, drawn.top, drawn.center.x + d, drawn.bottom)
    val t = min(top, frame.height / 2)
    val b = min(bottom, frame.height / 2)
    val shape = Path().apply { addRoundRect(RoundRect(frame, CornerRadius(t), CornerRadius(t), CornerRadius(b), CornerRadius(b))) }
    drawPath(shape, color)
    if (!lip && !highlight) return
    clipPath(shape) {
        if (lip) drawRect(Color.Black.copy(alpha = (if (dark) 0.28f else 0.16f) * color.alpha), Offset(frame.left, frame.bottom - LIP * d), Size(frame.width, LIP * d))
        if (highlight) drawRect(Color.White.copy(alpha = (if (dark) 0.2f else 0.5f) * color.alpha), Offset(frame.left, frame.top), Size(frame.width, d))
    }
}

/** Where a block sits in a merged group, by its level: five skill blocks or twenty-five app blocks make one slab. */
private class Slab(level: Int, tier: StackGame.Tier) {
    var joinsBelow = false
    var joinsAbove = false
    var isMiddle = false

    init {
        val size = when (tier) {
            StackGame.Tier.Action -> 0
            StackGame.Tier.Skill -> StackGame.SKILL_EVERY
            StackGame.Tier.App -> StackGame.APP_EVERY
        }
        if (size > 0) {
            val place = (level - 1) % size
            joinsBelow = place > 0
            joinsAbove = place < size - 1
            isMiddle = place == size / 2
        }
    }
}

@Composable
private fun RisingText(rising: StackEffects.Rising, modifier: Modifier, coral: Color) {
    val text = when (val shown = rising.text) {
        is StackEffects.FloatText.Perfect -> if (shown.combo > 1) stringResource(R.string.game_perfect_combo, shown.combo) else stringResource(R.string.game_perfect)
        is StackEffects.FloatText.Merged -> stringResource(if (shown.merge == StackGame.Merge.Skill) R.string.game_merge_skill else R.string.game_merge_app)
    }
    if (rising.emphasis) {
        Text(text, modifier = modifier.clearAndSetSemantics {}, fontSize = 17.sp, fontWeight = FontWeight.Bold, color = coral)
    } else {
        GlassSurface(shape = CircleShape, modifier = modifier.clearAndSetSemantics {}, shadowElevation = 0.dp) {
            Text(text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp))
        }
    }
}

/** The end line, "Rome wasn't built in a day.": its words drop in one after another and land with a small bounce. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EndLineView(age: Double, still: Boolean, onLand: () -> Unit, modifier: Modifier) {
    val line = stringResource(R.string.game_end_line)
    val words = remember(line) { endWords(line) }
    val landed = if (still) 0 else EndLine.landed(age, words.size)
    val seen = remember { intArrayOf(0) }
    LaunchedEffect(landed) {
        if (landed > seen[0]) onLand()
        seen[0] = landed
    }
    FlowRow(
        modifier = modifier.clearAndSetSemantics {},
        horizontalArrangement = Arrangement.spacedBy(if (line.contains(' ')) 5.dp else 0.dp, Alignment.CenterHorizontally),
    ) {
        words.forEachIndexed { index, word ->
            val (lift, opacity) = if (still) 0f to 1f else EndLine.pose(age - EndLine.start(index, words.size))
            Text(
                word,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.onBackground,
                modifier = Modifier.layout { m, c ->
                    val p = m.measure(c)
                    layout(p.width, p.height) { p.place(0, -(lift * density).roundToInt()) }
                }.alpha(opacity),
            )
        }
    }
}

/** The line's words: by word, or by phrase in Chinese, each with the punctuation after it. */
private fun endWords(line: String): List<String> {
    if (line.contains(' ')) return line.split(' ').filter { it.isNotBlank() }
    val iterator = BreakIterator.getWordInstance()
    iterator.setText(line)
    val words = mutableListOf<String>()
    var start = iterator.first()
    var end = iterator.next()
    while (end != BreakIterator.DONE) {
        val token = line.substring(start, end)
        if (token.isNotBlank()) {
            if (token.none { it.isLetterOrDigit() } && words.isNotEmpty()) words[words.lastIndex] += token else words += token
        }
        start = end
        end = iterator.next()
    }
    return words.ifEmpty { listOf(line) }
}

/**
 * The mascot's line in a glass bubble whose tail points down at it (`tipX`, `bottom`, px): centred on
 * it, or with `leading` running right from it. The bubble stays on screen; the tail follows the mascot.
 */
@Composable
private fun Bubble(text: String, tipX: Float, bottom: Float, leading: Boolean, screenWidth: Float, modifier: Modifier) {
    val density = LocalDensity.current
    var tail by remember { mutableFloatStateOf(-1f) }
    val shape = SpeechBubble(with(density) { 7.dp.toPx() }, tail.takeIf { it >= 0 }, with(density) { 16.dp.toPx() })
    val placed = Modifier.layout { measurable, constraints ->
        val p = measurable.measure(constraints.copy(minWidth = 0, minHeight = 0))
        val margin = 8.dp.toPx()
        val preferred = if (leading) tipX - 26.dp.toPx() else tipX - p.width / 2f
        val left = preferred.coerceIn(margin, max(margin, screenWidth - p.width - margin))
        val edge = 16.dp.toPx() + 7.dp.toPx()
        tail = (tipX - left).coerceIn(edge, max(edge, p.width - edge))
        layout(p.width, p.height) { p.place(left.roundToInt(), (bottom - p.height).roundToInt()) }
    }
    GlassSurface(shape = shape, modifier = placed.then(modifier).clearAndSetSemantics {}) {
        Text(text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 14.dp, end = 14.dp, top = 9.dp, bottom = 16.dp))
    }
}

/** A rounded box with a small tail at its bottom edge. */
private class SpeechBubble(private val tail: Float, private val tailInset: Float?, private val radius: Float) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
        val body = Rect(0f, 0f, size.width, size.height - tail)
        val tip = tailInset ?: body.center.x
        val path = Path().apply {
            addRoundRect(RoundRect(body, CornerRadius(min(radius, body.height / 2))))
            moveTo(tip - tail, body.bottom - 1)
            lineTo(tip, body.bottom + tail)
            lineTo(tip + tail, body.bottom - 1)
            close()
        }
        return Outline.Generic(path)
    }
}

@Composable
private fun Hud(play: Play, version: Int, modifier: Modifier, sub: Color, coral: Color) = key(version) {
    val game = play.game
    Column(modifier.clearAndSetSemantics {}, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(game.score.toString(), fontSize = 60.sp, lineHeight = 64.sp, fontWeight = FontWeight.Bold, style = TextStyle(fontFeatureSettings = "tnum"))
        val dot = "  ·  "
        val best = stringResource(R.string.game_best, game.best)
        val line = buildAnnotatedString {
            if (game.phase == StackGame.Phase.Over) {
                withStyle(SpanStyle(color = sub)) { append(pluralStringResource(R.plurals.game_blocks, game.placed, game.placed)); append(dot) }
                if (game.newBest) withStyle(SpanStyle(color = coral)) { append(stringResource(R.string.game_new_best)) } else withStyle(SpanStyle(color = sub)) { append(best) }
            } else {
                // The combo only once there is one.
                if (game.multiplier > 1) {
                    withStyle(SpanStyle(color = coral)) { append("×${game.multiplier}") }
                    withStyle(SpanStyle(color = sub)) { append(dot) }
                }
                withStyle(SpanStyle(color = sub)) { append(best) }
            }
        }
        GlassSurface(shape = CircleShape, modifier = Modifier.onGloballyPositioned { play.hudBottom = it.boundsInRootCompat().bottom }) {
            Text(line, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, style = TextStyle(fontFeatureSettings = "tnum"), modifier = Modifier.padding(horizontal = 14.dp, vertical = 5.dp))
        }
    }
}

private fun androidx.compose.ui.layout.LayoutCoordinates.boundsInRootCompat(): Rect {
    var root = this
    while (true) root = root.parentLayoutCoordinates ?: break
    val position = root.localPositionOf(this, Offset.Zero)
    return Rect(position, Size(size.width.toFloat(), size.height.toFloat()))
}

/** The update page's status, if the game came from it, and the way back. */
@Composable
private fun TopBar(launch: StackGameLaunch, updateBlocking: Boolean, update: InstanceUpdater, agentName: String?, onClose: () -> Unit, modifier: Modifier) {
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        if (launch.fromUpdate) Box(Modifier.weight(1f, fill = false).padding(end = 10.dp)) { UpdateStrip(update, agentName) } else Spacer(Modifier.width(0.dp))
        val back = when {
            launch.fromUpdate && updateBlocking -> stringResource(R.string.game_back_to_update)
            launch.backTo != null -> stringResource(R.string.game_back_to, launch.backTo)
            else -> stringResource(R.string.game_back_to_chat)
        }
        GlassSurface(shape = CircleShape, modifier = Modifier.height(38.dp)) {
            Box(
                Modifier.clickable(role = Role.Button, onClick = onClose).height(38.dp).padding(horizontal = 14.dp),
                contentAlignment = Alignment.Center,
            ) { Text(back, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1) }
        }
    }
}

/** The update page's status while the game covers it. When the upgrade lands, it says the release reached. */
@Composable
private fun UpdateStrip(update: InstanceUpdater, agentName: String?) {
    val status by update.status.collectAsStateWithLifecycle()
    val tracker = remember { UpdateStripTracker() }
    // Observed as the state changes, before the line is read.
    remember(status.state, status.justUpdated) { tracker.observe(status.state, status.justUpdated?.version); 0 }
    val line = tracker.line(status.state)
    if (line == UpdateStripTracker.Line.None) return
    val error = MaterialTheme.colorScheme.error
    GlassSurface(shape = CircleShape, modifier = Modifier.height(38.dp).semantics(mergeDescendants = true) {}) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.height(38.dp).padding(horizontal = 12.dp)) {
            when (line) {
                UpdateStripTracker.Line.Progress -> {
                    CircularProgressIndicator(Modifier.size(13.dp), color = MaterialTheme.colorScheme.onSurfaceVariant, strokeWidth = 1.8.dp)
                    romeUpdateStatusLine(status, agentName)?.let { StripText(it) }
                }
                UpdateStripTracker.Line.TookTooLong -> {
                    Icon(RomeIcons.ErrorFilled, null, tint = error, modifier = Modifier.size(15.dp))
                    StripText(stringResource(R.string.rome_update_timed_out_title))
                }
                UpdateStripTracker.Line.CouldNotStart -> {
                    Icon(RomeIcons.ErrorFilled, null, tint = error, modifier = Modifier.size(15.dp))
                    StripText(stringResource(R.string.rome_update_start_failed_title))
                }
                UpdateStripTracker.Line.DidNotFinish -> {
                    Icon(RomeIcons.ErrorFilled, null, tint = error, modifier = Modifier.size(15.dp))
                    StripText(stringResource(R.string.rome_update_rolled_back_title))
                }
                is UpdateStripTracker.Line.Reached -> {
                    Icon(RomeIcons.Check, null, tint = LocalStatusColors.current.success, modifier = Modifier.size(15.dp))
                    StripText(stringResource(R.string.game_rome_on, line.version))
                }
                UpdateStripTracker.Line.None -> Unit
            }
        }
    }
}

@Composable
private fun StripText(text: String) {
    Text(text, fontSize = 13.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
}
