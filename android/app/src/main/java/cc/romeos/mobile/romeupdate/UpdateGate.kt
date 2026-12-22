package cc.romeos.mobile.romeupdate

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** `GET /system/upgrade/check`: Rome Cloud's word on the instance's release, as the instance relays it. */
@Serializable
data class UpgradeCheck(
    val current: Release? = null,
    val latest: Release? = null,
    val upgradeAvailable: Boolean? = null,
) {
    @Serializable
    data class Release(val version: String? = null, val sha: String? = null)
}

/** `POST /system/upgrade`: Rome Cloud accepted an upgrade to `target`. */
@Serializable
data class UpgradeStarted(val status: String? = null, val target: String? = null)

/**
 * The app has two minimum instance versions, as the iOS app has (`UpdateGate` in
 * `ios/Rome/Features/Update/InstanceUpdater.swift`). Below [BLOCKING_MINIMUM] Chat itself lacks an
 * API, and the update page covers the app until the instance is updated. Below [MINIMUM] only some
 * newer features lack one: the page asks once to update, and the upgrade runs in the background like
 * one started from the drawer. A newer release for an instance at or above both is only offered, in
 * the drawer. These are the rules, kept free of state so tests can read them.
 */
object UpdateGate {
    /**
     * The oldest instance release whose API Chat itself works with: sending, reading or streaming
     * a chat calls nothing newer. The app cannot be used during that update.
     */
    const val BLOCKING_MINIMUM = "1.1.247"

    /** The oldest instance release with every API the app calls. Never below [BLOCKING_MINIMUM]. */
    const val MINIMUM = "1.1.279"

    /** The two minimums an updater goes by; tests pass others. */
    data class Minimums(val blocking: String = BLOCKING_MINIMUM, val background: String = MINIMUM)

    /** How far below the app's needs an instance is. */
    enum class Tier {
        /** At or above both minimums: a newer release is only offered. */
        Supported,
        /** Below the background minimum only: updated in the background. */
        Background,
        /** Below the blocking minimum: Chat cannot work until it is updated. */
        Blocking,
    }

    fun tier(version: String?, minimums: Minimums = Minimums()): Tier = when {
        !isSupported(version, minimums.blocking) -> Tier.Blocking
        !isSupported(version, minimums.background) -> Tier.Background
        else -> Tier.Supported
    }

    /**
     * Whether an instance on `version` is at or above `minimum`. An unknown or unreadable version
     * is never held against it.
     */
    fun isSupported(version: String?, minimum: String): Boolean {
        val have = version?.let(::numbers) ?: return true
        val need = numbers(minimum) ?: return true
        for (index in 0 until maxOf(have.size, need.size)) {
            val a = have.getOrElse(index) { 0 }
            val b = need.getOrElse(index) { 0 }
            if (a != b) return a > b
        }
        return true
    }

    /** "v1.1.185" or "1.1.185-rc.1" as [1, 1, 185]; null when it is not a version. */
    internal fun numbers(version: String): List<Int>? {
        val text = version.trim().removePrefix("v")
        val core = text.takeWhile { it.isDigit() || it == '.' }
        val parts = core.split('.').map { it.toIntOrNull() }
        if (parts.isEmpty() || parts.any { it == null }) return null
        return parts.filterNotNull()
    }

    /** How long Rome Cloud may take to roll out a new release. */
    const val UPGRADE_TIMEOUT_MILLIS = 40L * 60 * 1000
    const val POLL_MILLIS = 5_000L

    sealed interface Verdict {
        data object UpToDate : Verdict
        data class Required(val current: String?, val latest: String) : Verdict
        /** The check could not decide (a dev build, Rome Cloud out of reach, no network). The app never blocks on this. */
        data class Unknown(val reason: String) : Verdict
    }

    fun verdict(result: Result<UpgradeCheck>): Verdict {
        val check = result.getOrElse { error ->
            return if (error is ApiException) Verdict.Unknown(errorCode(error) ?: "server_error") else Verdict.Unknown("network")
        }
        if (check.upgradeAvailable != true) return Verdict.UpToDate
        val latest = check.latest?.version?.trim()?.takeIf { it.isNotEmpty() } ?: return Verdict.Unknown("no_latest_version")
        if (latest == check.current?.version) return Verdict.UpToDate
        return Verdict.Required(check.current?.version, latest)
    }

    /** The `error` code of an instance's answer, such as `pantheon_unreachable`. */
    fun errorCode(error: ApiException): String? =
        runCatching { ((RomeJson.parseToJsonElement(error.body) as? JsonObject)?.get("error") as? JsonPrimitive)?.contentOrNull }.getOrNull()

    enum class PollOutcome {
        Done, Wait, TimedOut,
        /** The instance came back on a release that is neither the one it started from nor the target. */
        MovedOn,
    }

    /**
     * Rome Cloud's instance statuses once an upgrade is over: it claims `upgrading` before it
     * accepts the upgrade, and a failed or rolled-back one lands on `unhealthy`, then `running` on
     * the old release.
     */
    private val upgradeOver = setOf("running", "unhealthy")

    /**
     * Whether the upgrade is over without the target: Rome Cloud reports the instance as running or
     * unhealthy, and it still answers on the release it started from. Any other status keeps the wait.
     */
    fun endedWithoutTarget(cloudStatus: String?, version: String?, from: String?): Boolean =
        cloudStatus != null && version != null && from != null && cloudStatus in upgradeOver && version == from

    /**
     * After an upgrade starts, the instance restarts on the target release. Failed probes while it
     * restarts are expected (`version` null). The target answering ends the wait; so does another
     * release than the one it started from, and the timeout ends it as a failure.
     */
    fun pollOutcome(version: String?, target: String, from: String?, since: Long, now: Long): PollOutcome = when {
        version == target -> PollOutcome.Done
        version != null && from != null && version != from -> PollOutcome.MovedOn
        now - since >= UPGRADE_TIMEOUT_MILLIS -> PollOutcome.TimedOut
        else -> PollOutcome.Wait
    }

    /** Where an update stands, as far as the app can see it. */
    enum class Progress {
        /** The instance still answers on its old release. */
        Downloading,
        /** The instance cannot be reached: it is restarting. */
        Restarting,
        /** The target release answered. */
        AlmostDone,
    }

    fun progress(version: String?, target: String): Progress = when (version) {
        null -> Progress.Restarting
        target -> Progress.AlmostDone
        else -> Progress.Downloading
    }

    sealed interface PendingDecision {
        data object KeepWaiting : PendingDecision
        /** The instance is on its latest release. */
        data object Finished : PendingDecision
        /** The remembered target is not what Rome Cloud offers anymore. */
        data class Stale(val verdict: Verdict) : PendingDecision
    }

    /** What a check that answers says about a remembered target. One that cannot decide keeps the wait. */
    fun pending(target: String, after: Verdict): PendingDecision = when (after) {
        Verdict.UpToDate -> PendingDecision.Finished
        is Verdict.Unknown -> PendingDecision.KeepWaiting
        is Verdict.Required -> if (after.latest == target) PendingDecision.KeepWaiting else PendingDecision.Stale(after)
    }

    /** Why Rome Cloud did not start an upgrade; the screen says it in words, never as a code. */
    enum class StartFailure { Unreachable, Unconfigured, Unversioned, Other, Offline }

    fun startFailure(error: Throwable): StartFailure {
        if (error !is ApiException) return StartFailure.Offline
        return when (errorCode(error)) {
            "pantheon_unreachable" -> StartFailure.Unreachable
            "pantheon_unconfigured" -> StartFailure.Unconfigured
            "unversioned_build" -> StartFailure.Unversioned
            else -> StartFailure.Other
        }
    }

    /** Rome Cloud refused the target because a newer release came out. */
    fun isTargetNotLatest(error: Throwable): Boolean =
        error is ApiException && error.status == 409 && errorCode(error) == "target_not_latest"
}
