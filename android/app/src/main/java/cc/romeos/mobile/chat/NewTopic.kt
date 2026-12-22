package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

// What a chat's blank page says, and what a new topic chat's blank page picks before its first
// message (ios/Rome/Features/Chat/BlankChat.swift, Topics/WorkingFolders.swift, Topics/NewTopicApp.swift),
// kept apart from the views so tests read it.

/** When a chat shows its blank page, and whom it greets. */
object BlankChat {
    /**
     * Only once a read showed the chat empty, a message being sent counting as something in it,
     * so never under a failed load. A task chat has no blank page. A pinned chat's hint is not a
     * message: the blank page shows it under the greeting.
     */
    fun shows(state: ChatState, concierge: Boolean): Boolean = concierge && state.loaded && state.rows.all { it is Row.PinnedHint } && state.thread == null

    /** The first word of the account's name, for "Hi Ada,"; null for "Welcome," when there is none, or only an email address. */
    fun firstName(name: String?): String? =
        name?.trim()?.split(Regex("\\s+"))?.firstOrNull()?.takeIf { it.isNotEmpty() && '@' !in it }
}

/** The apps Choose app offers. */
object AppChoice {
    /**
     * Running, with a page, and shown in the launcher, filtered by `search`: the ones opened last
     * on this phone first (`recent`, newest first), then by name.
     */
    fun offered(apps: List<InstalledApp>, search: String = "", recent: List<String> = emptyList()): List<InstalledApp> {
        val query = search.trim().lowercase()
        val rank = recent.withIndex().associate { (index, id) -> id to index }
        return apps
            .filter { it.fullHref != null && it.inLauncher }
            .filter { query.isEmpty() || it.name.lowercase().contains(query) || it.id.lowercase().contains(query) }
            .sortedWith(compareBy<InstalledApp> { rank[it.id] ?: Int.MAX_VALUE }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name })
    }
}

/** Picking a working folder: a level's search, a computer's paths, and what a refusal means. */
object FolderPicking {
    /** A search matches a name the same way at every level. */
    fun matches(name: String, query: String): Boolean = query.isBlank() || name.contains(query.trim(), ignoreCase = true)

    /** A child path, with the separator the device's path uses. */
    fun join(parent: String, name: String): String {
        val separator = if ('\\' in parent && '/' !in parent) "\\" else "/"
        return if (parent.endsWith(separator)) parent + name else parent + separator + name
    }

    /** A folder's own name: the path's last part, or the path itself at a root. */
    fun title(path: String): String = path.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: path

    /** Why a folder would not open or be made, as the server names it (`{"error": "offline"}`). */
    fun code(error: Throwable): String? = (error as? ApiException)?.let { errorText(it.body) }

    /** The server's own words for a refused request (`{"error": "…"}`), such as a project name taken. */
    fun errorText(body: String): String? =
        runCatching { ((RomeJson.parseToJsonElement(body) as? JsonObject)?.get("error") as? JsonPrimitive)?.contentOrNull }
            .getOrNull()?.trim()?.takeIf { it.isNotEmpty() }
}
