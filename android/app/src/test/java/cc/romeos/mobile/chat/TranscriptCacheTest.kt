package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.ConciergeChat
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TranscriptCacheTest {
    private val dir: File = Files.createTempDirectory("transcripts").toFile()
    private val root = File(dir, "Transcripts")

    @After fun clean() {
        dir.deleteRecursively()
    }

    private var clock = 1_000_000_000L

    private fun CoroutineScope.cache(instance: String = "rome.example.com") = TranscriptCache(root, instance, this) { clock }

    private fun msg(id: String, chat: String = "c1") = ChatMessage(id, chat, "t1", "assistant", "[]", "2026-12-17T10:00:00Z")

    /** Writes what waits and waits for the disk. */
    private suspend fun TranscriptCache.written() {
        flush()
        TranscriptCache.settle()
    }

    @Test fun aChatsMessagesComeBackOnTheNextLaunch() = runBlocking {
        val first = cache()
        first.save("c1", listOf(msg("a"), msg("b")))
        first.written()
        assertEquals(listOf("a", "b"), cache().messages("c1")!!.map { it.id })
        // Another chat and another Rome keep their own.
        assertNull(cache().messages("c2"))
        assertNull(cache("other.example.com").messages("c1"))
    }

    @Test fun onlyTheNewestFiftyAreKept() = runBlocking {
        val cache = cache()
        cache.save("c1", (1..70).map { msg("m$it") })
        cache.written()
        val kept = cache().messages("c1")!!
        assertEquals(50, kept.size)
        assertEquals("m21", kept.first().id)
        assertEquals("m70", kept.last().id)
    }

    @Test fun aSaveWaitsAMomentAndTheLatestWins() = runBlocking {
        val cache = cache()
        cache.save("c1", listOf(msg("a")))
        cache.save("c1", listOf(msg("a"), msg("b")))
        // Not on the disk yet, but a read gets the waiting save.
        TranscriptCache.settle()
        assertNull(cache().messages("c1"))
        assertEquals(listOf("a", "b"), cache.messages("c1")!!.map { it.id })
        delay(TranscriptCache.SAVE_DELAY_MS + 300)
        TranscriptCache.settle()
        assertEquals(listOf("a", "b"), cache().messages("c1")!!.map { it.id })
    }

    @Test fun aCopyOlderThanThreeDaysIsThrownAway() = runBlocking {
        val cache = cache()
        cache.save("c1", listOf(msg("a")))
        cache.written()
        clock += TranscriptCache.MAX_AGE_MS - 1
        assertEquals(1, cache().messages("c1")?.size)
        clock += 1
        assertNull(cache().messages("c1"))
        assertFalse(File(root, "rome%2Eexample%2Ecom/c1.json").exists())
    }

    @Test fun aCopyInAnotherFormatOrForAnotherChatOrUnreadableIsThrownAway() = runBlocking {
        val folder = File(root, "rome%2Eexample%2Ecom").apply { mkdirs() }
        val other = File(folder, "c1.json").apply { writeText("""{"format":2,"savedAt":$clock,"chatId":"c1","messages":[]}""") }
        val moved = File(folder, "c2.json").apply { writeText("""{"format":1,"savedAt":$clock,"chatId":"c1","messages":[]}""") }
        val broken = File(folder, "c3.json").apply { writeText("not json") }
        val cache = cache()
        assertNull(cache.messages("c1"))
        assertNull(cache.messages("c2"))
        assertNull(cache.messages("c3"))
        assertFalse(other.exists() || moved.exists() || broken.exists())
    }

    @Test fun aClosedCacheWritesWhatWaitedAndNothingAfter() = runBlocking {
        val cache = cache()
        cache.save("c1", listOf(msg("a")))
        cache.close()
        cache.save("c1", listOf(msg("a"), msg("late")))
        cache.save("c2", listOf(msg("x", "c2")))
        cache.keepLaunch(TranscriptCache.Launch(listOf(ConciergeChat("main", main = true))))
        TranscriptCache.settle()
        assertEquals(listOf("a"), cache().messages("c1")!!.map { it.id })
        assertNull(cache().messages("c2"))
        assertNull(cache().launch())
    }

    @Test fun aChatDeletedForGoodLosesItsKeptMessagesAndItsWaitingSave() = runBlocking {
        val cache = cache()
        cache.save("c1", listOf(msg("a")))
        cache.written()
        cache.save("c1", listOf(msg("a"), msg("b")))
        cache.remove("c1")
        cache.flush()
        TranscriptCache.settle()
        assertNull(cache().messages("c1"))
        assertNull(cache.messages("c1"))
    }

    @Test fun aRomesKeptChatsMoveWithItToANewAddress() = runBlocking {
        cache("old.example.com").apply { save("c1", listOf(msg("a"))) }.close()
        TranscriptCache.moveInstance(root, "old.example.com", "new.example.com")
        TranscriptCache.removeInstances(root, keeping = setOf("new.example.com"))
        TranscriptCache.settle()
        assertEquals(listOf("a"), cache("new.example.com").messages("c1")!!.map { it.id })
        assertNull(cache("old.example.com").messages("c1"))
    }

    @Test fun signOutRemovesEveryRomesChatsAfterTheWritesBeforeIt() = runBlocking {
        val one = cache()
        val two = cache("two.example.com")
        one.save("c1", listOf(msg("a")))
        two.save("c1", listOf(msg("b")))
        // The Rome closes, then the wipe: the writes it flushed land first, and the wipe after them.
        one.close()
        two.close()
        TranscriptCache.removeAll(root)
        TranscriptCache.settle()
        assertFalse(root.exists())
    }

    @Test fun aRomeTheAccountNoLongerHasLosesItsChatsButALocalOneStays() = runBlocking {
        for (instance in listOf("kept.example.com", "gone.example.com", DraftStore.localInstance("localhost"))) {
            cache(instance).apply { save("c1", listOf(msg("a"))) }.written()
        }
        TranscriptCache.removeInstances(root, keeping = setOf("kept.example.com"))
        TranscriptCache.settle()
        assertTrue(cache("kept.example.com").messages("c1") != null)
        assertNull(cache("gone.example.com").messages("c1"))
        assertTrue(cache(DraftStore.localInstance("localhost")).messages("c1") != null)
    }

    @Test fun whatTheLastOpenReadIsKeptPerRome() = runBlocking {
        val chats = listOf(ConciergeChat("concierge", main = true), ConciergeChat("t1", "Trip", unread = 2))
        cache().keepLaunch(TranscriptCache.Launch(chats, voiceInput = true, agentName = "Hex"))
        TranscriptCache.settle()
        val kept = cache().launch()!!
        assertEquals(chats, kept.chats)
        assertEquals("concierge", kept.mainChat)
        assertTrue(kept.voiceInput)
        assertEquals("Hex", kept.agentName)
        assertNull(cache("other.example.com").launch())
    }
}
