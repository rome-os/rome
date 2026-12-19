package cc.romeos.mobile.ui

import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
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
    private lateinit var drawer: DrawerState
    private var threadOpen by mutableStateOf(true)

    @Before fun setUp() {
        host = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    }

    @After fun tearDown() {
        host.close()
    }

    private fun showDrawer(opening: Boolean = false, chatReady: () -> Boolean = { true }) {
        drawer = DrawerState(if (opening) DrawerValue.Closed else DrawerValue.Open)
        host.get().setContent {
            ModalNavigationDrawer(
                drawerState = drawer,
                drawerContent = {
                    DrawerContainer(drawer, drawerColors()) {
                        Box(Modifier.fillMaxSize().testTag("list"))
                    }
                },
            ) {
                if (opening) LaunchedEffect(Unit) { drawer.open() }
                if (chatReady()) ThreadBackHandler(drawer, threadOpen) { threadOpen = false }
            }
        }
        compose.waitForIdle()
    }

    @Test fun backClosesTheDrawerBeforeTheReplyChain() {
        showDrawer()
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle {
            assertTrue(drawer.isClosed)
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
            assertTrue(drawer.isClosed)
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
            assertFalse(drawer.isOpen)
            back.onBackPressed()
        }
        compose.mainClock.autoAdvance = true
        compose.runOnIdle {
            assertTrue(drawer.isClosed)
            assertTrue(threadOpen)
        }
    }

    @Test fun cancellingPredictiveBackRestoresTheDrawerAndKeepsTheReplyChain() {
        showDrawer()
        fun height() = compose.onNodeWithTag("list").fetchSemanticsNode().boundsInRoot.height
        val original = height()
        startPredictiveBack()
        assertTrue(height() < original)
        compose.runOnIdle { back.dispatchOnBackCancelled() }
        assertEquals(original, height(), 0.5f)
        assertTrue(drawer.isOpen)
        assertTrue(threadOpen)
    }

    @Test fun aPinnedListLeavesBackToTheReplyChain() {
        host.get().setContent {
            DrawerContainer(null, drawerColors()) {}
            ThreadBackHandler(null, threadOpen) { threadOpen = false }
        }
        compose.runOnIdle { back.onBackPressed() }
        compose.runOnIdle { assertFalse(threadOpen) }
    }
}
