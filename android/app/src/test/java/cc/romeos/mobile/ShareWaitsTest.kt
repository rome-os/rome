package cc.romeos.mobile

import android.app.Application
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** What another app shared, while it waits for its chat. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ShareWaitsTest {
    private val app = AppModel(ApplicationProvider.getApplicationContext<Application>())

    private fun share(text: String?) = app.receiveShare(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text))

    @Test fun aNewerShareTakesItsPlaceAtOnceAndAnEmptyOneDoesNot() {
        share("first")
        share("second")
        assertEquals("second", app.share.value?.text)
        share(null)
        assertEquals("second", app.share.value?.text)
    }

    @Test fun signingOutDropsItAndOneThatArrivesAfterwardsWaits() {
        share("mine")
        app.signOut()
        assertNull(app.share.value)
        share("next")
        assertEquals("next", app.share.value?.text)
    }

    @Test fun closingTheListDropsItAndTheAppIsLeavingUntilItIsBack() {
        share("first")
        app.dropShare()
        assertNull(app.share.value)
        // The chat uncovered on the way out is not taken for seen.
        assertTrue(app.leaving.value)
        app.stays()
        assertFalse(app.leaving.value)
    }
}
