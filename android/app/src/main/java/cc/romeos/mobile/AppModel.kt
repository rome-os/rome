package cc.romeos.mobile

import android.app.Application
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.edit
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import cc.romeos.mobile.auth.AuthError
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudAuth
import cc.romeos.mobile.auth.KeystoreStore
import cc.romeos.mobile.auth.LoginProvider
import cc.romeos.mobile.auth.RecoveringStore
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.TranscriptCache
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.net.Connectivity
import cc.romeos.mobile.net.Http
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.romeupdate.InstanceUpdater
import cc.romeos.mobile.romeupdate.UpdateKeep
import cc.romeos.mobile.settings.AiConsent
import cc.romeos.mobile.settings.LanguageSync
import cc.romeos.mobile.ui.DiagramRenderer
import cc.romeos.mobile.ui.StackGameLaunch
import cc.romeos.mobile.update.AppUpdater
import cc.romeos.mobile.update.ReleaseFeed
import coil3.SingletonImageLoader
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** Where the app stands, from signed out to a Rome open on its Chat. */
sealed interface Phase {
    data object Starting : Phase
    data class SignedOut(val error: AuthError? = null) : Phase
    data object SigningIn : Phase
    data class Choosing(val instances: List<CloudInstance>) : Phase
    /** No running Rome on the account, and what the page waits on. */
    data class NoRome(val wait: Wait) : Phase {
        enum class Wait {
            /** None on the account. */
            None,
            /** Stopped, or another state that is not running. */
            Stopped,
            /** The one this phone opened last is down for the upgrade it started, and opens once it is back. */
            Updating,
            /** Rome Cloud is setting it up; it opens once it runs. */
            SettingUp,
            /** Its setup failed: Rome Cloud's dashboard tries it again. */
            SetupFailed,
        }

        companion object {
            /** The page for a list with no running Rome: the one opened last decides, else the owner's first. */
            fun of(instances: List<CloudInstance>, lastInstanceId: String?): NoRome {
                val shown = instances.firstOrNull { it.id == lastInstanceId } ?: instances.firstOrNull { !it.isVisitor } ?: instances.firstOrNull()
                return NoRome(
                    when {
                        shown == null -> Wait.None
                        shown.isSettingUp -> Wait.SettingUp
                        shown.setupFailed -> Wait.SetupFailed
                        else -> Wait.Stopped
                    },
                )
            }
        }
    }
    data object Connecting : Phase
    data class Failed(val error: AuthError?) : Phase
    data class Ready(val workspace: Workspace) : Phase
}

class AppModel(application: Application) : AndroidViewModel(application) {
    private val store = KeystoreStore(application).let { RecoveringStore(it, it::deleteKey) }
    private val auth = CloudAuth(
        origin = BuildConfig.CLOUD_ORIGIN.toHttpUrl(),
        store = store,
        device = CloudAuth.DeviceInfo(
            name = Settings.Global.getString(application.contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL,
            model = Build.MODEL,
            osVersion = Build.VERSION.RELEASE,
            appVersion = BuildConfig.VERSION_NAME,
        ),
    )

    private val _phase = MutableStateFlow<Phase>(Phase.Starting)
    val phase: StateFlow<Phase> = _phase.asStateFlow()

    /** The last Rome opened; the next start opens it again, and shows what was kept of it meanwhile. */
    private val lastOpened = LastInstance(store.optional)
    private var lastInstanceId: String?
        get() = lastOpened.id
        set(value) {
            lastOpened.id = value
        }

    private val _preview = MutableStateFlow<Workspace?>(null)
    /**
     * What was kept of the Rome opened last, shown while the open runs (Starting, Connecting): the
     * chats, their messages and drafts read and written on the phone, and every request to the
     * Rome held by its session until the open picks this Rome ([start]) or drops it.
     */
    val preview: StateFlow<Workspace?> = _preview.asStateFlow()

    /** The Rome the preview shows, by id. */
    private var previewOf: String? = null

    /**
     * The app is in front: every workspace follows it from the moment it is made, and an open retried
     * while a preview shows waits for it. Declared before `init`, which makes the preview.
     */
    private val front = MutableStateFlow(true)

    /** Failed opens in a row while a preview shows; the next retry waits longer. */
    private var retries = 0

    /** Each chat's draft, by Rome; never backed up. Restored pictures are copied to `draftPictures` to be drawn. */
    private val draftRoot = File(application.noBackupFilesDir, "Drafts")
    private val draftPictures = File(application.cacheDir, "draft-pictures")
    /** The newest messages of each Rome's main Chat and topic chats, beside the drafts; never backed up. */
    private val transcriptRoot = File(application.noBackupFilesDir, "Transcripts")

    /** Debug builds: a local Rome's test guardian, kept so a 401 signs in again. */
    private var local: LocalLogin? = null

    /** The app's language, as last told to each Rome; kept with the sign-in, so sign-out forgets it. */
    private val language = LanguageSync(store.optional)

    /**
     * Whether the account agreed to send its data to the AI companies: until it does, the consent
     * page shows instead of Chat, and Chat sends nothing.
     */
    val aiConsent = AiConsent(store.optional)

    /** Rome Cloud's account page is open in a Custom Tab, from a signed-in account: coming back checks it still exists. */
    private var accountPageOpen = false

    /** Rome Cloud's dashboard is open in a Custom Tab, from a failed setup's page. */
    private var cloudPageOpen = false

    /**
     * Updates of the app from its GitHub releases. Not in a debug build: it is another app
     * (`cc.romeos.mobile.dev`), which a release would install beside, not over.
     */
    val update: AppUpdater? = if (BuildConfig.DEBUG) null else AppUpdater(application, viewModelScope, ReleaseFeed(Http.client), BuildConfig.VERSION_CODE)
    /** What the Rome's updater keeps per Rome: the upgrade waited on, and the release the page handed over. */
    private val romeUpdatePrefs = application.getSharedPreferences("romeUpdate", Context.MODE_PRIVATE)

    /**
     * Whether the open Rome (the server, not this app) is on its latest release, and the upgrade
     * that brings it there; the app's own update is [update].
     */
    val romeUpdate = InstanceUpdater(viewModelScope, object : UpdateKeep {
        override fun get(key: String) = romeUpdatePrefs.getString(key, null)
        override fun set(key: String, value: String?) = romeUpdatePrefs.edit { if (value == null) remove(key) else putString(key, value) }
    })

    private val _stackGame = MutableStateFlow<StackGameLaunch?>(null)
    /** "Build Rome", over the whole app while open: from the update page, or the Agent page's mascot. */
    val stackGame: StateFlow<StackGameLaunch?> = _stackGame.asStateFlow()

    fun openGame(launch: StackGameLaunch) {
        _stackGame.value = launch
    }

    fun closeGame() {
        _stackGame.value = null
    }

    /** Opens the Rome on screen again, as it opened: after an upgrade from the update page. */
    private var reopen: (() -> Unit)? = null

    /**
     * The Rome being opened, from Rome Cloud's list to Chat showing. A newer open, or a sign-out,
     * cancels it, so an open it replaced never shows its Rome over the newer one or after signing out.
     */
    private var opening: Job? = null

    /**
     * The workspace an open is starting, until it shows. A sign-out meanwhile closes it at once, so
     * its last writes land before the wipe, not after it.
     */
    private var starting: Workspace? = null

    /** Starts an open, replacing the one under way. */
    private fun opening(block: suspend CoroutineScope.() -> Unit): Job {
        opening?.cancel()
        return viewModelScope.launch(block = block).also { opening = it }
    }

    init {
        // Before anything draws a picture: the one loader, which signs pictures in with the open Rome.
        SingletonImageLoader.setSafe { ImageAuth.loader(application) }
        // A chat whose read failed says "No network connection" when the phone has none.
        Connectivity.watch(application)
        // Rome Cloud's word on a Rome an upgrade waits on: one it no longer holds as upgrading, still
        // on the old release, did not update. A local Rome has no Rome Cloud.
        romeUpdate.cloudStatus = { id ->
            if (local != null) null else runCatching { auth.listInstances() }.getOrNull()?.firstOrNull { it.id == id }?.status
        }
        // One from the drawer refreshes the Chat on screen in place; one from the page, or one that
        // landed while no Chat could open, opens the Rome again.
        romeUpdate.onFinished = { background -> if (background && _phase.value is Phase.Ready) refreshAfterUpgrade() else reopen?.invoke() }
        // While the update page or the consent page covers Chat, nothing in it is marked read.
        viewModelScope.launch {
            combine(romeUpdate.status.map { it.blocking }, aiConsent.given) { blocking, given -> blocking || !given }
                .distinctUntilChanged()
                .collect { covered -> (_phase.value as? Phase.Ready)?.workspace?.cover(covered) }
        }
        // The preview goes once the open decides on anything but its Rome.
        viewModelScope.launch {
            _phase.collect { phase ->
                val held = _preview.value ?: return@collect
                if (phase == Phase.Starting || phase == Phase.Connecting) return@collect
                if (phase is Phase.Ready && phase.workspace === held) _preview.value = null else dropPreview()
            }
        }
        if (auth.hasCredential) {
            // The preview first (a disk read), so the open knows it shows one when it fails offline.
            viewModelScope.launch {
                showPreview()
                // Unless something else opened meanwhile (a sign-in's callback, a debug build's local Rome).
                if (_phase.value == Phase.Starting) loadInstances()
            }
        } else {
            _phase.value = Phase.SignedOut()
        }
        update?.checkAtStart()
    }

    // Sign-in

    /** The page that starts a sign-in at `provider`, for a Custom Tab. */
    fun beginSignIn(provider: LoginProvider): Uri? = try {
        val request = auth.beginSignIn(provider)
        _phase.value = Phase.SigningIn
        Uri.parse(request.url)
    } catch (e: AuthException) {
        _phase.value = Phase.SignedOut(e.error)
        null
    }

    /** The browser came back without the callback: the sign-in was left. */
    fun signInLeft() {
        if (_phase.value == Phase.SigningIn) _phase.value = Phase.SignedOut()
    }

    fun completeSignIn(callback: Uri) {
        if (_phase.value !is Phase.SignedOut && _phase.value != Phase.SigningIn) return
        if (!callback.isHierarchical || callback.authority != null) return
        val query = buildMap {
            for (key in listOf("state", "iss", "code", "error")) {
                callback.getQueryParameter(key)?.let { put(key, it) }
            }
        }
        viewModelScope.launch {
            try {
                val accepted = auth.completeSignIn(callback.scheme, callback.path, query) {
                    _phase.value = Phase.Connecting
                }
                if (!accepted) return@launch
                // A new sign-in may be another account's: nothing of the last one stays. That
                // includes the AI data consent, as on iOS: a sign-in Rome Cloud ended with a 401
                // never went through signOut().
                dropPreview()
                lastOpened.forget()
                forgetAccountFiles()
                aiConsent.forget()
                loadInstances()
            } catch (e: AuthException) {
                _phase.value = Phase.SignedOut(e.error)
            }
        }
    }

    fun retry() {
        if ((_phase.value as? Phase.Failed)?.error == AuthError.SignOutFailed) return signOut()
        if (local != null) openLocal(local!!) else loadInstances()
    }

    private var signingOut = false

    fun signOut() = signOut(null)

    private fun signOut(reason: AuthError?) {
        if (signingOut) return
        signingOut = true
        reopen = null
        closeGame()
        opening?.cancel()
        closeWorkspace()
        romeUpdate.reset()
        // The upgrades and answers kept were that guardian's.
        romeUpdatePrefs.edit { clear() }
        // The consent was this account's: the next one agrees again.
        aiConsent.forget()
        local = null
        dropPreview()
        lastOpened.forget()
        forgetAccountFiles()
        _phase.value = Phase.Connecting
        viewModelScope.launch {
            val result = auth.endAccount()
            signingOut = false
            _phase.value = if (result.cleared) Phase.SignedOut(reason) else Phase.Failed(AuthError.SignOutFailed)
            result.credential?.let { auth.revoke(it) }
        }
    }

    /**
     * What the account left on this phone: its drafts, its chats' newest messages, the pictures
     * it saw and the files it opened. Queued after the writes of the Rome just closed.
     */
    private fun forgetAccountFiles() {
        DraftStore.removeAll(draftRoot, draftPictures)
        TranscriptCache.removeAll(transcriptRoot)
        val app = getApplication<Application>()
        val images = SingletonImageLoader.get(app)
        viewModelScope.launch(Dispatchers.IO) {
            ImageAuth.forget(app, images)
            DiagramRenderer.forgetAll(app)
        }
    }

    // Instances

    /** The Romes on the account Settings switches between: the owner's, as the chooser lists them. */
    suspend fun instances(): List<CloudInstance> = auth.listInstances().filter { !it.isVisitor }

    /** The Rome open now, by its Rome Cloud id; null for a debug build's local Rome. */
    val currentInstanceId: String? get() = if (local != null) null else lastInstanceId

    private fun loadInstances() {
        _phase.value = Phase.Connecting
        opening {
            val instances = try {
                auth.listInstances()
            } catch (e: AuthException) {
                if (e.error == AuthError.Network && retryOpen()) return@opening
                _phase.value = if (e.error.needsSignIn) Phase.SignedOut(e.error) else Phase.Failed(e.error)
                return@opening
            }
            take(instances)
        }
    }

    /**
     * The page waiting for a Rome reads Rome Cloud's list again, with no opening screen: one that
     * runs now opens, and the page follows any other change. A read that fails leaves the page.
     */
    suspend fun checkQuietly() {
        val instances = try {
            auth.listInstances()
        } catch (e: AuthException) {
            if (e.error.needsSignIn && _phase.value is Phase.NoRome) _phase.value = Phase.SignedOut(e.error)
            return
        }
        // Signed out, or opened another way, meanwhile.
        if (_phase.value !is Phase.NoRome) return
        take(instances)
    }

    /** Opens a Rome from Rome Cloud's list, or shows what the account waits on. */
    private fun take(instances: List<CloudInstance>) {
        // The Rome opened last moved to another address: what was kept and typed for it (in the
        // preview too, which closes first, so its writes land) goes along, before the sweep.
        val record = lastOpened.record
        val listed = record?.let { old -> instances.firstOrNull { it.id == old.id } }
        if (record != null && listed != null && hostOf(listed.origin) != hostOf(record.origin)) {
            dropPreview()
            DraftStore.moveInstance(draftRoot, draftsOf(record), draftsOf(listed))
            TranscriptCache.moveInstance(transcriptRoot, draftsOf(record), draftsOf(listed))
        }
        // Gone, stopped, or now only a visitor's: its preview goes before anything is swept, and the
        // record no longer opens a preview at the next launch (a stopped one stays, as not running).
        if (record != null && (listed == null || listed.isVisitor || !listed.isRunning)) {
            dropPreview()
            lastOpened.record = listed?.takeIf { !it.isVisitor }
        }
        // Drafts of a Rome that is gone go with it.
        val hosts = instances.mapNotNull { hostOf(it.origin) }.toSet()
        DraftStore.removeInstances(draftRoot, keeping = hosts)
        TranscriptCache.removeInstances(transcriptRoot, keeping = hosts)
        // Down for the upgrade this phone started: its wait shows, and it opens once it runs.
        LastInstance.upgrading(instances, lastInstanceId)?.let { if (waitForUpgrade(it)) return }
        val running = instances.filter { it.isRunning && !it.isVisitor }
        val last = running.firstOrNull { it.id == lastInstanceId }
        when {
            last != null -> open(last)
            running.size == 1 -> open(running.single())
            running.isNotEmpty() -> _phase.value = Phase.Choosing(instances.filter { !it.isVisitor })
            else -> _phase.value = Phase.NoRome.of(instances, lastInstanceId)
        }
    }

    /**
     * Opens `instance`; a Rome open now closes first (Settings' Switch instance). `keepUpdate`:
     * reaching the Rome an upgrade waits on, which keeps the update page up; any other open starts
     * over, so a page left from the last Rome never covers this one.
     */
    fun open(instance: CloudInstance, keepUpdate: Boolean = false) {
        // Another Rome opens: the preview goes now, not after this open, and is never kept by its retries.
        if (instance.id != previewOf) dropPreview()
        closeWorkspace()
        if (!keepUpdate) romeUpdate.reset()
        local = null
        lastInstanceId = instance.id
        _phase.value = Phase.Connecting
        opening {
            try {
                val session = auth.session(instance)
                // The next launch shows what was kept of it from this record while it opens.
                lastOpened.record = instance
                reopen = { open(instance, keepUpdate = true) }
                start(instance.name, instanceSession(instance, session.token), drafts = draftsOf(instance), instanceId = instance.id)
            } catch (e: AuthException) {
                // Mid-upgrade the Rome is down for a while: wait for it, and open it once it runs.
                if (e.error == AuthError.InstanceNotReady && waitForUpgrade(instance)) return@opening
                if (e.error == AuthError.Network && retryOpen()) return@opening
                _phase.value = if (e.error.needsSignIn) Phase.SignedOut(e.error) else Phase.Failed(e.error)
            }
        }
    }

    /** Waits for `instance`, down for an upgrade this phone started; false when none is pending. */
    private fun waitForUpgrade(instance: CloudInstance): Boolean {
        val waiting = romeUpdate.waitWithoutInstance(instance.id) {
            val running = runCatching { auth.listInstances() }.getOrNull()?.let { LastInstance.backFromUpgrade(it, instance.id) }
            // Single-flight: only from the waiting screen, and the next tick waits for this open,
            // session exchange included, so a slow Rome is never opened twice.
            if (running != null && romeUpdate.waitingInstanceId == instance.id && _phase.value is Phase.NoRome) {
                open(running, keepUpdate = true)
                opening?.join()
            }
        }
        if (waiting) {
            lastInstanceId = instance.id
            _phase.value = Phase.NoRome(Phase.NoRome.Wait.Updating)
        }
        return waiting
    }

    // Debug: a local Rome

    /** `askConsent`: show the AI data consent page; otherwise the test guardian starts agreed. */
    data class LocalLogin(val origin: String, val user: String, val password: String, val askConsent: Boolean = false)

    /** Debug builds only: signs in to a local Rome with its test guardian, past Rome Cloud. */
    fun openLocal(login: LocalLogin, keepUpdate: Boolean = false) {
        if (!BuildConfig.DEBUG) return
        if (!keepUpdate) romeUpdate.reset()
        local = login
        if (!keepUpdate) aiConsent.assume(!login.askConsent)
        _phase.value = Phase.Connecting
        opening {
            val token = localSession(login)
            if (token == null) {
                _phase.value = Phase.Failed(AuthError.SessionRejected)
                return@opening
            }
            reopen = { openLocal(login, keepUpdate = true) }
            val host = hostOf(login.origin) ?: login.origin
            start("Local Rome", InstanceSession(login.origin, token) { localSession(login) }, drafts = DraftStore.localInstance(host), instanceId = "local:$host")
        }
    }

    private suspend fun localSession(login: LocalLogin): String? = withContext(Dispatchers.IO) {
        val body = JsonObject(mapOf("userId" to JsonPrimitive(login.user), "password" to JsonPrimitive(login.password)))
        val request = Request.Builder().url("${login.origin}/api/auth/login")
            .post(body.toString().toRequestBody("application/json".toMediaType())).build()
        runCatching {
            Http.client.newCall(request).execute().use { response ->
                response.headers("Set-Cookie").firstNotNullOfOrNull { cookie ->
                    cookie.substringBefore(';').takeIf { it.startsWith("rome_session=") }?.substringAfter('=')
                }
            }
        }.getOrNull()
    }

    // Workspace

    /**
     * `instance`'s session from `token`; a 401 asks Rome Cloud for a new one, and one Rome Cloud
     * refuses signs out. `held`: a preview's, whose requests wait for [InstanceSession.open].
     */
    private fun instanceSession(instance: CloudInstance, token: String, held: Boolean = false): InstanceSession {
        val account = auth.generation
        return InstanceSession(instance.origin, token, held = held) {
            withContext(Dispatchers.Main.immediate) {
                if (auth.generation != account) return@withContext null
                try {
                    auth.session(instance, forceRefresh = true).token
                } catch (e: AuthException) {
                    if (e.error.needsSignIn) signOut(e.error)
                    null
                }
            }
        }
    }

    private fun draftsOf(instance: CloudInstance) = hostOf(instance.origin) ?: instance.id

    /** A Rome's workspace, with its drafts and kept chats. `drafts`: the name they are kept under. */
    private fun newWorkspace(name: String, session: InstanceSession, drafts: String): Workspace {
        // The language the app's own strings resolved to, which a Traditional Chinese phone, with
        // no strings of its own, sees as English.
        val app = getApplication<Application>()
        val api = InstanceApi(session, language = { app.getString(R.string.instance_language) })
        val draftStore = DraftStore(draftRoot, drafts, viewModelScope, draftPictures)
        val transcripts = TranscriptCache(transcriptRoot, drafts, viewModelScope)
        // Nothing is marked read until the check says whether the update page covers Chat.
        // It follows the app in and out of the front from now on, before any open picks it.
        return Workspace(name, api, viewModelScope, drafts = draftStore, transcripts = transcripts, covered = true, front = front)
    }

    /**
     * At launch, what was kept of the Rome opened last shows while the open runs: its chats and
     * their kept messages, drafts and pictures in the cache, read and written on the phone. Its
     * session is held: whatever it asks of the Rome waits, and goes once the open picks this Rome.
     */
    private suspend fun showPreview() {
        val instance = lastOpened.cached() ?: return
        val session = instanceSession(instance, token = "", held = true)
        val workspace = newWorkspace(instance.name, session, draftsOf(instance))
        var published = false
        try {
            val main = workspace.restore()
            if (main != null) {
                workspace.open(main)
                // Only the disk is waited on, so the first frame has the chat's rows.
                workspace.current.value?.cachedShown()
            }
            // Nothing kept, or the app went past the launch meanwhile (a sign-in callback, a local Rome).
            if (main == null || _phase.value != Phase.Starting) return
            ImageAuth.session = session
            previewOf = instance.id
            _preview.value = workspace
            published = true
        } finally {
            // Not shown (nothing kept, too late, or cancelled while the disk was read): nothing of it stays waiting.
            if (!published) {
                workspace.close()
                session.drop()
            }
        }
    }

    /**
     * The preview goes: the open picked another Rome, or something else to show. Its drafts are
     * written first; then what waited for the Rome fails, and a send among it comes back as an
     * unsent draft the next time its chat opens.
     */
    private fun dropPreview() {
        val held = _preview.value ?: return
        _preview.value = null
        previewOf = null
        held.close()
        held.api.session.drop()
        if (ImageAuth.session === held.api.session) ImageAuth.session = null
    }

    /**
     * Offline (or Rome Cloud busy) while a preview shows: no page changes, and the open is tried
     * again a little later each time, once the app is in front. False with no preview: the error shows.
     */
    private fun retryOpen(): Boolean {
        if (_preview.value == null) return false
        val wait = RETRY_MILLIS[minOf(retries++, RETRY_MILLIS.lastIndex)]
        opening {
            delay(wait)
            front.first { it }
            loadInstances()
        }
        return true
    }

    /**
     * Starts the Rome's workspace, and shows it. The preview of the same Rome is that workspace: its
     * session opens, and what it held goes. `drafts`: the name the Rome's drafts and kept messages
     * are kept under. `instanceId`: the name its update is kept under.
     */
    private suspend fun start(name: String, session: InstanceSession, drafts: String, instanceId: String) {
        val held = _preview.value?.takeIf { previewOf == instanceId && it.api.session.origin == session.origin }
        val workspace = if (held != null) {
            held.api.session.open(session.token)
            // Rome Cloud's name now, in the drawer, Settings and the update page.
            held.renamed(name)
            held
        } else {
            closeWorkspace()
            dropPreview()
            newWorkspace(name, session, drafts).also { it.restore() }
        }
        // Pictures load with the session of the workspace that shows, on either path.
        ImageAuth.session = workspace.api.session
        // The release is checked while Chat loads: a Rome below the app's minimum gets the update
        // page instead of Chat, one only behind gets the drawer's row. A slow check holds the app
        // only briefly: the page covers Chat when the answer comes.
        viewModelScope.launch { romeUpdate.attach(workspace.api, instanceId) }
        starting = workspace
        var shown = false
        try {
            workspace.load()
            romeUpdate.waitForFirstAnswer(UPDATE_CHECK_HOLD_MILLIS)
            // Replaced meanwhile (a sign-out, another Rome, a reopen): this one never shows.
            currentCoroutineContext().ensureActive()
            workspace.cover(romeUpdate.status.value.blocking || !aiConsent.given.value)
            retries = 0
            _phase.value = Phase.Ready(workspace)
            shown = true
            syncLanguage()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            // The Rome did not answer while its preview shows: tried again, the preview kept.
            if (workspace === held && (e !is ApiException || e.status >= 500) && retryOpen()) {
                shown = true
                return
            }
            // Restarting into the upgrade this phone started: it opens again once the upgrade lands.
            _phase.value = if (romeUpdate.status.value.isUnderway) Phase.NoRome(Phase.NoRome.Wait.Updating) else Phase.Failed(null)
        } finally {
            if (starting === workspace) starting = null
            // The preview it was is dropped whole (what it held fails), never left on screen closed.
            if (!shown) if (workspace === _preview.value) dropPreview() else workspace.close()
        }
    }

    fun foreground(on: Boolean) {
        // Every workspace, the preview and one still opening too, follows it.
        front.value = on
        if (!on) return
        update?.foreground()
        syncLanguage()
        if (accountPageOpen) {
            accountPageOpen = false
            // The account deleted there ends the sign-in here too.
            viewModelScope.launch { if (auth.accountExists() == false) signOut() }
        }
        if (cloudPageOpen) {
            cloudPageOpen = false
            // The setup may have been tried again there.
            viewModelScope.launch { checkQuietly() }
        }
    }

    /**
     * A background upgrade landed. The guardian may be mid-chat: the screens stay, and every store
     * reads again from the new process; the release is read again, and the check runs again.
     */
    private fun refreshAfterUpgrade() {
        val workspace = (_phase.value as? Phase.Ready)?.workspace ?: return
        workspace.restarted()
        viewModelScope.launch { romeUpdate.check() }
    }

    // Settings

    /** Delete account opens Rome Cloud's account page; coming back checks the account. */
    fun accountPageOpened() {
        accountPageOpen = auth.hasCredential
    }

    /** A failed setup's page opens Rome Cloud's dashboard; coming back checks the list again. */
    fun cloudPageOpened() {
        cloudPageOpen = auth.hasCredential
    }

    /** Tells the open Rome the app's language when it changed since the last time it was told. */
    private fun syncLanguage() {
        val workspace = (_phase.value as? Phase.Ready)?.workspace ?: return
        val current = LanguageSync.code(getApplication<Application>().resources.configuration.locales[0]?.language)
        viewModelScope.launch {
            language.check(
                host = workspace.api.originUrl.host,
                current = current,
                isGuardian = { workspace.api.account()?.guardian == true },
                write = workspace.api::setGuardianLanguage,
            )
        }
    }

    private fun closeWorkspace() {
        val closing = listOfNotNull(starting, (_phase.value as? Phase.Ready)?.workspace)
        for (workspace in closing) workspace.close()
        starting = null
        // The preview's session stays for its pictures until it goes ([dropPreview]).
        if (closing.any { it.api.session === ImageAuth.session }) ImageAuth.session = null
    }

    override fun onCleared() {
        dropPreview()
        closeWorkspace()
        update?.close()
    }

    private fun hostOf(origin: String): String? = origin.toHttpUrlOrNull()?.host

    private companion object {
        /** How long an open waits before it tries again, offline while a preview shows: longer each time. */
        val RETRY_MILLIS = longArrayOf(2_000, 4_000, 8_000, 16_000, 30_000)
        /** How long opening a Rome waits for the update check before Chat shows. */
        const val UPDATE_CHECK_HOLD_MILLIS = 1_000L
    }
}
