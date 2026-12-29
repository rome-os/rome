package cc.romeos.mobile.node

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import cc.romeos.mobile.MainActivity
import cc.romeos.mobile.R

/**
 * Keeps the app running in the background and behind the lock screen while this phone is connected,
 * and says so in a notification. It holds nothing of its own: the connection is [NodeHost]'s. It
 * ends with the app: Android stops it when the app is swiped away (`stopWithTask`), and never
 * starts it again by itself.
 */
class PhoneService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Refused when the app left the front in the moment before: the next time it is in front asks again.
        runCatching { ServiceCompat.startForeground(this, NOTIFICATION, notification(this), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) }
            .onFailure { stopSelf() }
        return START_NOT_STICKY
    }

    internal companion object {
        private const val CHANNEL = "phone-connection"
        private const val NOTIFICATION = 2

        fun start(context: Context) {
            NotificationManagerCompat.from(context).createNotificationChannel(
                NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_LOW)
                    .setName(context.getString(R.string.phone_connection))
                    .setShowBadge(false)
                    .build(),
            )
            // A plain start: it may be stopped at once, which a foreground start may not.
            runCatching { context.startService(Intent(context, PhoneService::class.java)) }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, PhoneService::class.java))
        }

        /** For [NodeHost]. */
        fun keepAwake(context: Context): AutoCloseable {
            val lock = context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rome:phone")
            lock.setReferenceCounted(false)
            lock.acquire(60_000)
            return AutoCloseable(lock::release)
        }

        fun notification(context: Context): Notification {
            val open = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val tablet = DeviceKind.of(context) == DeviceKind.Tablet
            return NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(if (tablet) R.drawable.ic_tablet_android else R.drawable.ic_smartphone)
                .setColor(context.getColor(R.color.primary))
                .setContentTitle(context.getString(if (tablet) R.string.tablet_connected else R.string.phone_connected))
                .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setOngoing(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        }
    }
}
