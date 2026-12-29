package cc.romeos.mobile.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow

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

    /** Each time the phone gets a network it did not have. */
    fun arrivals(context: Context): Flow<Unit> = callbackFlow {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        var known = manager.activeNetwork
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (network != known) trySend(Unit)
                known = network
            }
        }
        manager.registerDefaultNetworkCallback(callback)
        awaitClose { manager.unregisterNetworkCallback(callback) }
    }
}
