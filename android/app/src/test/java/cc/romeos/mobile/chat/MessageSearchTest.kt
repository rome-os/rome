package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.SearchHit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MessageSearchTest {
    private fun hit(chat: String) = SearchHit(ChatSession(chat), SearchHit.Snippet("m-$chat", "assistant", "line of $chat"))

    /** A search whose answers wait until the test gives them. */
    private class Server {
        val asked = mutableListOf<String>()
        val answers = mutableMapOf<String, CompletableDeferred<List<SearchHit>>>()
        suspend fun search(query: String): List<SearchHit> {
            asked += query
            return answers.getOrPut(query) { CompletableDeferred() }.await()
        }
        fun answer(query: String, hits: List<SearchHit>) = answers.getOrPut(query) { CompletableDeferred() }.complete(hits)
    }

    private fun TestScope.search(server: Server) = MessageSearch(backgroundScope, search = server::search)

    @Test fun typingSearchesOnceTheWordsRest() = runTest {
        val server = Server()
        val search = search(server)
        search.type("pr")
        search.type("pro")
        search.type("prom")
        advanceTimeBy(MessageSearch.PAUSE_MS - 1)
        runCurrent()
        assertEquals(emptyList<String>(), server.asked)
        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf("prom"), server.asked)
        assertTrue(search.state.value.searching)
        server.answer("prom", listOf(hit("a")))
        runCurrent()
        val state = search.state.value
        assertEquals(listOf("a"), state.hits.map { it.session.id })
        assertEquals("prom", state.resultQuery)
        assertFalse(state.searching)
    }

    @Test fun oneLetterSearchesOnlyFromTheSearchKey() = runTest {
        val server = Server()
        val search = search(server)
        search.type(" a ")
        advanceTimeBy(MessageSearch.PAUSE_MS * 2)
        runCurrent()
        assertEquals(emptyList<String>(), server.asked)
        search.submit()
        runCurrent()
        assertEquals(listOf("a"), server.asked)
    }

    @Test fun onlyTheNewestSearchFillsTheResults() = runTest {
        val server = Server()
        val search = search(server)
        search.type("old")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        runCurrent()
        search.type("new")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        runCurrent()
        assertEquals(listOf("old", "new"), server.asked)
        server.answer("new", listOf(hit("n")))
        server.answer("old", listOf(hit("o")))
        runCurrent()
        assertEquals(listOf("n"), search.state.value.hits.map { it.session.id })
    }

    @Test fun typingKeepsThePreviousHitsUntilTheNewSearchAnswers() = runTest {
        val server = Server()
        val search = search(server)
        search.type("one")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        server.answer("one", listOf(hit("a")))
        runCurrent()
        search.type("one two")
        val waiting = MessageSearch.State(query = "one two", hits = listOf(hit("a")), resultQuery = "one")
        assertEquals(waiting, search.state.value)
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        assertEquals(listOf("one", "one two"), server.asked)
        assertEquals(waiting, search.state.value)
        server.answer("one two", listOf(hit("b")))
        runCurrent()
        assertEquals("one two", search.state.value.resultQuery)
        assertEquals(listOf(hit("b")), search.state.value.hits)
    }

    @Test fun clearingDropsTheSearchOnItsWayAndTheResults() = runTest {
        val server = Server()
        val search = search(server)
        search.type("first")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        server.answer("first", listOf(hit("a")))
        runCurrent()
        search.type("second")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        runCurrent()
        search.type("")
        server.answer("second", listOf(hit("b")))
        runCurrent()
        assertEquals(MessageSearch.State(), search.state.value)
    }

    @Test fun shorteningToOneLetterKeepsTheResultsWithoutSearching() = runTest {
        val server = Server()
        val search = search(server)
        search.type("ab")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        server.answer("ab", listOf(hit("a")))
        runCurrent()
        search.type("a")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        runCurrent()
        assertEquals(listOf("ab"), server.asked)
        assertEquals(MessageSearch.State(query = "a", hits = listOf(hit("a")), resultQuery = "ab"), search.state.value)
        search.type(" ")
        assertEquals(MessageSearch.State(query = " "), search.state.value)
    }

    @Test fun aLateFailureCannotReplaceNewResultsOrAClearedField() = runTest {
        for (next in listOf("new", "")) {
            val release = CompletableDeferred<Unit>()
            val search = MessageSearch(backgroundScope) { query ->
                if (query == "old") withContext(NonCancellable) {
                    release.await()
                    throw java.io.IOException("late timeout")
                }
                listOf(hit(query))
            }
            search.type("old")
            search.submit()
            runCurrent()
            search.type(next)
            advanceTimeBy(MessageSearch.PAUSE_MS + 1)
            val expected = search.state.value
            release.complete(Unit)
            runCurrent()
            assertEquals(expected, search.state.value)
        }
    }

    @Test fun retryDistinguishesFailureFromNoMatchesAndRefreshesTheSameQuery() = runTest {
        var attempts = 0
        val search = MessageSearch(backgroundScope) {
            assertEquals("words", it)
            when (++attempts) {
                1 -> throw java.io.IOException("offline")
                2 -> emptyList()
                else -> listOf(hit("fresh"))
            }
        }
        search.type("words")
        search.submit().join()
        assertTrue(search.state.value.failed)
        search.submit().join()
        assertEquals(MessageSearch.State(query = "words", resultQuery = "words"), search.state.value)
        search.submit().join()
        assertEquals(listOf(hit("fresh")), search.state.value.hits)
    }

    @Test fun anOlderServerSaysNoKind() {
        assertEquals("main", ChatSession("m1").chatKind("m1"))
        assertEquals("main", ChatSession("concierge").chatKind(null))
        assertEquals("task", ChatSession("k1", triggerKind = "concierge", agentName = "core:concierge").chatKind("m1"))
        assertEquals("topic", ChatSession("t1", agentName = "core:concierge").chatKind("m1"))
        assertEquals("other", ChatSession("o1", agentName = "app:other").chatKind("m1"))
    }

    @Test fun theLineLosesMarkdownsMarks() {
        assertEquals("Deploy the build to staging now", SearchSnippet.plain("**Deploy** the `build`\nto [staging](https://x.y) now"))
        assertEquals("C# #42 __init__", SearchSnippet.plain("C# #42 __init__"))
        assertEquals("Title and image", SearchSnippet.plain("## Title and ![image](a.png)"))
    }

    @Test fun everyWordIsPickedOutCaseAside() {
        val line = "Rome builds the Android app; rome ships it"
        assertEquals(listOf(0..3, 29..32), SearchSnippet.matches(line, "ROME"))
        assertEquals(listOf(0..3, 16..22, 29..32), SearchSnippet.matches(line, "rome android"))
        // Words that overlap make one place.
        assertEquals(listOf(0..4), SearchSnippet.matches("abcde", "abc cde"))
        assertEquals(emptyList<IntRange>(), SearchSnippet.matches(line, "  "))
    }
}
