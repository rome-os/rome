package cc.romeos.mobile.node

import android.app.Application
import android.app.Service
import android.content.Intent
import cc.romeos.mobile.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class PhoneServiceTest {
    private val app = RuntimeEnvironment.getApplication()
    private val service = Robolectric.buildService(PhoneService::class.java, Intent(app, PhoneService::class.java)).create()

    @Test fun itSaysThePhoneIsConnectedAndIsNotStartedAgainByAndroid() {
        assertEquals(Service.START_NOT_STICKY, service.get().onStartCommand(null, 0, 1))
        val shown = shadowOf(service.get()).lastForegroundNotification
        assertEquals(app.getString(R.string.phone_connected), shown.extras.getCharSequence("android.title").toString())
    }

    @Test fun refusedItEndsAndStartsAnotherTime() {
        shadowOf(service.get()).setThrowInStartForeground(IllegalStateException("refused"))
        service.startCommand(0, 1)
        assertNull(shadowOf(service.get()).lastForegroundNotification)
        assertTrue(shadowOf(service.get()).isStoppedBySelf)
    }
}
