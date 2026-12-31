package cc.romeos.mobile.settings

import cc.romeos.mobile.net.ConnectReply
import cc.romeos.mobile.net.ConnectionAccount
import cc.romeos.mobile.net.ConnectionKind
import cc.romeos.mobile.net.ConnectionStatus
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.SetupStep
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Where the guardian finishes connecting: a browser over the app, which the app can take back. */
interface ConnectBrowser {
    fun open(url: String)

    /** Brings the app back over the page, once the connect no longer needs it. */
    fun close()
}

/**
 * One run's page in the browser. Each run has its own, so one that ends late brings the app back
 * over no other run's page. The browser does not say when the guardian closes a page: they are
 * back in the app then, which [returned] tells.
 */
class ConnectPage(private val browser: () -> ConnectBrowser?) {
    /** Whether a page shows: false once the guardian came back from it. */
    @Volatile var isOpen = false
        private set

    fun open(url: String) {
        isOpen = true
        browser()?.open(url)
    }

    fun close() {
        if (!isOpen) return
        isOpen = false
        browser()?.close()
    }

    /** The guardian came back to the app. */
    fun returned() {
        isOpen = false
    }

    /**
     * Waits `interval`, or less once the guardian comes back. Whether they did: the caller then
     * reads once more, as they may have finished just before, and stops.
     */
    suspend fun closedWithin(interval: Long, pause: suspend (Long) -> Unit): Boolean {
        repeat(SLICES) {
            if (!isOpen) return true
            pause(interval / SLICES)
        }
        return !isOpen
    }

    private companion object {
        const val SLICES = 5
    }
}

/** A reconnect that signed in to another account than the one asked for, which is as it was. Null for a name the list does not hold. */
data class OtherAccount(val connected: String?, val asked: String?)

/**
 * Runs one setup the instance starts, for Settings and a chat's connect card alike, as iOS's
 * `SetupRunner`: opens its sign-in, reads the setup until it ends, and for Rome's GitHub App keeps
 * the page open until repositories are picked. The caller closes the page.
 */
class SetupRunner(
    private val api: InstanceApi,
    /** The Rome's web origin, for a setup's relative page. */
    private val origin: String,
    private val page: ConnectPage,
    /** Waits between checks; tests skip them. */
    private val pause: suspend (Long) -> Unit = { delay(it) },
    /** How often the setup is read before the run gives up. */
    private val attempts: Int = ATTEMPTS,
) {
    sealed interface Outcome {
        /** [install] is how GitHub's repositories stand; done for any other kind. */
        data class Connected(val grant: SetupStep.Done, val install: Install) : Outcome

        /** A page is open with no setup to read, as Shopify's: the caller watches the list for the kind. */
        data class Page(val kind: String?) : Outcome

        data class Failed(val phase: ConnectPhase.Failed) : Outcome

        /** The guardian closed the page, or the setup was cancelled. */
        data object Closed : Outcome

        /** The setup asks for what only the web shows, such as a form. */
        data object OnTheWeb : Outcome
    }

    /** How the repositories of an account of Rome's GitHub App stand. */
    sealed interface Install {
        data object Done : Install

        /** The account is gone, or needs a new sign-in. */
        data object Lost : Install

        /** The instance is still asking GitHub. */
        data object Checking : Install

        /** None is picked; [url] is GitHub's page to pick them. */
        data class Needed(val url: String?) : Install

        /** The list could not be read. */
        data object Unread : Install
    }

    private fun failed(why: ConnectPhase.Why, reason: String? = null) = Outcome.Failed(ConnectPhase.Failed(reason, why))

    /**
     * Starts the setup at `path`, of a connection of `kind`. With `chatId`, the instance tells
     * that chat once it is connected: a setup already running tells the chat it was started from,
     * so this starts a new one.
     */
    suspend fun run(path: String, kind: String, chatId: String? = null): Outcome {
        val start = apiPath(path) ?: return failed(ConnectPhase.Why.CannotStartHere)
        val body = buildMap {
            put("returnOrigin", JsonPrimitive(origin))
            if (chatId != null) {
                put("chatId", JsonPrimitive(chatId))
                put("force", JsonPrimitive(true))
            }
        }
        val started = call("POST", start, JsonObject(body)) ?: return failed(ConnectPhase.Why.DidNotStart)
        if (!started.ok) return failed(ConnectPhase.Why.DidNotStart, started.string("error"))
        var step = SetupStep.of((started.body as? JsonObject)?.get("state"))
        val cid = started.string("cid") ?: return when (val now = step) {
            is SetupStep.Done -> Outcome.Connected(now, Install.Done)
            is SetupStep.Failed -> failed(ConnectPhase.Why.NotYet, now.reason)
            is SetupStep.OpenPage -> {
                page.open(webUrl(now.url, origin) ?: return failed(ConnectPhase.Why.DidNotStart))
                Outcome.Page(started.string("connectionKind"))
            }
            else -> failed(ConnectPhase.Why.DidNotStart)
        }
        var opened: String? = null
        for (attempt in 0..attempts) {
            outcome(step, kind)?.let { return it }
            val next = (step as? SetupStep.OpenPage)?.url
            if (next != null && next != opened) {
                page.open(webUrl(next, origin) ?: return failed(ConnectPhase.Why.DidNotStart))
                opened = next
            }
            if (attempt == attempts) break
            if (opened == null) {
                pause(INTERVAL)
            } else if (page.closedWithin(INTERVAL, pause)) {
                val last = lastStep(cid)
                last?.let { outcome(it, kind) }?.let { return it }
                drop(cid, last, chatId)
                return Outcome.Closed
            }
            readSetup(cid)?.takeIf { it.ok }?.let { step = stepOf(it) }
        }
        drop(cid, step, chatId)
        return failed(ConnectPhase.Why.NotYet)
    }

    /** What a step ends the run with; null while it goes on. */
    private suspend fun outcome(step: SetupStep, kind: String): Outcome? = when (step) {
        is SetupStep.Done -> {
            // Another account than the one asked for is said first: its repositories are a step of their own.
            val id = step.connectionId.takeIf { kind == GITHUB_APP && step.insteadOf == null }
            Outcome.Connected(step, if (id == null) Install.Done else waitForInstall(id))
        }
        is SetupStep.Failed -> failed(ConnectPhase.Why.NotYet, step.reason)
        SetupStep.Cancelled -> Outcome.Closed
        SetupStep.OnTheWeb -> Outcome.OnTheWeb
        is SetupStep.OpenPage, SetupStep.Wait -> null
    }

    /**
     * Where the setup stands once the guardian came back from its page. They may have finished
     * just before, so one the instance still works on is read a little longer. Null when it cannot
     * be read.
     */
    private suspend fun lastStep(cid: String): SetupStep? = withTimeoutOrNull(AFTER_CLOSING) {
        var unread = 0
        var step: SetupStep? = SetupStep.Wait
        while (step == SetupStep.Wait) {
            val reply = readSetup(cid)
            when {
                reply != null -> step = if (reply.ok) stepOf(reply) else null
                ++unread > READS_AFTER_CLOSING -> step = null
            }
            if (step == SetupStep.Wait) pause(INTERVAL)
        }
        step
    }

    /** Ends a chat's setup left before signing in: one that Settings took up later would tell that chat. */
    private suspend fun drop(cid: String, step: SetupStep?, chatId: String?) {
        if (chatId != null && step is SetupStep.OpenPage) call("POST", "${path(cid)}/cancel")
    }

    /**
     * Waits until the account of Rome's GitHub App has repositories, and answers how it stood
     * last. The sign-in page goes on to GitHub's by itself; with `opensPage`, no page shows yet
     * and this opens GitHub's.
     */
    suspend fun waitForInstall(id: String, opensPage: Boolean = false): Install {
        var shows = !opensPage
        var closed = shows && !page.isOpen
        var readsLeft = READS_AFTER_CLOSING
        var last: Install = Install.Unread
        for (attempt in 0 until INSTALL_ATTEMPTS) {
            last = install(id)
            if (last == Install.Done || last == Install.Lost) return last
            val url = (last as? Install.Needed)?.url
            if (!shows && url != null) {
                page.open(url)
                shows = true
            }
            if (closed) {
                if (readsLeft-- == 0) return last
                pause(INTERVAL)
            } else if (shows) {
                closed = page.closedWithin(INTERVAL, pause)
            } else {
                if (attempt >= CHECKING_ATTEMPTS) return last
                pause(INTERVAL)
            }
        }
        return last
    }

    /** How the account's repositories stand now. */
    suspend fun install(id: String): Install {
        val account = (accounts() ?: return Install.Unread).firstOrNull { it.id == id } ?: return Install.Lost
        val status = account.status
        return when {
            account.checking -> Install.Checking
            status is ConnectionStatus.Broken || status == ConnectionStatus.Unknown -> Install.Lost
            else -> account.pendingInstall?.let { Install.Needed(it.url) } ?: Install.Done
        }
    }

    /** The two accounts of a reconnect that signed in to another than the one asked for; null when it did not. */
    suspend fun otherAccount(grant: SetupStep.Done): OtherAccount? {
        val asked = grant.insteadOf ?: return null
        val reached = grant.connectionId ?: return null
        val accounts = accounts().orEmpty()
        fun name(id: String) = accounts.firstOrNull { it.id == id }?.label
        return OtherAccount(name(reached), name(asked))
    }

    /** Every account the instance lists, or null when it cannot be read. */
    private suspend fun accounts(): List<ConnectionAccount>? {
        val reply = call("GET", "/api/connections")?.takeIf { it.ok } ?: return null
        val kinds = ConnectionKind.list(reply.body) ?: return null
        return (kinds + kinds.flatMap { it.otherWays }).flatMap { it.accounts }
    }

    private fun path(cid: String) = "/api/setups/${InstanceApi.seg(cid)}"

    private suspend fun readSetup(cid: String): ConnectReply? = call("GET", path(cid))

    private fun stepOf(reply: ConnectReply) = SetupStep.of((reply.body as? JsonObject)?.get("state"))

    /** The instance's answer, or null when none came. */
    private suspend fun call(method: String, path: String, body: JsonElement? = null): ConnectReply? = try {
        api.connectCall(method, path, body)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    companion object {
        /** The kind whose sign-in is not the whole connect: Rome's GitHub App reaches nothing until repositories are picked. */
        const val GITHUB_APP = "github_app"

        /** The web's timings: a check every 2.5 seconds, about two minutes in all. */
        const val INTERVAL = 2_500L
        const val ATTEMPTS = 48

        /** About ten minutes to pick repositories on GitHub, or pages on Notion. */
        const val INSTALL_ATTEMPTS = 240

        /** Reads after the guardian comes back from the page: the instance keeps a count of no repositories for two seconds. */
        const val READS_AFTER_CLOSING = 2

        /** About half a minute for GitHub to answer while no page shows. */
        const val CHECKING_ATTEMPTS = 12

        /** How long a setup the guardian came back from may still finish. */
        const val AFTER_CLOSING = 30_000L

        /** A link a connect may open: a web address on http or https with a host, never a script. A relative one is on the instance. */
        fun webUrl(value: String?, origin: String): String? {
            if (value.isNullOrEmpty()) return null
            val url = value.toHttpUrlOrNull()
                ?: if ("://" in value || value.startsWith("//") || ':' in value.substringBefore('/')) null else origin.toHttpUrlOrNull()?.resolve(value)
            return url?.takeIf { it.host.isNotEmpty() }?.toString()
        }

        /** A path on this Rome's own API, the only place a connect calls. */
        fun apiPath(value: String?): String? =
            value?.takeIf { it.startsWith("/api/") && ".." !in it && "//" !in it && "\\" !in it }
    }
}
