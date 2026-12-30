package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ConnectReply
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.settings.ConnectBrowser
import cc.romeos.mobile.settings.ConnectPage
import cc.romeos.mobile.settings.ConnectPhase
import cc.romeos.mobile.settings.OtherAccount
import cc.romeos.mobile.settings.SetupRunner
import cc.romeos.mobile.settings.SetupRunner.Companion.apiPath
import cc.romeos.mobile.settings.SetupRunner.Companion.webUrl
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

// The cards a chat draws to connect something, as iOS draws them (ConnectCardView.swift,
// ConnectFlow.swift, InteractionRow.swift's AIToolsCard): the Concierge's card to connect a
// service (`connect_card`), and Chat's card to connect Claude or ChatGPT (`ai-tools-card`).
// A connect card runs as the web dashboard's `lib/connect-card.ts`: read the Concierge's
// connector list again, then start the service's connection from the entry it gives now. An entry
// that names a setup runs it as Settings › Connections does (`SetupRunner`); any other sends the
// guardian where they connect it and watches the list until the service works.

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
    /** Rome Cloud's sign-in for the service: the setup to POST at [start], or only the sign-in's [url] from an instance that names none. */
    data class RomeOAuth(val url: String?, val available: Boolean, val unavailableReason: String?, val start: String? = null) : ConnectEntry

    /** One call on this Rome that answers a link. A card saved with the old Composio sign-in's fields connects the same way. */
    data class Composio(val method: String, val path: String, val body: JsonElement) : ConnectEntry

    /** The dashboard's Connections page is the only way in. */
    data object Dashboard : ConnectEntry

    companion object {
        /** Reads an entry; an unknown kind is the dashboard's, the way in that always works. */
        fun of(value: JsonObject?): ConnectEntry = when (value?.str("kind")) {
            "rome_oauth" -> RomeOAuth(value.str("url"), value.bool("available"), value.str("unavailableReason"), value.str("start"))
            "composio" -> Composio(
                method = value.str("method") ?: "POST",
                path = value.str("path").orEmpty(),
                body = value["body"] ?: JsonObject(emptyMap()),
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
    /** The Rome connection's id, for one that exists. */
    val connectionId: String? = null,
) {
    val working: Boolean get() = state == "working"
    val broken: Boolean get() = state == "broken"

    companion object {
        fun of(value: JsonObject): ConnectorState? = ConnectorState(
            service = value.str("service") ?: return null,
            state = value.str("state"),
            account = value.str("account"),
            connect = value.obj("connect")?.let(ConnectEntry::of),
            origin = value.str("origin"),
            connectionId = value.str("connectionId"),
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

    /** GitHub is signed in, with no repository picked: the button goes on to GitHub's page for the account [connectionId]. */
    data class PickRepositories(val connectionId: String) : CardConnect

    /** A reconnect signed in to another account than the card's. */
    data class ReachedOther(val other: OtherAccount) : CardConnect

    /** [reason] is the server's; without one, [why] picks the words. */
    data class Failed(val reason: String? = null, val why: Why = Why.NotYet) : CardConnect

    enum class Why { NotYet, CheckFailed, Unavailable, DidNotStart, CannotStartHere, OnTheWeb }
}

/**
 * The connect and AI cards of the chats of one open Rome: each connect card's run, by its row's
 * key, and the AI cards' answers, by theirs. Kept by the workspace, so a run goes on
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
        /**
         * AI cards whose answer is on its way, by row key: each is sent once. The key names the
         * card's message, so a card in another chat with the same tool use id is its own.
         */
        val answering: Set<String> = emptySet(),
        /** AI cards whose answer did not go through, by row key: they offer Retry. */
        val failed: Set<String> = emptySet(),
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    /** Where the guardian connects: a Custom Tab over the app, which the chat shell gives while it shows. */
    var browser: ConnectBrowser? = null

    private val runs = mutableMapOf<String, Job>()
    /** Each run's page in the browser, by row key. */
    private val pages = mutableMapOf<String, ConnectPage>()

    private fun set(key: String, phase: CardConnect) =
        _state.update { it.copy(connects = if (phase == CardConnect.Idle) it.connects - key else it.connects + (key to phase)) }

    /**
     * A card for a service that already works shows Connected when it opens, and tells nobody:
     * an old card must not wake Chat again. GitHub with no repository picked asks for that step.
     */
    fun checkConnected(part: ConnectCardPart, key: String) {
        fun settled() = _state.value.connects[key].let { it != null && it !is CardConnect.PickRepositories }
        if (settled()) return
        scope.launch {
            val entry = entryFor(part.service, unfinished(key))?.takeIf { it.working } ?: return@launch
            val id = entry.connectionId.takeIf { entry.service == SetupRunner.GITHUB_APP }
            val phase = when (if (id == null) SetupRunner.Install.Done else setups(ConnectPage { null }).install(id)) {
                SetupRunner.Install.Done -> CardConnect.Connected(entry.account)
                is SetupRunner.Install.Needed -> CardConnect.PickRepositories(id!!)
                else -> return@launch
            }
            if (!settled()) set(key, phase)
        }
    }

    /** The card's button: connects the service on this phone, so Chat in `chatId` goes on without the guardian typing. */
    fun connect(part: ConnectCardPart, key: String, chatId: String) {
        runs.remove(key)?.cancel()
        val unfinished = unfinished(key)
        set(key, CardConnect.Connecting)
        val page = ConnectPage { browser }
        pages[key] = page
        runs[key] = scope.launch {
            val phase = try {
                run(part.service, chatId, page, unfinished)
            } finally {
                page.close()
            }
            // Cancelled since, by a new tap: the card is that run's now.
            ensureActive()
            runs.remove(key)
            pages.remove(key)
            set(key, phase)
        }
    }

    /** The guardian came back to the app: each card that waits on its page reads once more, in case they finished just before, and stops. */
    fun returned() = pages.values.forEach(ConnectPage::returned)

    private fun setups(page: ConnectPage) = SetupRunner(api, origin, page, pause)

    /** The GitHub account a card left with no repository picked. */
    private fun unfinished(key: String): String? = (_state.value.connects[key] as? CardConnect.PickRepositories)?.connectionId

    /** The list's entry a card is about: its `unfinished` account while the list holds it, as the list may name another first. */
    private suspend fun entryFor(service: String, unfinished: String?): ConnectorState? {
        val entries = readConnectors()?.filter { it.service == service }.orEmpty()
        return entries.firstOrNull { unfinished != null && it.connectionId == unfinished } ?: entries.firstOrNull()
    }

    private suspend fun run(service: String, chatId: String, page: ConnectPage, unfinished: String?): CardConnect {
        try {
            val fresh = entryFor(service, unfinished) ?: return CardConnect.Failed(why = CardConnect.Why.CheckFailed)
            if (fresh.working) {
                val id = fresh.connectionId
                if (service == SetupRunner.GITHUB_APP && id != null) {
                    left(setups(page).waitForInstall(id, opensPage = true), id)?.let { return it }
                }
                tell(chatId, service)
                return CardConnect.Connected(fresh.account)
            }
            // The saved entry only draws the card: a sign-in done since must not be undone.
            val entry = fresh.connect ?: ConnectEntry.Dashboard
            if (entry is ConnectEntry.RomeOAuth && entry.available && entry.start != null) return runSetup(entry.start, fresh, chatId, page)
            val started = start(entry, chatId, page)
            if (started.connected) {
                tell(chatId, service)
                return CardConnect.Connected(readConnector(service)?.account)
            }
            // The Rome tells the chat of a connect its own start carried the chat on.
            return watch(service, page, chatId.takeIf { !started.romeTells })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Refused) {
            return e.phase
        } catch (_: Exception) {
            return CardConnect.Failed()
        }
    }

    /** What a card shows while the repositories of the account `id` are not picked; null once they are. */
    private fun left(install: SetupRunner.Install, id: String): CardConnect? = when (install) {
        SetupRunner.Install.Done -> null
        SetupRunner.Install.Lost -> CardConnect.Failed()
        is SetupRunner.Install.Needed -> CardConnect.PickRepositories(id)
        SetupRunner.Install.Checking, SetupRunner.Install.Unread -> CardConnect.Failed(why = CardConnect.Why.CheckFailed)
    }

    /** Runs the entry's setup, as Settings does. The instance tells the chat its start named, of GitHub once repositories are picked. */
    private suspend fun runSetup(path: String, entry: ConnectorState, chatId: String, page: ConnectPage): CardConnect {
        val setups = setups(page)
        return when (val run = setups.run(path, entry.service, chatId)) {
            is SetupRunner.Outcome.Connected -> {
                // Its page may be on the other account's repositories already.
                page.close()
                setups.otherAccount(run.grant)?.let { return CardConnect.ReachedOther(it) }
                val id = run.grant.connectionId
                if (id != null) left(run.install, id)?.let { return it }
                CardConnect.Connected(readConnector(entry.service, entry.origin, id)?.account)
            }
            is SetupRunner.Outcome.Page -> watch(entry.service, page, chatId, entry.origin, entry.connectionId.takeIf { entry.broken })
            is SetupRunner.Outcome.Failed -> CardConnect.Failed(
                run.phase.reason,
                when (run.phase.why) {
                    ConnectPhase.Why.NotYet -> CardConnect.Why.NotYet
                    ConnectPhase.Why.DidNotStart -> CardConnect.Why.DidNotStart
                    ConnectPhase.Why.CannotStartHere -> CardConnect.Why.CannotStartHere
                },
            )
            SetupRunner.Outcome.Closed -> CardConnect.Idle
            SetupRunner.Outcome.OnTheWeb -> CardConnect.Failed(why = CardConnect.Why.OnTheWeb)
        }
    }

    /**
     * Reads the list until the service works, then tells `chatId`, null when the Rome does.
     * Stops soon after the guardian comes back from the page.
     */
    private suspend fun watch(service: String, page: ConnectPage, chatId: String?, origin: String? = null, connectionId: String? = null): CardConnect {
        var closed = false
        var readsLeft = SetupRunner.READS_AFTER_CLOSING
        repeat(SetupRunner.ATTEMPTS) {
            if (closed) pause(SetupRunner.INTERVAL) else closed = page.closedWithin(SetupRunner.INTERVAL, pause)
            val now = readConnector(service, origin, connectionId)
            if (now?.working == true) {
                chatId?.let { tell(it, service) }
                return CardConnect.Connected(now.account)
            }
            if (closed && readsLeft-- == 0) return CardConnect.Idle
        }
        return CardConnect.Failed()
    }

    private class Refused(val phase: CardConnect.Failed) : Exception()

    private fun refused(why: CardConnect.Why, reason: String? = null) = Refused(CardConnect.Failed(reason, why))

    private data class Started(val connected: Boolean = false, val romeTells: Boolean = false)

    /** Sends the guardian where they connect. */
    private suspend fun start(entry: ConnectEntry, chatId: String, page: ConnectPage): Started = when (entry) {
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
                page.open(webUrl(redirect, origin) ?: throw refused(CardConnect.Why.DidNotStart))
                Started(romeTells = true)
            } else {
                page.open(link)
                Started()
            }
        }
        is ConnectEntry.Composio -> {
            val path = apiPath(entry.path) ?: throw refused(CardConnect.Why.CannotStartHere)
            val started = api.connectCall(entry.method, path, entry.body)
            if ((started.body as? JsonObject)?.bool("alreadyConnected") == true) {
                Started(connected = true)
            } else {
                val link = linkOf(started, origin)?.takeIf { started.ok } ?: throw refused(CardConnect.Why.DidNotStart, errorOf(started))
                page.open(link)
                Started()
            }
        }
        ConnectEntry.Dashboard -> {
            page.open(origin.trimEnd('/') + SETTINGS_CONNECTIONS)
            Started()
        }
    }

    /** Tells the chat. A tell that started ends, even when a new tap ends its run. */
    private suspend fun tell(chatId: String, service: String) {
        withContext(NonCancellable) { runCatching { api.serviceConnected(chatId, service) } }
    }

    private suspend fun readConnectors(): List<ConnectorState>? = try {
        api.connectors()
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    /**
     * The connector list's entry for `service` now, from `origin` and for the account
     * `connectionId` when they are named, or null when the list cannot be read or has none.
     */
    private suspend fun readConnector(service: String, origin: String? = null, connectionId: String? = null): ConnectorState? =
        readConnectors()?.firstOrNull {
            it.service == service && (origin == null || it.origin == origin) && (connectionId == null || it.connectionId == connectionId)
        }

    /**
     * Answers an AI card the turn waits on, once an account is logged in; `then` reads the chat
     * again so the answer shows.
     */
    fun answer(key: String, toolUseId: String, sessionId: String, credits: Boolean, then: () -> Unit) {
        if (key in _state.value.answering) return
        _state.update { it.copy(answering = it.answering + key, failed = it.failed - key) }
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
            if (!sent) _state.update { it.copy(answering = it.answering - key, failed = it.failed + key) }
            then()
        }
    }

    fun stop() {
        runs.values.forEach { it.cancel() }
        runs.clear()
    }

    companion object {
        /** Where an entry that needs the guardian's own page sends them. */
        const val SETTINGS_CONNECTIONS = "/settings/connections"

        /** The AI card's answer, as the web card writes it: credits run Rome as a sign-in does, and say so. */
        fun aiAnswer(credits: Boolean): JsonObject =
            JsonObject(buildMap {
                put("connected", JsonPrimitive(true))
                if (credits) put("credits", JsonPrimitive(true))
            })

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

        /** The link a start call answers: the connector app says `authorizationUrl`, the entry's contract `redirectUrl`. */
        fun linkOf(reply: ConnectReply, origin: String): String? =
            webUrl(reply.string("authorizationUrl") ?: reply.string("redirectUrl"), origin)

        /** The server's words for a refusal, when it gave any. */
        fun errorOf(reply: ConnectReply): String? = reply.string("message")?.takeIf { it.isNotEmpty() }
    }
}
