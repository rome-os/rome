package cc.romeos.mobile

import android.app.Application
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import cc.romeos.mobile.auth.AuthError
import cc.romeos.mobile.auth.AuthException
import cc.romeos.mobile.auth.CloudAuth
import cc.romeos.mobile.auth.KeystoreStore
import cc.romeos.mobile.auth.LoginProvider
import cc.romeos.mobile.chat.DraftStore
import cc.romeos.mobile.chat.Workspace
import java.io.File
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.LanguageSync
import cc.romeos.mobile.update.AppUpdater
import cc.romeos.mobile.update.ReleaseFeed
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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
    /** No running Rome on the account: `stopped` when there are Romes, all stopped. */
    data class NoRome(val stopped: Boolean) : Phase
    data object Connecting : Phase
    data class Failed(val error: AuthError?) : Phase
    data class Ready(val workspace: Workspace) : Phase
}

class AppModel(application: Application) : AndroidViewModel(application) {
    private val store = KeystoreStore(application)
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

    /** The last Rome opened; the next start opens it again. */
    private var lastInstanceId: String?
        get() = store.get(KEY_LAST_INSTANCE)
        set(value) = store.set(KEY_LAST_INSTANCE, value)

    /** Each chat's draft, by Rome; never backed up. Restored pictures are copied to `draftPictures` to be drawn. */
    private val draftRoot = File(application.noBackupFilesDir, "Drafts")
    private val draftPictures = File(application.cacheDir, "draft-pictures")

    /** Debug builds: a local Rome's test guardian, kept so a 401 signs in again. */
    private var local: LocalLogin? = null

    /** The app's language, as last told to each Rome; kept with the sign-in, so sign-out forgets it. */
    private val language = LanguageSync(store)

    /** Rome Cloud's account page is open in a Custom Tab, from a signed-in account: coming back checks it still exists. */
    private var accountPageOpen = false

    /**
     * Updates of the app from its GitHub releases. Not in a debug build: it is another app
     * (`cc.romeos.mobile.dev`), which a release would install beside, not over.
     */
    val update: AppUpdater? = if (BuildConfig.DEBUG) null else AppUpdater(application, viewModelScope, ReleaseFeed(InstanceApi.defaultClient()), BuildConfig.VERSION_CODE)

    init {
        if (auth.hasCredential) loadInstances() else _phase.value = Phase.SignedOut()
        update?.checkAtStart()
    }

    // Sign-in

    /** The page that starts a sign-in at `provider`, for a Custom Tab. */
    fun beginSignIn(provider: LoginProvider): Uri {
        _phase.value = Phase.SigningIn
        return Uri.parse(auth.beginSignIn(provider).url)
    }

    /** The browser came back without the callback: the sign-in was left. */
    fun signInLeft() {
        if (_phase.value == Phase.SigningIn) _phase.value = Phase.SignedOut()
    }

    fun completeSignIn(callback: Uri) {
        _phase.value = Phase.Connecting
        viewModelScope.launch {
            try {
                auth.completeSignIn(callback)
                // A new sign-in may be another account's: nothing of the last one stays.
                DraftStore.removeAll(draftRoot, draftPictures)
                loadInstances()
            } catch (e: AuthException) {
                _phase.value = Phase.SignedOut(e.error)
            }
        }
    }

    fun retry() {
        if (local != null) openLocal(local!!) else loadInstances()
    }

    fun signOut() {
        closeWorkspace()
        local = null
        DraftStore.removeAll(draftRoot, draftPictures)
        _phase.value = Phase.SignedOut()
        viewModelScope.launch { auth.signOut() }
    }

    // Instances

    /** The Romes on the account Settings switches between: the owner's, as the chooser lists them. */
    suspend fun instances(): List<CloudInstance> = auth.listInstances().filter { !it.isVisitor }

    /** The Rome open now, by its Rome Cloud id; null for a debug build's local Rome. */
    val currentInstanceId: String? get() = if (local != null) null else lastInstanceId

    private fun loadInstances() {
        _phase.value = Phase.Connecting
        viewModelScope.launch {
            val instances = try {
                auth.listInstances()
            } catch (e: AuthException) {
                _phase.value = if (e.error == AuthError.CloudUnauthorized) Phase.SignedOut(e.error) else Phase.Failed(e.error)
                return@launch
            }
            // Drafts of a Rome that is gone go with it.
            DraftStore.removeInstances(draftRoot, keeping = instances.mapNotNull { hostOf(it.origin) }.toSet())
            val running = instances.filter { it.isRunning && !it.isVisitor }
            val last = running.firstOrNull { it.id == lastInstanceId }
            when {
                last != null -> open(last)
                running.size == 1 -> open(running.single())
                running.isNotEmpty() -> _phase.value = Phase.Choosing(instances.filter { !it.isVisitor })
                else -> _phase.value = Phase.NoRome(stopped = instances.isNotEmpty())
            }
        }
    }

    /** Opens `instance`; a Rome open now closes first (Settings' Switch instance). */
    fun open(instance: CloudInstance) {
        closeWorkspace()
        local = null
        lastInstanceId = instance.id
        _phase.value = Phase.Connecting
        viewModelScope.launch {
            try {
                val session = auth.session(instance)
                val instanceSession = InstanceSession(instance.origin, session.token) {
                    try {
                        auth.session(instance, forceRefresh = true).token
                    } catch (e: AuthException) {
                        if (e.error == AuthError.CloudUnauthorized) withContext(Dispatchers.Main) { signOut() }
                        null
                    }
                }
                start(instance.name, instanceSession, drafts = hostOf(instance.origin) ?: instance.id)
            } catch (e: AuthException) {
                _phase.value = if (e.error == AuthError.CloudUnauthorized) Phase.SignedOut(e.error) else Phase.Failed(e.error)
            }
        }
    }

    // Debug: a local Rome

    data class LocalLogin(val origin: String, val user: String, val password: String)

    /** Debug builds only: signs in to a local Rome with its test guardian, past Rome Cloud. */
    fun openLocal(login: LocalLogin) {
        if (!BuildConfig.DEBUG) return
        local = login
        _phase.value = Phase.Connecting
        viewModelScope.launch {
            val token = localSession(login)
            if (token == null) {
                _phase.value = Phase.Failed(AuthError.SessionRejected)
                return@launch
            }
            start("Local Rome", InstanceSession(login.origin, token) { localSession(login) }, drafts = DraftStore.localInstance(hostOf(login.origin) ?: login.origin))
        }
    }

    private suspend fun localSession(login: LocalLogin): String? = withContext(Dispatchers.IO) {
        val body = JsonObject(mapOf("userId" to JsonPrimitive(login.user), "password" to JsonPrimitive(login.password)))
        val request = Request.Builder().url("${login.origin}/api/auth/login")
            .post(body.toString().toRequestBody("application/json".toMediaType())).build()
        runCatching {
            InstanceApi.defaultClient().newCall(request).execute().use { response ->
                response.headers("Set-Cookie").firstNotNullOfOrNull { cookie ->
                    cookie.substringBefore(';').takeIf { it.startsWith("rome_session=") }?.substringAfter('=')
                }
            }
        }.getOrNull()
    }

    // Workspace

    /** `drafts`: the name the Rome's drafts are kept under. */
    private suspend fun start(name: String, session: InstanceSession, drafts: String) {
        closeWorkspace()
        ImageAuth.session = session
        val api = InstanceApi(session)
        val voice = runCatching { api.voiceInput().available }.getOrDefault(false)
        val draftStore = DraftStore(draftRoot, drafts, viewModelScope, draftPictures)
        val workspace = Workspace(name, api, viewModelScope, voiceInput = voice, drafts = draftStore)
        try {
            workspace.load()
            _phase.value = Phase.Ready(workspace)
            syncLanguage()
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            workspace.close()
            _phase.value = Phase.Failed(null)
        }
    }

    fun foreground(on: Boolean) {
        (_phase.value as? Phase.Ready)?.workspace?.foreground(on)
        if (!on) return
        update?.foreground()
        syncLanguage()
        if (accountPageOpen) {
            accountPageOpen = false
            // The account deleted there ends the sign-in here too.
            viewModelScope.launch { if (auth.accountExists() == false) signOut() }
        }
    }

    // Settings

    /** Settings' Delete account opens Rome Cloud's account page; coming back checks the account. */
    fun accountPageOpened() {
        accountPageOpen = auth.hasCredential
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
        (_phase.value as? Phase.Ready)?.workspace?.close()
        ImageAuth.session = null
    }

    override fun onCleared() {
        closeWorkspace()
        update?.close()
    }

    private fun hostOf(origin: String): String? = origin.toHttpUrlOrNull()?.host

    private companion object {
        const val KEY_LAST_INSTANCE = "app.lastInstance"
    }
}
