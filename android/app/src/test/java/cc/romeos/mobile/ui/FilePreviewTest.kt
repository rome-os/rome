package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FilePreviewTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun keepsSourceAndLeavesTheOriginalForSharing() {
        val file = temp.newFile()
        val text = "# 旅行计划\r\n\r\n  京都 🍵\n"
        file.writeText("\uFEFF$text")
        assertEquals(text, readPreview(file))
        assertEquals("\uFEFF$text", file.readText())
        file.writeText("")
        assertEquals("", readPreview(file))
    }

    @Test fun leavesBinaryInvalidAndOversizedFilesToTheSystem() {
        val file = temp.newFile()
        file.writeBytes(byteArrayOf(0x61, 0, 0x62))
        assertNull(readPreview(file))
        file.writeBytes(byteArrayOf(0xc3.toByte(), 0x28))
        assertNull(readPreview(file))
        file.writeText("a".repeat(1024 * 1024 + 1))
        assertNull(readPreview(file))
    }

    @Test fun longLinesStayBoundedWithoutSplittingEmojiOrCrLf() {
        val text = "a".repeat(4095) + "🍵" + "b".repeat(4094) + "\r\n" + "x".repeat(1_040_000)
        val blocks = plainBlocks(text)
        assertEquals(text, blocks.joinToString(""))
        assertTrue(blocks.all { it.length <= 4096 && !it.last().isHighSurrogate() && !it.endsWith('\r') })
        assertEquals(256, plainBlocks("a".repeat(1024 * 1024)).size)
    }

    @Test fun cleanupLeavesRecentDownloadsAndOtherCachesAlone() {
        val now = System.currentTimeMillis()
        val old = outputFile(temp.root, "file.pdf")
        val recent = outputFile(temp.root, "file.pdf")
        val unrelated = temp.newFile()
        for (file in listOf(old, recent)) {
            file.parentFile!!.mkdirs()
            file.writeText(file.name)
        }
        old.parentFile!!.setLastModified(now - 25 * 60 * 60 * 1000L)
        pruneOutputs(temp.root, now)
        assertFalse(old.exists())
        assertTrue(recent.exists())
        assertTrue(unrelated.exists())
    }
}
