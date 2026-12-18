package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.SearchHit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * The Search page's field and results, as iOS runs them (`MessageSearch`): typing searches once
 * the words rest for [pause] and hold at least two letters; the keyboard's search key searches at
 * once. Only the newest search fills the results: an older one that answers late, or one still on
 * its way when the field is cleared, changes nothing. A search that fails finds nothing.
 */
class MessageSearch(
    private val scope: CoroutineScope,
    private val pause: Long = PAUSE_MS,
    private val search: suspend (String) -> List<SearchHit>,
) {
    data class State(
        val query: String = "",
        val hits: List<SearchHit> = emptyList(),
        /** A search runs and no earlier results show meanwhile. */
        val searching: Boolean = false,
        /** A search answered: no hits then reads "No matching messages". */
        val searched: Boolean = false,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var job: Job? = null

    /** The field changed. */
    fun type(query: String) {
        if (query == _state.value.query) return
        _state.update { it.copy(query = query) }
        job?.cancel()
        val words = query.trim()
        if (words.length < MIN_LETTERS) {
            drop(clearing = words.isEmpty())
            return
        }
        job = scope.launch {
            delay(pause)
            run(words)
        }
    }

    /** The keyboard's search key: searches now, whatever the words' length. */
    fun submit() {
        val words = _state.value.query.trim()
        if (words.isEmpty()) return
        job?.cancel()
        job = scope.launch { run(words) }
    }

    /** The page closed: what is still on its way is dropped. */
    fun stop() {
        job?.cancel()
        job = null
    }

    private suspend fun run(words: String) {
        _state.update { it.copy(searching = it.hits.isEmpty()) }
        val hits = try {
            search(words)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }
        _state.update { it.copy(hits = hits, searched = true, searching = false) }
    }

    /** The field is empty or too short to search: whatever is on its way is dropped; an empty field also clears the results. */
    private fun drop(clearing: Boolean) {
        _state.update { if (clearing) it.copy(hits = emptyList(), searched = false, searching = false) else it.copy(searching = false) }
    }

    companion object {
        /** How long the words rest before they are searched, as on iOS. */
        const val PAUSE_MS = 350L

        /** Fewer letters than this search only from the keyboard's search key. */
        const val MIN_LETTERS = 2
    }
}

/** Where a search hit opens. */
sealed interface SearchTarget {
    data object Main : SearchTarget

    /** A topic chat (an app's chat too); an archived one opens read only. */
    data class Topic(val id: String, val archived: Boolean) : SearchTarget

    /** A task chat, or any other chat, over the Search page. */
    data class Task(val id: String) : SearchTarget

    companion object {
        fun of(session: ChatSession, mainId: String?): SearchTarget = when (session.chatKind(mainId)) {
            "main" -> Main
            "topic" -> Topic(session.id, archived = session.archivedAt != null)
            else -> Task(session.id)
        }
    }
}

/** A hit's line, as the Search page shows it: plain text, with where the search's words are in it. */
object SearchSnippet {
    private val image = Regex("""!\[([^\]]*)]\([^)]*\)""")
    private val link = Regex("""\[([^\]]+)]\([^)]*\)""")
    private val marks = Regex("""\*\*|__|`|#""")
    private val space = Regex("""\s+""")

    /** The server's line without Markdown's marks, on one line. */
    fun plain(snippet: String): String =
        snippet
            .replace(image, "$1")
            .replace(link, "$1")
            .replace(marks, "")
            .replace(space, " ")
            .trim()

    /** Every place each of the words of `query` is in `text`, case aside, in order and merged where they touch. */
    fun matches(text: String, query: String): List<IntRange> {
        val words = query.trim().split(space).filter { it.isNotEmpty() }
        val found = buildList {
            for (word in words) {
                var at = 0
                while (at <= text.length - word.length) {
                    if (text.regionMatches(at, word, 0, word.length, ignoreCase = true)) {
                        add(at until at + word.length)
                        at += word.length
                    } else {
                        at += 1
                    }
                }
            }
        }.sortedBy { it.first }
        val merged = mutableListOf<IntRange>()
        for (range in found) {
            val last = merged.lastOrNull()
            if (last != null && range.first <= last.last + 1) {
                merged[merged.lastIndex] = last.first..maxOf(last.last, range.last)
            } else {
                merged += range
            }
        }
        return merged
    }
}
