package cc.romeos.mobile

import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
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
        return chain.proceed(
            request.newBuilder()
                .header("Cookie", "${session.cookieName}=${session.token}")
                .header("Origin", InstanceApi.originOf(origin))
                .build(),
        )
    }

    /** A Markdown text whose own-site links (`/api/...`) point at the open Rome. */
    fun absolute(markdown: String): String {
        val origin = session?.origin?.trimEnd('/') ?: return markdown
        return markdown.replace("](/api/", "]($origin/api/")
    }
}
