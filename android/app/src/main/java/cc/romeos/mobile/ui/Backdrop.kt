package cc.romeos.mobile.ui

import android.os.Build
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * The page behind a glass control, drawn once more into a layer that the control blurs, as
 * iOS's glass does. Android blurs nothing behind a view, so the page records what it draws
 * here ([backdropSource]) and each [GlassSurface] over it draws that, blurred, inside its
 * shape. Android 12 and later only, where a layer can blur; older phones get none.
 */
@Stable
class Backdrop internal constructor(internal val layer: GraphicsLayer) {
    /** Where the page's top left sits on the screen. */
    internal var origin by mutableStateOf(Offset.Zero)
}

/** The backdrop a [GlassSurface] blurs, provided around the controls that float over the page. */
val LocalBackdrop = staticCompositionLocalOf<Backdrop?> { null }

/** A backdrop for a page, or null on a phone that cannot blur. */
@Composable
fun rememberBackdrop(): Backdrop? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null
    val layer = rememberGraphicsLayer()
    return remember(layer) { Backdrop(layer) }
}

/**
 * Draws this content into [backdrop] as well, on `page`: the blurred page is then solid, so
 * nothing under a glass control, such as its own shadow, shows through it.
 */
fun Modifier.backdropSource(backdrop: Backdrop?, page: Color): Modifier =
    if (backdrop == null) {
        this
    } else {
        onGloballyPositioned { backdrop.origin = it.positionInRoot() }
            .drawWithContent {
                backdrop.layer.record {
                    drawRect(page)
                    this@drawWithContent.drawContent()
                }
                drawLayer(backdrop.layer)
            }
    }

/** How far the page behind glass blurs. */
private val GLASS_BLUR = 8.dp

/**
 * A glass control over the page: the page behind it blurred, under a light veil of the
 * field's color, with a hairline and a soft shadow. Without a backdrop the veil lies on the
 * plain page color instead, opaque: a see-through surface would show its own shadow through.
 */
@Composable
fun GlassSurface(
    shape: Shape,
    modifier: Modifier = Modifier,
    shadowElevation: Dp = 2.dp,
    content: @Composable () -> Unit,
) {
    val backdrop = LocalBackdrop.current
    val veil = MaterialTheme.colorScheme.surfaceContainerLowest.copy(alpha = 0.6f)
    Surface(
        shape = shape,
        color = if (backdrop == null) veil.compositeOver(MaterialTheme.colorScheme.background) else Color.Transparent,
        shadowElevation = shadowElevation,
        border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = modifier,
    ) {
        if (backdrop == null) {
            content()
        } else {
            val blurred = rememberGraphicsLayer()
            var at by remember { mutableStateOf(Offset.Zero) }
            Box(
                propagateMinConstraints = true,
                modifier = Modifier
                    .onGloballyPositioned { at = it.positionInRoot() }
                    .drawBehind {
                        val radius = GLASS_BLUR.toPx()
                        blurred.renderEffect = BlurEffect(radius, radius, TileMode.Clamp)
                        // Only the part of the page under this control, which keeps the blur small.
                        blurred.record {
                            translate(backdrop.origin.x - at.x, backdrop.origin.y - at.y) { drawLayer(backdrop.layer) }
                        }
                        drawLayer(blurred)
                        drawRect(veil)
                    },
            ) { content() }
        }
    }
}
