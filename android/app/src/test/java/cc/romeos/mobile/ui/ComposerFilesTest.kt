package cc.romeos.mobile.ui

import cc.romeos.mobile.chat.PickedFile
import cc.romeos.mobile.net.OutgoingFile
import cc.romeos.mobile.net.upload
import java.io.InputStream
import java.io.RandomAccessFile
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ComposerFilesTest {
    @get:Rule val temp = TemporaryFolder()
    @Test fun theMessageLimitIncludesEveryFileAndRemovalFreesRoom() {
        fun document(bytes: Long): PickedFile {
            val file = temp.newFile()
            RandomAccessFile(file, "rw").use { it.setLength(bytes) }
            return PickedFile(OutgoingFile("file.pdf", "application/pdf", file), "")
        }
        val files = ComposerFiles()
        val half = OutgoingFile.MESSAGE_LIMIT / 2
        files.picked = listOf(document(half), document(half))
        assertFalse(files.tooLarge)
        val extra = document(1)
        files.picked += extra
        assertTrue(files.tooLarge)
        files.remove(extra)
        assertFalse(files.tooLarge)
    }

    @Test fun anUnknownLengthStreamStopsOneBytePastTheLimitAndLeavesNoPartialFile() = runBlocking {
        val target = temp.newFile()
        val source = object : InputStream() {
            var total = 0
            override fun read() = error("one byte at a time")
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                assertTrue(length <= 64 * 1024)
                total += length
                return length
            }
        }
        assertEquals(100_001L, copyAttachment(source, target, 100_000))
        assertEquals(100_001, source.total)
        assertFalse(target.exists())
        val bytes = byteArrayOf(4, 5, 6)
        assertEquals(3L, copyAttachment(bytes.inputStream(), target, 3))
        assertTrue(bytes.contentEquals(target.readBytes()))
    }

    @Test fun cancellingMidCopyStopsAtTheNextChunkAndDeletesThePartialFile() = runBlocking {
        val target = temp.newFile()
        var reads = 0
        val copying = launch {
            val owner = coroutineContext.job
            val source = object : InputStream() {
                override fun read() = error("one byte at a time")
                override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                    reads++
                    owner.cancel()
                    return length
                }
            }
            copyAttachment(source, target, 500_000)
        }
        copying.join()
        assertTrue(copying.isCancelled)
        assertEquals(1, reads)
        assertFalse(target.exists())
    }

    private fun photo(name: String) = PickedFile(temp.root.upload(name, "image/jpeg", byteArrayOf(1)), "file:///$name")

    /** A reader that hands each name back as a photo once [gate] opens, as a slow paste does. */
    private fun slowReader(gate: CompletableDeferred<Unit>): suspend (String) -> Picked = { name ->
        gate.await()
        Picked.Ok(photo(name))
    }

    @Test fun twoReadsAtOnceNeverPassFourPhotos() = runBlocking {
        val files = ComposerFiles(limit = 4)
        files.picked = listOf(photo("a"), photo("b"), photo("c"))
        val gate = CompletableDeferred<Unit>()
        val outcomes = mutableListOf<ComposerFiles.Outcome>()
        // A paste and a keyboard GIF, both started before either read ends.
        val first = files.add(this, listOf("paste"), photos = true, read = slowReader(gate)) { outcomes += it }
        val second = files.add(this, listOf("gif"), photos = true, read = slowReader(gate)) { outcomes += it }
        assertEquals(0, files.photoRoom)
        // The second found no slot: it reads nothing and says one photo did not fit.
        assertNull(second)
        assertEquals(1, outcomes.single().dropped)
        gate.complete(Unit)
        first!!.join()
        assertEquals(listOf("a", "b", "c", "paste"), files.picked.map { it.file.name })
        assertEquals(0, files.preparingPhotos)
    }

    @Test fun picturesPastTheRoomAreCountedAsDropped() = runBlocking {
        val files = ComposerFiles(limit = 4)
        files.picked = listOf(photo("a"), photo("b"))
        var outcome: ComposerFiles.Outcome? = null
        files.add(this, listOf("1", "2", "3"), photos = true, read = { Picked.Ok(photo(it)) }) { outcome = it }!!.join()
        assertEquals(listOf("a", "b", "1", "2"), files.picked.map { it.file.name })
        assertEquals(1, outcome!!.dropped)
    }

    @Test fun aDraftRestoredDuringAReadKeepsTheLimit() = runBlocking {
        val files = ComposerFiles(limit = 4)
        val gate = CompletableDeferred<Unit>()
        var outcome: ComposerFiles.Outcome? = null
        val reading = files.add(this, listOf("paste"), photos = true, read = slowReader(gate)) { outcome = it }!!
        files.picked = listOf(photo("a"), photo("b"), photo("c"), photo("d"))
        gate.complete(Unit)
        reading.join()
        assertEquals(4, files.picked.size)
        assertEquals(1, outcome!!.dropped)
    }

    @Test fun sendWaitsUntilAPictureIsRead() = runBlocking {
        val files = ComposerFiles(limit = 4)
        val gate = CompletableDeferred<Unit>()
        val reading = files.add(this, listOf("paste"), photos = true, read = slowReader(gate))!!
        // Held before the read even starts: a Send tapped now must wait.
        assertTrue(files.preparing)
        yield()
        assertTrue(files.preparing)
        assertTrue(files.picked.isEmpty())
        gate.complete(Unit)
        reading.join()
        // Once Send can go, the picture is already with the message.
        assertFalse(files.preparing)
        assertEquals(listOf("paste"), files.picked.map { it.file.name })
    }

    @Test fun aFileReadHoldsSendButNoPhotoSlot() = runBlocking {
        val files = ComposerFiles(limit = 4)
        val gate = CompletableDeferred<Unit>()
        val reading = files.add(this, listOf("notes.pdf"), photos = false, read = { gate.await(); Picked.Refused(7) })!!
        assertTrue(files.preparing)
        assertEquals(4, files.photoRoom)
        var refused: Int? = null
        gate.complete(Unit)
        reading.join()
        assertFalse(files.preparing)
        assertTrue(files.picked.isEmpty())
        files.add(this, listOf("x"), photos = false, read = { Picked.Refused(9) }) { refused = it.refused }!!.join()
        assertEquals(9, refused)
    }

    @Test fun aCancelledReadGivesItsSlotsBack() = runBlocking {
        val files = ComposerFiles(limit = 4)
        val reading = files.add(this, listOf("paste", "gif"), photos = true, read = slowReader(CompletableDeferred()))!!
        assertEquals(2, files.photoRoom)
        reading.cancel()
        reading.join()
        assertEquals(4, files.photoRoom)
        assertFalse(files.preparing)
    }

    @Test fun aVideoTakesAPhotosSlot() {
        val files = ComposerFiles(limit = 4)
        files.picked = listOf(photo("a"), PickedFile(temp.root.upload("b.mp4", "video/mp4", byteArrayOf(1)), ""))
        assertEquals(2, files.photoRoom)
    }

    @Test fun aLongerVideoIsCompressedMoreUntilItIsTooLong() {
        assertEquals(VideoQuality(720, 5_000_000), videoQuality(10_000))
        assertEquals(720, videoQuality(90_000)?.shortSide)
        assertEquals(480, videoQuality(100_000)?.shortSide)
        assertEquals(480, videoQuality(280_000)?.shortSide)
        assertNull(videoQuality(290_000))
        assertNull(videoQuality(0))
        for (seconds in 30L..280L step 10) {
            val bits = (videoQuality(seconds * 1000)!!.bitrate + 128_000L) * seconds
            assertTrue(bits / 8 < VIDEO_BYTES)
        }
    }
}
