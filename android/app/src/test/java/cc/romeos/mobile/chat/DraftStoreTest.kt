package cc.romeos.mobile.chat

import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.upload
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What an empty composer shows once the chat opens and its messages are read, as the composer
 * asks for it: the live draft at once, then the unsent messages it takes in.
 */
internal suspend fun DraftStore.open(chat: String, sent: Set<String> = emptySet()): Draft? {
    val live = live(chat) ?: Draft("", emptyList())
    val unsent = unsent(chat, sent) ?: return live.takeIf { !it.isEmpty }
    val adopted = adopt(chat, DraftStore.combined(listOf(live, unsent.draft)), unsent.slots)
    // The disk work it queued lands before the test reads on, or cleans its folder away under it.
    flush()
    return adopted.takeIf { !it.isEmpty }
}

class DraftStoreTest {
    private val dir: File = Files.createTempDirectory("drafts").toFile()
    private val root = File(dir, "Drafts")
    private val shown = File(dir, "shown")

    @After fun clean() {
        dir.deleteRecursively()
    }

    private fun CoroutineScope.store(instance: String = "rome.example.com") = DraftStore(root, instance, this, shown)

    private fun photo(name: String = "a.jpg", bytes: ByteArray = byteArrayOf(1, 2, 3)) =
        PickedFile(dir.upload(name, "image/jpeg", bytes), "content://picker/$name")

    private val quote = Quote("m1", "agent", null, "Which one?")

    @Test fun draftComesBackAfterARestart() = runBlocking {
        val first = store()
        val file = PickedFile(dir.upload("notes.pdf", "application/pdf", byteArrayOf(9)), "content://picker/notes")
        first.save("chat-1", Draft("half a thought", listOf(photo(), file), quote))
        first.flush()

        val draft = store().open("chat-1")!!
        assertEquals("half a thought", draft.text)
        assertEquals(listOf("a.jpg", "notes.pdf"), draft.files.map { it.file.name })
        assertArrayEquals(byteArrayOf(1, 2, 3), draft.files[0].file.content.readBytes())
        // A picture is drawn from its copy; the picker's address is gone after a restart.
        assertTrue(draft.files[0].localUri.startsWith("file://" + shown.absolutePath))
        assertTrue(File(draft.files[0].localUri.removePrefix("file://")).exists())
        assertEquals("", draft.files[1].localUri)
        assertEquals(quote, draft.replyTo)
    }

    @Test fun aDraftTypedOfflineMovesWithItsRome() = runBlocking {
        // Typed while the Rome could not be reached; Rome Cloud then says it moved.
        val old = store("old.example.com")
        old.save("chat-1", Draft("written offline", listOf(photo())))
        old.close()
        DraftStore.moveInstance(root, "old.example.com", "new.example.com")
        // The old address is swept after the move, keeping the Romes Rome Cloud lists.
        DraftStore.removeInstances(root, keeping = setOf("new.example.com"))
        val draft = store("new.example.com").open("chat-1")!!
        assertEquals("written offline", draft.text)
        assertEquals(listOf("a.jpg"), draft.files.map { it.file.name })
        assertNull(store("old.example.com").open("chat-1"))
    }

    @Test fun eachChatKeepsItsOwnDraft() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("one", emptyList()))
        store.save("chat-2", Draft("two", emptyList()))
        store.flush()
        assertEquals("one", store().open("chat-1")?.text)
        assertEquals("two", store().open("chat-2")?.text)
        assertNull(store("other.example.com").open("chat-1"))
    }

    @Test fun anUnwrittenDraftComesFromMemory() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("typing", emptyList()))
        assertEquals("typing", store.open("chat-1")?.text)
        store.flush()
    }

    @Test fun anEmptyComposerClearsTheDraft() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("x", listOf(photo())))
        store.flush()
        store.save("chat-1", Draft("  ", emptyList()))
        store.flush()
        assertNull(store().open("chat-1"))
        assertFalse(File(root, "rome%2Eexample%2Ecom/chat-1").exists())
    }

    @Test fun aSendTheServerTookLeavesNothing() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("hello", emptyList()))
        store.flush()
        store.sending("chat-1", "in-1", "hello", emptyList(), null, fromComposer = true)
        store.delivered("chat-1", "in-1")
        store.flush()
        assertNull(store().open("chat-1"))
    }

    @Test fun aSendStillOnScreenDoesNotComeBack() = runBlocking {
        val store = store()
        store.sending("chat-1", "in-1", "hello", emptyList(), null, fromComposer = true)
        store.flush()
        assertNull(store.open("chat-1"))
        // Its failed bubble left the screen: the composer takes it back.
        store.release("in-1")
        assertEquals("hello", store.open("chat-1")?.text)
    }

    @Test fun aSendCutOffByAKillComesBackWithItsReply() = runBlocking {
        val first = store()
        first.sending("chat-1", "in-1", "hello", listOf(photo()), quote, fromComposer = true)
        first.flush()

        val draft = store().open("chat-1")!!
        assertEquals("hello", draft.text)
        assertEquals(1, draft.files.size)
        assertEquals(quote, draft.replyTo)
    }

    @Test fun aSendThatGotThroughDoesNotComeBack() = runBlocking {
        val first = store()
        first.sending("chat-1", "in-1", "hello", emptyList(), null, fromComposer = true)
        first.flush()
        assertNull(store().open("chat-1", sent = setOf("in-1")))
        // The slot is gone for good.
        assertNull(store().open("chat-1"))
    }

    @Test fun unsentMessagesMergeIntoTheDraftOldestFirst() = runBlocking {
        val first = store()
        first.sending("chat-1", "in-1", "first", emptyList(), quote, fromComposer = true)
        first.flush()
        Thread.sleep(20)
        first.sending("chat-1", "in-2", "second", emptyList(), quote, fromComposer = true)
        first.flush()
        Thread.sleep(20)
        first.save("chat-1", Draft("typed", emptyList()))
        first.flush()

        val draft = store().open("chat-1")!!
        assertEquals("typed\n\nfirst\n\nsecond", draft.text)
        // The typed text replies to nothing: the merged draft goes back to no reply.
        assertNull(draft.replyTo)
        // From then on the live slot is the only draft.
        assertEquals(draft.text, store().open("chat-1")?.text)
    }

    @Test fun cancellingBeforeTheComposerTakesTheFilesRemovesItsCopies() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("look", listOf(photo())))
        store.flush()
        val ui = StandardTestDispatcher()
        // A fast disk can finish before live suspends, handing the copies to the caller before cancellation.
        val gate = CountDownLatch(1)
        store.onDisk { gate.await(10, TimeUnit.SECONDS) }
        val read = try {
            launch(ui, start = CoroutineStart.UNDISPATCHED) { store.live("chat-1") }
        } finally {
            gate.countDown()
        }
        store.flush()
        assertTrue(read.isActive)
        assertEquals(1, shown.walk().count { it.isFile })
        read.cancel()
        ui.scheduler.runCurrent()
        read.join()
        assertTrue(read.isCancelled)
        store.flush()
        assertEquals(0, shown.walk().count { it.isFile })
        assertEquals(1, store.live("chat-1")!!.files.size)
    }

    @Test fun aPartialRestoreDropsOnlyTheNewCopies() = runBlocking {
        val store = store()
        val files = listOf(photo("a.jpg"), photo("b.jpg"), photo("c.jpg"))
        store.save("chat-1", Draft("look", files))
        store.flush()
        val held = store.live("chat-1")!!.files
        store.discard(held.drop(1))
        store.flush()
        val last = File(folder("chat-1"), "live/" + files.last().id)
        val bytes = last.readBytes()
        last.delete()
        assertTrue(runCatching { store.live("chat-1") }.exceptionOrNull() is IOException)
        store.flush()
        assertEquals(listOf(held.first().file.content), shown.walk().filter { it.isFile }.toList())
        last.writeBytes(bytes)
        assertEquals(3, store.live("chat-1")!!.files.size)
    }

    @Test fun aFailedWorkingCopyLeavesBothKindsOfDraftRecoverable() = runBlocking {
        val store = store()
        store.save("live", Draft("live", listOf(photo()), quote))
        store.sending("unsent", "id", "unsent", listOf(photo()), quote, fromComposer = true)
        store.release("id")
        store.flush()
        // A file in place of the working directory prevents copies even as root.
        shown.writeText("blocked")
        for (chat in listOf("live", "unsent")) {
            assertTrue(runCatching { store.open(chat) }.exceptionOrNull() is IOException)
        }
        shown.delete()
        for (chat in listOf("live", "unsent")) {
            val restored = store.open(chat)!!
            assertEquals(chat, restored.text)
            assertEquals(quote, restored.replyTo)
            assertArrayEquals(byteArrayOf(1, 2, 3), restored.files.single().file.content.readBytes())
        }
    }

    @Test fun picturesPastFourWaitForTheNextDraft() = runBlocking {
        val first = store()
        first.sending("chat-1", "in-1", "a", (1..3).map { photo("p$it.jpg") }, null, fromComposer = true)
        first.flush()
        Thread.sleep(20)
        first.sending("chat-1", "in-2", "b", (4..6).map { photo("p$it.jpg") }, null, fromComposer = true)
        first.flush()

        val draft = store().open("chat-1")!!
        assertEquals(listOf("p1.jpg", "p2.jpg", "p3.jpg", "p4.jpg"), draft.files.map { it.file.name })
        assertEquals(4, shown.walk().count { it.isFile })
        // Sent, then the next draft takes the rest.
        val next = store()
        next.sending("chat-1", "in-3", draft.text, draft.files, null, fromComposer = true)
        next.delivered("chat-1", "in-3")
        next.flush()
        assertEquals(listOf("p5.jpg", "p6.jpg"), store().open("chat-1")?.files?.map { it.file.name })
    }

    @Test fun closingWritesWhatTheComposerHeldAndNothingAfter() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("kept", emptyList()))
        store.save("chat-2", Draft("queued", emptyList()))
        store.writeNow()
        store.close()
        store.save("chat-1", Draft("late", emptyList()))
        store.flush()
        assertEquals("kept", store().open("chat-1")?.text)
        assertEquals("queued", store().open("chat-2")?.text)
    }

    @Test fun theLiveDraftNeedsNoMessagesAndLeavesUnsentOnesWaiting() = runBlocking {
        val first = store()
        first.save("chat-1", Draft("typed", emptyList()))
        first.flush()
        first.sending("chat-1", "in-1", "cut off", emptyList(), null, fromComposer = false)
        first.flush()

        val next = store()
        assertEquals("typed", next.live("chat-1")?.text)
        // Not adopted yet: the slot waits for the chat's messages.
        assertTrue(File(folder("chat-1"), "sending-in-1").exists())
        val unsent = next.unsent("chat-1", sent = emptySet())!!
        assertEquals("cut off", unsent.draft.text)
        assertTrue(File(folder("chat-1"), "sending-in-1").exists())
    }

    @Test fun textTypedBeforeTheDraftLoadedIsKeptBesideIt() {
        val stored = Draft("saved", listOf(photo()), quote)
        val typed = Draft("typed", emptyList(), quote)
        val both = DraftStore.combined(listOf(stored, typed))
        assertEquals("saved\n\ntyped", both.text)
        assertEquals(1, both.files.size)
        assertEquals(quote, both.replyTo)
    }

    @Test fun aBlockedDraftFollowsItsRomeAndSignOutRemovesTheOnlyCopy() = runBlocking {
        var warnings = 0
        val ui = StandardTestDispatcher()
        val first = DraftStore(root, "rome.example.com", CoroutineScope(ui), shown) { warnings++ }
        val file = first.workingFile()!!.apply { writeText("camera") }
        val photo = PickedFile(OutgoingFile("shot.jpg", "image/jpeg", file), "file://$file")
        val live = File(folder("chat-1"), "live")
        live.parentFile!!.mkdirs()
        live.writeText("blocked")
        first.save("chat-1", Draft("photo", listOf(photo)))
        first.close()
        first.discard(listOf(photo))
        DraftStore.moveInstance(root, "rome.example.com", "new.example.com")
        val next = store("new.example.com")
        val restored = next.live("chat-1")!!
        assertEquals("camera", restored.files.single().file.content.readText())
        // live() waits for the disk queue. The failure notice runs on the UI queue.
        ui.scheduler.runCurrent()
        assertEquals(1, warnings)
        next.discard(restored.files)
        next.close()
        DraftStore.removeAll(root, shown)
        assertNull(store("new.example.com").open("chat-1"))
        assertFalse(file.exists())
    }

    @Test fun aNewChatKeepsTheBlankPagesCopyUntilTheSendIsSafe() = runBlocking {
        val store = store()
        val file = photo()
        store.sending(Workspace.NEW_CHAT, "in-1", "photo", listOf(file), null, fromComposer = true)
        store.flush()
        folder("chat-1").writeText("blocked")
        store.sending("chat-1", "in-1", "photo", listOf(file), null, fromComposer = false)
        store.flush()
        val first = File(folder(Workspace.NEW_CHAT), "sending-in-1/" + file.id)
        assertTrue(first.isFile)
        store.close()
        store.delivered("chat-1", "in-1")
        assertNull(store().open(Workspace.NEW_CHAT))
        assertFalse(first.exists())
    }

    @Test fun sendingBeforeTheDebounceUsesTheLatestTextAndFiles() = runBlocking {
        val store = store()
        val old = photo("old.jpg")
        val new = photo("new.jpg")
        store.save("chat-1", Draft("old", listOf(old)))
        store.flush()
        store.save("chat-1", Draft("new", listOf(new), quote))
        store.sending("chat-1", "in-1", "new", listOf(new), quote, fromComposer = true)
        store.flush()
        assertFalse(File(folder("chat-1"), "sending-in-1/" + old.id).exists())
        val draft = store().open("chat-1")!!
        assertEquals("new", draft.text)
        assertEquals(listOf(new.id), draft.files.map { it.id })
        assertEquals(quote, draft.replyTo)
    }

    @Test fun sendingMovesTheMatchingSlotIncludingItsFiles() = runBlocking {
        val store = store()
        val pick = photo()
        store.save("chat-1", Draft("draft", listOf(pick), quote))
        store.flush()
        val live = File(folder("chat-1"), "live")
        val before = Files.getAttribute(File(live, pick.id).toPath(), "unix:ino")
        store.sending("chat-1", "in-1", "draft", listOf(pick), quote, fromComposer = true)
        store.flush()
        assertFalse(live.exists())
        val sent = File(folder("chat-1"), "sending-in-1/" + pick.id)
        assertEquals(before, Files.getAttribute(sent.toPath(), "unix:ino"))
    }

    @Test fun aBlockedLiveSlotCanStillSendWithoutAFalseSaveWarning() = runBlocking {
        var warnings = 0
        val store = DraftStore(root, "rome.example.com", this, shown) { warnings++ }
        val live = File(folder("chat-1"), "live")
        live.parentFile!!.mkdirs()
        live.writeText("blocked")
        store.sending("chat-1", "in-1", "photo", listOf(photo()), null, fromComposer = true)
        store.flush()
        assertEquals(0, warnings)
        assertFalse(live.exists())
        assertTrue(File(folder("chat-1"), "sending-in-1/draft.json").isFile)
    }

    @Test fun deliveryAfterAFailedHandoffOnlyClearsTheOriginalDraft() = runBlocking {
        for (next in listOf(null, "newer", "draft")) {
            val chat = "chat-$next"
            val store = store()
            val draft = Draft("draft", listOf(photo()), quote)
            store.save(chat, draft)
            store.flush()
            File(folder(chat), "sending-in-1").writeText("blocked")
            store.sending(chat, "in-1", draft.text, draft.files, quote, fromComposer = true)
            store.flush()
            assertTrue(File(folder(chat), "live/draft.json").isFile)
            if (next != null) store.save(chat, draft.copy(text = next))
            store.flush()
            store.delivered(chat, "in-1")
            store.flush()
            assertEquals(next, store().live(chat)?.text)
        }
    }

    @Test fun aSendThatCannotBeWrittenLeavesTheLiveDraft() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("draft", listOf(photo())))
        store.flush()
        // A full disk, played by a file where the slot's folder goes.
        File(folder("chat-1"), "sending-in-1").writeText("in the way")
        store.sending("chat-1", "in-1", "draft", listOf(photo()), null, fromComposer = true)
        store.flush()
        assertEquals("draft", store().live("chat-1")?.text)
    }

    @Test fun aRetryWritesTheSameSlotAgain() = runBlocking {
        val store = store()
        val picture = photo()
        store.sending("chat-1", "in-1", "look", listOf(picture), quote, fromComposer = true)
        store.flush()
        // The retry goes under the same id, with the same files.
        store.sending("chat-1", "in-1", "look", listOf(picture), quote, fromComposer = false)
        store.flush()
        assertEquals(listOf("sending-in-1"), folder("chat-1").list()!!.filter { it.startsWith("sending-") })
        // The retry failed too and its bubble left: the message comes back once, with its reply.
        store.release("in-1")
        val draft = store.open("chat-1")!!
        assertEquals("look", draft.text)
        assertEquals(1, draft.files.size)
        assertEquals(quote, draft.replyTo)
    }

    @Test fun aRetryThatCannotBeWrittenKeepsTheSlot() = runBlocking {
        val store = store()
        val picture = photo()
        store.sending("chat-1", "in-1", "look", listOf(picture), quote, fromComposer = true)
        store.flush()
        // A full disk, played by a folder where the new manifest is written first.
        File(File(folder("chat-1"), "sending-in-1"), "draft.json.tmp").mkdirs()
        store.sending("chat-1", "in-1", "look", listOf(picture), quote, fromComposer = false)
        store.flush()
        store.release("in-1")
        val draft = store.open("chat-1")!!
        assertEquals("look", draft.text)
        assertEquals(1, draft.files.size)
        assertEquals(quote, draft.replyTo)
    }

    @Test fun aRetryTheServerTookLeavesNothing() = runBlocking {
        val store = store()
        store.sending("chat-1", "in-1", "look", emptyList(), null, fromComposer = true)
        store.sending("chat-1", "in-1", "look", emptyList(), null, fromComposer = false)
        store.delivered("chat-1", "in-1")
        store.flush()
        assertFalse(folder("chat-1").exists())
    }

    @Test fun unsentSlotsStayUntilTheMergedDraftIsWritten() = runBlocking {
        val first = store()
        first.sending("chat-1", "in-1", "cut off", emptyList(), null, fromComposer = true)
        first.flush()
        // The live slot cannot be written.
        File(folder("chat-1"), "live").writeText("in the way")

        val next = store()
        assertEquals("cut off", next.open("chat-1")?.text)
        next.flush()
        assertTrue(File(folder("chat-1"), "sending-in-1").exists())
        assertEquals("cut off", store().open("chat-1")?.text)
        assertTrue(File(folder("chat-1"), "live").delete())
        assertEquals("cut off", store().open("chat-1")?.text)
        assertFalse(File(folder("chat-1"), "sending-in-1").exists())
    }

    private fun folder(chat: String) = File(root, "rome%2Eexample%2Ecom/$chat")

    @Test fun signOutRemovesEveryDraft() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("x", emptyList()))
        store.flush()
        store.close()
        DraftStore.removeAll(root, shown)
        assertNull(store().open("chat-1"))
        assertFalse(root.exists())
    }

    @Test fun clearingTheDraftCannotRemoveAFileBeingUploaded() = runBlocking {
        val store = store()
        store.save("chat-1", Draft("look", listOf(photo())))
        store.flush()
        val picked = store.live("chat-1")!!.files
        store.sending("chat-1", "in-1", "look", picked, null, fromComposer = true)
        store.flush()
        assertNull(store.live("chat-1"))
        val file = picked.single().file.content
        assertArrayEquals(byteArrayOf(1, 2, 3), file.readBytes())
        store.discard(picked)
        store.flush()
        assertFalse(file.exists())
        store.release("in-1")
        assertArrayEquals(byteArrayOf(1, 2, 3), store.open("chat-1")!!.files.single().file.content.readBytes())
    }

    @Test fun aPictureReadAfterSignOutLeavesNothingBehind() = runBlocking {
        val store = store()
        val working = store.workingFile()!!
        working.writeText("photo")
        store.close()
        DraftStore.removeAll(root, shown)
        // A paste still being read when the account signed out ends now.
        assertNull(store.workingFile())
        // Past the wipe in the disk queue (a store of its own, which leaves `shown` alone).
        DraftStore(File(dir, "other"), "other", this, File(dir, "other-shown")).flush()
        assertFalse(shown.exists())
    }

    @Test fun draftsOfAGoneRomeGoWithIt() = runBlocking {
        for (instance in listOf("kept.example.com", "gone.example.com", DraftStore.localInstance("main.rome.localhost"))) {
            val store = store(instance)
            store.save("chat-1", Draft("x", emptyList()))
            store.flush()
        }
        DraftStore.removeInstances(root, keeping = setOf("kept.example.com"))
        assertEquals("x", store("kept.example.com").open("chat-1")?.text)
        assertNull(store("gone.example.com").open("chat-1"))
        assertEquals("x", store(DraftStore.localInstance("main.rome.localhost")).open("chat-1")?.text)
    }

    @Test fun replyComesBackOnlyWhenEveryPartHadIt() {
        val other = Quote("m2", "agent", null, "Other")
        assertEquals(quote, DraftStore.replyOf(listOf(Draft("a", emptyList(), quote), Draft("b", emptyList(), quote))))
        assertNull(DraftStore.replyOf(listOf(Draft("a", emptyList(), quote), Draft("b", emptyList(), other))))
        assertEquals(quote, DraftStore.replyOf(listOf(Draft("a", emptyList(), quote), Draft("", emptyList(), null))))
    }

    @Test fun folderNamesAreSafe() {
        assertEquals("rome%2Eexample%2Ecom", DraftStore.safe("rome.example.com"))
        assertEquals("%2E%2E", DraftStore.safe(".."))
        assertEquals("a%2Fb", DraftStore.safe("a/b"))
        assertEquals("_", DraftStore.safe(""))
    }
}
