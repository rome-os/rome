package cc.romeos.mobile.update

import kotlinx.coroutines.test.runTest
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.MessageDigest

class ReleaseFeedTest {
    private val github = MockWebServer()
    private val apk = ByteArray(200_000) { (it % 251).toByte() }
    private val apkHash = MessageDigest.getInstance("SHA-256").digest(apk).joinToString("") { "%02x".format(it) }

    /** Path → response; anything else is a 404. */
    private var routes = mapOf<String, MockResponse>()

    @Before fun start() {
        github.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = routes[request.url.encodedPath] ?: MockResponse.Builder().code(404).build()
        }
        github.start()
    }

    @After fun stop() = github.close()

    private fun feed() = ReleaseFeed(OkHttpClient(), api = github.url("/"), site = github.url("/"))

    private fun ok(body: String) = MockResponse.Builder().code(200).body(body).build()
    private fun tags(vararg names: String) = ok(names.joinToString(",", "[", "]") { """{"ref":"refs/tags/$it","object":{"sha":"x"}}""" })
    private fun sums(version: String, hash: String = apkHash) = ok("$hash  Rome-$version.apk\n")

    private val refs = "/repos/rome-os/rome/git/matching-refs/tags/android-v"
    private fun download(version: String, name: String) = "/rome-os/rome/releases/download/android-v$version/$name"

    @Test fun versionCodeMatchesTheBuild() {
        assertEquals(1_002_003, ReleaseFeed.versionCode("1.2.3"))
        assertEquals(1_000_000, ReleaseFeed.versionCode("1.0.0"))
        for (bad in listOf("1.2", "1.2.3.4", "01.2.3", "1.1000.0", "1.2.3-beta", "")) assertNull(bad, ReleaseFeed.versionCode(bad))
    }

    @Test fun readsSha256SumsLines() {
        val sums = "${"a".repeat(64)}  Other.apk\n${"B".repeat(64)} *Rome-1.2.0.apk\n"
        assertEquals("b".repeat(64), ReleaseFeed.hashOf(sums, "Rome-1.2.0.apk"))
        assertNull(ReleaseFeed.hashOf(sums, "Rome-1.3.0.apk"))
        assertNull(ReleaseFeed.hashOf("short  Rome-1.2.0.apk", "Rome-1.2.0.apk"))
    }

    @Test fun offersTheNewestPublishedRelease() = runTest {
        routes = mapOf(
            refs to tags("android-v1.0.0", "android-v1.10.0", "android-v1.9.3", "android-v2.0.0-beta", "android-vx"),
            download("1.10.0", "SHA256SUMS") to sums("1.10.0"),
            download("1.9.3", "SHA256SUMS") to sums("1.9.3"),
        )
        assertEquals(Offer("1.10.0", "Rome-1.10.0.apk", apkHash), feed().newest(ReleaseFeed.versionCode("1.0.0")!!))
    }

    @Test fun passesOverATagWhoseReleaseIsNotOut() = runTest {
        routes = mapOf(
            refs to tags("android-v1.1.0", "android-v1.2.0"),
            download("1.1.0", "SHA256SUMS") to sums("1.1.0"),
        )
        assertEquals("1.1.0", feed().newest(ReleaseFeed.versionCode("1.0.0")!!)?.version)
    }

    @Test fun nothingAboveTheAppIsNoOffer() = runTest {
        routes = mapOf(refs to tags("android-v1.0.0", "android-v0.9.0"), download("1.0.0", "SHA256SUMS") to sums("1.0.0"))
        assertNull(feed().newest(ReleaseFeed.versionCode("1.0.0")!!))
        routes = mapOf(refs to ok("[]"))
        assertNull(feed().newest(ReleaseFeed.versionCode("1.0.0")!!))
    }

    @Test fun githubFailingIsAnError() = runTest {
        routes = mapOf(refs to MockResponse.Builder().code(403).build())
        try {
            feed().newest(1)
            fail("no error")
        } catch (_: IOException) {
        }
    }

    @Test fun downloadChecksTheHash() = runTest {
        routes = mapOf(download("1.1.0", "Rome-1.1.0.apk") to MockResponse.Builder().code(200).body(Buffer().write(apk)).build())
        val out = ByteArrayOutputStream()
        var last = 0L to 0L
        assertTrue(feed().download(Offer("1.1.0", "Rome-1.1.0.apk", apkHash), out) { done, total -> last = done to total })
        assertTrue(apk.contentEquals(out.toByteArray()))
        assertEquals(apk.size.toLong() to apk.size.toLong(), last)

        assertFalse(feed().download(Offer("1.1.0", "Rome-1.1.0.apk", "0".repeat(64)), ByteArrayOutputStream()) { _, _ -> })
    }
}
