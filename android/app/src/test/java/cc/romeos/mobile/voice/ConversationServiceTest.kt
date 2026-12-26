package cc.romeos.mobile.voice

import android.app.Application
import android.app.NotificationManager
import android.content.Intent
import cc.romeos.mobile.R
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The conversation's notification: a call's, which the system takes only from a service in the foreground. */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class ConversationServiceTest {
    private val app = RuntimeEnvironment.getApplication()
    private val notifications = shadowOf(app.getSystemService(NotificationManager::class.java))
    private val control = object : ConversationControl {
        override fun setMuted(muted: Boolean) = Unit
        override fun end() = Unit
    }

    @After fun end() = ConversationService.hide(app)

    private fun service() = Robolectric.buildService(ConversationService::class.java, Intent(app, ConversationService::class.java)).create()

    @Test fun muteBeforeTheServiceRunsWaitsForItsNotification() {
        ConversationService.show(app, control)
        ConversationService.setMuted(app, true)
        assertTrue(notifications.allNotifications.isEmpty())
        val service = service().startCommand(0, 1).get()
        val shown = shadowOf(service).lastForegroundNotification
        assertEquals(app.getString(R.string.voice_conversation_muted), shown.extras.getCharSequence("android.text").toString())
        ConversationService.setMuted(app, false)
        assertEquals(app.getString(R.string.voice_conversation), notifications.allNotifications.single().extras.getCharSequence("android.text").toString())
    }

    @Test fun muteShowsNothingWhenTheSystemRefusedTheService() {
        ConversationService.show(app, control)
        val service = service()
        shadowOf(service.get()).setThrowInStartForeground(IllegalStateException("refused"))
        service.startCommand(0, 1)
        ConversationService.setMuted(app, true)
        assertTrue(notifications.allNotifications.isEmpty())
    }
}
