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
}
