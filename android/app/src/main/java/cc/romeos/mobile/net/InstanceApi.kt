package cc.romeos.mobile.net

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** The instance answered with a status the call does not take. */
class ApiException(val status: Int, message: String) : IOException(message)

/**
 * How the app reaches one instance: its origin, and the session cookie that
 * signs each request in. `renew` gets a fresh session after a 401 and says
 * whether it did; the request then runs once more.
 */
class InstanceSession(
    val origin: String,
    @Volatile var token: String,
    val cookieName: String = GUARDIAN_COOKIE,
    val renew: suspend () -> String?,
) {
    private val renewing = Mutex()

    /** A fresh token after `stale` was refused, shared by every request that saw the 401. */
    suspend fun renewed(stale: String): String? = renewing.withLock {
        if (token != stale) return token
        renew()?.also { token = it }
    }

    companion object {
        const val GUARDIAN_COOKIE = "rome_session"
    }
}

/**
 * The dashboard API (`/api/...`) of one instance. Every request carries the
 * session cookie and the instance's own origin: the server takes a cookie on
 * the live socket, and a change on guarded routes, only from its own origin,
 * and a native request sends none (ios/AGENTS.md).
 */
class InstanceApi(
    val session: InstanceSession,
    val http: OkHttpClient = defaultClient(),
) {
    val originUrl: HttpUrl = session.origin.toHttpUrl()

    fun signed(builder: Request.Builder, token: String = session.token): Request.Builder =
        builder
            .header("Cookie", "${session.cookieName}=$token")
            .header("Origin", originOf(originUrl))

    fun url(path: String, query: Map<String, String?> = emptyMap()): HttpUrl {
        val builder = originUrl.newBuilder().encodedPath("/api$path")
        for ((name, value) in query) if (value != null) builder.addQueryParameter(name, value)
        return builder.build()
    }

    /** Runs `request`, renewing the session once on a 401. Returns the body text. */
    suspend fun call(path: String, method: String = "GET", body: JsonObject? = null, query: Map<String, String?> = emptyMap()): String =
        withContext(Dispatchers.IO) {
            var token = session.token
            repeat(2) { attempt ->
                val requestBody = body?.toString()?.toRequestBody(JSON)
                    ?: if (method == "POST") ByteArray(0).toRequestBody(null) else null
                val request = signed(Request.Builder().url(url(path, query)).method(method, requestBody), token).build()
                http.newCall(request).execute().use { response ->
                    val text = response.body.string()
                    if (response.code == 401 && attempt == 0) {
                        token = session.renewed(token) ?: throw ApiException(401, "session expired")
                        return@repeat
                    }
                    if (!response.isSuccessful) throw ApiException(response.code, text.take(200))
                    return@withContext text
                }
            }
            throw ApiException(401, "session expired")
        }

    suspend fun conciergeChats(): List<ConciergeChat> =
        RomeJson.decodeFromString<ConciergeChatsResponse>(call("/concierge/chats")).chats

    suspend fun startTopicChat(): ConciergeChat =
        RomeJson.decodeFromString(call("/concierge/chats", "POST", JsonObject(emptyMap())))

    suspend fun messages(sessionId: String, before: String? = null, limit: Int = PAGE): MessagePage =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/messages", query = mapOf("limit" to "$limit", "before" to before)))

    /** Sends a message. `inputId` becomes the stored message's id. The Chat takes it now, ending a running turn. */
    suspend fun send(sessionId: String, text: String, inputId: String): CreatedTurn =
        RomeJson.decodeFromString(
            call(
                "/chat/sessions/${seg(sessionId)}/turns",
                "POST",
                JsonObject(mapOf("text" to JsonPrimitive(text), "inputId" to JsonPrimitive(inputId), "priority" to JsonPrimitive("now"))),
            ),
        )

    suspend fun activeTurns(sessionId: String): List<ActiveTurn> =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/turns"))

    suspend fun interrupt(turnId: String) {
        call("/chat/turns/${seg(turnId)}/interrupt", "POST")
    }

    suspend fun markRead(sessionId: String) {
        call("/chat/sessions/${seg(sessionId)}/read", "POST")
    }

    companion object {
        const val PAGE = 50
        private val JSON = "application/json".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .build()

        fun originOf(url: HttpUrl): String {
            val defaultPort = HttpUrl.defaultPort(url.scheme)
            return "${url.scheme}://${url.host}" + if (url.port != defaultPort) ":${url.port}" else ""
        }

        /** One path segment, percent-encoded. */
        fun seg(value: String): String = HttpUrl.Builder().scheme("https").host("x").addPathSegment(value).build().encodedPathSegments.first()
    }
}
