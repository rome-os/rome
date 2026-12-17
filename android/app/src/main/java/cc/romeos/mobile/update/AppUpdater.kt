package cc.romeos.mobile.update

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.core.content.edit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Where an update of the app stands. */
sealed interface UpdateState {
    /** No newer release is known. */
    data object None : UpdateState
    data class Offered(override val offer: Offer) : UpdateState
    /** `total` is -1 while the size is not known. */
    data class Downloading(override val offer: Offer, val done: Long, val total: Long) : UpdateState
    /** Handed to Android, which may ask the guardian to confirm, then replaces the app. */
    data class Installing(override val offer: Offer) : UpdateState
    data class Failed(override val offer: Offer, val failure: UpdateFailure) : UpdateState

    val offer: Offer? get() = null
}

enum class UpdateFailure { Download, Damaged, Install }

/** What Settings' Version heard from a check. */
enum class UpdateCheck { Offered, UpToDate, Failed }

/**
 * Updates the app from its GitHub releases. A start looks for a newer release and offers it once
 * per version; Settings' Version looks again on a tap. The APK goes straight into a
 * [PackageInstaller] session as it downloads, and the session is committed only when the file
 * matches its `SHA256SUMS`. Android installs it over this app only with the same signature.
 * A phone that does not let Rome install apps yet opens that setting first, and the update goes
 * on when the guardian comes back with it on.
 */
class AppUpdater(
    context: Context,
    private val scope: CoroutineScope,
    private val feed: ReleaseFeed,
    private val current: Int,
) {
    private val context = context.applicationContext
    private val installer = this.context.packageManager.packageInstaller
    private val prefs = this.context.getSharedPreferences("update", Context.MODE_PRIVATE)

    private val _state = MutableStateFlow<UpdateState>(UpdateState.None)
    val state: StateFlow<UpdateState> = _state.asStateFlow()

    private val _sheet = MutableStateFlow(false)
    /** The update sheet is up. */
    val sheet: StateFlow<Boolean> = _sheet.asStateFlow()

    private val _systemPage = MutableStateFlow<Intent?>(null)
    /** Android's page the update needs (the install setting, or the install's confirm), for the activity to open while it is in front. */
    val systemPage: StateFlow<Intent?> = _systemPage.asStateFlow()

    private var job: Job? = null

    /** The offer whose Update opened the install setting; coming back from it ends the ask, and goes on only with the setting on. */
    private var askedFor: Offer? = null

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = installed(intent)
    }

    init {
        ContextCompat.registerReceiver(this.context, receiver, IntentFilter(ACTION_STATUS), ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    fun page(offer: Offer): String = feed.page(offer)

    /** At start: a newer release opens the sheet, unless Later was chosen for that version. */
    fun checkAtStart() {
        scope.launch {
            // A session a killed app left behind holds a part of an APK.
            withContext(Dispatchers.IO) { installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } } }
            val offer = runCatching { feed.newest(current) }.getOrNull() ?: return@launch
            if (_state.value !is UpdateState.None) return@launch
            _state.value = UpdateState.Offered(offer)
            if (prefs.getString(KEY_LATER, null) != offer.version) _sheet.value = true
        }
    }

    /** Settings' Version: looks for a newer release now, and opens the sheet on one. An update on its way just shows. */
    suspend fun check(): UpdateCheck {
        if (busy()) {
            _sheet.value = true
            return UpdateCheck.Offered
        }
        val offer = try {
            feed.newest(current)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return UpdateCheck.Failed
        }
        if (busy()) {
            _sheet.value = true
            return UpdateCheck.Offered
        }
        if (offer == null) {
            _state.value = UpdateState.None
            return UpdateCheck.UpToDate
        }
        _state.value = UpdateState.Offered(offer)
        _sheet.value = true
        return UpdateCheck.Offered
    }

    private fun busy() = _state.value.let { it is UpdateState.Downloading || it is UpdateState.Installing }

    /** Later, or the sheet swiped away: not offered at start again until a newer version. A download goes on. */
    fun dismiss() {
        askedFor = null
        _state.value.offer?.let { prefs.edit { putString(KEY_LATER, it.version) } }
        _sheet.value = false
    }

    /** Update, or Try again: downloads the offer into an install session, then installs it. */
    fun update() {
        val offer = _state.value.offer ?: return
        if (busy()) return
        // Asked first: Android's own prompt comes only after the download, and does not go on to the install.
        if (!context.packageManager.canRequestPackageInstalls()) {
            askedFor = offer
            _systemPage.value = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
            return
        }
        job?.cancel()
        _state.value = UpdateState.Downloading(offer, 0, -1)
        job = scope.launch { install(offer) }
    }

    fun cancel() {
        val offer = _state.value.offer ?: return
        job?.cancel()
        _state.value = UpdateState.Offered(offer)
    }

    /** The activity opened [systemPage]. */
    fun systemPageOpened() {
        _systemPage.value = null
    }

    /**
     * The app is in front again. Back from the install setting, the ask ends either way; with the
     * setting on, the update goes on, for the version whose Update asked and only while it is still
     * the one offered.
     */
    fun foreground() {
        val asked = askedFor ?: return
        askedFor = null
        if (!context.packageManager.canRequestPackageInstalls()) return
        val now = _state.value
        if ((now is UpdateState.Offered || now is UpdateState.Failed) && now.offer == asked) update()
    }

    fun close() {
        job?.cancel()
        runCatching { context.unregisterReceiver(receiver) }
    }

    private suspend fun install(offer: Offer) {
        var session: PackageInstaller.Session? = null
        try {
            val committed = withContext(Dispatchers.IO) {
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(context.packageName)
                    // Android 12 and later install it without asking when Rome installed the app it replaces
                    // (UPDATE_PACKAGES_WITHOUT_USER_ACTION); the first update after a browser install asks.
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                val id = installer.createSession(params)
                val open = installer.openSession(id).also { session = it }
                val matches = open.openWrite("base.apk", 0, -1).use { out ->
                    val whole = feed.download(offer, out) { done, total ->
                        // A cancelled download says nothing more: Cancel put the offer back, and a retry may own the state.
                        ensureActive()
                        _state.value = UpdateState.Downloading(offer, done, total)
                    }
                    if (whole) open.fsync(out)
                    whole
                }
                if (!matches) return@withContext false
                ensureActive()
                _state.value = UpdateState.Installing(offer)
                open.commit(statusSender(id))
                open.close()
                true
            }
            if (!committed) {
                session?.abandon()
                currentCoroutineContext().ensureActive()
                _state.value = UpdateState.Failed(offer, UpdateFailure.Damaged)
            }
        } catch (e: CancellationException) {
            runCatching { session?.abandon() }
            throw e
        } catch (e: Exception) {
            runCatching { session?.abandon() }
            // OkHttp's read does not stop on cancel: a cancelled download fails later, maybe while its retry runs.
            currentCoroutineContext().ensureActive()
            _state.value = UpdateState.Failed(offer, UpdateFailure.Download)
        }
    }

    private fun statusSender(session: Int) = PendingIntent.getBroadcast(
        context,
        session,
        Intent(ACTION_STATUS).setPackage(context.packageName),
        // The installer adds the status to the intent.
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
    ).intentSender

    private fun installed(intent: Intent) {
        val offer = _state.value.offer ?: return
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION ->
                _systemPage.value = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
            // Android ends the app as it replaces it; this is heard only if it did not.
            PackageInstaller.STATUS_SUCCESS -> {
                _state.value = UpdateState.None
                _sheet.value = false
            }
            // Cancel on Android's confirm page.
            PackageInstaller.STATUS_FAILURE_ABORTED -> _state.value = UpdateState.Offered(offer)
            else -> _state.value = UpdateState.Failed(offer, UpdateFailure.Install)
        }
    }

    private companion object {
        const val ACTION_STATUS = "cc.romeos.mobile.update.STATUS"
        const val KEY_LATER = "later"
    }
}
