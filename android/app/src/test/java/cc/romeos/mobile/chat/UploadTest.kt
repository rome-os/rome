package cc.romeos.mobile.chat

import org.junit.Assert.assertEquals
import org.junit.Test

class UploadTest {
    private val asset = "/api/assets/0123456789abcdef0123456789abcdef.pdf"

    @Test fun splitsTheServersListAtTheEnd() {
        val (text, uploads) = Upload.split("Here\n\n- File 1: [a.pdf](<$asset>)\n- File 2: [b.png](</projects/x/b.png>)")
        assertEquals("Here", text)
        assertEquals(listOf("a.pdf", "b.png"), uploads.map { it.name })
    }

    @Test fun keepsALookalikeThatIsNotTheServers() {
        val written = "Here\n- File 1: [a.pdf](<$asset>)"
        assertEquals(written to emptyList<Upload>(), Upload.split(written))
        val elsewhere = "\n- File 1: [a.pdf](<https://evil.example/a.pdf>)"
        assertEquals(elsewhere to emptyList<Upload>(), Upload.split(elsewhere))
    }

    @Test fun aMessageOfFilesAloneHasNoText() {
        assertEquals("", Upload.split("- File 1: [a.pdf](<$asset>)").first)
    }
}
