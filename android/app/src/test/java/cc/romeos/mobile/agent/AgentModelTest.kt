package cc.romeos.mobile.agent

import cc.romeos.mobile.chat.FileOpening
import cc.romeos.mobile.net.ChatOutput
import cc.romeos.mobile.net.ConciergeChatWork
import cc.romeos.mobile.net.PendingCheck
import cc.romeos.mobile.net.RoutineTrigger
import cc.romeos.mobile.net.TaskDto
import cc.romeos.mobile.net.TaskGroup
import cc.romeos.mobile.net.TaskRow
import cc.romeos.mobile.net.TaskSchedule
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentModelTest {
    private fun obj(text: String) = Json.parseToJsonElement(text) as JsonObject

    @Test fun activityLines() {
        assertNull(ActivityLine.of(null))
        assertNull(ActivityLine.of(obj("""{"kind":"idle"}""")))
        assertNull(ActivityLine.of(obj("""{"kind":"later-kind"}""")))
        assertEquals(ActivityLine.Known("needsYou", busy = false), ActivityLine.of(obj("""{"kind":"needsYou"}""")))
        assertEquals(ActivityLine.Known("searchingWeb", busy = true), ActivityLine.of(obj("""{"kind":"tool","tool":"searchingWeb"}""")))
        // A tool this version does not know reads as working.
        assertEquals(ActivityLine.Known("working", busy = true), ActivityLine.of(obj("""{"kind":"tool","tool":"newTool"}""")))
        assertEquals(ActivityLine.Tasks("Book a table", 2), ActivityLine.of(obj("""{"kind":"tasks","title":"Book a table","more":2}""")))
    }

    private val task = TaskRow.Task(TaskDto("t1", "Plan"), null, null)

    @Test fun groupsGoInPanelOrderAndTheDotFollowsNeedsYou() {
        val groups = listOf(
            TaskGroup("ended", listOf(task), 1, null),
            TaskGroup("needs_you", listOf(task), null, null),
            TaskGroup("active", emptyList(), null, null),
            TaskGroup("unknown", listOf(task), null, null),
        )
        assertEquals(listOf("needs_you", "ended"), TaskGroups.ordered(groups).map { it.key })
        assertTrue(TaskGroups.needsYou(groups))
        assertFalse(TaskGroups.needsYou(groups.filter { it.key != "needs_you" }))
    }

    @Test fun rowMenus() {
        assertEquals(listOf(TaskAction.Done, TaskAction.Stop), TaskListStore.actions(task))
        assertEquals(listOf(TaskAction.Stop), TaskListStore.actions(task.copy(schedule = TaskSchedule("09:00"))))
        assertEquals(emptyList<TaskAction>(), TaskListStore.actions(task.copy(task = TaskDto("t1", status = "ended"))))
        assertEquals(listOf(TaskAction.Cancel), TaskListStore.actions(TaskRow.Check(PendingCheck("c1"))))
        val routine = TaskRow.Routine("r1", "Digest", RoutineTrigger(), enabled = false, null, null, null, null)
        assertEquals(listOf(TaskAction.Resume, TaskAction.Delete), TaskListStore.actions(routine))
        assertEquals("routine:r1", TaskListStore.key(routine))
    }

    @Test fun aFollowIsNamedByItsTarget() {
        val follow = TaskRow.Follow("github", "GitHub", "rome-os/rome", "active", emptyList(), null, null)
        assertEquals("rome-os/rome", TaskRows.title(follow))
    }

    @Test fun aFollowWithNoTargetIsNamedByItsService() {
        val calendar = TaskRow.Follow("calendar", "iPhone Calendar", "", "active", emptyList(), null, null)
        assertEquals("iPhone Calendar", TaskRows.title(calendar))
        assertEquals("iPhone Calendar", ConciergeChatWork.Follow("calendar", "iPhone Calendar", "").name)
        assertEquals("Gmail · me@example.com", ConciergeChatWork.Follow("gmail", "Gmail", "me@example.com").name)
    }

    @Test fun thumbnailAddressesCarryTheWidth() {
        assertEquals(
            "https://r.example/api/chat/sessions/c1/outputs/o1/thumbnail?w=160",
            Outputs.thumbnailAddress("https://r.example/", "/api/chat/sessions/c1/outputs/o1/thumbnail"),
        )
        assertEquals(
            "https://r.example/api/chat/sessions/c1/outputs/o1/thumbnail?v=3&w=160",
            Outputs.thumbnailAddress("https://r.example", "/api/chat/sessions/c1/outputs/o1/thumbnail?v=3"),
        )
        assertNull(Outputs.thumbnailAddress("https://r.example", "https://evil.example/x.png"))
        assertNull(Outputs.thumbnailAddress("https://r.example", "//evil.example/api/x"))
    }

    @Test fun outputTypesAndTitles() {
        fun out(name: String, kind: String? = null) = ChatOutput(id = name, name = name, fileKind = kind)
        assertEquals(OutputType.Document, OutputType.of(out("report.pdf", "pdf")))
        assertEquals(OutputType.Document, OutputType.of(out("notes.md")))
        assertEquals(OutputType.Spreadsheet, OutputType.of(out("costs.csv")))
        assertEquals(OutputType.Page, OutputType.of(out("site.html")))
        assertEquals(OutputType.Picture, OutputType.of(out("map.png", "image")))
        assertEquals(OutputType.Code, OutputType.of(out("script.py")))
        assertEquals(OutputType.File, OutputType.of(out("data.bin")))
        assertTrue(OutputType.Video.media)
        assertEquals("Trip plan final.md", Outputs.title("trip-plan_final.md"))
    }

    @Test fun opensServedOutputsByNameAndMetadata() {
        val row = ChatOutput("1", name = "plan.md", contentUrl = "/api/chat/sessions/a/outputs/1/content")
        assertEquals(FileOpening.Markdown, Outputs.linkedFile(row)?.opening)
        assertEquals(FileOpening.Text, Outputs.linkedFile(row.copy(name = "data.custom", fileKind = "text"))?.opening)
        assertEquals(FileOpening.Share, Outputs.linkedFile(row.copy(name = "site.html", fileKind = "text"))?.opening)
        assertEquals(FileOpening.Pdf, Outputs.linkedFile(row.copy(name = "report.pdf"))?.opening)
        val unknown = row.copy(name = "output")
        assertEquals(FileOpening.Picture, Outputs.linkedFile(unknown.copy(fileKind = "image"))?.opening)
        assertEquals(FileOpening.Pdf, Outputs.linkedFile(unknown.copy(mimeType = "application/pdf"))?.opening)
        assertEquals(FileOpening.Audio, Outputs.linkedFile(unknown.copy(fileKind = "audio"))?.opening)
        assertEquals(FileOpening.Video, Outputs.linkedFile(unknown.copy(mimeType = "video/mp4; codecs=avc1"))?.opening)
        assertEquals(FileOpening.Share, Outputs.linkedFile(unknown.copy(fileKind = "image", mimeType = "image/svg+xml"))?.opening)
        assertNull(Outputs.linkedFile(row.copy(missing = true)))
        assertNull(Outputs.linkedFile(row.copy(contentUrl = "https://other.example/plan.md")))
    }

    /**
     * A picture opens among the pictures the list shows, in its order, at the one tapped;
     * a file that is not a picture the viewer shows (a document, an SVG, one that went) is no page.
     */
    @Test fun aPictureOpensAmongTheListsPictures() {
        val origin = "https://r.example"
        fun out(id: String, name: String, mime: String, missing: Boolean = false, thumb: Boolean = true) = ChatOutput(
            id, kind = "shown", name = name, mimeType = mime, missing = missing,
            contentUrl = if (missing) null else "/api/chat/sessions/c1/outputs/$id/content",
            thumbnailUrl = if (thumb) "/api/chat/sessions/c1/outputs/$id/thumbnail" else null,
        )
        val rows = listOf(
            out("a", "plan.md", "text/markdown"),
            out("b", "hotel.jpg", "image/jpeg"),
            out("c", "logo.svg", "image/svg+xml"),
            out("d", "gone.png", "image/png", missing = true),
            out("e", "map.png", "image/png"),
            out("f", "kitchen.webp", "image/webp", thumb = false),
        )
        val (pictures, start) = Outputs.gallery(rows[4], rows, origin, 34)!!
        assertEquals(1, start)
        assertEquals(listOf("hotel.jpg", "map.png", "kitchen.webp"), pictures.map { it.name })
        // Each page shows its file's name at the top, as a file's sheet writes it.
        assertEquals(listOf("Hotel.jpg", "Map.png", "Kitchen.webp"), pictures.map { it.title })
        assertEquals("/api/chat/sessions/c1/outputs/b/content", pictures[0].link)
        // The row's thumbnail shows while the original loads; without one, the original itself.
        assertEquals("$origin/api/chat/sessions/c1/outputs/b/thumbnail?w=${Outputs.THUMB_WIDTH}", pictures[0].thumb)
        assertEquals("$origin/api/chat/sessions/c1/outputs/f/content", pictures[2].thumb)
        assertNull(Outputs.gallery(rows[0], rows, origin, 34))
        assertNull(Outputs.gallery(rows[2], rows, origin, 34))
        assertNull(Outputs.gallery(rows[3], rows, origin, 34))
        // A picture alone is a gallery of one.
        assertEquals(1, Outputs.gallery(rows[1], listOf(rows[1]), origin, 34)?.first?.size)
        // Each opening reads its pages anew: one session for all its pages, a new one for the next.
        val session = pictures.map { it.session }.distinct().single()
        assertNotNull(session)
        assertNotEquals(session, Outputs.gallery(rows[4], rows, origin, 34)!!.first[0].session)
    }

    /** A picture this phone cannot draw is no page: it opens as any other file, with Open in another app. */
    @Test fun aPictureThePhoneCannotDrawIsNoPage() {
        val avif = ChatOutput("a", name = "scene.avif", mimeType = "image/avif", fileKind = "image", contentUrl = "/api/chat/sessions/c1/outputs/a/content")
        val png = ChatOutput("p", name = "map.png", mimeType = "image/png", fileKind = "image", contentUrl = "/api/chat/sessions/c1/outputs/p/content")
        assertTrue(Outputs.isPicture(avif, 31))
        assertFalse(Outputs.isPicture(avif, 30))
        assertNull(Outputs.gallery(avif, listOf(avif, png), "https://r.example", 30))
        assertEquals(listOf("map.png"), Outputs.gallery(png, listOf(avif, png), "https://r.example", 30)?.first?.map { it.name })
    }
}
