package cc.romeos.mobile.ui

import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.LayoutDirection
import cc.romeos.mobile.R
import cc.romeos.mobile.settings.SettingsPage
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SettingsPagesTest {
    @get:Rule val compose = createEmptyComposeRule()
    private lateinit var host: ActivityController<ComponentActivity>
    private val back get() = host.get().onBackPressedDispatcher
    private var background = Color.Unspecified
    private var pages by mutableStateOf(listOf<SettingsPage>(SettingsPage.Main))

    @Before fun setUp() {
        host = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    }

    private fun showPages(direction: LayoutDirection) {
        host.get().setContent {
            CompositionLocalProvider(LocalLayoutDirection provides direction) {
                RomeTheme {
                    background = settingsColors().page
                    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).testTag("sheet")) {
                        SettingsPages(pages, onBack = { pages = pages.dropLast(1) }) { page ->
                            // The top marks each page. The bottom exposes the background behind both pages.
                            val marker = if (page == SettingsPage.Main) Color.Red else Color.Blue
                            Box(Modifier.fillMaxSize().testTag(page.toString())) {
                                Box(Modifier.fillMaxWidth().fillMaxHeight(0.5f).background(marker))
                            }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @After fun tearDown() {
        host.close()
    }

    private fun frame() = compose.onNodeWithTag("sheet").captureToImage().toPixelMap()

    private fun checkSlides(rtl: Boolean = false) {
        showPages(if (rtl) LayoutDirection.Rtl else LayoutDirection.Ltr)
        val start = if (rtl) Color.Blue else Color.Red
        val end = if (rtl) Color.Red else Color.Blue
        fun checkTransition(change: () -> Unit) {
            compose.mainClock.autoAdvance = false
            compose.runOnIdle(change)
            compose.mainClock.advanceTimeByFrame()
            compose.waitForIdle()
            compose.mainClock.advanceTimeBy(96)
            compose.waitForIdle()
            val pixels = frame()
            val y = pixels.height / 4
            assertEquals(start, pixels[0, y])
            assertEquals(end, pixels[pixels.width - 1, y])
            for (x in 0 until pixels.width) {
                val color = pixels[x, y]
                assertTrue("Unexpected color at $x: $color", color == start || color == end)
                assertEquals(background, pixels[x, 3 * y])
            }
            compose.mainClock.autoAdvance = true
            compose.waitForIdle()
        }
        checkTransition { pages = pages + SettingsPage.Team }
        assertEquals(Color.Blue, frame()[0, 0])
        checkTransition { back.onBackPressed() }
        assertEquals(Color.Red, frame()[0, 0])
    }

    @Test @Config(qualifiers = "notnight")
    fun pagesSlideOverTheLightSettingsBackground() = checkSlides()

    @Test @Config(qualifiers = "night")
    fun pagesSlideOverTheDarkSettingsBackground() = checkSlides()

    @Test fun pagesSlideFromTheLeftInRtl() = checkSlides(rtl = true)

    /** The sheet's first page, Settings itself or a linked Connections page, has Close; a page over it has Back. */
    @Test fun onlyTheFirstPageShowsClose() {
        val context = host.get()
        pages = listOf(SettingsPage.Connections)
        host.get().setContent {
            RomeTheme { SettingsPages(pages, onBack = {}) { SettingsPageScaffold(title = "", onBack = { pages = pages.dropLast(1) }) {} } }
        }
        val close = compose.onNodeWithContentDescription(context.getString(R.string.close))
        val back = compose.onNodeWithContentDescription(context.getString(R.string.back))
        close.assertExists()
        back.assertDoesNotExist()
        compose.runOnIdle { pages = pages + SettingsPage.Service("google") }
        close.assertDoesNotExist()
        back.performClick()
        close.assertExists()
        back.assertDoesNotExist()
    }

    private fun checkPredictiveBack(edge: Int) {
        showPages(LayoutDirection.Ltr)
        val stack = listOf(SettingsPage.Main, SettingsPage.Connections, SettingsPage.Service("test"))
        compose.runOnIdle { pages = stack }
        fun bounds() = compose.onNodeWithTag(stack.last().toString()).fetchSemanticsNode().boundsInRoot
        val original = bounds()
        val fromLeft = edge == BackEventCompat.EDGE_LEFT
        fun preview() {
            compose.runOnIdle {
                val start = if (fromLeft) original.left else original.right
                back.dispatchOnBackStarted(BackEventCompat(start, 100f, 0f, edge))
                back.dispatchOnBackProgressed(BackEventCompat(original.center.x, 100f, 0.5f, edge))
            }
            val during = bounds()
            assertEquals(original.height, during.height, 0.5f)
            assertEquals(original.center.x, if (fromLeft) during.left else during.right, 1f)
        }
        preview()
        compose.runOnIdle { back.dispatchOnBackCancelled() }
        compose.runOnIdle { assertEquals(stack, pages) }
        assertEquals(original, bounds())
        preview()
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle { assertEquals(stack.dropLast(1), pages) }
        compose.onNodeWithTag(stack.last().toString()).assertDoesNotExist()
    }

    @Test fun backFromLeftCancelsThenPopsOnlyTheTopPage() = checkPredictiveBack(BackEventCompat.EDGE_LEFT)

    @Test fun backFromRightCancelsThenPopsOnlyTheTopPage() = checkPredictiveBack(BackEventCompat.EDGE_RIGHT)
}
