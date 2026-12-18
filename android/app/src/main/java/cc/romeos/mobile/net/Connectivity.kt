package cc.romeos.mobile.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities

/**
 * Whether the phone has a network at all, which tells "no network" from "the Rome did not answer"
 * when a read fails (iOS `APIError.offline`, which URLSession decides the same way).
 */
object Connectivity {
    /** Asked when a read fails. The app sets it from the system's network state; tests set their own. */
    @Volatile var offline: () -> Boolean = { false }

    /**
     * Reads the phone's default network from now on. A network with internet counts, validated or
     * not: a network that cannot reach Google's check page, as many in China, still reaches a Rome.
     */
    fun watch(context: Context) {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return
        offline = {
            val capabilities = manager.activeNetwork?.let(manager::getNetworkCapabilities)
            capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) != true
        }
    }
}
