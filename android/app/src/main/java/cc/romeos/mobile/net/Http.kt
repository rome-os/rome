package cc.romeos.mobile.net

import cc.romeos.mobile.ImageAuth
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient

/**
 * The app's one HTTP client. Sign-in, the Rome's API and live socket, pictures and the update
 * check all share its connection pool, so a connection to a host, and its TLS handshake, is made
 * once and reused. A variant comes from `client.newBuilder()`, which keeps the pool.
 */
object Http {
    fun isServiceUnavailable(status: Int) = status == 429 || status in 500..599

    val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    /** Pictures in replies and the picture viewer: signed in to the open Rome (`ImageAuth`); an original may be large. */
    val pictures: OkHttpClient by lazy {
        client.newBuilder()
            .addInterceptor(ImageAuth)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()
    }
}
