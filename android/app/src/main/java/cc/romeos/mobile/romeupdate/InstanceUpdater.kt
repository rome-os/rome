package cc.romeos.mobile.romeupdate

import cc.romeos.mobile.net.RomeJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable

/** What the updater asks of the open instance. */
interface UpgradeBackend {
    /** `GET /build-info`'s release; null for a build that names none. Throws when the instance cannot answer. */
    suspend fun release(): String?
    suspend fun upgradeCheck(): UpgradeCheck
    suspend fun startUpgrade(target: String): UpgradeStarted
}

/** Where the updater keeps what outlives the app: the upgrade waited on, and the release the page handed over. */
interface UpdateKeep {
    fun get(key: String): String?
    fun set(key: String, value: String?)
}

/** An upgrade this phone started, remembered per instance so a relaunch goes back to waiting instead of asking again. */
@Serializable
data class PendingUpgrade(
    val target: String,
    /** When it started, in milliseconds since the epoch. */
    val since: Long,
    /** The release the instance ran when the upgrade started. */
    val from: String? = null,
    /** Started from the drawer: it runs behind the app, with no update page. */
    val background: Boolean = false,
)

sealed interface RomeUpdateState {
    /** Not checked yet; the app works as usual. */
    data object Idle : RomeUpdateState
    data object UpToDate : RomeUpdateState
    /** The check could not decide; the app works as usual. */
    data class Unknown(val reason: String) : RomeUpdateState
    /**
     * Rome Cloud offers no update, as for a Rome it does not run, and the instance's own
     * `/build-info` says it is below the blocking minimum: only its owner can update it.
     */
    data class Unsupported(val current: String) : RomeUpdateState
    /** `latestChanged`: Rome Cloud refused the last target for a newer one. */
    data class Required(val current: String?, val latest: String, val latestChanged: Boolean = false) : RomeUpdateState
    data class Starting(val current: String?, val latest: String) : RomeUpdateState
    data class Updating(val target: String, val since: Long) : RomeUpdateState
    data class Failed(val failure: RomeUpdateFailure) : RomeUpdateState
}

sealed interface RomeUpdateFailure {
    /** The release the failed upgrade was for. */
    val target: String

    /** Rome Cloud refused or could not be reached when starting. */
    data class Start(val current: String?, val latest: String, val reason: UpdateGate.StartFailure) : RomeUpdateFailure {
        override val target get() = latest
    }
    /** The target never answered within the timeout. */
    data class TimedOut(override val target: String) : RomeUpdateFailure
    /** Rome Cloud ended the upgrade and the instance is back on `from`: it failed, or was rolled back. */
    data class RolledBack(override val target: String, val from: String) : RomeUpdateFailure
}

/** Which update page asks for a release the app needs. */
enum class PageVariant {
    /** Below the blocking minimum: the app waits for the update. */
    Blocking,
    /** Below the background minimum only: one button hands the upgrade to the drawer. */
    Background,
}

/** What the drawer's update row shows. */
sealed interface RowState {
    /** A release the instance can do without: confirm, then update. */
    data class Offered(val version: String) : RowState
    data object Starting : RowState
    data class Updating(val target: String) : RowState
    data class Failed(val failure: RomeUpdateFailure) : RowState
}

/** The release an upgrade from this phone just reached, said once. */
data class JustUpdated(val instanceId: String, val version: String, val background: Boolean)

/** Everything the screens read of the updater, as one value, and the rules that read it. */
data class UpdateStatus(
    val state: RomeUpdateState = RomeUpdateState.Idle,
    /** While updating: what the last look at the instance found. */
    val progress: UpdateGate.Progress = UpdateGate.Progress.Downloading,
    /** The update page is open for an upgrade started from it. */
    val presented: Boolean = false,
    val justUpdated: JustUpdated? = null,
    /** The upgrade under way, or failed, was started from the drawer. */
    val runsInBackground: Boolean = false,
    /** The instance's release when the check last found it behind. */
    val behindOn: String? = null,
    /** The release the background page handed to the drawer on this instance: the page does not ask for it again. */
    val handedOver: String? = null,
    val minimums: UpdateGate.Minimums = UpdateGate.Minimums(),
    /** The release the open instance runs, as its last check answered. */
    val runningVersion: String? = null,
    /** Rome Cloud's check is out: a held page waits for it before it says what to do. */
    val askingRomeCloud: Boolean = false,
    /** The drawer's Retry is asking; the row stays on the failure meanwhile. */
    val retrying: Boolean = false,
) {
    private val tier: UpdateGate.Tier get() = UpdateGate.tier(behindOn, minimums)

    /** The update page covers the app. */
    val blocking: Boolean
        get() = when (state) {
            is RomeUpdateState.Starting, is RomeUpdateState.Updating -> presented || tier == UpdateGate.Tier.Blocking
            is RomeUpdateState.Required -> presented || pageVariant != null
            is RomeUpdateState.Failed -> presented || belowMinimum
            is RomeUpdateState.Unsupported -> true
            else -> false
        }

    /** Behind and missing an API Chat calls: no way past the page. */
    val belowMinimum: Boolean
        get() = when (state) {
            is RomeUpdateState.Required, is RomeUpdateState.Failed -> tier == UpdateGate.Tier.Blocking
            is RomeUpdateState.Unsupported -> true
            else -> false
        }

    /** The page that asks for a release the app needs, or null when nothing is asked. */
    val pageVariant: PageVariant?
        get() {
            val required = state as? RomeUpdateState.Required ?: return null
            return when (tier) {
                UpdateGate.Tier.Blocking -> PageVariant.Blocking
                UpdateGate.Tier.Background -> if (handedOver == required.latest) null else PageVariant.Background
                UpdateGate.Tier.Supported -> null
            }
        }

    /** A newer release that can update in the background. Behind the background minimum the page asks for it first. */
    val offered: String?
        get() = (state as? RomeUpdateState.Required)?.latest?.takeIf { !belowMinimum }

    /** The drawer's row: the offer, then a background upgrade's progress and failure. */
    val rowState: RowState?
        get() {
            offered?.let { return RowState.Offered(it) }
            if (!runsInBackground || blocking) return null
            return when (state) {
                is RomeUpdateState.Starting -> RowState.Starting
                is RomeUpdateState.Updating -> RowState.Updating(state.target)
                is RomeUpdateState.Failed -> RowState.Failed(state.failure)
                else -> null
            }
        }

    /** The page can be closed: it was only offered, and nothing is running. */
    val canClose: Boolean
        get() = when (state) {
            is RomeUpdateState.Required -> !belowMinimum && pageVariant == null
            is RomeUpdateState.Failed -> !belowMinimum
            else -> false
        }

    val isUnderway: Boolean get() = state is RomeUpdateState.Starting || state is RomeUpdateState.Updating

    /** The release a background upgrade reached, said once above the composer. */
    val updatedInBackgroundTo: String? get() = justUpdated?.takeIf { it.background }?.version
}

/**
 * Whether the open instance is on its latest release, and the upgrade that brings it there, as the
 * iOS app's `InstanceUpdater`. While [UpdateStatus.blocking], the update page covers the app: always
 * below the blocking minimum, and while an upgrade started from the page runs. Below the background
 * minimum the page asks once, then hands the upgrade to the drawer. An upgrade started from the
 * drawer runs in the background, its progress in the drawer's row.
 *
 * Runs on `scope`'s one thread, as the app's model does.
 */
class InstanceUpdater(
    private val scope: CoroutineScope,
    private val keep: UpdateKeep,
    minimums: UpdateGate.Minimums = UpdateGate.Minimums(),
    private val pollMillis: Long = UpdateGate.POLL_MILLIS,
    /** The pause on "Almost done…" before the app opens. */
    private val almostDoneMillis: Long = 800,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val _status = MutableStateFlow(UpdateStatus(minimums = minimums))
    val status: StateFlow<UpdateStatus> = _status.asStateFlow()
    private val current get() = _status.value
    private fun set(change: UpdateStatus.() -> UpdateStatus) = _status.update(change)

    /** Called once the instance answers on the target release; true for an upgrade that ran in the background. */
    var onFinished: ((background: Boolean) -> Unit)? = null
    /** Rome Cloud's status for an instance id, or null when it cannot say: it tells a failed upgrade from one still running. */
    var cloudStatus: (suspend (String) -> String?)? = null

    private var backend: UpgradeBackend? = null
    private var instanceId: String? = null
    /** Tries to reach an instance Rome Cloud reports as not running yet, while it restarts with none open. */
    private var reconnect: (suspend () -> Unit)? = null
    private var generation = 0
    private var poll: Job? = null
    private var reconnecting = false
    private var probesSinceCheck = 0
    private var probesSinceStatus = 0
    /** Rome Cloud's looks in a row that found the upgrade over without the target. Two end the wait. */
    private var endedLooks = 0
    /** The release below the blocking minimum last read from this Rome, kept while reads fail. */
    private var heldRelease: String? = null

    /** The instance an upgrade is waited on while no Rome is open; null once the wait ends. */
    val waitingInstanceId: String?
        get() = if (reconnect != null && current.state is RomeUpdateState.Updating) instanceId else null

    /**
     * Runs a command (update, retry, Try again) in the updater's own scope, not the screen's: a page
     * that closes, or a drawer that goes, while Rome Cloud answers never cuts the request off half
     * way, leaving the upgrade started but not waited on.
     */
    fun perform(command: suspend InstanceUpdater.() -> Unit): Job = scope.launch { command() }

    // Offering

    /** Back to the app; a failed start goes back to being offered. */
    fun closePage() {
        if (!current.canClose) return
        set {
            val failure = (state as? RomeUpdateState.Failed)?.failure
            copy(
                presented = false,
                state = when (failure) {
                    null -> state
                    is RomeUpdateFailure.Start -> RomeUpdateState.Required(failure.current, failure.latest)
                    else -> RomeUpdateState.Required(behindOn, failure.target)
                },
            )
        }
    }

    /** The "updated" line was shown. */
    fun clearUpdated() = set { copy(justUpdated = null) }

    // Attaching

    /** A Rome opened: start over for it. */
    suspend fun attach(backend: UpgradeBackend, instanceId: String) {
        reset()
        this.backend = backend
        this.instanceId = instanceId
        set { copy(handedOver = keep.get(HANDED_OVER + instanceId), justUpdated = justUpdated?.takeIf { it.instanceId == instanceId }) }
        check()
    }

    /**
     * Rome Cloud reports the instance as not running and this phone started an upgrade on it: keep
     * waiting, trying to reach it on each tick. False when nothing is pending.
     */
    fun waitWithoutInstance(instanceId: String, reconnect: suspend () -> Unit): Boolean {
        val pending = load(instanceId)?.takeIf { !expired(it) } ?: return false
        reset()
        this.instanceId = instanceId
        this.reconnect = reconnect
        startPolling(pending)
        return true
    }

    /** This phone started a background upgrade on `instanceId` that is still waited on. */
    fun backgroundUpgradePending(instanceId: String): Boolean = load(instanceId)?.let { it.background && !expired(it) } == true

    /** Returns once the first check answers, or after `limitMillis`. */
    suspend fun waitForFirstAnswer(limitMillis: Long) {
        withTimeoutOrNull(limitMillis) { status.first { it.state != RomeUpdateState.Idle } }
    }

    fun reset() {
        generation += 1
        poll?.cancel()
        poll = null
        backend = null
        instanceId = null
        reconnect = null
        heldRelease = null
        set {
            copy(
                state = RomeUpdateState.Idle, presented = false, runsInBackground = false, behindOn = null,
                handedOver = null, runningVersion = null, askingRomeCloud = false, retrying = false,
            )
        }
    }

    // Checking

    /**
     * Asks whether the instance is behind. Its own `/build-info` answers first, so an instance below
     * the blocking minimum is held at once; Rome Cloud's check then decides whether an update is
     * offered. While an upgrade is underway it probes for the target instead.
     */
    suspend fun check() {
        val backend = backend ?: return
        val instanceId = instanceId ?: return
        if (current.state is RomeUpdateState.Starting) return
        load(instanceId)?.let { if (expired(it)) clear(instanceId) }
        val pending = load(instanceId)
        if (pending != null) {
            // Waiting for a remembered target: show the wait at once, and let a check that answers
            // end it if the target is reached or stale.
            if (poll == null) startPolling(pending) else if (probe(pending)) return
            checkWhileWaiting(pending)
            return
        }
        if (current.state is RomeUpdateState.Updating) return
        val mine = ++generation
        val release = readRelease(backend)
        if (mine != generation) return
        // Held at once; Rome Cloud's answer may then offer the update. A page that already offers it
        // keeps its Update button meanwhile.
        if (current.state !is RomeUpdateState.Required && release != null && isBelowBlocking(release)) hold(release)
        set { copy(askingRomeCloud = true) }
        val result = ask(backend)
        noteRunning(result)
        if (mine != generation) return
        set { copy(askingRomeCloud = false) }
        apply(UpdateGate.verdict(result), latestChanged = false, release = Known(release))
    }

    private suspend fun ask(backend: UpgradeBackend): Result<UpgradeCheck> = try {
        Result.success(backend.upgradeCheck())
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Result.failure(e)
    }

    /**
     * The instance's own release, as `/build-info` answers it. A read that fails keeps the
     * blocking release last read on this Rome, so a Try again without a connection never lets
     * Chat through; only a read that answers replaces it. A Rome whose release was never read
     * is not held.
     */
    private suspend fun readRelease(backend: UpgradeBackend): String? {
        val read = try {
            Result.success(backend.release())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
        val release = read.getOrElse { return heldRelease }
        heldRelease = release?.takeIf(::isBelowBlocking)
        return release
    }

    private fun isBelowBlocking(release: String) = UpdateGate.tier(release, current.minimums) == UpdateGate.Tier.Blocking

    /** Holds the app on an instance whose own release is below the blocking minimum, with no update offered. */
    private fun hold(release: String) {
        heldRelease = release
        set { copy(runningVersion = release, runsInBackground = false, state = RomeUpdateState.Unsupported(release)) }
    }

    private fun noteRunning(result: Result<UpgradeCheck>) {
        val version = result.getOrNull()?.current?.version?.takeIf { it.isNotEmpty() } ?: return
        set { copy(runningVersion = version) }
    }

    private suspend fun checkWhileWaiting(pending: PendingUpgrade) {
        val backend = backend ?: return
        val instanceId = instanceId ?: return
        probesSinceCheck = 0
        val mine = generation
        val result = ask(backend)
        noteRunning(result)
        if (mine != generation || current.state !is RomeUpdateState.Updating) return
        when (val decision = UpdateGate.pending(pending.target, UpdateGate.verdict(result))) {
            UpdateGate.PendingDecision.KeepWaiting -> Unit
            // Up to date, but only an answer on the target says it got there.
            UpdateGate.PendingDecision.Finished -> finish(reached = result.getOrNull()?.current?.version)
            is UpdateGate.PendingDecision.Stale -> {
                clear(instanceId)
                stopPolling()
                apply(decision.verdict, latestChanged = false)
            }
        }
    }

    private fun stopPolling() {
        generation += 1
        poll?.cancel()
        poll = null
    }

    /** A release just read, told apart from none read yet. */
    private class Known(val release: String?)

    /**
     * Puts the verdict up. One that offers no update goes by the instance's own `/build-info`:
     * Rome Cloud may not run this Rome, and below the blocking minimum the app waits all the same.
     */
    private suspend fun apply(verdict: UpdateGate.Verdict, latestChanged: Boolean, release: Known? = null) {
        val backend = backend
        if (verdict !is UpdateGate.Verdict.Required && backend != null) {
            var version = release?.release
            if (release == null) {
                val mine = generation
                version = readRelease(backend)
                if (mine != generation) return
            }
            if (version != null && isBelowBlocking(version)) {
                hold(version)
                return
            }
        }
        set {
            when (verdict) {
                UpdateGate.Verdict.UpToDate -> copy(runsInBackground = false, state = RomeUpdateState.UpToDate)
                is UpdateGate.Verdict.Unknown -> copy(runsInBackground = false, state = RomeUpdateState.Unknown(verdict.reason))
                is UpdateGate.Verdict.Required -> copy(
                    runsInBackground = false,
                    behindOn = verdict.current,
                    state = RomeUpdateState.Required(verdict.current, verdict.latest, latestChanged),
                )
            }
        }
    }

    // Updating

    /** From the update page: the page stays up until the upgrade ends. */
    suspend fun updateNow() = start(background = false)

    /**
     * From the drawer, once confirmed: the app stays usable, and the drawer's row shows how it goes.
     * A release the app needs never runs in the background.
     */
    suspend fun updateInBackground() {
        if (current.offered == null) return
        start(background = true)
    }

    /** From the background page: the page closes, and the upgrade runs as one started from the drawer. */
    suspend fun updateFromBackgroundPage() {
        val required = current.state as? RomeUpdateState.Required ?: return
        val instanceId = instanceId ?: return
        if (current.pageVariant != PageVariant.Background) return
        keep.set(HANDED_OVER + instanceId, required.latest)
        set { copy(handedOver = required.latest) }
        updateInBackground()
    }

    private suspend fun start(background: Boolean) {
        val backend = backend ?: return
        val instanceId = instanceId ?: return
        val required = current.state as? RomeUpdateState.Required ?: return
        set {
            copy(
                presented = if (!background) true else presented,
                runsInBackground = background,
                state = RomeUpdateState.Starting(required.current, required.latest),
            )
        }
        val mine = generation
        try {
            val started = backend.startUpgrade(required.latest)
            if (mine != generation) return
            val pending = PendingUpgrade(started.target ?: required.latest, now(), required.current, background)
            save(pending, instanceId)
            startPolling(pending)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (mine != generation) return
            if (UpdateGate.isTargetNotLatest(e)) {
                // A newer release came out: show it and let the guardian confirm again.
                val result = ask(backend)
                noteRunning(result)
                if (mine != generation) return
                apply(UpdateGate.verdict(result), latestChanged = true)
                return
            }
            set { copy(state = RomeUpdateState.Failed(RomeUpdateFailure.Start(required.current, required.latest, UpdateGate.startFailure(e)))) }
        }
    }

    /** From a failure: asks again. A timed-out upgrade that still cannot be checked goes back to waiting. */
    suspend fun retry() {
        val failure = (current.state as? RomeUpdateState.Failed)?.failure ?: return
        poll?.cancel()
        poll = null
        val background = current.runsInBackground
        val mine = generation
        val instanceId = instanceId
        val backend = backend
        if (backend == null || instanceId == null) {
            if (failure is RomeUpdateFailure.TimedOut && instanceId != null) {
                val pending = PendingUpgrade(failure.target, now(), current.behindOn, background)
                save(pending, instanceId)
                startPolling(pending)
            }
            return
        }
        clear(instanceId)
        val result = ask(backend)
        // Another Rome opened, or the updater started over, meanwhile.
        if (mine != generation) return
        noteRunning(result)
        val verdict = UpdateGate.verdict(result)
        if (verdict is UpdateGate.Verdict.Unknown && failure is RomeUpdateFailure.TimedOut) {
            val pending = PendingUpgrade(failure.target, now(), current.behindOn, background)
            save(pending, instanceId)
            startPolling(pending)
            return
        }
        if (verdict == UpdateGate.Verdict.UpToDate && failure is RomeUpdateFailure.TimedOut) {
            finish(reached = result.getOrNull()?.current?.version)
            return
        }
        // The drawer keeps the failure and its Retry while nothing can be checked.
        if (verdict is UpdateGate.Verdict.Unknown && background) {
            set { copy(state = RomeUpdateState.Failed(failure)) }
            return
        }
        apply(verdict, latestChanged = false)
    }

    /**
     * The drawer's Retry: asks again, and the release the guardian confirmed starts again in the
     * background. A newer one goes back to the offer, to be confirmed. A second tap meanwhile does nothing.
     */
    suspend fun retryInBackground() {
        val failure = (current.state as? RomeUpdateState.Failed)?.failure ?: return
        if (!current.runsInBackground || current.retrying) return
        set { copy(retrying = true) }
        try {
            val mine = generation
            val instance = instanceId
            retry()
            // Only on the instance it failed on, never on one opened meanwhile.
            if (mine != generation || instanceId != instance) return
            if (current.offered == failure.target) updateInBackground()
        } finally {
            set { copy(retrying = false) }
        }
    }

    private fun startPolling(pending: PendingUpgrade) {
        poll?.cancel()
        probesSinceCheck = 0
        probesSinceStatus = 0
        endedLooks = 0
        // An update from the page keeps it up until it ends, so a failure, after a relaunch too, is
        // always seen. One from the drawer shows in the drawer.
        set {
            copy(
                progress = UpdateGate.Progress.Downloading,
                runsInBackground = pending.background,
                presented = if (!pending.background) true else presented,
                behindOn = pending.from ?: behindOn,
                state = RomeUpdateState.Updating(pending.target, pending.since),
            )
        }
        val mine = generation
        poll = scope.launch {
            while (isActive && mine == generation) {
                if (probe(pending)) return@launch
                delay(pollMillis)
            }
        }
    }

    /** One look at the instance. True when the wait is over. */
    private suspend fun probe(pending: PendingUpgrade): Boolean {
        val mine = generation
        val backend = backend
        if (backend == null) {
            // Its own coroutine: a reconnect that opens the instance attaches it, which cancels this
            // poll, and must not cancel the opening with it.
            val reconnect = reconnect
            if (reconnect != null && !reconnecting) {
                reconnecting = true
                scope.launch {
                    try {
                        reconnect()
                    } finally {
                        reconnecting = false
                    }
                }
            }
            set { copy(progress = UpdateGate.Progress.Restarting) }
            if (UpdateGate.pollOutcome(null, pending.target, pending.from, pending.since, now()) == UpdateGate.PollOutcome.TimedOut) {
                set { copy(state = RomeUpdateState.Failed(RomeUpdateFailure.TimedOut(pending.target))) }
                return true
            }
            return false
        }
        val version = try {
            backend.release()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
        if (mine != generation) return true
        set { copy(progress = UpdateGate.progress(version, pending.target)) }
        when (UpdateGate.pollOutcome(version, pending.target, pending.from, pending.since, now())) {
            UpdateGate.PollOutcome.Done -> {
                // Long enough to read "Almost done…" before the app opens.
                delay(almostDoneMillis)
                if (mine != generation) return true
                finish(reached = version)
                return true
            }
            UpdateGate.PollOutcome.TimedOut -> {
                set { copy(state = RomeUpdateState.Failed(RomeUpdateFailure.TimedOut(pending.target))) }
                return true
            }
            UpdateGate.PollOutcome.MovedOn -> {
                // Not the target and not where it started: ask what is latest now.
                instanceId?.let(::clear)
                stopPolling()
                set { copy(state = RomeUpdateState.Idle) }
                // Its own coroutine: this poll was just cancelled, and so would the check be.
                scope.launch { check() }
                return true
            }
            UpdateGate.PollOutcome.Wait -> {
                if (upgradeEnded(pending, version)) {
                    if (mine != generation) return true
                    instanceId?.let(::clear)
                    set { copy(state = RomeUpdateState.Failed(RomeUpdateFailure.RolledBack(pending.target, pending.from.orEmpty()))) }
                    return true
                }
                if (mine != generation) return true
                // The instance answers but not on the target yet. Every so often ask Rome Cloud too,
                // which notices a target that will never come.
                probesSinceCheck += 1
                if (version != null && probesSinceCheck >= 6) {
                    checkWhileWaiting(pending)
                    return !(mine == generation && current.state is RomeUpdateState.Updating)
                }
                return false
            }
        }
    }

    /**
     * While the instance answers on the release it started from, Rome Cloud's status is read every
     * other probe: an upgrade it no longer holds as running ended without the target.
     */
    private suspend fun upgradeEnded(pending: PendingUpgrade, version: String?): Boolean {
        val cloudStatus = cloudStatus
        val instanceId = instanceId
        val from = pending.from
        if (cloudStatus == null || instanceId == null || from == null || version != from) {
            endedLooks = 0
            return false
        }
        probesSinceStatus += 1
        if (probesSinceStatus < 2) return false
        probesSinceStatus = 0
        val status = cloudStatus(instanceId)
        endedLooks = if (UpdateGate.endedWithoutTarget(status, version, from)) endedLooks + 1 else 0
        return endedLooks >= 2
    }

    /**
     * `reached`: the release the instance answered on. Only the target itself is said as reached; a
     * check that found it current on another release only ends the wait.
     */
    private fun finish(reached: String?) {
        val background = current.runsInBackground
        val instanceId = instanceId
        var updated = current.justUpdated
        if (instanceId != null) {
            clear(instanceId)
            val target = when (val state = current.state) {
                is RomeUpdateState.Updating -> state.target
                is RomeUpdateState.Failed -> (state.failure as? RomeUpdateFailure.TimedOut)?.target
                else -> null
            }
            if (target != null && reached == target) updated = JustUpdated(instanceId, target, background)
        }
        // A probe or check still in flight is over too: it must not finish the upgrade a second time.
        stopPolling()
        set { copy(justUpdated = updated, presented = false, runsInBackground = false, state = RomeUpdateState.UpToDate) }
        onFinished?.invoke(background)
    }

    private fun expired(pending: PendingUpgrade) = now() - pending.since >= UpdateGate.UPGRADE_TIMEOUT_MILLIS

    private fun load(instanceId: String): PendingUpgrade? =
        keep.get(PENDING + instanceId)?.let { runCatching { RomeJson.decodeFromString<PendingUpgrade>(it) }.getOrNull() }

    private fun save(pending: PendingUpgrade, instanceId: String) =
        keep.set(PENDING + instanceId, RomeJson.encodeToString(PendingUpgrade.serializer(), pending))

    private fun clear(instanceId: String) = keep.set(PENDING + instanceId, null)

    private companion object {
        const val PENDING = "pendingUpgrade."
        const val HANDED_OVER = "updateHandedOver."
    }
}
