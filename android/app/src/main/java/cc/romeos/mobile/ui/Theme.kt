package cc.romeos.mobile.ui

import android.content.res.Resources
import androidx.annotation.ColorRes
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.MotionScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalResources
import cc.romeos.mobile.R

// Rome's colors laid on Material 3's roles. The values are in design/colors.json, which iOS reads
// too. The build writes them as color resources, light and dark (`sharedColors` in
// app/build.gradle.kts), so `R.color.fill` here is `Palette.fill` on iOS.

private fun Resources.color(@ColorRes id: Int) = Color(getColor(id, null))

/** Every color of one theme. [resources] picks the light or dark values, so [dark] must agree with its configuration. */
@Immutable
internal class RomeColors(resources: Resources, dark: Boolean) {
    val scheme: ColorScheme = if (dark) darkScheme(resources) else lightScheme(resources)

    val surfaces = SurfaceColors(
        elevated = resources.color(R.color.elevated),
        glass = resources.color(R.color.glass),
        hair = resources.color(R.color.hair),
        fill = resources.color(R.color.fill),
        markFill = resources.color(R.color.markFill),
        taskChip = resources.color(R.color.taskChip),
        primarySoft = resources.color(R.color.primarySoft),
        dangerSoft = resources.color(R.color.dangerSoft),
        sheet = resources.color(R.color.sheet),
        sheetScrim = resources.color(R.color.sheetScrim),
        chartBar = resources.color(R.color.chartBar),
    )

    val status = StatusColors(
        running = resources.color(R.color.running),
        runningSoft = resources.color(R.color.runningSoft),
        warning = resources.color(R.color.warning),
        warningText = resources.color(R.color.warningText),
        warnSoft = resources.color(R.color.warnSoft),
        success = resources.color(R.color.success),
        successSoft = resources.color(R.color.successSoft),
    )

    val drawer = DrawerColors(
        board = resources.color(R.color.drawer),
        field = resources.color(R.color.drawerField),
        selected = resources.color(R.color.elevated),
        hair = resources.color(R.color.hair),
        shadow = resources.color(R.color.softShadow),
        unread = resources.color(R.color.unread),
    )

    val hold = HoldColors(
        panel = resources.color(R.color.holdPanel),
        rest = resources.color(R.color.holdRest),
        restEdge = resources.color(R.color.holdRestEdge),
        low = resources.color(R.color.holdLow),
        high = resources.color(R.color.holdHigh),
        edge = resources.color(R.color.holdEdge),
        muted = resources.color(R.color.holdMuted),
        cancel = resources.color(R.color.holdCancel),
        shadow = resources.color(R.color.cardShadow),
    )

    val settings = SettingsColors(
        page = resources.color(R.color.secondaryPage),
        card = resources.color(R.color.secondaryCard),
        fill = resources.color(R.color.secondaryFill),
    )
}

// The container colors written out here are Material's own: iOS draws nothing with them.
private fun lightScheme(resources: Resources) = lightColorScheme(
    primary = resources.color(R.color.primary),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFFFF0E8),
    onPrimaryContainer = Color(0xFF5C2400),
    secondaryContainer = resources.color(R.color.fillStrong),
    onSecondaryContainer = resources.color(R.color.fg),
    tertiary = resources.color(R.color.primaryText),
    background = resources.color(R.color.bg),
    onBackground = resources.color(R.color.fg),
    surface = resources.color(R.color.bg),
    onSurface = resources.color(R.color.fg),
    surfaceVariant = resources.color(R.color.bubble),
    onSurfaceVariant = resources.color(R.color.sub),
    surfaceContainerLowest = resources.color(R.color.elevated),
    surfaceContainerLow = resources.color(R.color.pressed),
    surfaceContainer = resources.color(R.color.fill),
    surfaceContainerHigh = resources.color(R.color.bubble),
    surfaceContainerHighest = resources.color(R.color.fillStrong),
    outline = resources.color(R.color.faint),
    outlineVariant = resources.color(R.color.drawerField),
    error = resources.color(R.color.destructive),
)

private fun darkScheme(resources: Resources) = darkColorScheme(
    primary = resources.color(R.color.primary),
    onPrimary = Color.White,
    primaryContainer = Color(0xFF3A1C0F),
    onPrimaryContainer = resources.color(R.color.primaryText),
    secondaryContainer = resources.color(R.color.fillStrong),
    onSecondaryContainer = resources.color(R.color.fg),
    tertiary = resources.color(R.color.primaryText),
    background = resources.color(R.color.bg),
    onBackground = resources.color(R.color.fg),
    surface = resources.color(R.color.bg),
    onSurface = resources.color(R.color.fg),
    surfaceVariant = resources.color(R.color.bubble),
    onSurfaceVariant = resources.color(R.color.sub),
    surfaceContainerLowest = resources.color(R.color.drawer),
    surfaceContainerLow = resources.color(R.color.sheet),
    surfaceContainer = resources.color(R.color.elevated),
    surfaceContainerHigh = resources.color(R.color.bubble),
    surfaceContainerHighest = resources.color(R.color.fill),
    outline = resources.color(R.color.faint),
    outlineVariant = resources.color(R.color.fillStrong),
    error = resources.color(R.color.destructive),
)

private val LocalRomeColors = staticCompositionLocalOf<RomeColors> { error("Rome's colors are read inside RomeTheme") }

/** iOS Palette colors for surfaces that don't map to one Material role in both themes. */
@Immutable
internal class SurfaceColors(
    val elevated: Color,
    val glass: Color,
    val hair: Color,
    val fill: Color,
    val markFill: Color,
    val taskChip: Color,
    val primarySoft: Color,
    val dangerSoft: Color,
    val sheet: Color,
    val sheetScrim: Color,
    val chartBar: Color,
)

@Composable
@ReadOnlyComposable
internal fun surfaceColors(): SurfaceColors = LocalRomeColors.current.surfaces

/**
 * Rome's status hues, which Material 3 has no role for (iOS `Palette.running`, `warning`,
 * `warningText`, `success`). `warningText` is the warning hue deep enough to read as text.
 */
@Immutable
class StatusColors(
    val running: Color,
    val runningSoft: Color,
    val warning: Color,
    val warningText: Color,
    val warnSoft: Color,
    val success: Color,
    val successSoft: Color,
)

/** The status hues of the theme on screen, light or dark. */
val LocalStatusColors = staticCompositionLocalOf<StatusColors> { error("Status colors are read inside RomeTheme") }

/** Material 3 Expressive with Rome's colors: its components' current shapes and its springier motion. */
@Composable
fun RomeTheme(content: @Composable () -> Unit) {
    val resources = LocalResources.current
    val dark = isSystemInDarkTheme()
    val colors = remember(resources, dark) { RomeColors(resources, dark) }
    CompositionLocalProvider(LocalRomeColors provides colors, LocalStatusColors provides colors.status) {
        MaterialExpressiveTheme(
            colorScheme = colors.scheme,
            motionScheme = MotionScheme.expressive(),
            content = content,
        )
    }
}

/**
 * The drawer's own colors, which no Material role holds, from the iOS `Palette`: its board
 * (`drawer`), the account row's gear disc (`drawerField`), a selected row's card
 * (`elevated`) with its hairline and soft shadow, and the unread count's red (`unread`).
 */
class DrawerColors(
    val board: Color,
    val field: Color,
    val selected: Color,
    val hair: Color,
    val shadow: Color,
    val unread: Color,
)

@Composable
@ReadOnlyComposable
fun drawerColors(): DrawerColors = LocalRomeColors.current.drawer

/**
 * The app's Settings and the pages it opens, as iOS draws a second-level page: its board
 * (`secondaryPage`) and the cards on it (`secondaryCard`), a step above the board in both themes.
 */
class SettingsColors(val page: Color, val card: Color, val fill: Color)

@Composable
@ReadOnlyComposable
fun settingsColors(): SettingsColors = LocalRomeColors.current.settings

/** Hold to talk's own colors: the field during a hold ([panel], a call card's bar too), and the arc's parts, gray at rest and bright under the finger. */
@Immutable
internal class HoldColors(
    val panel: Color,
    val rest: Color,
    val restEdge: Color,
    val low: Color,
    val high: Color,
    val edge: Color,
    val muted: Color,
    val cancel: Color,
    val shadow: Color,
)

@Composable
@ReadOnlyComposable
internal fun holdColors(): HoldColors = LocalRomeColors.current.hold
