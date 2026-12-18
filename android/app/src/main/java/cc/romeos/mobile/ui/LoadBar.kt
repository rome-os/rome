package cc.romeos.mobile.ui

import android.animation.ValueAnimator
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.LoadBar

/**
 * The bar above a chat whose newest page could not be read (iOS `TranscriptBanners`): "No network
 * connection", or "Couldn't load this chat" with Retry. A retry turns only its button into a
 * spinner; one that fails shakes the bar, and the phone taps once. With animations off in the
 * system settings the bar stays still; the tap still tells.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun LoadBarView(bar: LoadBar?, retryFailures: Int, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    // The bar last shown, kept while it slides away.
    var shown by remember { mutableStateOf(bar) }
    if (bar != null) shown = bar
    val shake = remember { Animatable(0f) }
    val haptics = LocalHapticFeedback.current
    // Only a failure after the bar showed shakes it, never the count it came with.
    val seen = remember { mutableStateOf(retryFailures) }
    LaunchedEffect(retryFailures) {
        if (retryFailures == seen.value) return@LaunchedEffect
        seen.value = retryFailures
        haptics.performHapticFeedback(HapticFeedbackType.Reject)
        if (!ValueAnimator.areAnimatorsEnabled()) return@LaunchedEffect
        // iOS's keyframes: -7, 6, -4, 2, 0 points over 0.35 s.
        for ((to, millis) in listOf(-7f to 60, 6f to 80, -4f to 80, 2f to 70, 0f to 60)) {
            shake.animateTo(to, tween(millis, easing = LinearEasing))
        }
    }
    AnimatedVisibility(
        visible = bar != null,
        enter = slideInVertically(spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow)) { -it } + fadeIn(),
        exit = slideOutVertically(spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow)) { -it } + fadeOut(),
        modifier = modifier,
    ) {
        when (val current = shown) {
            LoadBar.Offline -> BarSurface(
                tint = LocalStatusColors.current.warning.copy(alpha = if (isSystemInDarkTheme()) 0.14f else 0.17f),
                content = LocalStatusColors.current.warningText,
                modifier = Modifier.testTag("load-bar-offline"),
            ) {
                Icon(RomeIcons.WifiOff, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text(stringResource(R.string.load_offline), style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f, fill = false))
                Spacer(Modifier.width(10.dp))
            }
            is LoadBar.Failed -> BarSurface(
                tint = MaterialTheme.colorScheme.error.copy(alpha = if (isSystemInDarkTheme()) 0.14f else 0.09f),
                content = MaterialTheme.colorScheme.error,
                modifier = Modifier.offset { IntOffset(shake.value.dp.roundToPx(), 0) }.testTag("load-bar-failed"),
            ) {
                Icon(RomeIcons.ErrorFilled, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                // Large text or a narrow pane wraps the words, never squeezes out Retry.
                Text(stringResource(R.string.load_failed), style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f, fill = false))
                Spacer(Modifier.width(10.dp))
                val loading = stringResource(R.string.loading)
                Button(
                    onClick = onRetry,
                    enabled = !current.busy,
                    shapes = ButtonDefaults.shapes(),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                        disabledContainerColor = MaterialTheme.colorScheme.error,
                        disabledContentColor = MaterialTheme.colorScheme.onError,
                    ),
                    contentPadding = ButtonDefaults.contentPaddingFor(ButtonDefaults.ExtraSmallContainerHeight),
                    modifier = Modifier
                        .heightIn(min = ButtonDefaults.ExtraSmallContainerHeight)
                        .semantics { if (current.busy) stateDescription = loading }
                        .testTag("load-bar-retry"),
                ) {
                    // The label keeps its width under the spinner, so the bar does not move.
                    Box(contentAlignment = Alignment.Center) {
                        Text(
                            stringResource(R.string.retry),
                            style = MaterialTheme.typography.labelLarge,
                            color = if (current.busy) Color.Transparent else MaterialTheme.colorScheme.onError,
                        )
                        if (current.busy) LoadingIndicator(Modifier.size(22.dp), color = MaterialTheme.colorScheme.onError)
                    }
                }
            }
            null -> Unit
        }
    }
}

/** The bar's capsule: a soft tint over the page's surface, as iOS's over its material. */
@Composable
private fun BarSurface(tint: Color, content: Color, modifier: Modifier = Modifier, row: @Composable RowScope.() -> Unit) {
    Surface(
        // A capsule at one line; two lines keep the same corners.
        shape = RoundedCornerShape(20.dp),
        color = tint.compositeOver(MaterialTheme.colorScheme.surfaceContainerLowest),
        contentColor = content,
        shadowElevation = 2.dp,
        modifier = modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.heightIn(min = 40.dp).padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
            content = row,
        )
    }
}
