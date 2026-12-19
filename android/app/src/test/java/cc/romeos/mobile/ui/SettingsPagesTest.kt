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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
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
    private var pages by mutableStateOf(listOf<SettingsPage>(SettingsPage.Main))

    @Before fun setUp() {
        host = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        host.get().setContent {
            RomeTheme {
                Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).testTag("sheet")) {
                    SettingsPages(pages, onBack = { pages = pages.dropLast(1) }) { page ->
                        // The left half identifies the page. The right half shows the Settings background.
                        val marker = if (page == SettingsPage.Main) Color.Red else Color.Blue
                        Box(Modifier.fillMaxSize().background(settingsColors().page).testTag(page.toString())) {
                            Box(Modifier.fillMaxWidth(0.5f).fillMaxHeight().background(marker))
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

    private fun checkFades() {
        val initial = frame()
        val x = initial.width / 4
        val y = initial.height / 2
        val background = initial[3 * x, y]
        assertEquals(Color.Red, initial[x, y])
        fun checkTransition(change: () -> Unit) {
            compose.mainClock.autoAdvance = false
            compose.runOnIdle(change)
            // Let NavDisplay lay out the new page before advancing the fade.
            compose.mainClock.advanceTimeByFrame()
            compose.waitForIdle()
            compose.mainClock.advanceTimeBy(240)
            compose.waitForIdle()
            val during = frame()
            val marker = during[x, y]
            assertTrue("Both pages should be visible during the fade: $marker", marker.red > 0.1f && marker.blue > 0.1f)
            val actual = during[3 * x, y]
            assertEquals(background.red, actual.red, 0.005f)
            assertEquals(background.green, actual.green, 0.005f)
            assertEquals(background.blue, actual.blue, 0.005f)
            compose.mainClock.autoAdvance = true
            compose.waitForIdle()
        }
        checkTransition { pages = pages + SettingsPage.Team }
        assertEquals(Color.Blue, frame()[x, y])
        checkTransition { back.onBackPressed() }
        assertEquals(Color.Red, frame()[x, y])
    }

    @Test @Config(qualifiers = "notnight")
    fun pagesFadeOverTheLightSettingsBackground() = checkFades()

    @Test @Config(qualifiers = "night")
    fun pagesFadeOverTheDarkSettingsBackground() = checkFades()

    @Test fun predictiveBackCancelsThenPopsOnlyTheTopPage() {
        val stack = listOf(SettingsPage.Main, SettingsPage.Connections, SettingsPage.Service("test"))
        compose.runOnIdle { pages = stack }
        fun height() = compose.onNodeWithTag(stack.last().toString()).fetchSemanticsNode().boundsInRoot.height
        val original = height()
        fun preview() {
            compose.runOnIdle {
                back.dispatchOnBackStarted(BackEventCompat(0f, 100f, 0f, BackEventCompat.EDGE_LEFT))
                back.dispatchOnBackProgressed(BackEventCompat(100f, 100f, 0.5f, BackEventCompat.EDGE_LEFT))
            }
        }
        preview()
        assertTrue(height() < original)
        compose.runOnIdle { back.dispatchOnBackCancelled() }
        compose.runOnIdle { assertEquals(stack, pages) }
        assertEquals(original, height(), 0.5f)
        preview()
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle { assertEquals(stack.dropLast(1), pages) }
    }
}
