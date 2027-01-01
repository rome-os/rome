package cc.romeos.mobile.personaldata

import cc.romeos.mobile.net.RomeJson
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** What started a sync, by the Rome's words for it. Where several wait for one sync, the last of them here names it. */
@Serializable
enum class SyncTrigger(val wire: String) {
    /** After a failure, once its wait is over. */
    @SerialName("retry")
    Retry("retry"),

    /** The phone's calendar changed, whoever changed it. */
    @SerialName("observer")
    Observer("observer"),

    /** The app came to the front. */
    @SerialName("foreground")
    Foreground("foreground"),

    /** Sync now, or Connect. */
    @SerialName("manual")
    Manual("manual"),
}

@Serializable
enum class SyncOutcome {
    @SerialName("ok")
    Ok,

    /** The Rome refused some of it. */
    @SerialName("partial")
    Partial,

    @SerialName("error")
    Error,

    /** Delete uploaded data. */
    @SerialName("deleted")
    Deleted,
}

/** One sync, as counts only: never what was sent. */
@Serializable
data class SyncLogEntry(
    val at: Long,
    val trigger: SyncTrigger,
    val outcome: SyncOutcome,
    /** Why it failed: `calendar_denied`, `network`, `rate_limited`… */
    val errorCode: String? = null,
    val items: Int = 0,
) {
    val time: Instant get() = Instant.ofEpochMilli(at)
}

/** One Rome's sync history, as ios/Rome/PersonalData/SyncLog.swift: a JSON line for each sync, kept 30 days. Off the main thread. */
class SyncLog(private val file: File, private val now: () -> Instant = Instant::now) {
    /** A line that cannot be written is lost: the sync itself already happened. */
    @Synchronized
    fun append(entry: SyncLogEntry) {
        try {
            file.parentFile?.mkdirs()
            file.appendText(RomeJson.encodeToString(entry) + "\n")
        } catch (_: IOException) {
        }
    }

    /** Newest first. Lines past the retention go. */
    @Synchronized
    fun recent(): List<SyncLogEntry> {
        val lines = runCatching { file.readLines() }.getOrDefault(emptyList())
        val cutoff = now() - RETENTION
        val kept = lines.mapNotNull { line -> runCatching { RomeJson.decodeFromString<SyncLogEntry>(line) }.getOrNull() }.filter { it.time >= cutoff }
        if (kept.size < lines.size) runCatching { file.writeText(kept.joinToString("") { RomeJson.encodeToString(it) + "\n" }) }
        return kept.reversed()
    }

    private companion object {
        val RETENTION: Duration = Duration.ofDays(30)
    }
}
