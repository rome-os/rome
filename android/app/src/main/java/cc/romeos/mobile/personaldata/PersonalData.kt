package cc.romeos.mobile.personaldata

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What the Rome did with a batch. */
@Serializable
data class IngestReply(
    /** The types whose snapshot it now holds whole. */
    val committed: List<String> = emptyList(),
    val rejected: List<Rejected> = emptyList(),
) {
    @Serializable
    data class Rejected(val index: Int? = null, val code: String? = null)
}

/** The open Rome's personal data (`/api/personal-data`, docs/personal-data.md). Each call throws an `IOException` when it fails. */
interface PersonalData {
    suspend fun ingest(envelope: JsonObject): IngestReply

    /** Whether this phone goes on sending: `active` or `paused`. */
    suspend fun setState(source: String, origin: String, state: String)

    /** Deletes everything this phone sent. */
    suspend fun deleteOrigin(source: String, origin: String)
}

class InstancePersonalData(private val api: InstanceApi) : PersonalData {
    override suspend fun ingest(envelope: JsonObject): IngestReply =
        RomeJson.decodeFromString(api.call("/personal-data/ingest", "POST", envelope))

    override suspend fun setState(source: String, origin: String, state: String) = knownOrigin {
        api.call("${path(source, origin)}/state", "PUT", JsonObject(mapOf("state" to JsonPrimitive(state))))
    }

    override suspend fun deleteOrigin(source: String, origin: String) = knownOrigin { api.call(path(source, origin), "DELETE") }

    private fun path(source: String, origin: String) = "/personal-data/sources/$source/origins/$origin"

    /** A phone that never sent anything is unknown to the Rome: there is nothing to mark or delete. Any other 404 is a failure. */
    private suspend fun knownOrigin(call: suspend () -> Unit) {
        try {
            call()
        } catch (e: ApiException) {
            if (e.status != 404 || "\"unknown_origin\"" !in e.body) throw e
        }
    }
}
