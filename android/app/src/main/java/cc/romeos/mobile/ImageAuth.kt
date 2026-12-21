package cc.romeos.mobile

import android.content.Context
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.Http
import cc.romeos.mobile.net.InstanceSession
import coil3.ImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import java.io.File
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Interceptor
import okhttp3.Response

/**
 * Signs the pictures a reply shows (`/api/assets/...`) in with the open
 * Rome's session. Only requests to that Rome's own host carry the cookie.
 */
object ImageAuth : Interceptor {
    @Volatile var session: InstanceSession? = null

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val session = session ?: return chain.proceed(request)
        val origin = session.origin.toHttpUrl()
        if (request.url.host != origin.host || request.url.port != origin.port || request.url.scheme != origin.scheme) {
            return chain.proceed(request)
        }
        // A preview's session: the picture waits for the Rome's open, as every request to it does.
        kotlinx.coroutines.runBlocking { session.ready() }
        return chain.proceed(
            request.newBuilder()
                .header("Cookie", "${session.cookieName}=${session.token}")
                .header("Origin", InstanceApi.originOf(origin))
                .build(),
        )
    }

    /** The app's one picture loader: pictures in replies load with the open Rome's session. */
    fun loader(context: Context): ImageLoader = ImageLoader.Builder(context)
        .components { add(OkHttpNetworkFetcherFactory(callFactory = { Http.pictures })) }
        .build()

    /**
     * Sign-out: the pictures the account saw and the files it opened leave the phone, as on iOS, so
     * the next account never finds them. Runs on a background thread.
     */
    fun forget(context: Context, loader: ImageLoader) {
        loader.memoryCache?.clear()
        loader.diskCache?.clear()
        for (folder in OPENED) File(context.cacheDir, folder).deleteRecursively()
    }

    /**
     * Where the picture viewer and opened files and outputs are downloaded, and where the camera
     * leaves a photo the composer has not read yet, under the app's cache.
     */
    private val OPENED = listOf("pictures", "outputs", "camera")

    /** A Markdown text whose own-site links (`/api/...`) point at the open Rome. */
    fun absolute(markdown: String): String {
        val origin = session?.origin?.trimEnd('/') ?: return markdown
        return markdown.replace("](/api/", "]($origin/api/")
    }
}
