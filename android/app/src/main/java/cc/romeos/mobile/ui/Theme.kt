package cc.romeos.mobile.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.MotionScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

// Rome's colors (ios/Rome/Design/Theme.swift `Palette`) laid on Material 3's roles.
//
// Each platform keeps its own copy of these colors, and nothing checks that the copies agree:
// iOS `Palette` in ios/Rome/Design/Theme.swift, the web's Ember theme in
// packages/web/src/lib/themes.ts, and this file. A color changed here changes in those two files
// in the same PR, unless the PR says why Android keeps its own value. `background` is also
// repeated as `page` in res/values/themes.xml and res/values-night/themes.xml.
internal val Light = lightColorScheme(
    primary = Color(0xFFD86F4C),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFF6DED3),
    onPrimaryContainer = Color(0xFF5A2410),
    secondaryContainer = Color(0xFFE8E1D7),
    onSecondaryContainer = Color(0xFF1A130F),
    // iOS `primaryText`: a link in a message.
    tertiary = Color(0xFFB4532F),
    background = Color(0xFFF4F3EF),
    onBackground = Color(0xFF1A130F),
    surface = Color(0xFFF4F3EF),
    onSurface = Color(0xFF1A130F),
    surfaceVariant = Color(0xFFEBE4DA),
    onSurfaceVariant = Color(0xFF7A6857),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF1ECE5),
    surfaceContainer = Color(0xFFEFE9E1),
    surfaceContainerHigh = Color(0xFFEBE4DA),
    surfaceContainerHighest = Color(0xFFE8E1D7),
    outline = Color(0xFFA3968A),
    outlineVariant = Color(0xFFE3DCD1),
    error = Color(0xFFE0232B),
)

internal val Dark = darkColorScheme(
    primary = Color(0xFFD86F4C),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFF4A2618),
    onPrimaryContainer = Color(0xFFEE9A7C),
    secondaryContainer = Color(0xFF2A2523),
    onSecondaryContainer = Color(0xFFF4F3EF),
    tertiary = Color(0xFFEE9A7C),
    background = Color(0xFF0B0907),
    onBackground = Color(0xFFF4F3EF),
    surface = Color(0xFF0B0907),
    onSurface = Color(0xFFF4F3EF),
    surfaceVariant = Color(0xFF1C1916),
    onSurfaceVariant = Color(0xFFB0A294),
    surfaceContainerLowest = Color(0xFF050404),
    surfaceContainerLow = Color(0xFF120F0D),
    surfaceContainer = Color(0xFF191513),
    surfaceContainerHigh = Color(0xFF1C1916),
    surfaceContainerHighest = Color(0xFF272320),
    outline = Color(0xFF80756B),
    outlineVariant = Color(0xFF2A2523),
    error = Color(0xFFFF6056),
)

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

internal val LightSurfaces = SurfaceColors(
    elevated = Color.White,
    glass = Color.White.copy(alpha = 0.78f),
    hair = Light.onSurface.copy(alpha = 0.09f),
    fill = Light.surfaceContainer,
    markFill = Color.White,
    taskChip = Light.onSurface.copy(alpha = 0.09f),
    primarySoft = Light.primary.copy(alpha = 0.14f),
    dangerSoft = Light.error.copy(alpha = 0.09f),
    sheet = Light.background,
    sheetScrim = Color.Black.copy(alpha = 0.20f),
    chartBar = Color(0xFFE3DBCF),
)

internal val DarkSurfaces = SurfaceColors(
    elevated = Dark.surfaceContainer,
    glass = Color(0xFF1E1A17).copy(alpha = 0.80f),
    hair = Color.White.copy(alpha = 0.08f),
    fill = Dark.surfaceContainerHighest,
    markFill = Color(0xFF4B433C),
    taskChip = Color.White.copy(alpha = 0.12f),
    primarySoft = Dark.primary.copy(alpha = 0.20f),
    dangerSoft = Dark.error.copy(alpha = 0.14f),
    sheet = Dark.surfaceContainerLow,
    sheetScrim = Color.Black.copy(alpha = 0.45f),
    chartBar = Color(0xFF45403B),
)

@Composable
internal fun surfaceColors(): SurfaceColors = if (isSystemInDarkTheme()) DarkSurfaces else LightSurfaces

/**
 * Rome's status hues, which Material 3 has no role for (iOS `Palette.running`, `warning`,
 * `warningText`, `success`). `warningText` is the warning hue deep enough to read as text.
 */
@Immutable
class StatusColors(
    val running: Color,
    val warning: Color,
    val warningText: Color,
    val success: Color,
    dark: Boolean,
) {
    val runningSoft = running.copy(alpha = if (dark) 0.16f else 0.10f)
    val warnSoft = warning.copy(alpha = if (dark) 0.14f else 0.17f)
    val successSoft = success.copy(alpha = if (dark) 0.14f else 0.12f)
}

private val LightStatus = StatusColors(
    dark = false,
    running = Color(0xFF0089ED),
    warning = Color(0xFFE9AB2B),
    warningText = Color(0xFF8A5600),
    success = Color(0xFF5B7A4A),
)
private val DarkStatus = StatusColors(
    dark = true,
    running = Color(0xFF39A3FF),
    warning = Color(0xFFF3B94C),
    warningText = Color(0xFFF7C15F),
    success = Color(0xFF4AC06C),
)

/** The status hues of the theme on screen, light or dark. */
val LocalStatusColors = staticCompositionLocalOf { LightStatus }

/** Material 3 Expressive with Rome's colors: its components' current shapes and its springier motion. */
@Composable
fun RomeTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    CompositionLocalProvider(LocalStatusColors provides if (dark) DarkStatus else LightStatus) {
        MaterialExpressiveTheme(
            colorScheme = if (dark) Dark else Light,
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

internal val LightDrawer = DrawerColors(
    board = Color(0xFFECE7DF),
    field = Color(0xFFE3DCD1),
    selected = LightSurfaces.elevated,
    hair = LightSurfaces.hair,
    shadow = Color(0x0F1A130F),
    unread = Color(0xFFE80010),
)

internal val DarkDrawer = DrawerColors(
    board = Color(0xFF050404),
    field = Color(0xFF1E1A17),
    selected = DarkSurfaces.elevated,
    hair = DarkSurfaces.hair,
    shadow = Color(0x4D000000),
    unread = Color(0xFFE80010),
)

@Composable
fun drawerColors(): DrawerColors = if (isSystemInDarkTheme()) DarkDrawer else LightDrawer

/**
 * The app's Settings and the pages it opens, as iOS draws a second-level page: its board
 * (`secondaryPage`) and the cards on it (`secondaryCard`), a step above the board in both themes.
 */
class SettingsColors(val page: Color, val card: Color, val fill: Color)

private val LightSettings = SettingsColors(page = Color(0xFFEBE8E2), card = Color.White, fill = LightSurfaces.fill)
private val DarkSettings = SettingsColors(page = Color(0xFF1C1916), card = Color(0xFF2A2623), fill = Color(0xFF3A3430))

@Composable
fun settingsColors(): SettingsColors = if (isSystemInDarkTheme()) DarkSettings else LightSettings
