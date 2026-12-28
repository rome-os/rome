package cc.romeos.mobile.voice

import android.annotation.SuppressLint
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.graphics.drawable.IconCompat
import cc.romeos.mobile.MainActivity
import cc.romeos.mobile.R

/**
 * Keeps a voice conversation going with the screen locked or another app in front, and shows it as
 * an ongoing call: the time it has run, Mute and Hang up, in the shade, on the lock screen and as a
 * chip in the status bar. It takes the place of iOS's Live Activity. It holds nothing of its own:
 * the conversation is the Rome's (`Workspace.calls`), and ends with the app.
 */
class ConversationService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val control = control
        when {
            control == null -> stopSelf()
            intent?.action == MUTE -> control.setMuted(true)
            intent?.action == UNMUTE -> control.setMuted(false)
            intent?.action == END -> control.end()
            // Refused when the app left the front in the moment before: the conversation then
            // goes on while the app shows.
            else -> runCatching {
                ServiceCompat.startForeground(this, NOTIFICATION, notification(this, muted), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            }
        }
        return START_NOT_STICKY
    }

    internal companion object {
        private const val CHANNEL = "voice-conversation"
        private const val NOTIFICATION = 1
        private const val MUTE = "mute"
        private const val UNMUTE = "unmute"
        private const val END = "end"

        /** The conversation that runs, which the notification's buttons reach. */
        private var control: ConversationControl? = null
        private var startedAt = 0L
        private var muted = false

        /** The app is in front, so a plain start does: it may stop at once, which a foreground start may not. */
        fun show(context: Context, running: ConversationControl) {
            control = running
            muted = false
            startedAt = System.currentTimeMillis()
            NotificationManagerCompat.from(context).createNotificationChannel(
                // The lock screen leaves out a quieter channel. This one makes no sound of its own.
                NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_DEFAULT)
                    .setName(context.getString(R.string.voice_conversation))
                    .setSound(null, null)
                    .setShowBadge(false)
                    .build(),
            )
            runCatching { context.startService(Intent(context, ConversationService::class.java)) }
        }

        @SuppressLint("MissingPermission") // Without it the system keeps the notification out of the shade.
        fun setMuted(context: Context, muted: Boolean) {
            this.muted = muted
            // Only one that shows changes. The system refuses a service with an error or silently, and
            // without one a call's notification crashes the app.
            val manager = NotificationManagerCompat.from(context)
            if (manager.activeNotifications.any { it.id == NOTIFICATION }) manager.notify(NOTIFICATION, notification(context, muted))
        }

        fun hide(context: Context) {
            control = null
            context.stopService(Intent(context, ConversationService::class.java))
        }

        fun notification(context: Context, muted: Boolean): Notification {
            val open = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val title = context.getString(R.string.voice_conversation)
            val rome = Person.Builder().setName(context.getString(R.string.rome_name))
                .setIcon(IconCompat.createWithResource(context, R.mipmap.ic_launcher)).setImportant(true).build()
            return NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_graphic_eq)
                .setColor(context.getColor(R.color.primary))
                .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setStyle(NotificationCompat.CallStyle.forOngoingCall(rome, press(context, END)))
                .setContentText(if (muted) context.getString(R.string.voice_conversation_muted) else title)
                .addAction(
                    if (muted) R.drawable.ic_mic_off else R.drawable.ic_mic,
                    context.getString(if (muted) R.string.unmute else R.string.mute),
                    press(context, if (muted) UNMUTE else MUTE),
                )
                .setWhen(startedAt)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        }

        private fun press(context: Context, action: String): PendingIntent =
            PendingIntent.getService(context, 0, Intent(context, ConversationService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE)
    }
}

/** This phone, for the app's voice conversations. */
class AndroidConversationPhone(private val context: Context) : ConversationPhone {
    override fun audio(interruptions: AudioInterruptions): ConversationAudio = SpeakerphoneAudio(context, interruptions)

    override fun watchNetwork(onChange: (Boolean) -> Unit): () -> Unit {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = onChange(true)
            override fun onLost(network: Network) = onChange(false)
        }
        manager.registerDefaultNetworkCallback(callback, Handler(Looper.getMainLooper()))
        return { manager.unregisterNetworkCallback(callback) }
    }

    override fun show(control: ConversationControl) = ConversationService.show(context, control)

    override fun setMuted(muted: Boolean) = ConversationService.setMuted(context, muted)

    override fun hide() = ConversationService.hide(context)
}
