package cc.romeos.mobile.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.MotionScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver

// Rome's colors (`RomeColors`, generated from `packages/design-tokens`) laid on Material 3's
// roles. Material's container roles climb from Lowest to Highest in the dark, so they take the
// surface layers in order there; in light Lowest is white, as Material's is. A translucent fill
// is laid over what it sits on first, since Material's components draw a container color as opaque.
private fun scheme(c: RomeColors, dark: Boolean): ColorScheme {
    val base = if (dark) darkColorScheme() else lightColorScheme()
    // A fill made opaque over what it usually sits on: the page in light, a card in the dark,
    // where the page is black and a fill laid on it would sink below the card.
    val opaque = { color: Color -> color.compositeOver(if (dark) c.surfaceRaised else c.canvas) }
    return base.copy(
        primary = c.primary,
        // Tonal elevation tints toward Rome's fill, not Material's baseline purple.
        surfaceTint = c.primary,
        onPrimary = c.onPrimary,
        primaryContainer = c.primaryContainer,
        onPrimaryContainer = c.onPrimaryContainer,
        secondaryContainer = opaque(c.fillStrong),
        onSecondaryContainer = c.fg,
        // A link in a message.
        tertiary = c.primaryText,
        background = c.canvas,
        onBackground = c.fg,
        surface = c.canvas,
        onSurface = c.fg,
        surfaceVariant = c.bubble,
        onSurfaceVariant = c.sub,
        // The page, not below it, in the dark: nothing Rome draws sits under the page.
        surfaceContainerLowest = if (dark) c.canvas else c.surfaceRaised,
        surfaceContainerLow = c.surfaceSunken,
        surfaceContainer = if (dark) c.surfaceRaised else opaque(c.fill),
        surfaceContainerHigh = c.bubble,
        surfaceContainerHighest = if (dark) c.surfaceFloating else opaque(c.fillStrong),
        outline = c.outline,
        outlineVariant = opaque(c.hair),
        error = c.destructive,
    )
}

private val Light = scheme(LightColors, dark = false)
private val Dark = scheme(DarkColors, dark = true)

/** Rome's colors of the theme on screen, light or dark. */
val LocalRomeColors = staticCompositionLocalOf { LightColors }

/**
 * Rome's status hues, which Material 3 has no role for (iOS `Palette.running`, `warning`,
 * `warningText`, `success`). `warningText` is the warning hue deep enough to read as text.
 */
@Immutable
class StatusColors(val running: Color, val warning: Color, val warningText: Color, val success: Color)

private fun status(c: RomeColors) = StatusColors(running = c.running, warning = c.warning, warningText = c.warningText, success = c.success)
private val LightStatus = status(LightColors)
private val DarkStatus = status(DarkColors)

/** The status hues of the theme on screen, light or dark. */
val LocalStatusColors = staticCompositionLocalOf { LightStatus }

/** Material 3 Expressive with Rome's colors: its components' current shapes and its springier motion. */
@Composable
fun RomeTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    CompositionLocalProvider(
        LocalRomeColors provides if (dark) DarkColors else LightColors,
        LocalStatusColors provides if (dark) DarkStatus else LightStatus,
    ) {
        MaterialExpressiveTheme(
            colorScheme = if (dark) Dark else Light,
            motionScheme = MotionScheme.expressive(),
            content = content,
        )
    }
}

/**
 * The surfaces Rome stacks over the page, which Material's roles do not hold in the same order
 * in both themes. Each sits above the page in both themes; in the dark they climb the charcoal
 * ladder (`app-surfaces.md`): page (`canvas`), a raised layer (`surface-raised`), a glass control
 * (`surface-floating` at 88%), a menu (`surface-overlay`). Material's `surfaceContainerLowest` is
 * white in light but the darkest role in the dark, so a raised surface reads [elevated], never
 * that role.
 *
 * - [elevated]: a layer raised off the page, such as the header's avatar disc and name tag, or a
 *   card in a chat.
 * - [glass]: a control floating over the page (the header's buttons, the composer, the status
 *   capsule), with [glassEdge] around it, since a shadow does not show on a dark page.
 * - [menu]: a menu's groups.
 */
@Immutable
class SurfaceColors(val elevated: Color, val glass: Color, val glassEdge: Color, val menu: Color)

private fun surfaces(c: RomeColors) = SurfaceColors(elevated = c.elevated, glass = c.glass, glassEdge = c.glassEdge, menu = c.menu)
private val LightSurfaces = surfaces(LightColors)
private val DarkSurfaces = surfaces(DarkColors)

@Composable
fun surfaceColors(): SurfaceColors = if (isSystemInDarkTheme()) DarkSurfaces else LightSurfaces

/**
 * The drawer's own colors, which no Material role holds: its board, the account row's gear disc
 * (`field`), a selected row's card with its hairline and soft shadow, and the unread count's red.
 * In the dark the board is a step above the page and the selected row a step above the board, so
 * the open drawer and the page behind it stay apart.
 */
class DrawerColors(
    val board: Color,
    val field: Color,
    val selected: Color,
    val hair: Color,
    val shadow: Color,
    val unread: Color,
)

private fun drawer(c: RomeColors) =
    DrawerColors(board = c.drawer, field = c.drawerField, selected = c.drawerSelected, hair = c.hair, shadow = c.softShadow, unread = c.unread)
private val LightDrawer = drawer(LightColors)
private val DarkDrawer = drawer(DarkColors)

@Composable
fun drawerColors(): DrawerColors = if (isSystemInDarkTheme()) DarkDrawer else LightDrawer

/**
 * The app's Settings and the pages it opens, as iOS draws a second-level page: its board
 * (`secondaryPage`) and the cards on it (`secondaryCard`), a step above the board in both themes.
 */
class SettingsColors(val page: Color, val card: Color)

private val LightSettings = SettingsColors(page = LightColors.secondaryPage, card = LightColors.secondaryCard)
private val DarkSettings = SettingsColors(page = DarkColors.secondaryPage, card = DarkColors.secondaryCard)

@Composable
fun settingsColors(): SettingsColors = if (isSystemInDarkTheme()) DarkSettings else LightSettings
