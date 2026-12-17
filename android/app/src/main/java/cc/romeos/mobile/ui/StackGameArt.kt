package cc.romeos.mobile.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.em
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * The Colosseum on the game's horizon, as one shape, as iOS draws it (`Horizon` in
 * `StackGameScreen.swift`): the full outer wall on the left (three arcades and an attic), its broken
 * edge stepping down, and the lower inner ring on the right, with a cypress and an umbrella pine at
 * the ends. Arches, windows and the lines between levels are holes, so the sky shows through them.
 * Arches narrow toward the right, as the ellipse turns away. Lengths in px.
 */
internal object Horizon {
    fun height(width: Float): Float = (width * 0.36f).roundToInt().toFloat()

    /** The shape in a `width` × [height] box, standing on its bottom. */
    fun path(width: Float): Path {
        val baseline = height(width)
        val left = width * 0.05f
        val right = width * 0.95f
        val level = baseline / 3.7f
        val ring = 2.35f * level
        val edge = left + (right - left) * 0.46f
        val step = (right - left) * 0.05f
        val lean = width * 0.012f

        val corners = listOf(
            Offset(left, baseline),
            Offset(left + lean, 0f),
            Offset(edge, 0f),
            // The broken edge: down through the attic, a ledge, then the third level.
            Offset(edge + step, baseline - 3 * level),
            Offset(edge + step * 1.6f, baseline - 3 * level),
            Offset(edge + step * 2.6f, baseline - ring),
            // The inner ring, its top sloping gently down to the right.
            Offset(right, baseline - 2.05f * level),
            Offset(right, baseline),
        )
        val wall = Path().apply {
            moveTo(corners[0].x, corners[0].y)
            for (corner in corners.drop(1)) lineTo(corner.x, corner.y)
            close()
        }

        val holes = Path()
        // The lines between the levels.
        for (line in 1..3) holes.addRect(Rect(0f, baseline - line * level - 0.5f, width, baseline - line * level + 0.5f))
        fun narrowing(x: Float) = 1 - 0.4f * (x - left) / (right - left)
        fun holds(rect: Rect) = listOf(Offset(rect.left - 1, rect.top - 1), Offset(rect.right + 1, rect.top - 1)).all { inside(corners, it) }
        // The arches, where the wall holds them whole.
        for (row in 0 until 3) {
            val bottom = baseline - row * level - level * 0.08f
            val height = level * 0.72f
            var x = left + lean + level * 0.25f
            while (x < right) {
                val scale = narrowing(x)
                val arch = Rect(x, bottom - height * scale, x + height * 0.6f * scale, bottom)
                if (holds(arch)) holes.addPath(arch(arch))
                x += arch.width / 0.58f
            }
        }
        // The attic's square windows, and the inner ring's small ones.
        val windows = listOf(Triple(baseline - 3.35f * level, level * 0.2f, left), Triple(baseline - 2.17f * level, level * 0.13f, edge + step * 2.6f))
        for ((y, size, from) in windows) {
            var x = from + level * 0.3f
            while (x < right) {
                val side = size * narrowing(x)
                val window = Rect(x, y - side / 2, x + side, y + side / 2)
                if (holds(window)) holes.addRect(window)
                x += side * 3.2f
            }
        }

        // Trees at the ends.
        val cypress = Rect(left - width * 0.03f, baseline * 0.32f, left - width * 0.03f + width * 0.026f, baseline)
        val trunkWidth = max(1.2f, width * 0.004f)
        val trunk = Rect(right - width * 0.035f, baseline * 0.44f, right - width * 0.035f + trunkWidth, baseline)
        val crown = Rect(trunk.center.x - width * 0.05f, trunk.top - width * 0.02f, trunk.center.x + width * 0.05f, trunk.top + width * 0.01f)
        val trees = Path().apply {
            addOval(cypress)
            addRect(trunk)
            addOval(crown)
        }
        val cut = Path().apply { op(wall, holes, PathOperation.Difference) }
        return Path().apply { op(cut, trees, PathOperation.Union) }
    }

    /** A round-topped opening filling `rect`. */
    private fun arch(rect: Rect): Path {
        val radius = rect.width / 2
        return Path().apply {
            moveTo(rect.left, rect.bottom)
            lineTo(rect.left, rect.top + radius)
            arcTo(Rect(rect.left, rect.top, rect.right, rect.top + 2 * radius), 180f, 180f, false)
            lineTo(rect.right, rect.bottom)
            close()
        }
    }

    /** Whether `point` is inside the polygon with these corners. */
    private fun inside(corners: List<Offset>, point: Offset): Boolean {
        var inside = false
        var j = corners.size - 1
        for (i in corners.indices) {
            val a = corners[i]
            val b = corners[j]
            if ((a.y > point.y) != (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside
            j = i
        }
        return inside
    }
}

/**
 * The ground's art: a giant "Rome" at a heavy weight, as wide as the page allows, fluted like a
 * column, dissolving into the ground toward its baseline. Decoration only. `top` is the ground's
 * edge on screen, `band` the ground seen at rest (from its edge to the bottom inset), in px.
 */
internal fun DrawScope.drawGroundArt(measurer: TextMeasurer, density: Density, centerX: Float, top: Float, width: Float, band: Float, word: Color, ground: Color, sub: Color) {
    if (width <= 0f) return
    // The size at which the word spans `width`, measured, since the tight tracking would fool a guess.
    val probe = 100f
    fun style(px: Float) = TextStyle(fontSize = with(density) { px.toSp() }, fontWeight = FontWeight.Black, letterSpacing = TRACKING.em, color = word)
    val probeWidth = measurer.measure("Rome", style(probe)).size.width.toFloat()
    val size = floor(probe * width / probeWidth)
    val layout = measurer.measure("Rome", style(size))
    // Cap height ≈ 0.72 of the size for the system's sans; the letters' tops sit centred in the band.
    val capHeight = size * 0.72f
    val baselineInLayout = layout.firstBaseline
    val letterTop = max(MIN_LETTER_TOP_DP * density.density, ((band - capHeight) / 2).roundToInt().toFloat())
    val baseline = (letterTop + capHeight).roundToInt().toFloat()
    val height = baseline + 2
    val left = centerX - width / 2
    val textLeft = left + (width - layout.size.width) / 2
    val textTop = top + baseline - baselineInLayout
    val box = Rect(left, top, left + width, top + height)
    drawIntoCanvas { canvas ->
        canvas.saveLayer(box, Paint())
        drawText(layout, topLeft = Offset(textLeft, textTop))
        // Fluting and a capital band, faint, cut to the letters.
        val unit = width / 640f
        var x = textLeft
        val flute = lerp(word, ground, 0.2f)
        while (x < textLeft + layout.size.width) {
            drawRect(flute, Offset(x, top), Size(3 * unit, height), blendMode = BlendMode.SrcAtop)
            x += 11 * unit
        }
        val xHeight = size * 0.53f
        val capBand = max(1.5f, size * 0.02f)
        drawRect(lerp(word, sub, 0.12f), Offset(left, top + baseline - xHeight - capBand / 2), Size(width, capBand), blendMode = BlendMode.SrcAtop)
        // Whole down to the middle of the letters, gone by their baseline.
        drawRect(
            Brush.verticalGradient(
                0f to Color.Black,
                (letterTop + capHeight * 0.45f) / height to Color.Black,
                baseline / height to Color.Transparent,
                startY = top,
                endY = top + height,
            ),
            Offset(left, top),
            Size(width, height),
            blendMode = BlendMode.DstIn,
        )
        canvas.restore()
    }
}

private const val TRACKING = -0.02f
private const val MIN_LETTER_TOP_DP = 14f
