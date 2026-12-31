package cc.romeos.mobile.settings

import cc.romeos.mobile.net.ConnectAction
import cc.romeos.mobile.net.ConnectionAccount
import cc.romeos.mobile.net.ConnectionKind
import cc.romeos.mobile.net.ConnectionStatus
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.SetupStep
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What a connect came to, on the page that started it. */
sealed interface ConnectPhase {
    data object Connecting : ConnectPhase

    /** [reason] is the server's; without one, [why] picks the words. */
    data class Failed(val reason: String? = null, val why: Why = Why.NotYet) : ConnectPhase

    enum class Why { NotYet, DidNotStart, CannotStartHere }
}

/**
 * The open Rome's accounts and services, as `GET /api/connections` lists them, and the setups
 * this phone starts, reconnects and disconnects, as iOS's `ServiceConnectionsStore`. A setup
 * that asks for a form, such as a bot token, is finished on the web. One per open Rome.
 *
 * A page key is a kind's id, or `kind#account` for one account of several.
 */
class ServiceConnections(
    private val api: InstanceApi,
    private val scope: CoroutineScope,
    /** The Rome's web origin, for a setup's relative page. */
    private val origin: String,
    /** Waits between a setup's checks; tests skip them. */
    private val pause: suspend (Long) -> Unit = { delay(it) },
    /** The clock the sooner reads are timed by; tests move it. */
    private val now: () -> Long = System::currentTimeMillis,
) {
    data class State(
        /** Every kind, as the list reads; null until it loads. */
        val kinds: List<ConnectionKind>? = null,
        val failed: Boolean = false,
        /** A connect or reconnect running or failed, by page key. */
        val phases: Map<String, ConnectPhase> = emptyMap(),
        /** Page keys whose setup waits for the guardian on the web: a next step, not a failure. */
        val onTheWeb: Set<String> = emptySet(),
        /** Accounts being disconnected now, by id. */
        val disconnecting: Set<String> = emptySet(),
        /** Why a disconnect failed, by account id; empty for the app's own words. */
        val notes: Map<String, String> = emptyMap(),
        /** What a finished disconnect left to say, such as that the platform may still hold the access, by page key. */
        val afterDisconnect: Map<String, String> = emptyMap(),
        /** Accounts a reconnect replaced with a new one, old id to new: a page opened on the old account follows. */
        val replaced: Map<String, String> = emptyMap(),
        /** The other account a reconnect signed in to, by the kind's id, until its page has said so. */
        val otherAccounts: Map<String, OtherAccount> = emptyMap(),
    ) {
        /** The account id now standing for `id`, after any reconnects. */
        fun current(id: String): String {
            var at = id
            val seen = mutableSetOf<String>()
            while (seen.add(at)) at = replaced[at] ?: break
            return at
        }

        /** The kind a page shows, one of the list's or another way to one of them. */
        fun kind(id: String): ConnectionKind? {
            val all = kinds.orEmpty()
            return all.firstOrNull { it.kind == id } ?: all.asSequence().flatMap { it.otherWays }.firstOrNull { it.kind == id }
        }

        /**
         * The account a page shows: the one its key names, or a kind's only one. A page on an
         * account that a reconnect replaced keeps it until the list holds the new one.
         */
        fun account(key: String): ConnectionAccount? {
            val accounts = kind(key.substringBefore('#'))?.accounts.orEmpty()
            if ('#' !in key) return accounts.singleOrNull()
            val id = key.substringAfter('#')
            return accounts.firstOrNull { it.id == current(id) } ?: accounts.firstOrNull { it.id == id }
        }

        /** Whether the list holds what a page shows: its kind, or on one account's page that account. */
        fun lists(key: String): Boolean = if ('#' in key) account(key) != null else kind(key) != null

        /** Whether a connect or reconnect of the kind runs now. */
        fun connecting(kind: String): Boolean = phases.any { (key, phase) -> phase == ConnectPhase.Connecting && key.substringBefore('#') == kind }

        /**
         * The key of the page a link's `name` opens, as the dashboard reads it: a kind, the kind
         * that holds it as another way, or an account by its id, which has a page of its own only
         * beside other accounts. Null when the list holds none of these.
         */
        fun pageKey(name: String): String? {
            val all = kinds.orEmpty()
            (all.firstOrNull { it.kind == name } ?: all.firstOrNull { kind -> kind.otherWays.any { it.kind == name } })?.let { return it.kind }
            val id = current(name)
            val holder = all.firstOrNull { kind -> kind.accounts.any { it.id == id } } ?: return null
            return if (holder.accounts.size > 1) "${holder.kind}#$id" else holder.kind
        }

        private val notConnected: List<ConnectionKind> get() = kinds.orEmpty().filter { it.accounts.isEmpty() }

        /** The list's rows in order: kinds that need the guardian, the connected ones, then Rome's own to add. */
        val rows: List<ConnectionKind>
            get() {
                val all = kinds.orEmpty()
                return all.filter { it.status != null && it.status != ConnectionStatus.Working } +
                    all.filter { it.status == ConnectionStatus.Working } +
                    notConnected.filter { !it.composio }
            }

        /** Composio's services with no account yet: behind More services. */
        val moreServices: List<ConnectionKind> get() = notConnected.filter { it.composio }
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    /** The browser the Settings window gives, while it shows. */
    var browser: ConnectBrowser? = null

    private val runs = mutableMapOf<String, Job>()
    /** Each running connect's page in the browser, by page key. */
    private val pages = mutableMapOf<String, ConnectPage>()
    /** Reads the list while a page of the platform is open or was just closed, and that page. */
    private var pageWatch: Job? = null
    private var watchedPage: ConnectPage? = null
    private var checkingSince: Long? = null
    private var readsStarted = 0
    private var newestShown = 0

    /**
     * Reads the list. `retrying` clears a failure first; a read on the timer keeps the failure
     * on screen until a read succeeds. A reply older than one already shown is dropped. Whether
     * the list now shown is as fresh as this read.
     */
    suspend fun load(retrying: Boolean = true): Boolean {
        if (retrying) _state.update { it.copy(failed = false) }
        val read = ++readsStarted
        val reply = runCatching { api.connectCall("GET", "/api/connections") }.getOrNull()
        if (read <= newestShown) return true
        val kinds = reply?.takeIf { it.ok }?.let { ConnectionKind.list(it.body) }
        if (kinds == null) {
            if (_state.value.kinds == null) _state.update { it.copy(failed = true) }
            return false
        }
        newestShown = read
        _state.update { it.copy(kinds = kinds, failed = false) }
        return true
    }

    fun loadSoon() {
        scope.launch { load() }
    }

    /** Reads the list now, and again while the page that calls it shows: it ends when the caller is cancelled. */
    suspend fun keepFresh() {
        while (true) {
            load(retrying = false)
            val from = now()
            // Looks again every half second, so a read made meanwhile that finds an account being checked brings the next read forward.
            while (now() - from < nextRead()) pause(CHECKING_INTERVAL)
        }
    }

    /** How long until the list is read again: sooner while the instance still checks an account, for a while at most. */
    fun nextRead(): Long {
        val checking = _state.value.kinds.orEmpty().any { kind -> kind.accounts.any { it.checking } }
        if (!checking) {
            if (_state.value.kinds != null) checkingSince = null
            return REFRESH_INTERVAL
        }
        val since = checkingSince ?: now().also { checkingSince = it }
        return if (now() - since < CHECKING_WINDOW) CHECKING_INTERVAL else REFRESH_INTERVAL
    }

    /**
     * Starts the setup `action` names and follows it until the account works: a sign-in opens in
     * the browser, a form sends the guardian to the web. With [choosingFor], the sign-in chooses
     * what Rome reaches of that account, and the list is read until it shows the choice.
     */
    fun start(action: ConnectAction?, key: String, choosingFor: ConnectionAccount? = null) {
        if (action !is ConnectAction.Start) return
        runs.remove(key)?.cancel()
        val kind = key.substringBefore('#')
        _state.update {
            it.copy(
                onTheWeb = it.onTheWeb - key,
                afterDisconnect = it.afterDisconnect - key,
                otherAccounts = it.otherAccounts - kind,
                phases = it.phases + (key to ConnectPhase.Connecting),
            )
        }
        val page = ConnectPage { browser }
        pages[key] = page
        runs[key] = scope.launch {
            val outcome = try {
                follow(action.path, kind, page, choosing = choosingFor != null)
            } finally {
                page.close()
            }
            // Cancelled since, by a new tap: the page's state is that run's now.
            ensureActive()
            runs.remove(key)
            pages.remove(key)
            load()
            // The page reads the account from the list; only a failure or a step on the web stays.
            _state.update { state ->
                when (outcome) {
                    is Outcome.Failed -> state.copy(phases = state.phases + (key to outcome.phase))
                    Outcome.OnTheWeb -> state.copy(phases = state.phases - key, onTheWeb = state.onTheWeb + key)
                    is Outcome.Ended -> state.copy(
                        phases = state.phases - key,
                        otherAccounts = outcome.other?.let { state.otherAccounts + (kind to it) } ?: state.otherAccounts,
                    )
                }
            }
            if (choosingFor != null && outcome is Outcome.Ended && outcome.connected) readUntilChanged(choosingFor)
        }
    }

    /** What a followed setup came to. */
    private sealed interface Outcome {
        /** [connected], to [other] when it is not the account asked for; or stopped. */
        data class Ended(val connected: Boolean, val other: OtherAccount? = null) : Outcome

        /** It asks for what only the web shows, such as a form. */
        data object OnTheWeb : Outcome

        data class Failed(val phase: ConnectPhase.Failed) : Outcome
    }

    private suspend fun follow(path: String, kind: String, page: ConnectPage, choosing: Boolean): Outcome {
        val setups = SetupRunner(api, origin, page, pause, if (choosing) SetupRunner.INSTALL_ATTEMPTS else SetupRunner.ATTEMPTS)
        return when (val run = setups.run(path, kind)) {
            is SetupRunner.Outcome.Connected -> {
                replace(run.grant)
                // Its page may be on the other account's repositories already.
                page.close()
                Outcome.Ended(connected = true, setups.otherAccount(run.grant))
            }
            is SetupRunner.Outcome.Page ->
                if (run.kind == null) Outcome.Failed(ConnectPhase.Failed(why = ConnectPhase.Why.DidNotStart)) else waitForAccount(run.kind, page)
            is SetupRunner.Outcome.Failed ->
                // Out of time while choosing: the account is connected all the same.
                if (choosing && run.phase == ConnectPhase.Failed()) Outcome.Ended(connected = false) else Outcome.Failed(run.phase)
            SetupRunner.Outcome.Closed -> Outcome.Ended(connected = false)
            SetupRunner.Outcome.OnTheWeb -> Outcome.OnTheWeb
        }
    }

    /**
     * Reads the list until the kind gains an account or its broken one works again, for a page
     * with no setup to read, as Shopify's and Composio's.
     */
    private suspend fun waitForAccount(kind: String, page: ConnectPage): Outcome {
        val before = _state.value.kind(kind)
        repeat(SetupRunner.ATTEMPTS) {
            val closed = page.closedWithin(SetupRunner.INTERVAL, pause)
            load()
            val after = _state.value.kind(kind)
            val connected = (after?.accounts?.size ?: 0) > (before?.accounts?.size ?: 0) ||
                (before?.status != ConnectionStatus.Working && after?.status == ConnectionStatus.Working)
            if (connected || closed) return Outcome.Ended(connected)
        }
        return Outcome.Failed(ConnectPhase.Failed())
    }

    /**
     * Opens a page of the platform that changes how `account` stands or what Rome reaches of it,
     * and reads the list until it changed. A page opened for `setting` closes itself once the
     * account no longer waits on that one; a page of choices, with no setting, stays until the
     * guardian closes it.
     */
    fun openPage(url: String, account: ConnectionAccount, setting: ConnectionStatus.NeededSetting? = null) {
        pageWatch?.cancel()
        val page = ConnectPage { browser }
        watchedPage = page
        page.open(url)
        pageWatch = scope.launch {
            for (attempt in 0 until SetupRunner.INSTALL_ATTEMPTS) {
                if (page.closedWithin(SetupRunner.INTERVAL, pause)) break
                if (setting != null && read(account)?.status?.waitsOn(setting) == false) return@launch page.close()
            }
            readUntilChanged(account)
        }
    }

    /** Reads the list until it shows `account` otherwise than before, a few times at most. */
    private suspend fun readUntilChanged(account: ConnectionAccount) {
        repeat(READS_AFTER_PAGE) {
            read(account)?.let { if (it.status != account.status || it.reach != account.reach) return }
            pause(SetupRunner.INTERVAL)
        }
    }

    /** Reads the list, and `account` in it; null while it cannot be read, or the instance is still checking the account. */
    private suspend fun read(account: ConnectionAccount): ConnectionAccount? {
        if (!load(retrying = false)) return null
        val state = _state.value
        val id = state.current(account.id)
        return state.kinds.orEmpty().flatMap { listOf(it) + it.otherWays }.flatMap { it.accounts }.firstOrNull { it.id == id && !it.checking }
    }

    /** The guardian came back to the app: each run that waits on its page reads on, in case they finished just before, and stops. */
    fun returned() {
        pages.values.forEach(ConnectPage::returned)
        watchedPage?.returned()
    }

    /** The guardian has read which other account a reconnect of `kind` signed in to. */
    fun dismissOtherAccount(kind: String) = _state.update { it.copy(otherAccounts = it.otherAccounts - kind) }

    /** Ends the account's connection, a Composio service's too. Whether the instance ended it. */
    suspend fun disconnect(account: ConnectionAccount, pageKey: String): Boolean {
        _state.update { it.copy(disconnecting = it.disconnecting + account.id, notes = it.notes - account.id, afterDisconnect = it.afterDisconnect - pageKey) }
        var ended = false
        try {
            val reply = api.connectCall("DELETE", "/api/connections/${InstanceApi.seg(account.id)}")
            if (!reply.ok) {
                val why = reply.string("message") ?: reply.string("error") ?: ""
                _state.update { it.copy(notes = it.notes + (account.id to why)) }
            } else {
                ended = true
                reply.string("warning")?.takeIf { it.isNotEmpty() }?.let { warning -> _state.update { it.copy(afterDisconnect = it.afterDisconnect + (pageKey to warning)) } }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            _state.update { it.copy(notes = it.notes + (account.id to "")) }
        } finally {
            _state.update { it.copy(disconnecting = it.disconnecting - account.id) }
        }
        load()
        return ended
    }

    /**
     * Whether a page has nothing left to show after a disconnect from it: an account's page, or
     * a retired kind's page once the kind left the list. A warning keeps either page, and a
     * listed kind's own page stays to offer Connect again.
     */
    fun leavesPage(pageKey: String): Boolean {
        val state = _state.value
        if (state.afterDisconnect[pageKey] != null) return false
        return "#" in pageKey || state.kind(pageKey.substringBefore('#')) == null
    }

    fun stop() {
        runs.values.forEach { it.cancel() }
        runs.clear()
        pageWatch?.cancel()
    }

    private fun replace(done: SetupStep.Done) {
        val id = done.connectionId ?: return
        val ended = done.ended ?: return
        if (id != ended) _state.update { it.copy(replaced = it.replaced + (ended to id)) }
    }

    /** A page or picture the list names, made absolute against the Rome; only http(s) with a host. */
    fun webUrl(value: String): String? = SetupRunner.webUrl(value, origin)

    companion object {
        /** How often the list is read while it shows. */
        const val REFRESH_INTERVAL = 30_000L

        /** How often while the instance still checks an account with its platform, as right after Rome's GitHub App connects. */
        const val CHECKING_INTERVAL = 500L

        /** How long the sooner reads last. */
        const val CHECKING_WINDOW = 30_000L

        /** Reads after a page of the platform is closed: the instance keeps what the platform answered for 15 seconds. */
        const val READS_AFTER_PAGE = 8
    }
}
