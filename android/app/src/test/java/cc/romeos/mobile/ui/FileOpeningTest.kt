package cc.romeos.mobile.ui

import androidx.compose.material3.SnackbarHostState
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.TrackGroup
import androidx.media3.common.Tracks
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.LinkedFile
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FileOpeningTest {
    private val context get() = RuntimeEnvironment.getApplication()

    private fun api(server: MockWebServer) =
        InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok") { null })

    @Test fun sharingOneRevisionDoesNotGrantAccessToTheNext() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val api = api(server)
            val report = LinkedFile("/api/report", "report.md")
            suspend fun preview(revision: String): FilePreview {
                server.enqueue(MockResponse.Builder().body(revision).build())
                lateinit var result: FilePreview
                assertNull(downloadAndOpen(context, api, report) { result = it })
                return result
            }
            val original = fileUri(context, preview("shared").file)
            val next = preview("private")
            assertEquals("private", next.text)
            assertEquals(report.name, next.file.name)
            assertNotEquals(original, fileUri(context, next.file))
            assertEquals("shared", context.contentResolver.openInputStream(original)!!.bufferedReader().use { it.readText() })
        }
    }

    @Test fun anOutputSupersedesASlowChatPdf() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val shown = mutableListOf<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.target == "/api/slow") {
                        started.complete(Unit)
                        release.await(10, TimeUnit.SECONDS)
                    }
                    return MockResponse.Builder().body(request.target).build()
                }
            }
            server.start()
            withTimeout(15_000) {
                coroutineScope {
                    val opened = CompletableDeferred<Unit>()
                    val links = ChatLinkOpener(context, api(server), this, SnackbarHostState(), {
                        shown += it.file.name
                        opened.complete(Unit)
                    }, openTask = {}, openApp = { _, _, _ -> }, openConnections = {}) {}
                    try {
                        links.open(LinkedFile("/api/slow", "slow.pdf"))
                        started.await()
                        links.open(LinkedFile("/api/output", "output.pdf"), "output", this)
                        opened.await()
                        assertNull(links.openingOutput)
                    } finally {
                        release.countDown()
                    }
                }
            }
            assertEquals(listOf("output.pdf"), shown)
        }
    }

    /** A picture opened in the viewer takes the place of a file still downloading, which then never shows. */
    @Test fun aGalleryCancelsASlowFileOpen() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val shown = mutableListOf<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    started.complete(Unit)
                    release.await(10, TimeUnit.SECONDS)
                    return MockResponse.Builder().body(request.target).build()
                }
            }
            server.start()
            withTimeout(15_000) {
                coroutineScope {
                    val links = ChatLinkOpener(context, api(server), this, SnackbarHostState(), { shown += it.file.name }, openTask = {}, openApp = { _, _, _ -> }, openConnections = {}) {}
                    try {
                        links.open(LinkedFile("/api/slow", "slow.pdf"), "slow", this)
                        started.await()
                        links.cancel()
                        assertNull(links.openingOutput)
                    } finally {
                        release.countDown()
                    }
                }
            }
            assertEquals(emptyList<String>(), shown)
        }
    }

    @androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
    @Test fun warnOnlyWhenAnEntireTrackTypeIsUnsupported() {
        fun group(mime: String, support: Int) = Tracks.Group(
            TrackGroup(Format.Builder().setSampleMimeType(mime).build()), false,
            intArrayOf(support), booleanArrayOf(support == C.FORMAT_HANDLED),
        )
        val audio = group(MimeTypes.AUDIO_AAC, C.FORMAT_HANDLED)
        val video = group(MimeTypes.VIDEO_H264, C.FORMAT_HANDLED)
        val badVideo = group(MimeTypes.VIDEO_MPEG2, C.FORMAT_UNSUPPORTED_TYPE)
        val badAudio = group(MimeTypes.AUDIO_AC3, C.FORMAT_UNSUPPORTED_TYPE)
        assertNull(unsupportedTrack(Tracks.EMPTY))
        assertNull(unsupportedTrack(Tracks(listOf(audio))))
        assertNull(unsupportedTrack(Tracks(listOf(audio, video, badVideo, badAudio))))
        assertEquals(R.string.video_unsupported, unsupportedTrack(Tracks(listOf(audio, badVideo))))
        assertEquals(R.string.audio_unsupported, unsupportedTrack(Tracks(listOf(video, badAudio))))
    }
}
