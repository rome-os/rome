package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConnectReply
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.settings.ConnectBrowser
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

// The cards a chat draws to connect something, as iOS draws them (ConnectCardView.swift,
// ConnectFlow.swift, InteractionRow.swift's AIToolsCard): the Concierge's card to connect a
// service (`connect_card`), and Chat's card to connect Claude or ChatGPT (`ai-tools-card`).
// A connect card runs as the web dashboard's `lib/connect-card.ts`: read the Concierge's
// connector list again, start the service's connection from the entry it gives now, send the
// guardian where they connect it, then watch the list until the service works. Every service
// difference comes from the entry.

/** `connect_card`: a service to connect, and how a client starts it. */
data class ConnectCardPart(
    val service: String,
    val label: String,
    /** Its mark for a light page, and for a dark one when it has its own; null on a card written before they existed. */
    val iconUrl: String? = null,
    val iconDarkUrl: String? = null,
    val connect: ConnectEntry,
) {
    companion object {
        fun of(value: JsonObject): ConnectCardPart? {
            val service = value.str("service")?.takeIf { it.isNotEmpty() } ?: return null
            return ConnectCardPart(
                service = service,
                label = value.str("label") ?: service,
                iconUrl = value.str("iconUrl"),
                iconDarkUrl = value.str("iconDarkUrl"),
                connect = ConnectEntry.of(value.obj("connect")),
            )
        }
    }
}

/** How a client starts connecting a service (`ConciergeConnectEntry`). */
sealed interface ConnectEntry {
    /** Rome Cloud's sign-in for the service, at `url`. */
    data class RomeOAuth(val url: String?, val available: Boolean, val unavailableReason: String?) : ConnectEntry

    /** One call on this Rome that answers a link, after a Composio sign-in when `needsLogin`. */
    data class Composio(val method: String, val path: String, val body: JsonElement, val needsLogin: Boolean, val login: Pair<String, String>?) : ConnectEntry

    /** The dashboard's Connections page is the only way in. */
    data object Dashboard : ConnectEntry

    companion object {
        /** Reads an entry; an unknown kind is the dashboard's, the way in that always works. */
        fun of(value: JsonObject?): ConnectEntry = when (value?.str("kind")) {
            "rome_oauth" -> RomeOAuth(value.str("url"), value.bool("available"), value.str("unavailableReason"))
            "composio" -> Composio(
                method = value.str("method") ?: "POST",
                path = value.str("path").orEmpty(),
                body = value["body"] ?: JsonObject(emptyMap()),
                needsLogin = value.bool("needsLogin"),
                login = value.obj("login")?.let { login -> login.str("path")?.let { (login.str("method") ?: "POST") to it } },
            )
            else -> Dashboard
        }
    }
}

/** One service in `GET /api/concierge/connectors`, as a connect card reads it. */
data class ConnectorState(
    val service: String,
    /** `working`, `broken`, or null when not connected. */
    val state: String? = null,
    val account: String? = null,
    val connect: ConnectEntry? = null,
    /** `connection` for Rome's own, `composio` for a Composio toolkit. A toolkit and a connection may share a service name. */
    val origin: String? = null,
) {
    val working: Boolean get() = state == "working"

    companion object {
        fun of(value: JsonObject): ConnectorState? = ConnectorState(
            service = value.str("service") ?: return null,
            state = value.str("state"),
            account = value.str("account"),
            connect = value.obj("connect")?.let(ConnectEntry::of),
            origin = value.str("origin"),
        )

        /** The list's `connectors`. */
        fun list(body: JsonElement?): List<ConnectorState> =
            (body as? JsonObject)?.arr("connectors").orEmpty().mapNotNull { (it as? JsonObject)?.let(::of) }
    }
}

/** What a connect card shows. */
sealed interface CardConnect {
    data object Idle : CardConnect

    data object Connecting : CardConnect

    data class Connected(val account: String?) : CardConnect

    /** [reason] is the server's; without one, [why] picks the words. */
    data class Failed(val reason: String? = null, val why: Why = Why.NotYet) : CardConnect

    enum class Why { NotYet, CheckFailed, Unavailable, DidNotStart, CannotStartHere, SignInCannotStart, SignInDidNotStart, SignInFailed, SignInTimedOut }
}

/**
 * The connect and AI cards of the chats of one open Rome: each connect card's run, by its row's
 * key, and the AI cards' answers, by their tool use. Kept by the workspace, so a run goes on
 * while the guardian switches chats, and the Activity's recreation keeps what a card shows.
 */
class ChatCards(
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    /** The Rome's web origin, for an entry's relative link and the dashboard. */
    private val origin: String,
    /** Waits between checks; tests skip them. */
    private val pause: suspend (Long) -> Unit = { delay(it) },
) {
    data class State(
        /** Each connect card's run or outcome, by row key; a card with none is idle. */
        val connects: Map<String, CardConnect> = emptyMap(),
        /** AI cards whose answer is on its way, by tool use: each is sent once. */
        val answering: Set<String> = emptySet(),
        /** AI cards whose answer did not go through, by tool use: they offer Retry. */
        val failed: Set<String> = emptySet(),
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    /** Where the guardian connects: a Custom Tab over the app, which the chat shell gives while it shows. */
    var browser: ConnectBrowser? = null

    private val runs = mutableMapOf<String, Job>()
    /** A run opened a page in the browser and waits on the guardian there. */
    private var pageOpen = false

    private fun set(key: String, phase: CardConnect?) =
        _state.update { it.copy(connects = if (phase == null) it.connects - key else it.connects + (key to phase)) }

    /**
     * A card for a service that already works shows Connected when it opens, and tells nobody:
     * an old card must not wake Chat again.
     */
    fun checkConnected(part: ConnectCardPart, key: String) {
        if (_state.value.connects[key].let { it != null && it != CardConnect.Idle }) return
        scope.launch {
            val entry = readConnector(part.service) ?: return@launch
            if (!entry.working || _state.value.connects[key].let { it != null && it != CardConnect.Idle }) return@launch
            set(key, CardConnect.Connected(entry.account))
        }
    }

    /** The card's button: connects the service on this phone, then tells Chat in `chatId`, so it goes on without the guardian typing. */
    fun connect(part: ConnectCardPart, key: String, chatId: String) {
        runs.remove(key)?.cancel()
        set(key, CardConnect.Connecting)
        runs[key] = scope.launch {
            val phase = try {
                run(part.service, chatId, key)
            } finally {
                closePage()
            }
            runs.remove(key)
            waits.remove(key)
            set(key, phase)
        }
    }

    /**
     * The guardian came back to the app while a card waited on its page: stop waiting, and read
     * the list once, in case they finished just before. As Settings › Connections does.
     */
    fun returned() {
        if (!pageOpen) return
        pageOpen = false
        val waiting = runs.keys.mapNotNull { waits[it]?.let { wait -> it to wait } }
        runs.values.forEach { it.cancel() }
        for (key in runs.keys) set(key, null)
        runs.clear()
        waits.clear()
        scope.launch {
            val list = readConnectors() ?: return@launch
            for ((key, wait) in waiting) {
                val now = list.firstOrNull { it.service == wait.service }
                if (now?.working != true || _state.value.connects[key] != null) continue
                set(key, CardConnect.Connected(now.account))
                if (!wait.romeTells) tell(wait.chatId, wait.service)
            }
        }
    }

    /** A run that sent the guardian to a page: what [returned] reads once they come back. */
    private data class Wait(val service: String, val chatId: String, val romeTells: Boolean = false)

    /** Each waiting run's [Wait], by row key. */
    private val waits = mutableMapOf<String, Wait>()

    private suspend fun run(service: String, chatId: String, key: String): CardConnect {
        val wait = Wait(service, chatId)
        try {
            val fresh = readConnector(service) ?: return CardConnect.Failed(why = CardConnect.Why.CheckFailed)
            if (fresh.working) {
                tell(chatId, service)
                return CardConnect.Connected(fresh.account)
            }
            waits[key] = wait
            // The saved entry only draws the card: a sign-in done since must not be undone.
            val started = start(fresh.connect ?: ConnectEntry.Dashboard, chatId)
            // Nothing suspends between the page's opening and here: the guardian cannot have come back yet.
            if (started.romeTells && waits[key] === wait) waits[key] = wait.copy(romeTells = true)
            if (started.connected) {
                tell(chatId, service)
                return CardConnect.Connected(readConnector(service)?.account)
            }
            repeat(ATTEMPTS) {
                pause(INTERVAL)
                val now = readConnector(service)
                if (now?.working == true) {
                    // The Rome tells the chat of a connect its own start carried the chat on.
                    if (!started.romeTells) tell(chatId, service)
                    return CardConnect.Connected(now.account)
                }
            }
            return CardConnect.Failed()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Refused) {
            return e.phase
        } catch (_: Exception) {
            return CardConnect.Failed()
        }
    }

    private class Refused(val phase: CardConnect.Failed) : Exception()

    private fun refused(why: CardConnect.Why, reason: String? = null) = Refused(CardConnect.Failed(reason, why))

    private data class Started(val connected: Boolean = false, val romeTells: Boolean = false)

    /** Sends the guardian where they connect. */
    private suspend fun start(entry: ConnectEntry, chatId: String): Started = when (entry) {
        is ConnectEntry.RomeOAuth -> {
            val link = webUrl(entry.url, origin)?.takeIf { entry.available }
                ?: throw refused(CardConnect.Why.Unavailable, entry.unavailableReason)
            // The instance's own start, asked with this app's session: opened in the browser it
            // would come with no session, and the instance would take it for a sign-in to Rome.
            val own = oauthStart(link, origin)
            if (own != null) {
                val redirect = try {
                    api.startOAuth(own.first, own.second, chatId)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    throw refused(CardConnect.Why.DidNotStart)
                }
                openBrowser(webUrl(redirect, origin) ?: throw refused(CardConnect.Why.DidNotStart))
                Started(romeTells = true)
            } else {
                openBrowser(link)
                Started()
            }
        }
        is ConnectEntry.Composio -> {
            if (entry.needsLogin) {
                val login = entry.login ?: throw refused(CardConnect.Why.SignInCannotStart)
                signIn(login.first, login.second)
            }
            val path = apiPath(entry.path) ?: throw refused(CardConnect.Why.CannotStartHere)
            val started = api.connectCall(entry.method, path, entry.body)
            if ((started.body as? JsonObject)?.bool("alreadyConnected") == true) {
                Started(connected = true)
            } else {
                val link = linkOf(started, origin)?.takeIf { started.ok } ?: throw refused(CardConnect.Why.DidNotStart, errorOf(started))
                openBrowser(link)
                Started()
            }
        }
        ConnectEntry.Dashboard -> {
            openBrowser(origin.trimEnd('/') + SETTINGS_CONNECTIONS)
            Started()
        }
    }

    /**
     * Signs in to the service's broker first. The sign-in answers a link and a key; the completion
     * call waits for the guardian to finish, so it is asked again while it says they have not.
     */
    private suspend fun signIn(method: String, path: String) {
        val start = apiPath(path) ?: throw refused(CardConnect.Why.SignInCannotStart)
        val started = api.connectCall(method, start)
        val link = linkOf(started, origin)?.takeIf { started.ok } ?: throw refused(CardConnect.Why.SignInDidNotStart, errorOf(started))
        openBrowser(link)
        val cliKey = started.string("cliKey") ?: return
        val complete = if (start.endsWith("/start")) start.removeSuffix("/start") + "/complete" else start
        // As long as the whole wait for the service, as on the web.
        repeat(((ATTEMPTS * INTERVAL) / SIGN_IN_POLL).toInt().coerceAtLeast(1)) {
            val done = api.connectCall("POST", complete, JsonObject(mapOf("cliKey" to JsonPrimitive(cliKey))))
            if (done.ok) return
            if (done.string("error") != "login_not_authorized") throw refused(CardConnect.Why.SignInFailed, errorOf(done))
            pause(SIGN_IN_POLL)
        }
        throw refused(CardConnect.Why.SignInTimedOut)
    }

    private suspend fun tell(chatId: String, service: String) {
        runCatching { api.serviceConnected(chatId, service) }
    }

    private suspend fun readConnectors(): List<ConnectorState>? = try {
        api.connectors()
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    /** The connector list's entry for `service` now, or null when the list cannot be read or has none. */
    private suspend fun readConnector(service: String): ConnectorState? = readConnectors()?.firstOrNull { it.service == service }

    private fun openBrowser(url: String) {
        pageOpen = true
        browser?.open(url)
    }

    private fun closePage() {
        if (!pageOpen) return
        pageOpen = false
        browser?.close()
    }

    /**
     * Answers an AI card the turn waits on, once an account is logged in; `then` reads the chat
     * again so the answer shows.
     */
    fun answer(toolUseId: String, sessionId: String, credits: Boolean, then: () -> Unit) {
        if (toolUseId in _state.value.answering) return
        _state.update { it.copy(answering = it.answering + toolUseId, failed = it.failed - toolUseId) }
        scope.launch {
            val sent = try {
                api.answerCard(sessionId, toolUseId, aiAnswer(credits))
                true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            // A sent answer stays "answering" until the chat's read shows it answered.
            if (!sent) _state.update { it.copy(answering = it.answering - toolUseId, failed = it.failed + toolUseId) }
            then()
        }
    }

    fun stop() {
        runs.values.forEach { it.cancel() }
        runs.clear()
    }

    companion object {
        /** The web's timings: a check every 2.5 seconds, about two minutes in all. */
        const val INTERVAL = 2_500L
        const val ATTEMPTS = 48
        const val SIGN_IN_POLL = 1_000L

        /** Where an entry that needs the guardian's own page sends them. */
        const val SETTINGS_CONNECTIONS = "/settings/connections"

        /** The AI card's answer, as the web card writes it: credits run Rome as a sign-in does, and say so. */
        fun aiAnswer(credits: Boolean): JsonObject =
            JsonObject(buildMap {
                put("connected", JsonPrimitive(true))
                if (credits) put("credits", JsonPrimitive(true))
            })

        /** A link the card may open: a web address on http or https with a host, never a script. A relative one is on the instance. */
        fun webUrl(value: String?, origin: String): String? {
            if (value.isNullOrEmpty()) return null
            val url = value.toHttpUrlOrNull()
                ?: if ("://" in value || value.startsWith("//") || ':' in value.substringBefore('/')) null else origin.toHttpUrlOrNull()?.resolve(value)
            return url?.takeIf { it.host.isNotEmpty() }?.toString()
        }

        /**
         * The instance's own OAuth start (`/api/oauth/<provider>/start`), with whether it
         * reconnects, or null for a link elsewhere, such as Shopify's.
         */
        fun oauthStart(link: String, origin: String): Pair<String, Boolean>? {
            val url: HttpUrl = link.toHttpUrlOrNull() ?: return null
            val home = origin.toHttpUrlOrNull() ?: return null
            if (url.host != home.host || url.port != home.port) return null
            val parts = url.pathSegments
            if (parts.size != 4 || parts[0] != "api" || parts[1] != "oauth" || parts[3] != "start") return null
            val provider = parts[2]
            if (provider.isEmpty() || !provider.all { it.isLetterOrDigit() || it == '_' || it == '-' }) return null
            return provider to (url.queryParameter("reconnect") == "1")
        }

        /** A path on this Rome's own API, the only place a card calls. */
        fun apiPath(value: String?): String? =
            value?.takeIf { it.startsWith("/api/") && ".." !in it && "//" !in it && "\\" !in it }

        /** The link a start call answers: the connector app says `authorizationUrl`, the entry's contract `redirectUrl`. */
        fun linkOf(reply: ConnectReply, origin: String): String? =
            webUrl(reply.string("authorizationUrl") ?: reply.string("redirectUrl") ?: reply.string("loginUrl"), origin)

        /** The server's words for a refusal, when it gave any. */
        fun errorOf(reply: ConnectReply): String? = reply.string("message")?.takeIf { it.isNotEmpty() }
    }
}
