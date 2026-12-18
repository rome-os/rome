package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatSession
import cc.romeos.mobile.net.SearchHit
import kotlinx.coroutines.CompletableDeferred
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
        assertTrue(state.searched)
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

    @Test fun earlierResultsStayWhileTheNextSearchRuns() = runTest {
        val server = Server()
        val search = search(server)
        search.type("one")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        server.answer("one", listOf(hit("a")))
        runCurrent()
        search.type("one two")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        runCurrent()
        val state = search.state.value
        assertFalse(state.searching)
        assertEquals(listOf("a"), state.hits.map { it.session.id })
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

    @Test fun shorteningToOneLetterKeepsTheResults() = runTest {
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
        assertEquals(listOf("a"), search.state.value.hits.map { it.session.id })
    }

    @Test fun aFailedSearchFindsNothing() = runTest {
        val search = MessageSearch(backgroundScope) { throw java.io.IOException("offline") }
        search.type("words")
        advanceTimeBy(MessageSearch.PAUSE_MS + 1)
        runCurrent()
        val state = search.state.value
        assertTrue(state.searched)
        assertEquals(emptyList<SearchHit>(), state.hits)
    }

    @Test fun aHitOpensByItsChatsKind() {
        assertEquals(SearchTarget.Main, SearchTarget.of(ChatSession("m1", kind = "main"), mainId = "m1"))
        assertEquals(SearchTarget.Topic("t1", archived = false), SearchTarget.of(ChatSession("t1", kind = "topic"), null))
        assertEquals(SearchTarget.Topic("t2", archived = true), SearchTarget.of(ChatSession("t2", kind = "topic", archivedAt = "2026-12-01T00:00:00Z"), null))
        assertEquals(SearchTarget.Task("k1"), SearchTarget.of(ChatSession("k1", kind = "task"), null))
        assertEquals(SearchTarget.Task("f1"), SearchTarget.of(ChatSession("f1", kind = "fork"), null))
    }

    @Test fun anOlderServerSaysNoKind() {
        assertEquals(SearchTarget.Main, SearchTarget.of(ChatSession("m1"), mainId = "m1"))
        assertEquals(SearchTarget.Main, SearchTarget.of(ChatSession("concierge"), mainId = null))
        assertEquals(SearchTarget.Task("k1"), SearchTarget.of(ChatSession("k1", triggerKind = "concierge", agentName = "core:concierge"), "m1"))
        assertEquals(SearchTarget.Topic("t1", archived = false), SearchTarget.of(ChatSession("t1", agentName = "core:concierge"), "m1"))
        assertEquals(SearchTarget.Task("o1"), SearchTarget.of(ChatSession("o1", agentName = "app:other"), "m1"))
    }

    @Test fun theLineLosesMarkdownsMarks() {
        assertEquals("Deploy the build to staging now", SearchSnippet.plain("**Deploy** the `build`\nto [staging](https://x.y) now"))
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
