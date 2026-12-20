package cc.romeos.mobile.ui

import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.gestures.AnchoredDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.DrawerValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DrawerBackTest {
    @get:Rule val compose = createEmptyComposeRule()
    private lateinit var host: ActivityController<ComponentActivity>
    private val back get() = host.get().onBackPressedDispatcher
    private lateinit var drawer: AnchoredDraggableState<DrawerValue>
    private var threadOpen by mutableStateOf(true)
    private var windowFraction by mutableStateOf(1f)

    @Before fun setUp() {
        host = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    }

    @After fun tearDown() {
        host.close()
    }

    private fun showDrawer(opening: Boolean = false, chatReady: () -> Boolean = { true }) {
        drawer = AnchoredDraggableState(if (opening) DrawerValue.Closed else DrawerValue.Open)
        host.get().setContent {
            Box(Modifier.fillMaxWidth(windowFraction)) {
                RevealDrawer(
                    state = drawer,
                    gesturesEnabled = true,
                    drawerContent = { Box(Modifier.fillMaxSize().testTag("list")) },
                ) { visible ->
                    Box(Modifier.fillMaxSize().testTag("page"))
                    if (opening) LaunchedEffect(Unit) { drawer.openMenu() }
                    if (chatReady()) ThreadBackHandler(visible, threadOpen) { threadOpen = false }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test fun backClosesTheDrawerBeforeTheReplyChain() {
        showDrawer()
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle {
            assertEquals(DrawerValue.Closed, drawer.settledValue)
            assertTrue(threadOpen)
            back.onBackPressed()
        }
        compose.runOnIdle { assertFalse(threadOpen) }
    }

    private fun startPredictiveBack() {
        compose.runOnIdle {
            back.dispatchOnBackStarted(BackEventCompat(0f, 100f, 0f, BackEventCompat.EDGE_LEFT))
            back.dispatchOnBackProgressed(BackEventCompat(100f, 100f, 0.5f, BackEventCompat.EDGE_LEFT))
        }
    }

    @Test fun predictiveBackClosesTheDrawerEvenIfTheChatRegistersLast() {
        var ready by mutableStateOf(false)
        showDrawer { ready }
        compose.runOnIdle { ready = true }
        startPredictiveBack()
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle {
            assertEquals(DrawerValue.Closed, drawer.settledValue)
            assertTrue(threadOpen)
        }
    }

    @Test fun backDuringOpeningKeepsTheReplyChain() {
        compose.mainClock.autoAdvance = false
        var ready by mutableStateOf(false)
        showDrawer(opening = true) { ready }
        compose.mainClock.advanceTimeBy(48)
        compose.runOnIdle { ready = true }
        compose.mainClock.advanceTimeByFrame()
        compose.runOnIdle {
            assertEquals(DrawerValue.Open, drawer.targetValue)
            assertEquals(DrawerValue.Closed, drawer.settledValue)
            back.onBackPressed()
        }
        compose.mainClock.autoAdvance = true
        compose.runOnIdle {
            assertEquals(DrawerValue.Closed, drawer.settledValue)
            assertTrue(threadOpen)
        }
    }

    @Test fun cancellingPredictiveBackRestoresTheDrawerAndKeepsTheReplyChain() {
        showDrawer()
        fun menu() = compose.onNodeWithTag("list").fetchSemanticsNode().boundsInRoot
        fun page() = compose.onNodeWithTag("page", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val original = menu()
        val openPage = page()
        assertEquals(original.right, openPage.left, 1f)
        startPredictiveBack()
        assertEquals(original, menu())
        assertEquals(original.width / 2f, page().left, 1f)
        assertEquals(openPage.height, page().height, 1f)
        compose.runOnIdle { back.dispatchOnBackCancelled() }
        assertEquals(original, menu())
        assertEquals(openPage, page())
        assertEquals(DrawerValue.Open, drawer.settledValue)
        assertTrue(threadOpen)
    }

    @Test fun resizingMidGestureKeepsThePageAtTheSameFraction() {
        showDrawer()
        startPredictiveBack()
        val before = drawer.requireOffset()
        compose.runOnIdle { windowFraction = 0.8f }
        compose.runOnIdle {
            assertTrue(drawer.requireOffset() < before)
            assertEquals(0.5f, drawer.progress(DrawerValue.Closed, DrawerValue.Open), 0.01f)
            back.dispatchOnBackProgressed(BackEventCompat(150f, 100f, 0.75f, BackEventCompat.EDGE_LEFT))
        }
        compose.runOnIdle {
            assertEquals(0.25f, drawer.progress(DrawerValue.Closed, DrawerValue.Open), 0.01f)
            back.onBackPressed()
        }
        compose.runOnIdle {
            assertEquals(DrawerValue.Closed, drawer.settledValue)
            assertTrue(threadOpen)
        }
    }

    @Test fun tappingTheExposedPageOnlyDismissesTheMenu() {
        showDrawer()
        compose.onNodeWithTag("page").assertDoesNotExist()
        compose.onNodeWithContentDescription("Close navigation menu").performClick()
        compose.onNodeWithTag("page").assertExists()
        compose.onNodeWithTag("list").assertDoesNotExist()
        assertTrue(threadOpen)
    }

    @Test fun swipingTheListClosedAndThePageOpenKeepsTheReplyChain() {
        showDrawer()
        compose.onNodeWithTag("list").performTouchInput { swipeLeft() }
        compose.onNodeWithTag("page").performTouchInput { swipeRight() }
        compose.onNodeWithTag("list").assertExists()
        assertEquals(DrawerValue.Open, drawer.settledValue)
        assertTrue(threadOpen)
    }

    @Test fun aPinnedListLeavesBackToTheReplyChain() {
        host.get().setContent {
            val state = remember { AnchoredDraggableState(DrawerValue.Closed) }
            RevealDrawer(state, gesturesEnabled = false, drawerContent = {}) { visible ->
                ThreadBackHandler(visible, threadOpen) { threadOpen = false }
            }
        }
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle { assertFalse(threadOpen) }
    }
}
