package cc.romeos.mobile.chat

import java.io.File
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.ast.getTextInNode
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.parser.CancellationToken
import org.intellij.markdown.parser.MarkdownParser
import org.junit.Assert.assertEquals
import org.junit.Test

/** The same links as the iOS app's `AppLinks.chatLink` tests, for the files a reply links to. */
class ChatLinksTest {
    private val origin = "https://me.romeos.cc"

    private fun link(text: String, origin: String? = this.origin) = ChatLinks.classify(text, origin)

    private fun file(link: String, name: String, logical: String? = null) = ChatLink.File(LinkedFile(link, name, logical))

    @Test fun sharedMarkdownFileLinks() {
        val parser = MarkdownParser(GFMFlavourDescriptor(), cancellationToken = CancellationToken.NonCancellable)
        val examples = File("../../tests/fixtures/chat-links.md").readText().trim().split("\n\n")
        for (example in examples) {
            val expected = example.substringBefore('\n').removeSurrounding("<!-- ", " -->")
            val source = example.substringAfter('\n')
            val content = LinkTargets.prepare(source)
            if (expected == "unchanged" || expected.startsWith("prepare ")) {
                assertEquals(source, if (expected == "unchanged") source else expected.removePrefix("prepare "), content)
                continue
            }
            val links = mutableListOf<String>()
            fun visit(node: ASTNode) {
                if (node.type == MarkdownElementTypes.INLINE_LINK) {
                    val target = node.children.firstOrNull { it.type == MarkdownElementTypes.LINK_DESTINATION } ?: return
                    val href = target.getTextInNode(content).toString()
                    links += when (val result = link(href)) {
                        is ChatLink.File -> result.file.link
                        ChatLink.UnopenableFile -> "blocked"
                        ChatLink.Other -> if (href.startsWith("https://") || href.startsWith("http://")) "external" else "system $href"
                        else -> "unexpected $href"
                    }
                } else {
                    node.children.forEach(::visit)
                }
            }
            visit(parser.buildMarkdownTreeFromString(content as CharSequence))
            val actual = links.joinToString(" ").ifEmpty { "none" }
            assertEquals(source, expected, actual)
        }
    }

    @Test fun aSpacedPathKeepsTheLabelAndSurroundingText() {
        val content = LinkTargets.prepare("Open [the plan](/projects/my report.md).")
        val parser = MarkdownParser(GFMFlavourDescriptor(), cancellationToken = CancellationToken.NonCancellable)
        val paragraph = parser.buildMarkdownTreeFromString(content as CharSequence).children.single()
        val inline = paragraph.children.single { it.type == MarkdownElementTypes.INLINE_LINK }
        val label = inline.children.single { it.type == MarkdownElementTypes.LINK_TEXT }
        assertEquals("Open ", content.substring(0, inline.startOffset))
        assertEquals("[the plan]", label.getTextInNode(content).toString())
        assertEquals(".", content.substring(inline.endOffset))
        val target = inline.children.single { it.type == MarkdownElementTypes.LINK_DESTINATION }
        assertEquals(
            file("/api/projects/asset?path=projects/my%20report.md", "my report.md", "projects/my report.md"),
            link(target.getTextInNode(content).toString()),
        )
    }

    @Test fun preparingLinksPreservesCodeAndTitles() {
        val example = "[file](<https://me.romeos.cc/projects/a.md>)"
        for (marker in listOf("`", "``", "```", "~~~")) {
            val code = "$marker\n$example\n$marker"
            assertEquals(code, LinkTargets.prepare(code))
        }
        assertEquals("[file](https://me.romeos.cc/projects/a.md)", LinkTargets.prepare(example))
        val fence = "```kotlin\nval marker = \"```\"\n[file](/projects/a b.md)\n````"
        assertEquals("$fence\n[file](</projects/a b.md>)", LinkTargets.prepare("$fence\n[file](/projects/a b.md)"))
        val title = "[file](/projects/a.md \"Click ) here\")"
        assertEquals(title, LinkTargets.prepare(title))
        assertEquals("[incomplete](<https://me.romeos.cc/a>", LinkTargets.prepare("[incomplete](<https://me.romeos.cc/a>"))
    }

    @Test fun projectAndMemoryPathsAreFilesReadWithTheSession() {
        assertEquals(
            file("/api/projects/asset?path=projects/default/my%20report.md", "my report.md", "projects/default/my report.md"),
            link("/projects/default/my%20report.md"),
        )
        assertEquals(
            file("/api/projects/asset?path=projects/a/%E6%8A%A5%E5%91%8A.pdf", "报告.pdf", "projects/a/报告.pdf"),
            link("https://me.romeos.cc/projects/a/%E6%8A%A5%E5%91%8A.pdf"),
        )
        // A folder is resolved before it downloads.
        assertEquals(file("/api/memory/asset?path=memory/journal", "journal", "memory/journal"), link("/memory/journal/"))
        // A `+` stays a `+` on the server.
        assertEquals(
            file("/api/projects/asset?path=projects/demo/C%2B%2B%20notes.md", "C++ notes.md", "projects/demo/C++ notes.md"),
            link("/projects/demo/C%2B%2B%20notes.md"),
        )
        assertEquals(file("/api/projects/asset?path=projects/a/b.csv", "b.csv", "projects/a/b.csv"), link("/projects/a/b.csv", origin = null))
    }

    @Test fun markdownAngleBracketsWrapTheFileDestination() {
        assertEquals(
            file("/api/projects/asset?path=projects/default/squares.md", "squares.md", "projects/default/squares.md"),
            link("</projects/default/squares.md>"),
        )
        assertEquals(link("/memory/my%20notes.md"), link("<$origin/memory/my notes.md>"))
        assertEquals(ChatLink.Other, link("<https://example.com/projects/default/squares.md>"))
        assertEquals(ChatLink.Other, link("</projects/default/squares.md"))
    }

    @Test fun attachmentsOpenOnlyFromTheServerWithTheStoredType() {
        val link = "/api/assets/0123456789abcdef0123456789abcdef.pdf"
        val name = "旅行计划 2026.pdf"
        assertEquals(LinkedFile(link, name), ChatLinks.attachment(Upload(name, link)))
        assertEquals(LinkedFile("/api/projects/asset?path=projects/notes", "notes", "projects/notes"),
            ChatLinks.attachment(Upload("notes", "/projects/notes")))
        assertEquals(FileOpening.Share, ChatLinks.attachment(Upload("report.pdf", "/projects/report.html"))?.opening)
        assertEquals(link.substringAfterLast('/'), ChatLinks.attachment(Upload("../report.pdf", link))?.name)
        for (other in listOf("", "file:///projects/report.pdf", "content://picker/1", "https://example.org/report.pdf")) {
            assertEquals(null, ChatLinks.attachment(Upload(name, other)))
        }
    }

    @Test fun attachmentNamesFitTheCacheInUtf8Bytes() {
        val asset = "0123456789abcdef0123456789abcdef.pdf"
        val link = "/api/assets/$asset"
        val fits = "报".repeat(83) + "01.pdf"
        val tooLong = "报".repeat(84) + ".pdf"
        assertEquals(fits, ChatLinks.attachment(Upload(fits, link))?.name)
        assertEquals(asset, ChatLinks.attachment(Upload(tooLong, link))?.name)
    }

    @Test fun aStoredAssetIsAFile() {
        val stored = "0123456789abcdef0123456789abcdef.png"
        assertEquals(file("/api/assets/$stored", stored), link("/api/assets/$stored"))
        assertEquals(file("/api/assets/$stored", stored), link("https://me.romeos.cc/api/assets/$stored?w=900"))
        assertEquals(ChatLink.Page("https://me.romeos.cc/api/assets/a/b.png"), link("/api/assets/a/b.png"))
    }

    @Test fun aPathOnTheInstancesDiskIsTheProjectOrMemoryFileItNames() {
        val budget = file("/api/projects/asset?path=projects/demo/budget.csv", "budget.csv", "projects/demo/budget.csv")
        assertEquals(budget, link("/home/rome/.rome/default/projects/demo/budget.csv"))
        assertEquals(budget, link("file:///home/rome/.rome/default/projects/demo/budget.csv"))
        assertEquals(budget, link("/rome-home/.rome/default/projects/demo/budget.csv"))
        assertEquals(budget, link("https://me.romeos.cc/rome-home/.rome/default/projects/demo/budget.csv"))
        assertEquals(file("/api/memory/asset?path=memory/notes.md", "notes.md", "memory/notes.md"), link("file:///Users/lin/.rome/work/memory/notes.md"))
        assertEquals(ChatLink.UnopenableFile, link("/tmp/run.log"))
        assertEquals(ChatLink.UnopenableFile, link("/Users/lin/Desktop/a.csv"))
        assertEquals(ChatLink.UnopenableFile, link("file:///etc/hosts"))
        assertEquals(ChatLink.UnopenableFile, link("/home/rome/.rome/default/projects"))
    }

    @Test fun anAppsPageNamesTheAppAndThePageOfItPastItsFirst() {
        assertEquals(ChatLink.App("habits", "https://me.romeos.cc/apps/habits"), link("/apps/habits"))
        assertEquals(ChatLink.App("habits", "https://me.romeos.cc/apps/habits/"), link("/apps/habits/"))
        assertEquals(ChatLink.App("habits", "https://me.romeos.cc/full/apps/habits"), link("https://me.romeos.cc/full/apps/habits"))
        assertEquals(
            ChatLink.App("habits", "https://me.romeos.cc/apps/habits/week/48?x=1#top", "https://me.romeos.cc/full/apps/habits/week/48?x=1#top"),
            link("/apps/habits/week/48?x=1#top"),
        )
        // A Store app's id is one encoded segment.
        assertEquals(ChatLink.App("@alice/meals", "https://me.romeos.cc/apps/%40alice%2Fmeals"), link("/apps/%40alice%2Fmeals"))
        // The launcher itself, and an app's API, are pages.
        assertEquals(ChatLink.Page("https://me.romeos.cc/apps"), link("/apps"))
        assertEquals(ChatLink.Page("https://me.romeos.cc/api/apps/habits/icon"), link("/api/apps/habits/icon"))
        assertEquals(ChatLink.App("habits", null), link("/apps/habits", origin = null))
        assertEquals(ChatLink.Other, link("https://example.com/apps/habits"))
    }

    @Test fun otherLinksOpenAsTheSystemOpensThem() {
        assertEquals(ChatLink.Page("https://me.romeos.cc/settings/models"), link("/settings/models"))
        assertEquals(ChatLink.Page("https://me.romeos.cc/projects"), link("/projects"))
        assertEquals(ChatLink.Other, link("/settings/models", origin = null))
        assertEquals(ChatLink.Other, link("https://example.com/projects/a.pdf"))
        assertEquals(ChatLink.Other, link("http://me.romeos.cc/projects/a.pdf"))
        assertEquals(ChatLink.Other, link("mailto:a@b.c"))
        assertEquals(ChatLink.Other, link("//example.com/a.pdf"))
    }

    @Test fun previewsTextFromChatLinksAndAttachments() {
        assertEquals(FileOpening.Markdown, (link("/projects/plan.MD") as ChatLink.File).file.opening)
        assertEquals(FileOpening.Markdown, (link("/memory/plan.markdown") as ChatLink.File).file.opening)
        assertEquals(FileOpening.Markdown, ChatLinks.attachment(Upload("notes.md", "/api/assets/123.md"))?.opening)
        for (name in listOf("log.TXT", "script.py", "data.json", "table.csv", "README")) {
            assertEquals(FileOpening.Text, LinkedFile("/api/assets/$name", name).opening)
        }
        val file = LinkedFile("/api/assets/report", "report.bin", mimeType = "text/markdown; charset=utf-8")
        assertEquals(FileOpening.Markdown, file.opening)
        assertEquals(FileOpening.Share, file.copy(name = "report.SVG").opening)
        assertEquals(FileOpening.Share, file.copy(name = "page.md", mimeType = "text/html").opening)
    }

    @Test fun mediaLinksStreamWhileOfficeStillUsesAnotherApp() {
        for (ext in listOf("mp3", "m4a", "AAC", "wav", "ogg", "flac", "opus")) {
            val audio = (link("/memory/music.$ext") as ChatLink.File).file
            assertEquals(FileOpening.Audio, audio.opening)
            assertEquals(true, audio.streaming)
        }
        for (ext in listOf("MP4", "mov", "webm", "m4v", "mkv")) {
            assertEquals(FileOpening.Video, (link("/projects/movie.$ext") as ChatLink.File).file.opening)
        }
        for (ext in listOf("docx", "xlsx", "pptx", "xls", "doc", "zip")) {
            val other = (link("/api/assets/name.$ext") as ChatLink.File).file
            assertEquals(FileOpening.View, other.opening)
            assertEquals(false, other.streaming)
        }
        assertEquals(FileOpening.Pdf, ChatLinks.attachment(Upload("plan.PDF", "/api/assets/123.pdf"))?.opening)
    }

    @Test fun opensByWhatTheFileIs() {
        assertEquals(FileOpening.Picture, LinkedFile("/api/assets/a.JPG", "a.JPG").opening)
        assertEquals(FileOpening.Pdf, LinkedFile("/api/assets/a.pdf", "a.pdf").opening)
        assertEquals(FileOpening.Video, LinkedFile("/api/assets/a.mp4", "a.mp4").opening)
        assertEquals(FileOpening.Share, LinkedFile("/api/assets/a.html", "a.html").opening)
        assertEquals(FileOpening.Share, LinkedFile("/api/assets/a.svg", "a.svg").opening)
    }

    /** The same links as the iOS app's `connectionLinksOpenTheAppsOwnPages`. */
    @Test fun connectionLinksOpenTheAppsOwnPages() {
        assertEquals(ChatLink.Connections(), link("/settings/connections"))
        assertEquals(ChatLink.Connections(), link("/settings/connections/"))
        assertEquals(ChatLink.Connections("microsoft"), link("/settings/connections/microsoft"))
        assertEquals(ChatLink.Connections("github_app"), link("https://me.romeos.cc/settings/connections/github_app?from=brief"))
        assertEquals(ChatLink.Connections("composio:notion"), link("/settings/connections/composio%3Anotion"))
        assertEquals(ChatLink.Connections("a/b"), link("/settings/connections/a%2Fb"))
        assertEquals(ChatLink.Connections("microsoft"), link("/settings/connections/microsoft", origin = null))
        // What only the web has stays a page.
        for (path in listOf("/settings/connections/app-keys", "/settings/connections/a/b", "/settings", "/routines")) {
            assertEquals(ChatLink.Page("https://me.romeos.cc$path"), link(path))
        }
        assertEquals(ChatLink.Other, link("https://example.com/settings/connections/microsoft"))
    }

    @Test fun encodesStrictlyAndDecodesAsUtf8() {
        assertEquals("projects/C%2B%2B/a%2Bb.md", ChatLinks.strict("projects/C++/a+b.md"))
        assertEquals("a+b 报告%zz", ChatLinks.decode("a+b%20%E6%8A%A5%E5%91%8A%zz"))
    }

    /** The same hrefs as the iOS app's `TaskLink` tests. */
    @Test fun aTaskLinkNamesItsTaskChat() {
        assertEquals("abc-123", TaskLinks.chatId("#rome-task=abc-123"))
        assertEquals("a/b c", TaskLinks.chatId("#rome-task=a%2Fb%20c"))
        assertEquals("a+b", TaskLinks.chatId("#rome-task=a+b"))
        // Another page's fragment, no id, or an id that does not decode is no task link.
        assertEquals(null, TaskLinks.chatId("https://example.com/#rome-task=c1"))
        assertEquals(null, TaskLinks.chatId("#rome-task="))
        assertEquals(null, TaskLinks.chatId("#rome-task=%E0%A4%A"))
        assertEquals(null, TaskLinks.chatId("#rome-task=%FF"))
        assertEquals(null, TaskLinks.chatId(null))
        // It opens the task chat, not a page; a broken one reads as any other link.
        assertEquals(ChatLink.Task("c1"), link("#rome-task=c1"))
        assertEquals(ChatLink.Other, link("#rome-task="))
    }

    @Test fun findsTheTaskChatsATextLinksTo() {
        val text = "On it: [Flights](#rome-task=c1) and [Hotels](#rome-task=c2), not [a page](https://example.com) or [c1 again](#rome-task=c1)."
        assertEquals(setOf("c1", "c2"), TaskLinks.ids(text))
        assertEquals(emptySet<String>(), TaskLinks.ids("No links here"))
        assertEquals(setOf("a b"), TaskLinks.ids("[x](#rome-task=a%20b)\n[y](#rome-task=%E0%A4%A)"))
    }
}
