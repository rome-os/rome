package cc.romeos.mobile.net

import cc.romeos.mobile.chat.ConnectorState
import cc.romeos.mobile.romeupdate.UpgradeBackend
import cc.romeos.mobile.romeupdate.UpgradeCheck
import cc.romeos.mobile.romeupdate.UpgradeStarted
import cc.romeos.mobile.settings.LanguageSync
import cc.romeos.mobile.voice.VoiceSpeaking
import java.io.File
import java.io.IOException
import java.util.Locale
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.BufferedSink

/** The instance answered with a status the call does not take. */
class ApiException(val status: Int, val body: String) : IOException("HTTP $status: ${body.take(200)}")

/**
 * How the app reaches one instance: its origin, and the session cookie that
 * signs each request in. `renew` gets a fresh session after a 401 and says
 * whether it did; the request then runs once more.
 *
 * `held`: the launch shows what was kept of the Rome before its open has
 * decided on it. Every request to the Rome (API, socket, pictures) waits at
 * [gate] until [open] gives it the open's session, and fails if the Rome is
 * not opened after all ([drop]). Nothing leaves the phone before.
 */
class InstanceSession(
    val origin: String,
    @Volatile var token: String,
    val cookieName: String = GUARDIAN_COOKIE,
    held: Boolean = false,
    val renew: suspend () -> String?,
) {
    private val renewing = Mutex()
    private val opened = CompletableDeferred<Unit>().also { if (!held) it.complete(Unit) }
    /** Requests pass [gate] untouched: the session was never held, or it opened. */
    @Volatile private var free = !held

    private val _isOpen = MutableStateFlow(!held)
    /** The Rome may be asked: the session was never held, or the open picked this Rome. */
    val isOpen: StateFlow<Boolean> = _isOpen.asStateFlow()

    /** Returns once requests may go; throws when the Rome was not opened after all. */
    suspend fun ready() = opened.await()

    /** The open picked this Rome: what waits goes, signed with `token`. */
    fun open(token: String) {
        this.token = token
        if (opened.complete(Unit)) free = true
        _isOpen.value = true
    }

    /** The open picked something else: what waits fails, and nothing more goes. */
    fun drop() {
        opened.completeExceptionally(IOException("The Rome was not opened"))
    }

    /**
     * Holds a request until [open], then signs it again with the session's token: for the callers
     * that cannot suspend (the live socket, dictation, the terminal, pictures). The API's own calls
     * wait in [ready] first, holding no thread, so they pass here at once.
     */
    val gate = Interceptor { chain ->
        if (free) return@Interceptor chain.proceed(chain.request())
        // Throws (an IOException, so the call fails as offline) once the session was dropped.
        runBlocking { opened.await() }
        val request = chain.request()
        chain.proceed(if (request.header("Cookie") != null) request.newBuilder().header("Cookie", "$cookieName=$token").build() else request)
    }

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
    client: OkHttpClient = Http.client,
    private val callDispatcher: CoroutineDispatcher = Dispatchers.IO,
    /** The language the app shows, as the instance names it ("en" or "zh-CN"). */
    private val language: () -> String = { LanguageSync.code(Locale.getDefault().language) },
    /** This phone's rome-node device id, if it has one. */
    private val deviceId: () -> String? = { null },
) : UpgradeBackend {
    val originUrl: HttpUrl = session.origin.toHttpUrl()

    /** Every request to the Rome, the live socket's too, waits for a held session to open. */
    val http: OkHttpClient = client.newBuilder().addInterceptor(session.gate).build()

    // A redirect could forward the PIN or session cookie to another origin.
    private val noRedirectHttp by lazy { http.newBuilder().followRedirects(false).build() }

    fun signed(builder: Request.Builder, token: String = session.token): Request.Builder =
        builder
            .header("Cookie", "${session.cookieName}=$token")
            .header("Origin", originOf(originUrl))
            // OkHttp names no language; the instance writes words for the reader, such as what a
            // connection lets the agent do, in the one this names: the app's, so they match the screen.
            .header("Accept-Language", language())

    fun url(path: String, query: Map<String, String?> = emptyMap()): HttpUrl {
        val builder = originUrl.newBuilder().encodedPath("/api$path")
        for ((name, value) in query) if (value != null) builder.addQueryParameter(name, value)
        return builder.build()
    }

    // An app's install or removal answers once it is done, which can take minutes.
    private val slowHttp by lazy { http.newBuilder().readTimeout(300, java.util.concurrent.TimeUnit.SECONDS).build() }

    /** Runs `request`, renewing the session once on a 401. Returns the body text. `slow` waits minutes for the answer. */
    suspend fun call(path: String, method: String = "GET", body: JsonElement? = null, query: Map<String, String?> = emptyMap(), slow: Boolean = false): String =
        call(path, method, body?.toString()?.toRequestBody(JSON), query, slow)

    /** Runs a request with any body, renewing the session once on a 401. Returns the body text. */
    suspend fun call(path: String, method: String, requestBody: RequestBody?, query: Map<String, String?> = emptyMap(), slow: Boolean = false): String =
        call(path, method, requestBody, query, slow) { it.string() }

    private suspend fun <T> call(path: String, method: String, requestBody: RequestBody?, query: Map<String, String?>, slow: Boolean, read: (ResponseBody) -> T): T {
        // A preview's session: the call waits here, holding no thread, and takes the open's token after.
        session.ready()
        return withContext(callDispatcher) {
            val client = when {
                path == VAULT_GRANTS -> noRedirectHttp
                slow -> slowHttp
                else -> http
            }
            var token = session.token
            repeat(2) { attempt ->
                val requestBody = requestBody ?: if (method == "POST") ByteArray(0).toRequestBody(null) else null
                val request = signed(Request.Builder().url(url(path, query)).method(method, requestBody), token)
                    // Every POST can start a turn (a message, a card's answer, an approval), so each names
                    // this phone, and a live read in that turn asks this phone.
                    .apply { if (method == "POST") deviceId()?.let { header(DEVICE_HEADER, it) } }
                    .build()
                client.newCall(request).execute().use { response ->
                    if (response.isSuccessful) return@withContext read(response.body)
                    val text = response.body.string()
                    if (response.code == 401 && attempt == 0) {
                        token = session.renewed(token) ?: throw ApiException(401, "session expired")
                        return@repeat
                    }
                    throw ApiException(response.code, text.take(4000))
                }
            }
            throw ApiException(401, "session expired")
        }
    }

    /** Every chat of the drawer, archived and on connections included. */
    suspend fun conciergeChats(): List<ConciergeChat> =
        RomeJson.decodeFromString<ConciergeChatsResponse>(call("/concierge/chats", query = mapOf("status" to "all", "includeChannelChats" to "1"))).chats

    /** Starts a topic chat in `workingFolders`, as an app chat with `appId` when one is given. */
    suspend fun startTopicChat(workingFolders: List<WorkingFolder> = emptyList(), appId: String? = null): ConciergeChat {
        val body = buildMap<String, JsonElement> {
            if (appId != null) put("appId", JsonPrimitive(appId))
            if (workingFolders.isNotEmpty()) put("workingFolders", JsonArray(workingFolders.map { it.input }))
        }
        return RomeJson.decodeFromString(call("/concierge/chats", "POST", JsonObject(body)))
    }

    suspend fun pinChat(chatId: String, pinned: Boolean) {
        call("/chat/sessions/${seg(chatId)}/pin", "PATCH", JsonObject(mapOf("pinned" to JsonPrimitive(pinned))))
    }

    /** Moves a pinned chat right under the pinned chat [after], or on top when null. */
    suspend fun movePin(chatId: String, after: String?) {
        call("/concierge/chats/${seg(chatId)}/move-pin", "POST", JsonObject(mapOf("after" to JsonPrimitive(after))))
    }

    /** Archives a topic chat; `stoppingWork` ends its follows and open tasks instead of moving them to the main Chat. */
    suspend fun archiveChat(chatId: String, stoppingWork: Boolean = false) {
        val body = buildMap {
            put("archived", JsonPrimitive(true))
            if (stoppingWork) put("followsAndTasks", JsonPrimitive("stop"))
        }
        call("/chat/sessions/${seg(chatId)}/archive", "PATCH", JsonObject(body))
    }

    /** Restores an archived topic chat; `movingFollowsBack` moves the follows its archive moved to the main Chat back. */
    suspend fun unarchiveChat(chatId: String, movingFollowsBack: Boolean = false) {
        val body = buildMap {
            put("archived", JsonPrimitive(false))
            if (movingFollowsBack) put("follows", JsonPrimitive("moveBack"))
        }
        call("/chat/sessions/${seg(chatId)}/archive", "PATCH", JsonObject(body))
    }

    /** Deletes a topic chat for good; `stoppingWork` ends its follows and open tasks instead of moving them to the main Chat. */
    suspend fun deleteChat(chatId: String, stoppingWork: Boolean = false) {
        call("/chat/sessions/${seg(chatId)}", "DELETE", query = if (stoppingWork) mapOf("followsAndTasks" to "stop") else emptyMap())
    }

    suspend fun chatWork(chatId: String): ConciergeChatWork =
        RomeJson.decodeFromString(call("/concierge/chats/${seg(chatId)}/follows-and-tasks"))

    suspend fun messages(sessionId: String, before: String? = null, limit: Int = PAGE): MessagePage =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/messages", query = mapOf("limit" to "$limit", "before" to before)))

    /** The page that reaches down from `through` to the newest message, to show a quoted message. */
    suspend fun messagesThrough(sessionId: String, through: String, limit: Int = PAGE): MessagePage =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/messages", query = mapOf("limit" to "$limit", "through" to through)))

    /**
     * A window of the reply chain `anchor` is in: around it, or the page `before` or `after`
     * one of the chain's messages. A server without chains answers 404.
     */
    suspend fun threadPage(sessionId: String, anchor: String, before: String? = null, after: String? = null, limit: Int = 10): ThreadPage =
        RomeJson.decodeFromString(
            call(
                "/chat/sessions/${seg(sessionId)}/messages/${seg(anchor)}/thread",
                query = mapOf("limit" to "$limit", "before" to before, "after" to after),
            ),
        )

    /**
     * Sends a message. `inputId` becomes the stored message's id. `priority` is `now` in a
     * Chat (ending a running turn), and `next` in a task chat or during a voice conversation
     * (joining it, or waiting for it to end). Files go as a multipart form, as the dashboard
     * sends them.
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
        require(files.sumOf { it.size } <= OutgoingFile.MESSAGE_LIMIT)
        val form = MultipartBody.Builder().setType(MultipartBody.FORM)
        for ((name, value) in fields.toSortedMap()) form.addFormDataPart(name, value)
        for (file in files) form.addFormDataPart("files", file.name, file.content.asRequestBody(file.mimeType.toMediaType()))
        return RomeJson.decodeFromString(call(path, "POST", form.build()))
    }

    /** Every chat of the caller, with whether it runs and whether it waits on the guardian. */
    suspend fun sessions(): List<ChatSession> = RomeJson.decodeFromString(call("/chat/sessions"))

    /** Searches the messages of Chat, the topic chats and the task chats: one hit per chat, newest first. */
    suspend fun search(query: String): List<SearchHit> =
        RomeJson.decodeFromString(call("/chat/sessions/search", query = mapOf("q" to query)))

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

    suspend fun downloadForResend(link: String, target: File, limit: Long, name: String, type: String): OutgoingFile =
        withContext(Dispatchers.IO) {
            try {
                check(downloadTo(link, target, limit))
                OutgoingFile(name, type, target)
            } catch (e: Exception) {
                target.delete()
                throw e
            }
        }

    suspend fun approval(id: String): ApprovalRecord = RomeJson.decodeFromString(call("/approvals/${seg(id)}"))

    suspend fun grantVault(request: VaultGrant, pin: String) {
        require(VaultGrant.accepts(pin))
        val body = JsonObject(mapOf(
            "approvalId" to JsonPrimitive(request.approvalId),
            "names" to JsonArray(request.names.map { JsonPrimitive(it) }),
            "ttlMinutes" to JsonPrimitive(request.ttlMinutes),
            "pin" to JsonPrimitive(pin),
        )).toString().toRequestBody(JSON)
        // A lost response can still cost a PIN attempt. Only an explicit 401 permits resubmission.
        call(VAULT_GRANTS, "POST", object : RequestBody() {
            override fun isOneShot() = true
            override fun contentType() = body.contentType()
            override fun contentLength() = body.contentLength()
            override fun writeTo(sink: BufferedSink) = body.writeTo(sink)
        })
    }

    suspend fun resolveApproval(id: String, approve: Boolean) {
        call("/approvals/${seg(id)}/${if (approve) "approve" else "reject"}", "POST")
    }

    /** `GET /routines`: the guardian's routines, for routine cards. */
    suspend fun routines(): List<RoutineRef> = RomeJson.decodeFromString(call("/routines"))

    /** `POST /routines`: makes a routine from a routine card and turns it on. A key already made answers 409. */
    suspend fun createRoutine(body: JsonObject): RoutineRef = RomeJson.decodeFromString(call("/routines", "POST", body))

    /** The Concierge's name, as the guardian named it; null when none is set. */
    suspend fun agentName(): String? =
        (RomeJson.parseToJsonElement(call("/settings")) as? JsonObject)?.get("agentName")
            ?.let { (it as? JsonPrimitive)?.contentOrNull?.trim() }?.takeIf { it.isNotEmpty() }

    /** A chat's task list, ordered by the server; `endedBefore` reads the next page of ended rows. */
    suspend fun taskList(chatId: String, endedBefore: String? = null): List<TaskGroup> {
        val body = RomeJson.parseToJsonElement(call("/chats/${seg(chatId)}/tasks", query = mapOf("grouping" to "panel", "endedBefore" to endedBefore)))
        return ((body as? JsonObject)?.get("groups") as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull { group ->
            val obj = group as? JsonObject ?: return@mapNotNull null
            val key = (obj["key"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val items = (obj["items"] as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull { runCatching { taskRow(it as JsonObject) }.getOrNull() }
            // A group whose rows this build cannot read goes too, not a bare heading; Ended pages, so it stays.
            if (items.isEmpty() && key != "ended") return@mapNotNull null
            TaskGroup(key, items, (obj["total"] as? JsonPrimitive)?.intOrNull, (obj["nextCursor"] as? JsonPrimitive)?.contentOrNull)
        }
    }

    private fun taskRow(obj: JsonObject): TaskRow? {
        fun s(key: String) = (obj[key] as? JsonPrimitive)?.contentOrNull
        return when (s("kind")) {
            "task" -> TaskRow.Task(
                RomeJson.decodeFromJsonElement(TaskDto.serializer(), obj["task"]!!),
                obj["schedule"]?.takeIf { it is JsonObject }?.let { RomeJson.decodeFromJsonElement(TaskSchedule.serializer(), it) },
                obj["check"]?.takeIf { it is JsonObject }?.let { RomeJson.decodeFromJsonElement(TaskCheckRef.serializer(), it) },
            )
            "check" -> TaskRow.Check(RomeJson.decodeFromJsonElement(PendingCheck.serializer(), obj["check"]!!))
            "follow" -> TaskRow.Follow(
                source = s("source")!!,
                label = s("label") ?: s("source")!!,
                target = s("target")!!,
                state = s("state") ?: "active",
                digestTimes = (obj["digestTimes"] as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull },
                nextAt = millisOf(obj["nextAt"]),
                createdAt = millisOf(obj["createdAt"]),
            )
            "routine" -> TaskRow.Routine(
                id = s("id")!!,
                name = s("name").orEmpty(),
                trigger = runCatching { RomeJson.decodeFromJsonElement(RoutineTrigger.serializer(), obj["trigger"]!!) }.getOrDefault(RoutineTrigger()),
                enabled = (obj["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true,
                nextRunAt = millisOf(obj["nextRunAt"]),
                lastRun = obj["lastRun"]?.takeIf { it is JsonObject }?.let { RomeJson.decodeFromJsonElement(RoutineRun.serializer(), it) },
                fromTask = obj["fromTask"]?.takeIf { it is JsonObject }?.let { RomeJson.decodeFromJsonElement(RoutineFrom.serializer(), it) },
                createdAt = millisOf(obj["createdAt"]),
            )
            else -> null
        }
    }

    /** The task chats among `ids` of the chat's owner, from any of their Concierge chats; a row the app cannot read drops alone. */
    suspend fun taskLinks(chatId: String, ids: Collection<String>): List<TaskLinkInfo> {
        val body = RomeJson.parseToJsonElement(call("/chats/${seg(chatId)}/task-links", query = mapOf("ids" to ids.joinToString(","))))
        return ((body as? JsonObject)?.get("tasks") as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull {
            runCatching { RomeJson.decodeFromJsonElement(TaskLinkInfo.serializer(), it) }.getOrNull()
        }
    }

    /**
     * A row's action on the task list: `tasks/<id>/stop`, `tasks/<id>/done`,
     * `tasks/checks/<id>/cancel`, `tasks/routines/<id>/pause|resume`, or DELETE
     * `tasks/routines/<id>`; an unfollow names its source and target.
     */
    suspend fun taskAction(chatId: String, path: String, method: String = "POST", body: JsonObject? = null) {
        call("/chats/${seg(chatId)}/$path", method, body)
    }

    /** A chat's outputs, newest first; a row the app cannot read drops alone. */
    suspend fun outputs(chatId: String): ChatOutputsResponse {
        val body = RomeJson.parseToJsonElement(call("/chat/sessions/${seg(chatId)}/outputs")) as? JsonObject ?: return ChatOutputsResponse()
        val rows = (body["outputs"] as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull {
            runCatching { RomeJson.decodeFromJsonElement(ChatOutput.serializer(), it) }.getOrNull()
        }
        return ChatOutputsResponse(rows, (body["indexing"] as? JsonPrimitive)?.booleanOrNull ?: false)
    }

    /** A file of the instance, by its `/api/...` route, written to `file`; false when it is past `limit` bytes. */
    suspend fun downloadTo(link: String, file: java.io.File, limit: Long): Boolean {
        session.ready()
        return downloadToNow(link, file, limit)
    }

    internal fun fileUrl(link: String): HttpUrl {
        require(link.startsWith("/api/")) { "not an instance file" }
        return originUrl.newBuilder().encodedPath(link.substringBefore('?')).encodedQuery(link.substringAfter('?', "").ifEmpty { null }).build()
    }

    /** A seek makes a new range request. Sign only this file and never forward the cookie on a redirect. */
    internal fun mediaClient(file: HttpUrl): OkHttpClient {
        return noRedirectHttp.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            if (request.url != file || originOf(file) != originOf(originUrl) || !file.encodedPath.startsWith("/api/")) {
                throw IOException("Unexpected media URL")
            }
            chain.proceed(signed(request.newBuilder()).build())
        }.build()
    }

    private suspend fun downloadToNow(link: String, file: java.io.File, limit: Long): Boolean = withContext(Dispatchers.IO) {
        noRedirectHttp.newCall(signed(Request.Builder().url(fileUrl(link))).build()).execute().use { response ->
            if (!response.isSuccessful) throw ApiException(response.code, "")
            val length = response.body.contentLength()
            if (length > limit) return@withContext false
            var total = 0L
            file.outputStream().use { out ->
                val input = response.body.byteStream()
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    total += n
                    if (total > limit) return@withContext false
                    out.write(buffer, 0, n)
                }
            }
            true
        }
    }

    suspend fun voiceInput(): VoiceInputInfo = RomeJson.decodeFromString(call("/voice-input"))

    suspend fun voiceConversation(): VoiceConversationInfo = RomeJson.decodeFromString(call("/voice-conversation"))

    suspend fun voiceSpeaking(): VoiceSpeaking = RomeJson.decodeFromString(call("/voice-conversation/settings"))

    suspend fun saveVoiceSpeaking(speaking: VoiceSpeaking): VoiceSpeaking =
        RomeJson.decodeFromString(call("/voice-conversation/settings", "PUT", RomeJson.encodeToJsonElement(speaking)))

    /** A sample sentence in that voice, at that speed, in the app's language, as a WAV file. */
    suspend fun voiceSample(speaking: VoiceSpeaking): ByteArray {
        val body = JsonObject(
            mapOf(
                "voice" to JsonPrimitive(speaking.voice),
                "speed" to JsonPrimitive(speaking.speed),
                "language" to JsonPrimitive(if (language().startsWith("zh")) "zh" else "en"),
            ),
        )
        return call("/voice-conversation/preview", "POST", body.toString().toRequestBody(JSON), emptyMap(), slow = false) { it.bytes() }
    }

    suspend fun activeTurns(sessionId: String): List<ActiveTurn> =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/turns"))

    suspend fun interrupt(turnId: String) {
        call("/chat/turns/${seg(turnId)}/interrupt", "POST")
    }

    /** One chat as the server shows it: its read mark, and the model it runs. */
    suspend fun chatSession(sessionId: String): ChatSession =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}"))

    /** The models a chat can be set to; not found on an older instance. */
    suspend fun modelOptions(): ModelOptions = RomeJson.decodeFromString(call("/models"))

    /** The guardian's devices. It waits until each says whether it is online. */
    suspend fun devices(): ChatDevices = RomeJson.decodeFromString(call("/devices"))

    /** The devices as [devices] last answered, at once; not found on an older instance. */
    suspend fun lastDevices(): ChatDevices = RomeJson.decodeFromString(call("/devices/last"))

    /** Sets the model a chat runs from its next turn: an option's id, or [ModelOptions.AUTO] to follow the default. */
    suspend fun setModel(sessionId: String, selection: String): ChatSession =
        RomeJson.decodeFromString(call("/chat/sessions/${seg(sessionId)}/model", "PATCH", JsonObject(mapOf("largeModelSelection" to JsonPrimitive(selection)))))

    /**
     * A provider failure card's switch (`change` as the web sends it): the chat moves and the
     * stopped turn runs again. True when the option no longer worked and the server wrote a fresh card.
     */
    suspend fun switchProviderFailure(messageId: String, change: JsonObject): Boolean =
        ((RomeJson.parseToJsonElement(call("/ai-tools/provider-failures/${seg(messageId)}/switch", "POST", change)) as? JsonObject)
            ?.get("refreshed") as? JsonPrimitive)?.contentOrNull == "true"

    /** A provider failure card's Retry or Continue: the stopped turn runs again where it ran. */
    suspend fun continueProviderFailure(messageId: String) {
        call("/ai-tools/provider-failures/${seg(messageId)}/continue", "POST")
    }

    suspend fun markRead(sessionId: String) {
        call("/chat/sessions/${seg(sessionId)}/read", "POST")
    }

    /** Who is signed in (`GET /auth/me`), as iOS reads it; null when the answer names no one. */
    suspend fun account(): AccountIdentity? {
        val body = RomeJson.parseToJsonElement(call("/auth/me")) as? JsonObject ?: return null
        fun s(key: String) = (body[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        val avatarUrl = s("avatarUrl")?.toHttpUrlOrNull()?.takeIf { it.isHttps }?.toString()
        return when (s("kind")) {
            "guardian" -> AccountIdentity(guardian = true, name = s("displayName"), avatarUrl = avatarUrl)
            "visitor" -> s("email")?.let { AccountIdentity(guardian = false, name = it, avatarUrl = avatarUrl) }
            else -> null
        }
    }

    /** A Concierge chat's settings: its name, working folders and memory. */
    suspend fun chatSettings(chatId: String): ChatSettings =
        RomeJson.decodeFromString(call("/concierge/chats/${seg(chatId)}/settings"))

    /** Changes a Concierge chat's settings: a null field stays. When what was read changed meanwhile the server answers 409. */
    suspend fun updateChatSettings(chatId: String, update: ChatSettingsUpdate): ChatSettings =
        RomeJson.decodeFromString(call("/concierge/chats/${seg(chatId)}/settings", "PATCH", update.body))

    /** The places a working folder can be picked from. */
    suspend fun chatLocations(): ChatLocations = RomeJson.decodeFromString(call("/chat/locations"))

    /** One folder on a computer, hidden folders too; a null `path` is the computer's home folder. */
    suspend fun deviceFolder(deviceId: String, path: String?): DeviceFolderListing =
        RomeJson.decodeFromString(call("/devices/${seg(deviceId)}/files", query = mapOf("path" to path, "includeHidden" to "1")))

    /** Makes a project in the projects folder. */
    suspend fun createProject(name: String): ChatLocations.Project =
        RomeJson.decodeFromString(call("/chat/projects", "POST", JsonObject(mapOf("name" to JsonPrimitive(name)))))

    /** Makes a folder on a computer; answers its path. */
    suspend fun createDeviceFolder(deviceId: String, parent: String, name: String): String {
        val body = JsonObject(mapOf("parent" to JsonPrimitive(parent), "name" to JsonPrimitive(name)))
        val answer = RomeJson.parseToJsonElement(call("/devices/${seg(deviceId)}/folders", "POST", body)) as? JsonObject
        return (answer?.get("path") as? JsonPrimitive)?.contentOrNull ?: throw ApiException(500, "no path")
    }

    /** The instance's apps. */
    suspend fun apps(): List<InstalledApp> = RomeJson.decodeFromString<AppList>(call("/apps")).apps

    /** The apps with a newer release to upgrade to (`GET /apps/updates`). */
    suspend fun appUpgrades(): List<AppUpgrade> = RomeJson.decodeFromString<AppUpgrades>(call("/apps/updates")).upgradable

    /** Upgrades an app: installs the release `source` names (`POST /apps`), as the web's app menu does. */
    suspend fun upgradeApp(source: JsonElement) {
        call("/apps", "POST", JsonObject(mapOf("source" to source)), slow = true)
    }

    /** Turns an app on or off (`PATCH /apps/:id`). */
    suspend fun setAppEnabled(appId: String, enabled: Boolean) {
        call("/apps/${seg(appId)}", "PATCH", JsonObject(mapOf("enabled" to JsonPrimitive(enabled))), slow = true)
    }

    /** Uninstalls an app (`DELETE /apps/:id`); `purge` erases its data too. */
    suspend fun uninstallApp(appId: String, purge: Boolean) {
        call("/apps/${seg(appId)}", "DELETE", JsonObject(mapOf("purge" to JsonPrimitive(purge))), slow = true)
    }

    /** The ids of the apps pinned to the dashboard's sidebar (`GET /sidebar`). An older server has no such route. */
    suspend fun appPins(): List<String> =
        RomeJson.decodeFromString<SidebarPins>(call("/sidebar")).pins.filter { it.type == "app" }.map { it.id }

    /** Pins or unpins an app on the dashboard's sidebar, keeping every other pin; answers the pinned app ids. */
    suspend fun setAppPinned(appId: String, pinned: Boolean): List<String> =
        // A PUT takes a body, though the route reads none.
        RomeJson.decodeFromString<SidebarPins>(call("/sidebar/pins/app/${seg(appId)}", if (pinned) "PUT" else "DELETE", if (pinned) JsonObject(emptyMap()) else null))
            .pins.filter { it.type == "app" }.map { it.id }

    /** The dashboard's stored sidebar pins, as an older server keeps them in its settings; null when none are stored. */
    suspend fun sidebarPins(): JsonArray? = ((RomeJson.parseToJsonElement(call("/settings")) as? JsonObject)?.get("sidebarPins") as? JsonArray)

    /** Writes the whole list of sidebar pins, as an older server takes them. */
    suspend fun saveSidebarPins(pins: JsonArray) {
        call("/settings", "PUT", JsonObject(mapOf("sidebarPins" to pins)))
    }

    /** The person's main chat with app `appId`, made at its first open (`POST /concierge/chats` with `main`). */
    suspend fun openAppMainChat(appId: String): ConciergeChat =
        RomeJson.decodeFromString(call("/concierge/chats", "POST", JsonObject(mapOf("appId" to JsonPrimitive(appId), "main" to JsonPrimitive(true)))))

    /** The release the instance runs (`GET /build-info`), such as "1.1.238"; null for a build that names none. */
    override suspend fun release(): String? =
        ((RomeJson.parseToJsonElement(call("/build-info")) as? JsonObject)?.get("version") as? JsonPrimitive)
            ?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

    /** Rome Cloud's word on the instance's release, relayed by the instance (`GET /system/upgrade/check`). */
    override suspend fun upgradeCheck(): UpgradeCheck = RomeJson.decodeFromString(call("/system/upgrade/check"))

    /** Asks Rome Cloud, through the instance, to upgrade it to `target` (`POST /system/upgrade`). */
    override suspend fun startUpgrade(target: String): UpgradeStarted =
        RomeJson.decodeFromString(call("/system/upgrade", "POST", JsonObject(mapOf("target" to JsonPrimitive(target)))))

    /**
     * Settings' Send feedback and a reply's Report: the text, with the app and its version as the
     * client's own context. `context` adds fields (a report's kind and ids); it cannot replace the
     * app or its version.
     */
    suspend fun sendFeedback(text: String, appVersion: String, context: Map<String, String> = emptyMap()) {
        val own = mapOf("app" to "android", "version" to appVersion)
        val client = JsonObject((context + own).mapValues { JsonPrimitive(it.value) })
        call("/feedback", "POST", JsonObject(mapOf("body" to JsonPrimitive(text), "client" to client)))
    }

    /** The AI accounts and the default model (`GET /ai-tools/status`). */
    suspend fun aiTools(): AiToolsStatus = RomeJson.decodeFromString(call("/ai-tools/status"))

    /** Whether usage shows beside each AI account: the guardian's `showAiToolUsage`, on unless turned off. */
    suspend fun showsAiToolUsage(): Boolean =
        ((RomeJson.parseToJsonElement(call("/settings")) as? JsonObject)?.get("showAiToolUsage") as? JsonPrimitive)?.booleanOrNull ?: true

    /** The Rome credits of the account; null when the instance has none. */
    suspend fun romeCredits(): RomeCreditsResponse.Credits? = RomeJson.decodeFromString<RomeCreditsResponse>(call("/ai-tools/rome-credits")).credits

    /** Makes `provider` (`anthropic`, `openai`, `rome_credits`) the default; `moveExisting` moves the chats that follow it. */
    suspend fun setDefaultProvider(provider: String, moveExisting: Boolean) {
        call("/ai-tools/default", "PUT", JsonObject(mapOf("provider" to JsonPrimitive(provider), "moveExisting" to JsonPrimitive(moveExisting))))
    }

    /** Logs out of `account` on this server; the default may move, with the chats that follow it when `moveExisting`. */
    suspend fun logOutAi(account: AiAccount, moveExisting: Boolean) {
        call("/ai-tools/${account.route}/logout", "POST", JsonObject(mapOf("moveExisting" to JsonPrimitive(moveExisting))))
    }

    /** Starts a ChatGPT device-code login: the code to enter on OpenAI's page. */
    suspend fun startChatGptLogin(): DeviceLoginCode = RomeJson.decodeFromString(call("/ai-tools/codex/device-login/start", "POST"))

    /** Stops a ChatGPT login the guardian left. */
    suspend fun cancelChatGptLogin() {
        call("/ai-tools/codex/device-login/cancel", "POST")
    }

    /**
     * A connection call on this Rome, `apiPath` an `/api/…` path: any status answers, with its
     * JSON; only a dropped connection or a lost session throws.
     */
    suspend fun connectCall(method: String, apiPath: String, body: JsonElement? = null): ConnectReply {
        require(apiPath.startsWith("/api/"))
        val path = apiPath.removePrefix("/api")
        return try {
            ConnectReply(true, call(path, method, body).takeIf { it.isNotBlank() }?.let { runCatching { RomeJson.parseToJsonElement(it) }.getOrNull() })
        } catch (e: ApiException) {
            if (e.status == 401) throw e
            ConnectReply(false, runCatching { RomeJson.parseToJsonElement(e.body) }.getOrNull())
        }
    }

    /** The people this Rome was shared with (`GET /dashboard-access`), as Settings › Team on the web lists them. */
    suspend fun team(): TeamMembers = RomeJson.decodeFromString(call("/dashboard-access"))

    /** Removes one person from the team, on the server. */
    suspend fun removeMember(email: String) {
        call("/team/members/${seg(email)}", "DELETE")
    }

    /** One AI account read again now (`POST /ai-tools/refresh?provider=`), as a login watches for it. */
    suspend fun refreshAiTools(provider: String): AiToolsStatus =
        RomeJson.decodeFromString(call("/ai-tools/refresh", "POST", query = mapOf("provider" to provider)))

    /** The instance's terminal socket running `claude /login`, signed in as every request is. */
    fun claudeLoginSocket(onText: (String) -> Unit, onClosed: () -> Unit): cc.romeos.mobile.settings.LoginSocket {
        val url = url("").newBuilder().encodedPath("/ws/terminal").addQueryParameter("preset", "claude-login").build()
        val socket = http.newWebSocket(
            signed(Request.Builder().url(url)).build(),
            object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) = onText(text)

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onClosed()

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onClosed()
            },
        )
        return object : cc.romeos.mobile.settings.LoginSocket {
            override fun send(text: String) = socket.send(text)

            override fun close() {
                socket.close(1000, null)
            }
        }
    }

    /** Every live share link of the signed-in person, across their chats, without a kind this build does not know. */
    suspend fun shares(): List<ChatShareLink> = RomeJson.decodeFromString<List<ChatShareLink>>(call("/chat/shares")).filter { it.known }

    /**
     * `POST /chat/sessions/:id/outputs/:outputId/share`: makes a link to the output's file, or
     * with `update` gives the file's link a copy of the file as it is now, keeping its address.
     * A plain share of a file that already has a link answers 409 with that link, which comes
     * back as it is. docs/domains/chats.md#share-link
     */
    suspend fun shareOutput(chatId: String, outputId: String, update: Boolean): OutputShareResult {
        val body = JsonObject(mapOf("update" to JsonPrimitive(update)))
        val text = try {
            call("/chat/sessions/${seg(chatId)}/outputs/${seg(outputId)}/share", "POST", body)
        } catch (e: ApiException) {
            if (e.status != 409 || update) throw e
            val link = runCatching { (RomeJson.parseToJsonElement(e.body) as? JsonObject)?.get("link") }.getOrNull() ?: throw e
            return runCatching { RomeJson.decodeFromJsonElement(OutputShareResult.serializer(), link) }.getOrElse { throw e }
        }
        return RomeJson.decodeFromString(text)
    }

    /** The files the messages of these turns link to, those that cannot go with a link included. */
    suspend fun shareFiles(chatId: String, turnIds: List<String>): List<ChatShareFile> {
        val body = JsonObject(mapOf("turnIds" to JsonArray(turnIds.map(::JsonPrimitive))))
        return RomeJson.decodeFromString<ChatShareFiles>(call("/chat/sessions/${seg(chatId)}/share/files", "POST", body)).files
    }

    /**
     * `POST /chat/sessions/:id/share`: makes a public link of these turns, with copies of `files`.
     * The link names the Agent `agentName`. `layout` is always empty, so a project panel the chat
     * keeps, which opens every file of its project, never goes along. The answer waits for every
     * copy, which large files make slow. docs/domains/chats.md#share-link
     */
    suspend fun shareChat(chatId: String, turnIds: List<String>, files: List<String>, agentName: String?): ChatShareLink {
        val body = buildMap<String, JsonElement> {
            put("turnIds", JsonArray(turnIds.map(::JsonPrimitive)))
            put("layout", JsonArray(emptyList()))
            if (files.isNotEmpty()) put("files", JsonArray(files.map(::JsonPrimitive)))
            if (agentName != null) put("agentName", JsonPrimitive(agentName))
        }
        return RomeJson.decodeFromString(call("/chat/sessions/${seg(chatId)}/share", "POST", JsonObject(body), slow = true))
    }

    /** A link's `url`, made absolute against the Rome when it is a path. */
    fun linkUrl(url: String): String = if ("://" in url) url else originOf(originUrl) + url

    /** Stops a share link from opening. */
    suspend fun revokeShare(id: String) {
        call("/chat/shares/${seg(id)}", "DELETE")
    }

    /** The language the server writes to the guardian in ("en", "zh-CN"), as the dashboard sets it. */
    suspend fun setGuardianLanguage(code: String) {
        call("/settings", "PUT", JsonObject(mapOf("guardianLanguage" to JsonPrimitive(code))))
    }

    /** `PUT /device-connections`: what this phone lets the Rome reach, in full (`node/DeviceConnections.kt`). */
    suspend fun reportDeviceConnections(report: JsonObject) {
        call("/device-connections", "PUT", report)
    }

    /** The Concierge's connector list (`GET /concierge/connectors`), as a chat's connect card reads it. */
    suspend fun connectors(): List<ConnectorState> =
        ConnectorState.list(RomeJson.parseToJsonElement(call("/concierge/connectors")))

    /** Starts the instance's own OAuth for `provider` with this app's session; answers the page to open. `chatId`: the chat the Rome tells once it connects. */
    suspend fun startOAuth(provider: String, reconnect: Boolean, chatId: String?): String {
        val body = RomeJson.parseToJsonElement(call("/oauth/${seg(provider)}/start", "POST", query = mapOf("reconnect" to "1".takeIf { reconnect }, "chatId" to chatId)))
        return ((body as? JsonObject)?.get("redirectUrl") as? JsonPrimitive)?.contentOrNull ?: throw ApiException(200, "no redirectUrl")
    }

    /** Tells the chat a service its card connected works now, so it goes on without the guardian typing. */
    suspend fun serviceConnected(chatId: String, service: String) {
        call("/concierge/chats/${seg(chatId)}/service-connected", "POST", JsonObject(mapOf("service" to JsonPrimitive(service))))
    }

    /** Answers a card a turn waits on, such as Chat's AI card, with an `interaction_result` part. */
    suspend fun answerCard(sessionId: String, toolUseId: String, output: JsonElement) {
        val part = JsonObject(mapOf("type" to JsonPrimitive("interaction_result"), "toolUseId" to JsonPrimitive(toolUseId), "output" to output))
        val body = JsonObject(mapOf("inputId" to JsonPrimitive(java.util.UUID.randomUUID().toString()), "parts" to JsonArray(listOf(part))))
        call("/chat/sessions/${seg(sessionId)}/turns", "POST", body)
    }

    companion object {
        const val PAGE = 50
        private const val DEVICE_HEADER = "x-rome-device"
        private const val VAULT_GRANTS = "/vault/grants"
        private val JSON = "application/json".toMediaType()

        fun originOf(url: HttpUrl): String {
            val defaultPort = HttpUrl.defaultPort(url.scheme)
            return "${url.scheme}://${url.host}" + if (url.port != defaultPort) ":${url.port}" else ""
        }

        /** One path segment, percent-encoded. */
        fun seg(value: String): String = HttpUrl.Builder().scheme("https").host("x").addPathSegment(value).build().encodedPathSegments.first()
    }
}

/** The `error` the instance answered with: a sentence for the guardian, or a code such as `offline`. */
val ApiException.serverError: String?
    get() = runCatching { ((RomeJson.parseToJsonElement(body) as? JsonObject)?.get("error") as? JsonPrimitive)?.contentOrNull }
        .getOrNull()
        ?.takeIf { it.isNotBlank() }
