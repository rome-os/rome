package cc.romeos.mobile.chat

import cc.romeos.mobile.net.SearchHit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Each Search screen owns one query, including while a task covers it. */
class MessageSearch(
    private val scope: CoroutineScope,
    private val pause: Long = PAUSE_MS,
    private val search: suspend (String) -> List<SearchHit>,
) {
    data class State(
        val query: String = "",
        val hits: List<SearchHit> = emptyList(),
        val searching: Boolean = false,
        /** The trimmed query that produced the displayed result, even while the field changes. */
        val resultQuery: String? = null,
        val failed: Boolean = false,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()
    private var job: Job? = null

    fun type(query: String) {
        if (query == _state.value.query) return
        stop()
        val words = query.trim()
        _state.update {
            if (words.isEmpty() || it.hits.isEmpty()) State(query = query) else it.copy(query = query)
        }
        if (words.length >= MIN_LETTERS) {
            job = scope.launch {
                delay(pause)
                run(words)
            }
        }
    }

    /** Explicit submission also accepts a single character. Pull-to-refresh waits for this job. */
    fun submit(): Job {
        val words = _state.value.query.trim()
        stop()
        return scope.launch { if (words.isNotEmpty()) run(words) }.also { job = it }
    }

    fun stop() {
        job?.cancel()
        job = null
    }

    private suspend fun run(words: String) {
        _state.update { it.copy(searching = it.hits.isEmpty(), failed = false) }
        val hits = try {
            search(words)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        // A blocking HTTP call can still throw after the user clears or replaces the query.
        currentCoroutineContext().ensureActive()
        _state.update { it.copy(hits = hits.orEmpty(), resultQuery = words, searching = false, failed = hits == null) }
    }

    companion object {
        const val PAUSE_MS = 350L
        const val MIN_LETTERS = 2
    }
}

/** A hit's line, as the Search page shows it: plain text, with where the search's words are in it. */
object SearchSnippet {
    private val image = Regex("""!\[([^\]]*)]\([^)]*\)""")
    private val link = Regex("""\[([^\]]+)]\([^)]*\)""")
    private val heading = Regex("""(?m)^#{1,6}[ \t]+""")
    private val marks = Regex("""\*\*|`""")
    private val space = Regex("""\s+""")

    /** The server's line without Markdown's marks, on one line. */
    fun plain(snippet: String): String =
        snippet
            .replace(image, "$1")
            .replace(link, "$1")
            .replace(heading, "")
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
