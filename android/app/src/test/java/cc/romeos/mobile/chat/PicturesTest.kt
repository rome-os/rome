package cc.romeos.mobile.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PicturesTest {
    private val origin = "https://me.romeos.cc"
    private val asset = "/api/assets/0123456789abcdef0123456789abcdef.png"

    @Test fun aRepliesPicturesInOrderOnceEach() {
        val text = """
            ![The hotel](https://me.romeos.cc$asset) and ![](https://x.example/a.jpg "title")
            Again: ![The hotel](https://me.romeos.cc$asset)
            ![spaced](<https://x.example/b c.jpg>)
        """.trimIndent()
        val pictures = Pictures.ofMarkdown(text, "Image")
        assertEquals(listOf("https://me.romeos.cc$asset", "https://x.example/a.jpg", "https://x.example/b c.jpg"), pictures.map { it.link })
        assertEquals(listOf("The hotel", "Image", "spaced"), pictures.map { it.name })
        assertEquals(pictures.map { it.link }, pictures.map { it.thumb })
    }

    /** A video or audio file written as an image plays from its tile: the viewer has no page for it. */
    @Test fun aVideoOrRecordingIsNoPicture() {
        val text = "![Clip](/api/assets/a.mp4)\n![b](/api/assets/b.png)\n| ![Memo](</projects/my trip/c.M4A>) |\n```pictures\n![D](https://x.example/d.webm?v=2)\n![e](https://x.example/e.jpg)\n```"
        assertEquals(listOf("/api/assets/b.png", "https://x.example/e.jpg"), Pictures.ofMarkdown(text, "Image").map { it.link })
        assertEquals(FileOpening.Video, ChatLinks.media("/api/assets/a.mp4"))
        assertEquals(FileOpening.Audio, ChatLinks.media("</projects/my trip/c.M4A>"))
        assertEquals(FileOpening.Audio, ChatLinks.media("$origin/projects/a%20b.mp3#t=5"))
        assertEquals(FileOpening.Video, ChatLinks.media("https://x.example/d.webm?v=2"))
        assertEquals(null, ChatLinks.media("https://x.example/a.png?from=a.mp4"))
        assertEquals(null, ChatLinks.media("/api/assets/a"))
    }

    @Test fun picturesInCodeAreText() {
        val text = "```\n![a](https://x.example/a.jpg)\n```\n`![b](https://x.example/b.jpg)` ![c](https://x.example/c.jpg)\n~~~~\n![d](https://x.example/d.jpg)\n```\n~~~~"
        assertEquals(listOf("https://x.example/c.jpg"), Pictures.ofMarkdown(text, "Image").map { it.link })
    }

    @Test fun opensAtThePictureTappedElseTheFirst() {
        val gallery = listOf(Picture("a", "a", "A"), Picture("b", "b", "B"))
        assertEquals(1, Pictures.start(gallery, "b"))
        assertEquals(0, Pictures.start(gallery, "z"))
    }

    @Test fun addressesThePictureOrItsThumbnail() {
        assertEquals("$origin$asset", Pictures.address(asset, origin, null))
        assertEquals("$origin$asset?w=900", Pictures.address(asset, "$origin/", 900))
        assertEquals("$origin/api/projects/asset?path=projects%2Fdemo%2Fmy%20trip.jpg", Pictures.address("/projects/demo/my trip.jpg", origin, null))
        assertEquals("$origin/api/projects/asset?path=projects%2Fa.jpg&w=320", Pictures.address("/projects/a.jpg", origin, 320))
        assertEquals("content://media/1", Pictures.address("content://media/1", origin, 900))
        assertEquals("https://x.example/a.jpg", Pictures.address("https://x.example/a.jpg", origin, 900))
        assertEquals(asset, Pictures.address(asset, null, 900))
    }

    @Test fun onlyTheInstancesShrinkingRoutesTakeAWidth() {
        assertEquals("$origin$asset?w=2048", Pictures.sized("$origin$asset", origin, 2048))
        assertEquals("$origin/api/memory/asset?path=a.png&w=2048", Pictures.sized("$origin/api/memory/asset?path=a.png", origin, 2048))
        assertEquals("$origin/api/projects/asset?path=a.png&w=320", Pictures.sized("$origin/api/projects/asset?path=a.png&w=320", origin, 2048))
        assertEquals("$origin/api/files/a.png", Pictures.sized("$origin/api/files/a.png", origin, 2048))
        assertEquals("https://x.example$asset", Pictures.sized("https://x.example$asset", origin, 2048))
    }

    /** The viewer shows a smaller copy of a large picture only where its own route serves one. */
    @Test fun onlyAnAssetRouteMakesTheViewerACopy() {
        assertTrue(Pictures.makesCopies("$origin$asset", origin))
        assertTrue(Pictures.makesCopies("$origin/api/projects/asset?path=projects%2Fa.jpg", origin))
        assertFalse(Pictures.makesCopies("$origin/api/chat/sessions/c1/outputs/o2/content", origin))
        assertFalse(Pictures.makesCopies("https://x.example/a.jpg", origin))
        assertFalse(Pictures.makesCopies("$origin$asset", null))
    }

    /** What the viewer draws: by the type, else by the name; AVIF from Android 12. */
    @Test fun theViewerDrawsWhatThePhoneDecodes() {
        assertTrue(Pictures.drawable("image/jpeg", "a.jpg", 28))
        assertTrue(Pictures.drawable(null, "a.HEIC", 28))
        assertTrue(Pictures.drawable("application/octet-stream", "a.bmp", 28))
        assertTrue(Pictures.drawable("image/avif", "a.avif", 31))
        assertFalse(Pictures.drawable("image/avif", "a.avif", 30))
        assertFalse(Pictures.drawable(null, "a.avif", 30))
        assertFalse(Pictures.drawable("image/tiff", "a.tiff", 36))
        assertFalse(Pictures.drawable("image/svg+xml", "a.svg", 36))
        assertFalse(Pictures.drawable(null, "notes", 36))
    }

    @Test fun theInstancesOwnPictures() {
        assertTrue(Pictures.isInstance("$origin$asset", origin))
        assertFalse(Pictures.isInstance("https://me.romeos.cc.evil.example/a.png", origin))
        assertFalse(Pictures.isInstance("content://media/1", origin))
        assertFalse(Pictures.isInstance("$origin$asset", null))
    }

    @Test fun aLargeStillShowsACopyFirst() {
        val big = Pictures.ORIGINAL_MAX_BYTES + 1
        assertTrue(Pictures.isLarge(big, "image/jpeg"))
        assertTrue(Pictures.isLarge(big, null))
        assertFalse(Pictures.isLarge(big, "image/gif"))
        assertFalse(Pictures.isLarge(big, "image/webp"))
        assertFalse(Pictures.isLarge(Pictures.ORIGINAL_MAX_BYTES, "image/jpeg"))
        assertFalse(Pictures.isLarge(null, "image/jpeg"))
        assertEquals("7.5", Pictures.megabytes(7_864_320))
    }

    @Test fun aSharedPictureIsNamedForWhatItIs() {
        assertEquals("IMG_0001.jpg", Pictures.fileName("IMG_0001.HEIC", "image/jpeg"))
        assertEquals("The hotel.png", Pictures.fileName("The hotel", "image/png"))
        assertEquals("a b c.webp", Pictures.fileName("a/b:c", "image/webp; charset=binary"))
        assertEquals("photo.png", Pictures.fileName("photo.png", null))
        assertEquals("notes.jpg", Pictures.fileName("notes.txt", null))
        assertEquals("Image.jpg", Pictures.fileName("", null))
    }

    @Test fun aPicturesFenceIsASetOfPictures() {
        val body = """
            ![Oʻahu](https://example.com/oahu.jpg) Waikiki and Diamond Head
            not a picture
            ![Fuji](https://x.example/Mount_Fuji_(Japan).jpg)
            ![\[1\] Local]($asset) the instance's own
            ![Plain](http://x.example/a.jpg) not https
            ![Other](javascript:alert) no
        """.trimIndent()
        val set = Pictures.pictureSet("pictures grid", body, origin)!!
        assertEquals(PictureLayout.Grid, set.layout)
        assertEquals(listOf("https://example.com/oahu.jpg", "https://x.example/Mount_Fuji_(Japan).jpg", asset), set.items.map { it.link })
        assertEquals(listOf("Oʻahu", "Fuji", "[1] Local"), set.items.map { it.title })
        assertEquals(listOf("Waikiki and Diamond Head", "", "the instance's own"), set.items.map { it.note })
        assertEquals(PictureLayout.List, Pictures.pictureSet(" pictures list", body, origin)!!.layout)
        assertEquals(PictureLayout.Grid, Pictures.pictureSet("pictures", body, origin)!!.layout)
        assertEquals(null, Pictures.pictureSet("kotlin", body, origin))
        assertEquals(null, Pictures.pictureSet("pictures", "just text", origin))
    }

    @Test fun aPicturesFencesPicturesAreInTheGallery() {
        val text = "Two:\n```pictures grid\n![A](https://x.example/a.jpg) note\n![B](https://x.example/b.jpg)\n```\n![C](https://x.example/c.jpg)"
        assertEquals(
            listOf("https://x.example/a.jpg", "https://x.example/b.jpg", "https://x.example/c.jpg"),
            Pictures.ofMarkdown(text, "Image").map { it.link },
        )
    }

    @Test fun anOutsidePictureNamesItsHost() {
        assertEquals("example.com", Pictures.hostLabel("https://www.example.com/a.jpg", origin))
        assertEquals(null, Pictures.hostLabel("$origin$asset", origin))
        assertEquals(null, Pictures.hostLabel(asset, origin))
    }

    @Test fun aReplysPictureIsAsWideAsTheBubbleAndAtMostSoTall() {
        // Wide: its own shape.
        assertEquals(300f to 150f, Pictures.replySize(300f, 1600f, 800f, 240f))
        // Tall: cut to the cap.
        assertEquals(300f to 240f, Pictures.replySize(300f, 900f, 2000f, 240f))
        // Small: its own size, never blown up.
        assertEquals(40f to 30f, Pictures.replySize(300f, 40f, 30f, 240f))
        assertEquals(null, Pictures.replySize(300f, 0f, 30f, 240f))
    }

    @Test fun onePhotoFitsItsBoxAtItsOwnShape() {
        fun check(expected: Pair<Float, Float>, actual: Pair<Float, Float>) {
            assertEquals(expected.first, actual.first, 0.01f)
            assertEquals(expected.second, actual.second, 0.01f)
        }
        check(320f to 160f, Pictures.fitted(900f, 450f, 320f, 240f))
        check(108f to 240f, Pictures.fitted(405f, 900f, 320f, 240f))
        check(100f to 80f, Pictures.fitted(100f, 80f, 320f, 240f))
    }
}
