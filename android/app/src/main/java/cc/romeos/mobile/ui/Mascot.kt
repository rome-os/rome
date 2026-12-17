package cc.romeos.mobile.ui

import android.animation.ValueAnimator
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.EaseIn
import androidx.compose.animation.core.EaseInOut
import androidx.compose.animation.core.EaseOut
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.PathParser
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Rome's mascot, as iOS draws and moves it (ios/Rome/Design/Mascot.swift): a head with a screen
 * for a face, two eyes, a body. The head and body take the page's ink, the screen the page.
 *
 * [alive]: blinks, glances and nods while something goes on. [blinks]: still, but blinks now
 * and then. [pokes] counts taps: each new one plays the next reaction, cutting off the last.
 * With animations removed in the system settings it stays still, and a tap only blinks.
 */
@Composable
fun Mascot(modifier: Modifier = Modifier, alive: Boolean = false, blinks: Boolean = false, pokes: Int = 0) {
    val canMove = ValueAnimator.areAnimatorsEnabled()
    val ink = MaterialTheme.colorScheme.onBackground
    val screen = MaterialTheme.colorScheme.background
    val box = Modifier.aspectRatio(MascotPaths.WIDTH / MascotPaths.HEIGHT)
    if (alive && canMove) {
        // Frames at a modest rate; only the drawing reads the time, so nothing recomposes.
        var seconds by remember { mutableDoubleStateOf(0.0) }
        LaunchedEffect(Unit) {
            var last = -1L
            while (true) {
                withFrameMillis { now ->
                    if (last < 0 || now - last >= FRAME_MS) {
                        last = now
                        seconds = now / 1000.0
                    }
                }
            }
        }
        Canvas(modifier.then(box)) { drawMascot(MascotPose.at(seconds), squash = 1f, ink, screen) }
        return
    }
    val motion = remember { MascotMotion() }
    // A tap seen at first composition is not a new one.
    val seen = remember { intArrayOf(pokes) }
    LaunchedEffect(pokes) {
        if (pokes == seen[0]) return@LaunchedEffect
        seen[0] = pokes
        motion.react(MascotReaction.forTap(pokes, reduceMotion = !canMove), canMove)
    }
    LaunchedEffect(blinks && canMove) {
        if (!(blinks && canMove)) return@LaunchedEffect
        while (true) {
            delay(BLINK_EVERY_MS)
            motion.closed.animateTo(1f, tween(90, easing = EaseIn))
            motion.closed.animateTo(0f, tween(90, easing = EaseOut))
        }
    }
    Canvas(modifier.then(box)) { drawMascot(motion.pose(), motion.squash.value, ink, screen) }
}

private const val FRAME_MS = 33L
/** Between blinks when it only blinks. */
private const val BLINK_EVERY_MS = 4_500L

/** Where the eyes and head are between blinks and reactions, animated. */
private class MascotMotion {
    val eyeScale = Animatable(1f)
    val rightEyeScale = Animatable(1f)
    val glance = Animatable(0f)
    val nod = Animatable(0f)
    val tilt = Animatable(0f)
    /** The idle blink, apart from the reactions: 0 open, 1 shut. */
    val closed = Animatable(0f)
    val squash = Animatable(1f)

    fun pose(): MascotPose {
        val reaction = MascotPose(eyeScale.value, rightEyeScale.value, glance.value, nod.value, tilt.value)
        return reaction.lerp(MascotPose.BLINK, closed.value)
    }

    /** A tap: a squash and bounce with the reaction, or without motion just a blink. Starts from rest. */
    suspend fun react(kind: MascotReaction, canMove: Boolean) = coroutineScope {
        snap(MascotPose.REST)
        squash.snapTo(1f)
        if (!canMove) {
            // Animations are off, so each pose shows for its time without moving between.
            for ((pose, millis) in kind.steps) {
                snap(pose)
                delay(millis.toLong())
            }
            snap(MascotPose.REST)
            return@coroutineScope
        }
        squash.animateTo(0.9f, tween(80, easing = EaseOut))
        // Springs past full size and settles: the bounce (iOS response 0.22 s, damping 0.45).
        launch { squash.animateTo(1f, spring(dampingRatio = 0.45f, stiffness = 816f)) }
        for ((pose, millis) in kind.steps) to(pose, tween(millis, easing = EaseInOut))
        to(MascotPose.REST, tween(100, easing = EaseOut))
    }

    private suspend fun snap(pose: MascotPose) {
        eyeScale.snapTo(pose.eyeScale)
        rightEyeScale.snapTo(pose.rightEyeScale)
        glance.snapTo(pose.glance)
        nod.snapTo(pose.nod)
        tilt.snapTo(pose.tilt)
    }

    private suspend fun to(pose: MascotPose, spec: AnimationSpec<Float>) = coroutineScope {
        launch { eyeScale.animateTo(pose.eyeScale, spec) }
        launch { rightEyeScale.animateTo(pose.rightEyeScale, spec) }
        launch { glance.animateTo(pose.glance, spec) }
        launch { nod.animateTo(pose.nod, spec) }
        launch { tilt.animateTo(pose.tilt, spec) }
    }
}

/** Where the mascot's eyes and head are at a moment, in the paths' units; [tilt] in degrees. */
data class MascotPose(
    val eyeScale: Float = 1f,
    /** The right eye alone, for a wink. */
    val rightEyeScale: Float = 1f,
    val glance: Float = 0f,
    val nod: Float = 0f,
    val tilt: Float = 0f,
) {
    fun lerp(to: MascotPose, fraction: Float): MascotPose {
        if (fraction == 0f) return this
        fun mix(a: Float, b: Float) = a + (b - a) * fraction
        return MascotPose(
            mix(eyeScale, to.eyeScale),
            mix(rightEyeScale, to.rightEyeScale),
            mix(glance, to.glance),
            mix(nod, to.nod),
            mix(tilt, to.tilt),
        )
    }

    companion object {
        val REST = MascotPose()
        /** The eyes shut, the rest still: the middle of a blink. */
        val BLINK = MascotPose(eyeScale = 0.08f)

        /** A blink every 3.6 s (0.18 s long), a slow glance left and right, and a gentle nod. */
        fun at(seconds: Double): MascotPose {
            val blinkEvery = 3.6
            val blinkLength = 0.18
            val intoBlink = seconds % blinkEvery
            val eye = if (intoBlink < blinkLength) 1 - 0.92 * sin(PI * intoBlink / blinkLength) else 1.0
            return MascotPose(
                eyeScale = eye.toFloat(),
                glance = (1.6 * sin(2 * PI * seconds / 6.5)).toFloat(),
                nod = (0.9 * sin(2 * PI * seconds / 2.4)).toFloat(),
                tilt = (1.4 * sin(2 * PI * seconds / 2.4 + 0.6)).toFloat(),
            )
        }
    }
}

/** What a tap on the mascot plays, in turn. */
enum class MascotReaction {
    Blink, Wink, Glance, Nod;

    /** The poses it passes through and how many milliseconds each takes, about 0.3 s in all. */
    val steps: List<Pair<MascotPose, Int>>
        get() = when (this) {
            Blink -> listOf(MascotPose.BLINK to 90, MascotPose.REST to 90)
            Wink -> listOf(MascotPose(rightEyeScale = 0.08f) to 120, MascotPose.REST to 120)
            Glance -> listOf(MascotPose(glance = -2f) to 100, MascotPose(glance = 2f) to 120, MascotPose.REST to 100)
            Nod -> listOf(MascotPose(nod = 1.6f, tilt = 3f) to 120, MascotPose(nod = -0.4f, tilt = -1f) to 100, MascotPose.REST to 100)
        }

    companion object {
        /** The [count]th tap's reaction, cycling; without motion always a blink. */
        fun forTap(count: Int, reduceMotion: Boolean): MascotReaction =
            if (reduceMotion || count <= 0) Blink else entries[(count - 1) % entries.size]
    }
}

/** The web icon's paths (packages/web/public/icon.svg), in its own units, as iOS `MascotPaths` has them. */
internal object MascotPaths {
    const val WIDTH = 51f
    const val HEIGHT = 47.53f

    val headFill = path("M9.27213 35.3331H38.9233C41.3072 35.3331 43.5668 34.27 45.0866 32.4335L48.0715 28.8265C48.7983 27.9482 49.1158 26.8016 48.9444 25.6747L45.8596 5.39837C45.5623 3.44405 43.8819 2 41.9051 2H16.9889C14.4932 2 12.1405 3.16467 10.6273 5.14922L2.81921 15.3892C2.19692 16.2053 1.91212 17.2294 2.02374 18.2496L3.30773 29.9857C3.64065 33.0287 6.21098 35.3331 9.27213 35.3331Z")
    val headRing = path("M41.9056 0C44.8706 0.000307729 47.3913 2.16638 47.8373 5.09766L50.9213 25.374C51.1784 27.0644 50.7027 28.7843 49.6127 30.1016L46.6273 33.709C44.7276 36.0044 41.9028 37.333 38.9232 37.333H9.27185C5.19048 37.3328 1.76359 34.2603 1.3197 30.2031L0.0355225 18.4668C-0.131792 16.9367 0.295602 15.4008 1.22888 14.1768L9.03748 3.93652C10.929 1.45612 13.8693 0.000108882 16.9886 0H41.9056ZM16.9886 4C15.1171 4.00011 13.353 4.87404 12.2181 6.3623L4.40955 16.6016C4.0984 17.0096 3.95628 17.5221 4.01208 18.0322L5.29626 29.7686C5.51839 31.7969 7.23139 33.3328 9.27185 33.333H38.9232C40.711 33.333 42.4065 32.5356 43.5463 31.1582L46.5306 27.5518C46.8939 27.1127 47.0528 26.539 46.9672 25.9756L43.8822 5.69922C43.7336 4.72226 42.8938 4.00031 41.9056 4H16.9886Z")
    val body = path("M12.3794 47.5269C12.3794 45.5392 12.7709 43.571 13.5315 41.7347C14.2922 39.8983 15.4071 38.2298 16.8126 36.8243C18.218 35.4188 19.8866 34.3039 21.7229 33.5433C23.5593 32.7826 25.5275 32.3911 27.5151 32.3911C29.5028 32.3911 31.471 32.7826 33.3073 33.5433C35.1437 34.3039 36.8122 35.4188 38.2177 36.8243C39.6232 38.2298 40.7381 39.8983 41.4987 41.7347C42.2594 43.571 42.6509 45.5392 42.6509 47.5269L12.3794 47.5269Z")
    val screen = path("M13.5613 6.47284L15.7849 25.1512C16.0244 27.1632 17.7306 28.6784 19.7568 28.6784H44.6983C47.1437 28.6784 49.0167 26.5036 48.6541 24.0853L45.8536 5.40689C45.56 3.4487 43.8779 2 41.8978 2H17.5333C15.1367 2 13.278 4.09306 13.5613 6.47284Z")
    val rightEye = path("M35.2279 11.8394H38.2279L36.6069 15.2237L39.2279 18.8394H36.2279L33.8544 15.2237L35.2279 11.8394Z")
    val leftEye = path("M25.5321 11.8394H28.5321L29.5321 18.8394H26.5321L25.5321 11.8394Z")

    /** The eyes' middle, for the blink. */
    val eyeAnchor = Offset(32.4f, 15.34f)
    /** Where the head meets the body, for the nod. */
    val neckAnchor = Offset(27.5f, 33.5f)

    private fun path(data: String): Path = PathParser().parsePathString(data).toPath()
}

private val screenStroke = Stroke(width = 4f, cap = StrokeCap.Round, join = StrokeJoin.Round)
private val eyeStroke = Stroke(width = 2f, join = StrokeJoin.Round)

/** Draws the mascot in [pose], fitted and centred, squashed from its feet by [squash]. */
private fun DrawScope.drawMascot(pose: MascotPose, squash: Float, ink: Color, screen: Color) {
    val unit = min(size.width / MascotPaths.WIDTH, size.height / MascotPaths.HEIGHT)
    val left = (size.width - MascotPaths.WIDTH * unit) / 2
    val top = (size.height - MascotPaths.HEIGHT * unit) / 2
    withTransform({
        translate(left, top)
        scale(unit, unit, pivot = Offset.Zero)
        scale(squash, squash, pivot = Offset(MascotPaths.WIDTH / 2, MascotPaths.HEIGHT))
    }) { drawMascotUnits(pose, ink, screen) }
}

/**
 * Draws the mascot [width] wide with its feet's middle at the origin, as a game places it: the
 * caller moves and turns the origin.
 */
internal fun DrawScope.drawMascotFigure(width: Float, pose: MascotPose, ink: Color, screen: Color) {
    val unit = width / MascotPaths.WIDTH
    withTransform({
        scale(unit, unit, pivot = Offset.Zero)
        translate(-MascotPaths.WIDTH / 2, -MascotPaths.HEIGHT)
    }) { drawMascotUnits(pose, ink, screen) }
}

/** The figure in the paths' own units. */
private fun DrawScope.drawMascotUnits(pose: MascotPose, ink: Color, screen: Color) {
    drawPath(MascotPaths.body, ink)
    translate(top = pose.nod) {
        rotate(pose.tilt, pivot = MascotPaths.neckAnchor) {
            drawPath(MascotPaths.headFill, ink)
            drawPath(MascotPaths.headRing, ink)
            drawPath(MascotPaths.screen, screen)
            drawPath(MascotPaths.screen, ink, style = screenStroke)
            translate(left = pose.glance) {
                scale(1f, pose.eyeScale, pivot = MascotPaths.eyeAnchor) {
                    drawPath(MascotPaths.leftEye, ink)
                    drawPath(MascotPaths.leftEye, ink, style = eyeStroke)
                    scale(1f, pose.rightEyeScale, pivot = MascotPaths.eyeAnchor) {
                        drawPath(MascotPaths.rightEye, ink)
                        drawPath(MascotPaths.rightEye, ink, style = eyeStroke)
                    }
                }
            }
        }
    }
}
