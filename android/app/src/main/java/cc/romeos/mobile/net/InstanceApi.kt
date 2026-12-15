package cc.romeos.mobile.net

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody

/** The instance answered with a status the call does not take. */
class ApiException(val status: Int, val body: String) : IOException("HTTP $status: ${body.take(200)}")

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
    suspend fun call(path: String, method: String = "GET", body: JsonElement? = null, query: Map<String, String?> = emptyMap()): String =
        call(path, method, body?.toString()?.toRequestBody(JSON), query)

    /** Runs a request with any body, renewing the session once on a 401. Returns the body text. */
    suspend fun call(path: String, method: String, requestBody: RequestBody?, query: Map<String, String?> = emptyMap()): String =
        withContext(Dispatchers.IO) {
            var token = session.token
            repeat(2) { attempt ->
                val requestBody = requestBody ?: if (method == "POST") ByteArray(0).toRequestBody(null) else null
                val request = signed(Request.Builder().url(url(path, query)).method(method, requestBody), token).build()
                http.newCall(request).execute().use { response ->
                    val text = response.body.string()
                    if (response.code == 401 && attempt == 0) {
                        token = session.renewed(token) ?: throw ApiException(401, "session expired")
                        return@repeat
                    }
                    if (!response.isSuccessful) throw ApiException(response.code, text.take(4000))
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

    /** The page that reaches down from `through` to the newest message, to show a quoted message. */
    suspend fun messagesThrough(sessionId: String, through: String, limit: Int = PAGE): MessagePage =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/messages", query = mapOf("limit" to "$limit", "through" to through)))

    /**
     * Sends a message. `inputId` becomes the stored message's id. `priority` is `now` in a
     * Chat (ending a running turn) and `next` in a task chat (joining it). Files go as a
     * multipart form, as the dashboard sends them.
     */
    suspend fun send(
        sessionId: String,
        text: String,
        inputId: String,
        priority: String = "now",
        replyTo: String? = null,
        files: List<OutgoingFile> = emptyList(),
    ): CreatedTurn {
        val fields = buildMap {
            put("text", text)
            put("inputId", inputId)
            put("priority", priority)
            if (replyTo != null) put("replyToMessageId", replyTo)
        }
        val path = "/chat/sessions/${seg(sessionId)}/turns"
        if (files.isEmpty()) {
            return RomeJson.decodeFromString(call(path, "POST", JsonObject(fields.mapValues { JsonPrimitive(it.value) })))
        }
        val form = MultipartBody.Builder().setType(MultipartBody.FORM)
        for ((name, value) in fields.toSortedMap()) form.addFormDataPart(name, value)
        for (file in files) form.addFormDataPart("files", file.name, file.bytes.toRequestBody(file.mimeType.toMediaType()))
        return RomeJson.decodeFromString(call(path, "POST", form.build()))
    }

    /** Every chat of the caller, with whether it runs and whether it waits on the guardian. */
    suspend fun sessions(): List<ChatSession> = RomeJson.decodeFromString(call("/chat/sessions"))

    /** Fires a card's event: an answer (`send`) or a dismissal of a card the agent waits on. */
    suspend fun widgetEvent(widgetId: String, name: String, context: JsonObject?): JsonObject {
        val body = buildMap<String, JsonElement> {
            put("name", JsonPrimitive(name))
            if (context != null) put("context", context)
        }
        return RomeJson.parseToJsonElement(call("/chat/widgets/${seg(widgetId)}/events", "POST", JsonObject(body))) as? JsonObject
            ?: JsonObject(emptyMap())
    }

    /** A GET or POST to an app's own API, as a card's `bind` and its buttons call it. */
    suspend fun appCall(appId: String, path: String, method: String = "GET", body: JsonElement? = null): String =
        call("/apps/${seg(appId)}/$path", method, body)

    /** The bytes of a file the instance stores, by its `/api/...` link, to send it again. */
    suspend fun download(link: String): ByteArray = withContext(Dispatchers.IO) {
        require(link.startsWith("/api/")) { "not an instance file" }
        val url = originUrl.newBuilder().encodedPath(link.substringBefore('?')).build()
        http.newCall(signed(Request.Builder().url(url)).build()).execute().use { response ->
            if (!response.isSuccessful) throw ApiException(response.code, "")
            response.body.bytes()
        }
    }

    suspend fun approval(id: String): ApprovalRecord = RomeJson.decodeFromString(call("/approvals/${seg(id)}"))

    suspend fun resolveApproval(id: String, approve: Boolean) {
        call("/approvals/${seg(id)}/${if (approve) "approve" else "reject"}", "POST")
    }

    suspend fun voiceInput(): VoiceInputInfo = RomeJson.decodeFromString(call("/voice-input"))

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
