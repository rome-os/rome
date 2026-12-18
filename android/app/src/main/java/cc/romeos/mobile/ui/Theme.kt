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
private val Light = lightColorScheme(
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

private val Dark = darkColorScheme(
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
    // The page, not below it: in the dark nothing Rome draws sits under the page (`SurfaceColors`).
    surfaceContainerLowest = Color(0xFF0B0907),
    surfaceContainerLow = Color(0xFF120F0D),
    surfaceContainer = Color(0xFF191513),
    surfaceContainerHigh = Color(0xFF1C1916),
    surfaceContainerHighest = Color(0xFF272320),
    outline = Color(0xFF80756B),
    outlineVariant = Color(0xFF2A2523),
    error = Color(0xFFFF6056),
)

/**
 * Rome's status hues, which Material 3 has no role for (iOS `Palette.running`, `warning`,
 * `warningText`, `success`). `warningText` is the warning hue deep enough to read as text.
 */
@Immutable
class StatusColors(val running: Color, val warning: Color, val warningText: Color, val success: Color)

private val LightStatus = StatusColors(
    running = Color(0xFF0089ED),
    warning = Color(0xFFE9AB2B),
    warningText = Color(0xFF8A5600),
    success = Color(0xFF5B7A4A),
)
private val DarkStatus = StatusColors(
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
 * The surfaces Rome stacks over the page, which Material's roles do not hold in the same order
 * in both themes (iOS `Palette.elevated`, `glass`). Each sits above the page in both themes; in
 * the dark they climb the shared neutral ramp an even step apart: page (`neutral-950`), a raised
 * layer (`neutral-900`), a glass control (`neutral-750` at 88%), a menu (`neutral-700`).
 * Material's `surfaceContainerLowest` is white in light but the darkest role in the dark, so a
 * raised surface reads [elevated], never that role.
 *
 * - [elevated]: a layer raised off the page, such as the header's avatar disc and name tag, or a
 *   card in a chat.
 * - [glass]: a control floating over the page (the header's buttons, the composer, the status
 *   capsule), with [glassEdge] around it, since a shadow does not show on a dark page.
 * - [menu]: a menu's groups.
 */
@Immutable
class SurfaceColors(val elevated: Color, val glass: Color, val glassEdge: Color, val menu: Color)

private val LightSurfaces = SurfaceColors(
    elevated = Color(0xFFFFFFFF),
    glass = Color(0xE0FFFFFF),
    glassEdge = Color(0xFFE3DCD1),
    menu = Color(0xFFF1ECE5),
)

private val DarkSurfaces = SurfaceColors(
    elevated = Color(0xFF1A130F),
    glass = Color(0xE02A2522),
    glassEdge = Color(0x1AFFFFFF),
    menu = Color(0xFF37322F),
)

@Composable
fun surfaceColors(): SurfaceColors = if (isSystemInDarkTheme()) DarkSurfaces else LightSurfaces

/**
 * The drawer's own colors, which no Material role holds, from the iOS `Palette`: its board
 * (`drawer`), the account row's gear disc (`drawerField`), a selected row's card with its
 * hairline and soft shadow, and the unread count's red (`unread`). In the dark the board is a
 * step above the page and the selected row a step above the board, so the open drawer and the
 * page behind it stay apart.
 */
class DrawerColors(
    val board: Color,
    val field: Color,
    val selected: Color,
    val hair: Color,
    val shadow: Color,
    val unread: Color,
)

private val LightDrawer = DrawerColors(
    board = Color(0xFFECE7DF),
    field = Color(0xFFE3DCD1),
    selected = Color(0xFFFFFFFF),
    hair = Color(0x171A130F),
    shadow = Color(0x0F1A130F),
    unread = Color(0xFFE80010),
)

private val DarkDrawer = DrawerColors(
    board = Color(0xFF1A130F),
    field = Color(0xFF2A2522),
    selected = Color(0xFF2A2522),
    hair = Color(0x14FFFFFF),
    shadow = Color(0x4D000000),
    unread = Color(0xFFE80010),
)

@Composable
fun drawerColors(): DrawerColors = if (isSystemInDarkTheme()) DarkDrawer else LightDrawer

/**
 * The app's Settings and the pages it opens, as iOS draws a second-level page: its board
 * (`secondaryPage`) and the cards on it (`secondaryCard`), a step above the board in both themes.
 */
class SettingsColors(val page: Color, val card: Color)

private val LightSettings = SettingsColors(page = Color(0xFFEBE8E2), card = Color(0xFFFFFFFF))
private val DarkSettings = SettingsColors(page = Color(0xFF1C1916), card = Color(0xFF2A2623))

@Composable
fun settingsColors(): SettingsColors = if (isSystemInDarkTheme()) DarkSettings else LightSettings
