package cc.romeos.mobile.ui

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import cc.romeos.mobile.chat.FileOpening
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The tile alone: the Markdown library needs a newer Java than the unit tests run on. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en")
class MediaTileTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val host = Robolectric.buildActivity(ComponentActivity::class.java)

    @Before fun start() { host.setup() }
    @After fun stop() { host.close() }

    @Test fun aTileReadsItsKindAndNameAndOpensAsItsLinkDoes() {
        val opened = mutableListOf<String>()
        val links = object : UriHandler {
            override fun openUri(uri: String) { opened += uri }
        }
        host.get().setContent {
            RomeTheme {
                CompositionLocalProvider(LocalUriHandler provides links) {
                    Column {
                        MediaTile("/api/assets/a.mp4", FileOpening.Video, "Trip", Modifier)
                        MediaTile("/api/assets/b.mp3", FileOpening.Audio, "", Modifier)
                        // The set's caption shows the title, so the tile only reads it.
                        MediaTile("/api/assets/c.mp4", FileOpening.Video, "Boat", Modifier, captioned = true)
                    }
                }
            }
        }
        compose.onNodeWithText("Trip").assertContentDescriptionEquals("Video").performClick()
        compose.onNodeWithText("Audio").performClick()
        compose.onNodeWithText("Boat").assertDoesNotExist()
        compose.onNodeWithContentDescription("Boat").performClick()
        assertEquals(listOf("/api/assets/a.mp4", "/api/assets/b.mp3", "/api/assets/c.mp4"), opened)
    }
}
