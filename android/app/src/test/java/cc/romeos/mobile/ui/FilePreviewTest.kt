package cc.romeos.mobile.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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
}
