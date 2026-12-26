package cc.romeos.mobile.node

import cc.romeos.mobile.net.RomeJson
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/** How one request ended. */
enum class NodeOutcome(val wire: String) {
    Ok("ok"),
    Error("error"),

    /** The connection went away before the reply. */
    Interrupted("interrupted"),
}

/** One request as Settings lists it. `outcome` is null while it runs, or when its end was never written. */
data class NodeAuditEntry(
    val seq: Int,
    val time: Instant,
    val action: String,
    val outcome: NodeOutcome? = null,
    val errorCode: String? = null,
    /** How many items it answered, and the window it read, when it says. */
    val count: Int? = null,
    val window: Pair<Instant, Instant>? = null,
)

/**
 * The phone's audit log, as ios/Rome/Node/NodeAudit.swift keeps it: each request is written down
 * before it runs, and one that cannot be written down does not run. JSON lines, kept 30 days. A
 * line says what was asked and how it went, never a value that was read.
 */
class NodeAuditLog(private val file: File, private val now: () -> Instant = Instant::now) {
    private var opened = false
    private var nextSeq = 1

    /** Why the log is down, for `system.info`; null while it works. */
    private var problem: String? = null

    /** `system.info`'s `audit` field. */
    @Synchronized
    fun status(): JsonObject {
        open()
        return buildJsonObject {
            put("state", if (problem == null) "ok" else "unavailable")
            problem?.let {
                put("code", "write_failed")
                put("message", it)
            }
        }
    }

    /** Writes the request down; null when it could not be, and must not run. */
    @Synchronized
    fun begin(request: NodeRequest): Int? {
        open()
        if (!opened) return null
        val seq = nextSeq
        val written = write(
            buildJsonObject {
                put("seq", seq)
                put("event", "start")
                put("time", now().toString())
                put("requestId", request.id)
                put("from", request.from)
                put("action", request.action)
                request.args?.let { put("args", bounded(it)) }
            },
        )
        if (!written) return null
        nextSeq++
        return seq
    }

    /** A lost end leaves the request listed without an outcome. */
    @Synchronized
    fun end(seq: Int, outcome: NodeOutcome, result: NodeResult, durationMillis: Long) {
        write(
            buildJsonObject {
                put("seq", seq)
                put("event", "end")
                put("time", now().toString())
                put("outcome", outcome.wire)
                put("durationMs", durationMillis)
                when (result) {
                    is NodeResult.Failed -> put("errorCode", result.code)
                    is NodeResult.Ok -> {
                        result.count?.let { put("count", it) }
                        for (edge in WINDOW) result.value[edge]?.let { put(edge, it) }
                    }
                }
            },
        )
    }

    /** Newest first. */
    @Synchronized
    fun recent(limit: Int): List<NodeAuditEntry> {
        open()
        val entries = LinkedHashMap<Int, NodeAuditEntry>()
        for (line in runCatching { lines() }.getOrDefault(emptyList())) {
            val record = parse(line) ?: continue
            val seq = record.seq ?: continue
            when (record.text("event")) {
                "start" -> entries[seq] = NodeAuditEntry(seq, record.time, record.text("action").orEmpty())
                "end" -> entries[seq]?.let { start ->
                    entries[seq] = start.copy(
                        outcome = NodeOutcome.entries.firstOrNull { it.wire == record.text("outcome") },
                        errorCode = record.text("errorCode"),
                        count = (record["count"] as? JsonPrimitive)?.intOrNull,
                        window = WINDOW.mapNotNull { edge -> record.text(edge)?.let { runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull() } }
                            .takeIf { it.size == 2 }?.let { (from, to) -> from to to },
                    )
                }
            }
        }
        return entries.values.sortedByDescending { it.seq }.take(limit)
    }

    /**
     * Empties the log when the account ends, so the next one sees none of it. Numbers keep counting
     * up: a late end of a request cut off with the old account never lands on a new one's start.
     */
    @Synchronized
    fun removeAll() {
        problem = if (!file.exists() || file.delete()) null else "The audit log could not be emptied."
    }

    /** Reads the last number, and drops the lines past the retention. Tried again after a failure. */
    private fun open() {
        if (opened) return
        try {
            file.parentFile?.let { if (!it.isDirectory && !it.mkdirs()) throw IOException("no folder") }
            val lines = lines()
            val records = lines.mapNotNull { line -> parse(line)?.takeIf { it.seq != null }?.let { line to it } }
            val cutoff = now() - RETENTION
            val kept = records.filter { (_, record) -> record.time >= cutoff }.map { it.first }
            if (kept.size != lines.size) {
                val next = File(file.path + ".tmp")
                next.writeText(kept.joinToString("") { it + "\n" })
                if (!next.renameTo(file)) throw IOException("not replaced")
            }
            nextSeq = maxOf(nextSeq, (records.maxOfOrNull { it.second.seq ?: 0 } ?: 0) + 1)
            opened = true
            problem = null
        } catch (_: IOException) {
            problem = "The audit log could not be opened."
        }
    }

    private fun lines(): List<String> = if (file.exists()) file.readLines().filter { it.isNotEmpty() } else emptyList()

    private fun write(record: JsonObject): Boolean = try {
        file.appendText(record.toString() + "\n")
        problem = null
        true
    } catch (_: IOException) {
        problem = "The audit log could not be written."
        false
    }

    private fun parse(line: String): JsonObject? = runCatching { RomeJson.parseToJsonElement(line) as? JsonObject }.getOrNull()

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
    private val JsonObject.seq: Int? get() = (this["seq"] as? JsonPrimitive)?.intOrNull
    private val JsonObject.time: Instant get() = runCatching { Instant.parse(text("time")) }.getOrDefault(Instant.EPOCH)

    /** The log records what was asked, not a payload: long args are not kept. */
    private fun bounded(args: JsonElement): JsonElement =
        if (args.toString().toByteArray().size <= ARGS_LIMIT) args else buildJsonObject { put("truncated", true) }

    private companion object {
        val RETENTION: Duration = Duration.ofDays(30)
        const val ARGS_LIMIT = 2048
        val WINDOW = listOf(NodeResult.WINDOW_START, NodeResult.WINDOW_END)
    }
}
