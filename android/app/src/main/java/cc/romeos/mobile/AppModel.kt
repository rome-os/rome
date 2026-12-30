package cc.romeos.mobile

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.edit
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import cc.romeos.mobile.apps.RecentApps
import cc.romeos.mobile.auth.AuthError
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudAuth
import cc.romeos.mobile.auth.CloudCredential
import cc.romeos.mobile.auth.KeystoreStore
import cc.romeos.mobile.auth.LoginProvider
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.IncomingShare
import cc.romeos.mobile.chat.TranscriptCache
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.net.Connectivity
import cc.romeos.mobile.net.Http
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.node.CalendarCapability
import cc.romeos.mobile.node.DeviceCapability
import cc.romeos.mobile.node.DeviceConnections
import cc.romeos.mobile.node.DeviceKind
import cc.romeos.mobile.node.NodeAuditLog
import cc.romeos.mobile.node.NodeHost
import cc.romeos.mobile.node.PhoneService
import cc.romeos.mobile.node.PhoneSession
import cc.romeos.mobile.node.lands
import cc.romeos.mobile.personaldata.CalendarSync
import cc.romeos.mobile.personaldata.InstancePersonalData
import cc.romeos.mobile.personaldata.PhoneEvents
import cc.romeos.mobile.romeupdate.InstanceUpdater
import cc.romeos.mobile.romeupdate.UpdateKeep
import cc.romeos.mobile.settings.AiConsent
import cc.romeos.mobile.settings.LanguageSync
import cc.romeos.mobile.ui.AppWebView
import cc.romeos.mobile.ui.AttachmentReader
import cc.romeos.mobile.ui.DiagramRenderer
import cc.romeos.mobile.ui.StackGameLaunch
import cc.romeos.mobile.update.AppUpdater
import cc.romeos.mobile.update.ReleaseFeed
import cc.romeos.mobile.voice.AndroidConversationPhone
import cc.romeos.mobile.voice.WavPlayer
import coil3.SingletonImageLoader
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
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
    data class Connecting(val timed: Boolean = false) : Phase
    data class Failed(val error: AuthError?) : Phase
    data class Ready(val workspace: Workspace) : Phase
}

// Listing instances and opening the chosen Rome share one deadline, even though they run in separate jobs.
internal suspend fun StateFlow<Phase>.watchOpenTimeout(onTimeout: () -> Unit) {
    collectLatest { phase ->
        if (phase is Phase.Connecting && phase.timed) {
            delay(10_000)
            if (value == phase) onTimeout()
        }
    }
}

class AppModel(application: Application) : AndroidViewModel(application) {
    private val store = KeystoreStore(application)
    private val deviceName = Settings.Global.getString(application.contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL
    private val auth = CloudAuth(
        origin = BuildConfig.CLOUD_ORIGIN.toHttpUrl(),
        store = store,
        onExpired = { signOut(AuthError.CloudUnauthorized) },
        device = CloudAuth.DeviceInfo(
            name = deviceName,
            model = Build.MODEL,
            osVersion = Build.VERSION.RELEASE,
            appVersion = BuildConfig.VERSION_NAME,
        ),
    )

    private val _phase = MutableStateFlow<Phase>(Phase.Starting)
    val phase: StateFlow<Phase> = _phase.asStateFlow()

    /** The last Rome opened; the next start opens it again, and shows what was kept of it meanwhile. */
    private val lastOpened = LastInstance(store)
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

    /** Each chat's draft, by Rome; never backed up. Uploads outlive the field that picked them. */
    private val draftRoot = File(application.noBackupFilesDir, "Drafts")
    private val workingAttachments = File(application.noBackupFilesDir, "Attachments")
    /** The newest messages of each Rome's main Chat and topic chats, beside the drafts; never backed up. */
    private val transcriptRoot = File(application.noBackupFilesDir, "Transcripts")

    /** Debug builds: a local Rome's test guardian, kept so a 401 signs in again. */
    private var local: LocalLogin? = null

    /** The app's language, as last told to each Rome; kept with the sign-in, so sign-out forgets it. */
    private val language = LanguageSync(store)

    /**
     * Whether the account agreed to send its data to the AI companies: until it does, the consent
     * page shows instead of Chat, and Chat sends nothing.
     */
    val aiConsent = AiConsent(store)

    /** This phone as a device the Rome's Agent may read live. It answers nothing until the account agreed to [aiConsent]. */
    val node = NodeHost(
        store = store,
        audit = NodeAuditLog(File(application.noBackupFilesDir, "node-audit.jsonl")),
        capabilities = listOf(CalendarCapability(DeviceKind.of(application), application), DeviceCapability(application)),
        kind = DeviceKind.of(application),
        deviceName = deviceName,
        gatewayUrl = auth::gatewayUrl,
        http = Http.client,
    )

    /** Calendar's Sync with Rome. */
    val calendarSync = CalendarSync(
        read = { from, to, zone -> PhoneEvents.read(application.contentResolver, from, to, zone) },
        prefs = application.getSharedPreferences("calendar_sync", Context.MODE_PRIVATE),
        folder = File(application.noBackupFilesDir, "calendar-sync"),
        origin = buildJsonObject {
            put("id", installId(application))
            put("name", deviceName.take(100))
            put("platform", NodeHost.PLATFORM)
            put("appVersion", BuildConfig.VERSION_NAME)
        },
    )

    /** This phone's device connections, reported to the open Rome. */
    val connections = DeviceConnections(
        context = application,
        node = node,
        store = store,
        deviceName = deviceName,
        installId = installId(application),
        onConnected = { if (it.syncSource != null) calendarSync.connected() },
    )

    /** Who this phone's connections run for: the sign-in, and the Rome open with it. */
    private data class PhoneOwner(val credential: CloudCredential, val romeId: String, val api: InstanceApi)

    /** What runs while the guardian is signed in and a Rome is open, in the background too ([PhoneService]); all of it stops together. */
    private val phoneSession = PhoneSession<PhoneOwner>(viewModelScope) { (credential, romeId, api) ->
        coroutineScope {
            launch { node.serve(credential) }
            launch { Connectivity.arrivals(application).collect { node.retry() } }
            launch { connections.serve(credential.deviceSessionId.lowercase()) { api.lands(it) } }
            launch { calendarSync.serve(romeId, InstancePersonalData(api)) }
            launch { calendarSync.follow(calendarChanges()) }
        }
    }

    /** Android lets the calendar be watched only with its permission, which a connected one has. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun calendarChanges(): Flow<Unit> = connections.connected.map { CalendarCapability.ID in it }.distinctUntilChanged()
        .flatMapLatest { if (it) PhoneEvents.changes(getApplication<Application>().contentResolver) else emptyFlow() }

    /** The account is over: its connections stop and are forgotten, then its Rome is told that this phone has none. */
    private fun endPhoneSession(): Job {
        val api = (_phase.value as? Phase.Ready)?.workspace?.api
        val device = deviceId()
        node.forgetAccount()
        connections.forgetAccount()
        return phoneSession.end {
            node.clearLog()
            calendarSync.forgetAccount()
            if (api != null && device != null) api.lands(connections.none(device))
        }
    }

    /** The rome-node device id: the Rome Cloud sign-in's session. */
    private fun deviceId(): String? = auth.deviceCredential?.deviceSessionId?.lowercase()

    /** A card's Connect link: the sheet for a connection this phone has, and whether it was connected; null for any other link. */
    suspend fun connectDevice(link: String): Boolean? {
        val origin = (_phase.value as? Phase.Ready)?.workspace?.api?.originUrl ?: return null
        val id = DeviceConnections.linked(link, origin)?.takeIf { node.capability(it) != null } ?: return null
        return connections.ask(id)
    }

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

    private val _share = MutableStateFlow<IncomingShare?>(null)
    /**
     * What another app shared, until the guardian picks the chat it goes to. It waits for the
     * sign-in, the AI data consent and the Rome's open; a newer share takes its place.
     */
    val share: StateFlow<IncomingShare?> = _share.asStateFlow()
    /** The app goes back to the one that shared: the chat its closed list uncovers is not taken for seen on the way out. */
    private val _leaving = MutableStateFlow(false)
    val leaving: StateFlow<Boolean> = _leaving.asStateFlow()
    private val _sharesTaken = MutableStateFlow(0)
    /** How many shares went to a chat: each starts the chat's screen anew, with nothing left open over it. */
    val sharesTaken: StateFlow<Int> = _sharesTaken.asStateFlow()

    private val _severalRomes = MutableStateFlow(false)
    /** The account has more than one Rome of its own, so the chat list for a share says which one is open. */
    val severalRomes: StateFlow<Boolean> = _severalRomes.asStateFlow()

    fun receiveShare(intent: Intent) {
        _share.value = IncomingShare.of(getApplication(), intent) ?: return
    }

    /** Closes the chat list for a share, then goes back to the app that shared ([leaving]). */
    fun dropShare() {
        _leaving.value = true
        _share.value = null
    }

    /** The app is in front again, or could not leave. */
    fun stays() {
        _leaving.value = false
    }

    /** Puts what was shared into the chat's composer, unsent: a new chat's for a null `chatId`. */
    fun sendShareTo(workspace: Workspace, chatId: String?) {
        val shared = _share.value ?: return
        _share.value = null
        closeGame()
        if (update?.sheet?.value == true) update.dismiss()
        _sharesTaken.value += 1
        val composer = workspace.openForShare(chatId)?.composer ?: return
        val reader = AttachmentReader(getApplication(), workspace.drafts)
        viewModelScope.launch {
            val (photos, files) = withContext(Dispatchers.IO) { shared.photosAndFiles(getApplication()) }
            composer.receive(shared.text, photos, files, reader::read)
        }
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
        viewModelScope.launch(Dispatchers.IO) { File(application.cacheDir, "draft-pictures").deleteRecursively() }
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
        // While the update page, the consent page or a share's chat list covers Chat, nothing in it is marked read.
        viewModelScope.launch {
            combine(romeUpdate.status.map { it.blocking }, aiConsent.given, share, leaving) { blocking, given, shared, left -> blocking || !given || shared != null || left }
                .distinctUntilChanged()
                .collect { covered -> (_phase.value as? Phase.Ready)?.workspace?.cover(covered) }
        }
        // The phone's connections follow the open Rome and the consent, here and nowhere else.
        viewModelScope.launch {
            combine(phase, aiConsent.given, ::Pair).collect { (phase, given) ->
                val api = (phase as? Phase.Ready)?.workspace?.api
                val credential = auth.deviceCredential
                phoneSession.follow(if (given && api != null && credential != null) PhoneOwner(credential, currentInstanceId ?: "local", api) else null)
            }
        }
        viewModelScope.launch { node.status.map { it.lasts }.distinctUntilChanged().collect { keepRunning() } }
        // The preview goes once the open decides on anything but its Rome.
        viewModelScope.launch {
            _phase.collect { phase ->
                val held = _preview.value ?: return@collect
                if (phase == Phase.Starting || phase is Phase.Connecting) return@collect
                if (phase is Phase.Ready && phase.workspace === held) _preview.value = null else dropPreview()
            }
        }
        viewModelScope.launch {
            phase.watchOpenTimeout {
                if (romeUpdate.status.value.blocking) return@watchOpenTimeout
                opening?.cancel()
                closeWorkspace()
                romeUpdate.reset()
                _phase.value = Phase.Failed(if (Connectivity.offline()) AuthError.Offline else AuthError.TimedOut)
            }
        }
        restoreSignIn()
        update?.checkAtStart()
    }

    private fun restoreSignIn() {
        try {
            auth.restoreCredential()
        } catch (e: AuthException) {
            _phase.value = Phase.Failed(e.error)
            return
        }
        if (auth.hasCredential) {
            _phase.value = Phase.Starting
            // The preview first (a disk read), so the open knows it shows one when it fails offline.
            viewModelScope.launch {
                showPreview()
                // Unless something else opened meanwhile (a sign-in's callback, a debug build's local Rome).
                if (_phase.value == Phase.Starting) loadInstances()
            }
        } else {
            _phase.value = Phase.SignedOut()
        }
    }

    // Sign-in

    /** The page that starts a sign-in at `provider`, for a Custom Tab. */
    fun beginSignIn(provider: LoginProvider): Uri? = try {
        val request = auth.beginSignIn(provider)
        _phase.value = Phase.SigningIn
        Uri.parse(request.url)
    } catch (e: AuthException) {
        _phase.value = Phase.Failed(e.error)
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
        opening {
            try {
                val accepted = auth.completeSignIn(callback.scheme, callback.path, query) {
                    _phase.value = Phase.Connecting()
                }
                if (!accepted) return@opening
                // A new sign-in may be another account's. No cached files or consent carry over.
                dropPreview()
                lastOpened.forget()
                forgetAccountFiles()
                aiConsent.forget()
                endPhoneSession()
                loadInstances()
            } catch (e: AuthException) {
                _phase.value = if (e.error == AuthError.StorageUnavailable) Phase.Failed(e.error) else Phase.SignedOut(e.error)
            }
        }
    }

    fun retry() {
        when ((_phase.value as? Phase.Failed)?.error) {
            AuthError.SignOutFailed -> signOut()
            AuthError.ResetFailed -> resetSignIn()
            AuthError.StorageUnavailable -> restoreSignIn()
            else -> if (local != null) openLocal(local!!) else loadInstances()
        }
    }

    private var signingOut = false

    fun signOut() {
        // A share that waits was this guardian's. One that arrives signed out waits for the next sign-in.
        _share.value = null
        signOut(null)
    }

    fun resetSignIn() = signOut(null, resetKey = true)

    private fun signOut(reason: AuthError?, resetKey: Boolean = false) {
        if (signingOut) return
        signingOut = true
        accountPageOpen = false
        cloudPageOpen = false
        reopen = null
        closeGame()
        opening?.cancel()
        val phoneEnded = endPhoneSession()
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
        _phase.value = Phase.Connecting()
        viewModelScope.launch {
            val result = auth.endAccount(resetKey)
            signingOut = false
            _phase.value = when {
                result.cleared -> Phase.SignedOut(reason)
                resetKey -> Phase.Failed(AuthError.ResetFailed)
                else -> Phase.Failed(AuthError.SignOutFailed)
            }
            // The Rome hears that this phone has no connections while the sign-in still counts, if it answers soon.
            withTimeoutOrNull(GOODBYE_MILLIS) { phoneEnded.join() }
            result.credential?.let { auth.revoke(it) }
        }
    }

    /**
     * What the account left on this phone: its drafts, its chats' newest messages, the pictures
     * it saw and the files it opened. Queued after the writes of the Rome just closed.
     */
    private fun forgetAccountFiles() {
        DraftStore.removeAll(draftRoot, workingAttachments)
        TranscriptCache.removeAll(transcriptRoot)
        val app = getApplication<Application>()
        // The apps it opened, and what their pages kept.
        RecentApps.removeAll(app)
        AppWebView.forgetAll()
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

    // A cached chat or an upgrade already has a screen and its own retry path.
    private fun connect(keepUpdate: Boolean = false, block: suspend CoroutineScope.() -> Unit) {
        val timed = _preview.value == null && !keepUpdate
        if (timed && Connectivity.offline()) {
            opening?.cancel()
            _phase.value = Phase.Failed(AuthError.Offline)
            return
        }
        _phase.value = Phase.Connecting(timed = timed)
        opening(block)
    }

    private fun loadInstances() {
        connect {
            try {
                take(auth.listInstances())
            } catch (e: AuthException) {
                failedToOpen(e.error)
            }
        }
    }

    /**
     * The page waiting for a Rome reads Rome Cloud's list again, with no opening screen: one that
     * runs now opens, and the page follows any other change. A read that fails leaves the page.
     */
    suspend fun checkQuietly() {
        val instances = try {
            auth.listInstances()
        } catch (_: AuthException) {
            return
        }
        // Signed out, or opened another way, meanwhile.
        if (_phase.value !is Phase.NoRome) return
        take(instances)
    }

    /** Opens a Rome from Rome Cloud's list, or shows what the account waits on. */
    private fun take(instances: List<CloudInstance>) {
        _severalRomes.value = instances.count { !it.isVisitor } > 1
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
        connect(keepUpdate) {
            try {
                val session = auth.session(instance)
                // The next launch shows what was kept of it from this record while it opens.
                lastOpened.record = instance
                reopen = { open(instance, keepUpdate = true) }
                start(instance.name, auth.instanceSession(instance, session.token), drafts = draftsOf(instance), instanceId = instance.id)
            } catch (e: AuthException) {
                // Mid-upgrade the Rome is down for a while: wait for it, and open it once it runs.
                if (e.error == AuthError.InstanceNotReady && waitForUpgrade(instance)) return@connect
                failedToOpen(e.error)
            }
        }
    }

    private fun failedToOpen(error: AuthError) {
        // Cloud expiry already started sign-out, including its local write and retry.
        if (error == AuthError.CloudUnauthorized) return
        if ((error == AuthError.Network || error == AuthError.ServiceUnavailable) && retryOpen()) return
        _phase.value = Phase.Failed(if (error == AuthError.Network && Connectivity.offline()) AuthError.Offline else error)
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
        closeWorkspace()
        if (!keepUpdate) romeUpdate.reset()
        local = login
        if (!keepUpdate) aiConsent.assume(!login.askConsent)
        connect(keepUpdate) {
            val token = localSession(login)
            if (token == null) {
                _phase.value = Phase.Failed(AuthError.SessionRejected)
                return@connect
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

    private fun draftsOf(instance: CloudInstance) = hostOf(instance.origin) ?: instance.id

    /** A Rome's workspace, with its drafts and kept chats. `drafts`: the name they are kept under. */
    private fun newWorkspace(name: String, session: InstanceSession, drafts: String): Workspace {
        // The language the app's own strings resolved to, which a Traditional Chinese phone, with
        // no strings of its own, sees as English.
        val app = getApplication<Application>()
        val api = InstanceApi(session, language = { app.getString(R.string.instance_language) }, deviceId = ::deviceId)
        val draftStore = DraftStore(draftRoot, drafts, viewModelScope, workingAttachments) {
            Toast.makeText(app, R.string.draft_save_failed, Toast.LENGTH_LONG).show()
        }
        val transcripts = TranscriptCache(transcriptRoot, drafts, viewModelScope)
        // Nothing is marked read until the check says whether the update page covers Chat.
        // It follows the app in and out of the front from now on, before any open picks it.
        return Workspace(name, api, viewModelScope, drafts = draftStore, transcripts = transcripts, covered = true, front = front,
            phone = AndroidConversationPhone(app), samples = WavPlayer(app.cacheDir, viewModelScope))
    }

    /**
     * At launch, what was kept of the Rome opened last shows while the open runs: its chats and
     * their kept messages, drafts and pictures in the cache, read and written on the phone. Its
     * session is held: whatever it asks of the Rome waits, and goes once the open picks this Rome.
     */
    private suspend fun showPreview() {
        val instance = lastOpened.cached() ?: return
        val session = auth.instanceSession(instance, token = "", held = true)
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
            workspace.cover(romeUpdate.status.value.blocking || !aiConsent.given.value || share.value != null || leaving.value)
            retries = 0
            _phase.value = Phase.Ready(workspace)
            shown = true
            syncLanguage()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            currentCoroutineContext().ensureActive()
            val unavailable = e is ApiException && Http.isServiceUnavailable(e.status)
            // Keep the preview and retry when the Rome is busy or unreachable.
            if (workspace === held && (e !is ApiException || unavailable) && retryOpen()) {
                shown = true
                return
            }
            // Restarting into the upgrade this phone started: it opens again once the upgrade lands.
            _phase.value = when {
                romeUpdate.status.value.isUnderway -> Phase.NoRome(Phase.NoRome.Wait.Updating)
                unavailable -> Phase.Failed(AuthError.ServiceUnavailable)
                e !is ApiException && Connectivity.offline() -> Phase.Failed(AuthError.Offline)
                e is IOException && e !is ApiException -> Phase.Failed(AuthError.Network)
                else -> Phase.Failed(null)
            }
        } finally {
            if (starting === workspace) starting = null
            // The preview it was is dropped whole (what it held fails), never left on screen closed.
            if (!shown) if (workspace === _preview.value) dropPreview() else workspace.close()
        }
    }

    /** The app goes on in the background while this phone is connected. Android lets that start only from the front, so each time it is there asks again. */
    private fun keepRunning() {
        if (node.status.value.lasts) PhoneService.start(getApplication()) else PhoneService.stop(getApplication())
    }

    fun foreground(on: Boolean) {
        // Every workspace, the preview and one still opening too, follows it.
        front.value = on
        if (!on) return
        node.retry()
        connections.refresh()
        calendarSync.foreground()
        keepRunning()
        update?.foreground()
        syncLanguage()
        if (accountPageOpen) {
            accountPageOpen = false
            // The account deleted there ends the sign-in here too.
            viewModelScope.launch { auth.checkAccount() }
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
        PhoneService.stop(getApplication())
        dropPreview()
        closeWorkspace()
        update?.close()
    }

    private fun hostOf(origin: String): String? = origin.toHttpUrlOrNull()?.host

    private companion object {
        /** This install's id on the Romes, the same across sign-ins: a new sign-in's device takes the last one's place there. */
        fun installId(context: Context): String {
            val prefs = context.getSharedPreferences("device", Context.MODE_PRIVATE)
            return prefs.getString("installId", null) ?: UUID.randomUUID().toString().also { prefs.edit { putString("installId", it) } }
        }

        /** How long a sign-out waits for the Rome to hear that this phone's connections are gone. */
        const val GOODBYE_MILLIS = 3_000L
        /** How long an open waits before it tries again, offline while a preview shows: longer each time. */
        val RETRY_MILLIS = longArrayOf(2_000, 4_000, 8_000, 16_000, 30_000)
        /** How long opening a Rome waits for the update check before Chat shows. */
        const val UPDATE_CHECK_HOLD_MILLIS = 1_000L
    }
}
