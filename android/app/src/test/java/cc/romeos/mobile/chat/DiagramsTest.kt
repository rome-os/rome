package cc.romeos.mobile.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DiagramsTest {
    private val chart = "graph TD\n  A --> B"

    @Test fun aClosedMermaidFenceIsADiagram() {
        assertEquals(chart, Diagrams.source("mermaid", chart, closed = true))
        assertEquals(chart, Diagrams.source(" Mermaid  ", chart, closed = true))
        assertEquals(chart, Diagrams.source("mermaid title", chart, closed = true))
    }

    @Test fun aFenceStillBeingWrittenStaysCode() {
        assertNull(Diagrams.source("mermaid", chart, closed = false))
    }

    @Test fun anotherFenceOrAnEmptyOneStaysCode() {
        assertNull(Diagrams.source("text", chart, closed = true))
        assertNull(Diagrams.source("mermaidish", chart, closed = true))
        assertNull(Diagrams.source("", chart, closed = true))
        assertNull(Diagrams.source("mermaid", "  \n", closed = true))
    }

    @Test fun aDrawingIsKeptPerSourceAndPalette() {
        val light = Diagrams.key(chart, "--pele-bg:#e8e1d7")
        assertEquals(32, light.length)
        assertEquals(light, Diagrams.key(chart, "--pele-bg:#e8e1d7"))
        assertNotEquals(light, Diagrams.key(chart, "--pele-bg:#272320"))
        assertNotEquals(light, Diagrams.key("$chart\n  B --> C", "--pele-bg:#e8e1d7"))
    }

    @Test fun aFileNameCarriesTheDiagramsSize() {
        val key = Diagrams.key(chart, "")
        val name = Diagrams.fileName(key, 540, 152)
        assertEquals(Triple(key, 540, 152), Diagrams.parseFileName(name))
        assertNull(Diagrams.parseFileName("$name.part"))
        assertNull(Diagrams.parseFileName("$key-0x152.png"))
        assertNull(Diagrams.parseFileName("other.png"))
    }

    @Test fun aPaletteIsPelesVariables() {
        assertEquals(
            "--pele-bg:#e8e1d7;--pele-fg:#1a130f",
            Diagrams.theme(linkedMapOf("bg" to Diagrams.css(0xFFE8E1D7.toInt()), "fg" to Diagrams.css(0xFF1A130F.toInt()))),
        )
        assertEquals("rgba(255,255,255,0.502)", Diagrams.css(0x80FFFFFF.toInt()))
    }
}
