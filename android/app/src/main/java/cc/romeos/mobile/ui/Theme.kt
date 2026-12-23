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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.style.TextDecoration
import cc.romeos.mobile.R
import cc.romeos.mobile.settings.ColorTheme

// Rome's colors laid on Material 3's roles. The values are in design/colors.json, and what each
// theme changes in design/themes.json, which iOS reads too. The build writes them as resources,
// light and dark (`sharedColors` in app/build.gradle.kts), so `R.color.fill` here is `Palette.fill`
// on iOS. `R.color` alone is Ember: read a color the themes change through [RomeColors].

/** Every color of one theme. [resources] picks the light or dark values, so [dark] must agree with its configuration. */
@Immutable
internal class RomeColors(resources: Resources, dark: Boolean, theme: ColorTheme? = null) {
    private val shades = Shades(resources, theme)

    val scheme: ColorScheme = if (dark) darkScheme(shades) else lightScheme(shades)

    val surfaces = SurfaceColors(
        elevated = shades.color(R.color.elevated),
        glass = shades.color(R.color.glass),
        hair = shades.color(R.color.hair),
        fill = shades.color(R.color.fill),
        markFill = shades.color(R.color.markFill),
        taskChip = shades.color(R.color.taskChip),
        primarySoft = shades.color(R.color.primarySoft),
        dangerSoft = shades.color(R.color.dangerSoft),
        sheet = shades.color(R.color.sheet),
        sheetScrim = shades.color(R.color.sheetScrim),
        chartBar = shades.color(R.color.chartBar),
    )

    val status = StatusColors(
        running = shades.color(R.color.running),
        runningSoft = shades.color(R.color.runningSoft),
        warning = shades.color(R.color.warning),
        warningText = shades.color(R.color.warningText),
        warnSoft = shades.color(R.color.warnSoft),
        success = shades.color(R.color.success),
        successSoft = shades.color(R.color.successSoft),
    )

    val drawer = DrawerColors(
        board = shades.color(R.color.drawer),
        field = shades.color(R.color.drawerField),
        selected = shades.color(R.color.elevated),
        hair = shades.color(R.color.hair),
        shadow = shades.color(R.color.softShadow),
        unread = shades.color(R.color.unread),
    )

    val settings = SettingsColors(
        page = shades.color(R.color.secondaryPage),
        card = shades.color(R.color.secondaryCard),
        fill = shades.color(R.color.secondaryFill),
    )
}

/** The app's color resources with [theme]'s own values over them. */
private class Shades(private val resources: Resources, private val theme: ColorTheme?) {
    fun color(@ColorRes id: Int) = Color(theme?.color(id) ?: resources.getColor(id, null))
}

private fun lightScheme(shades: Shades) = lightColorScheme(
    primary = shades.color(R.color.primary),
    onPrimary = shades.color(R.color.onPrimary),
    primaryContainer = shades.color(R.color.primaryContainer),
    onPrimaryContainer = shades.color(R.color.onPrimaryContainer),
    secondaryContainer = shades.color(R.color.fillStrong),
    onSecondaryContainer = shades.color(R.color.fg),
    tertiary = shades.color(R.color.primaryText),
    background = shades.color(R.color.bg),
    onBackground = shades.color(R.color.fg),
    surface = shades.color(R.color.bg),
    onSurface = shades.color(R.color.fg),
    surfaceVariant = shades.color(R.color.bubble),
    onSurfaceVariant = shades.color(R.color.sub),
    surfaceContainerLowest = shades.color(R.color.elevated),
    surfaceContainerLow = shades.color(R.color.pressed),
    surfaceContainer = shades.color(R.color.fill),
    surfaceContainerHigh = shades.color(R.color.bubble),
    surfaceContainerHighest = shades.color(R.color.fillStrong),
    outline = shades.color(R.color.faint),
    outlineVariant = shades.color(R.color.drawerField),
    error = shades.color(R.color.destructive),
)

private fun darkScheme(shades: Shades) = darkColorScheme(
    primary = shades.color(R.color.primary),
    onPrimary = shades.color(R.color.onPrimary),
    primaryContainer = shades.color(R.color.primaryContainer),
    onPrimaryContainer = shades.color(R.color.onPrimaryContainer),
    secondaryContainer = shades.color(R.color.fillStrong),
    onSecondaryContainer = shades.color(R.color.fg),
    tertiary = shades.color(R.color.primaryText),
    background = shades.color(R.color.bg),
    onBackground = shades.color(R.color.fg),
    surface = shades.color(R.color.bg),
    onSurface = shades.color(R.color.fg),
    surfaceVariant = shades.color(R.color.bubble),
    onSurfaceVariant = shades.color(R.color.sub),
    surfaceContainerLowest = shades.color(R.color.drawer),
    surfaceContainerLow = shades.color(R.color.sheet),
    surfaceContainer = shades.color(R.color.elevated),
    surfaceContainerHigh = shades.color(R.color.bubble),
    surfaceContainerHighest = shades.color(R.color.fill),
    outline = shades.color(R.color.faint),
    outlineVariant = shades.color(R.color.fillStrong),
    error = shades.color(R.color.destructive),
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

/** A link in [color], underlined where that has no hue: Slate's links are the text's own black or white. */
internal fun linkStyle(color: Color) =
    SpanStyle(color = color, textDecoration = if (color.red == color.green && color.green == color.blue) TextDecoration.Underline else null)

/** Material 3 Expressive with Rome's colors, in the theme Settings keeps: its components' current shapes and its springier motion. */
@Composable
fun RomeTheme(content: @Composable () -> Unit) {
    val resources = LocalResources.current
    val dark = isSystemInDarkTheme()
    val context = LocalContext.current
    val colors = remember(resources, dark) { RomeColors(resources, dark, ColorTheme.read(context)) }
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
