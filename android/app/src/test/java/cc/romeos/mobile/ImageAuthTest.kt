package cc.romeos.mobile

import cc.romeos.mobile.net.InstanceSession
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** A picture of a Rome whose launch preview shows waits for the open, then loads on its session. */
class ImageAuthTest {
    private val server = MockWebServer()
    private val cookies = CopyOnWriteArrayList<String>()

    @Before fun start() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                cookies += request.headers["Cookie"].orEmpty()
                return MockResponse.Builder().code(200).body("png").build()
            }
        }
        server.start()
    }

    @After fun stop() {
        ImageAuth.session = null
        server.close()
    }

    private val http = OkHttpClient.Builder().addInterceptor(ImageAuth).build()

    @Test fun aPictureWaitsForTheOpenThenGoesOnItsSession() {
        val session = InstanceSession(server.url("/").toString().trimEnd('/'), "", held = true) { null }
        ImageAuth.session = session
        var code = 0
        val load = thread { code = http.newCall(Request.Builder().url(server.url("/api/assets/a.png")).build()).execute().use { it.code } }
        Thread.sleep(300)
        assertTrue(cookies.isEmpty())
        session.open("fresh")
        load.join(5_000)
        assertEquals(200, code)
        assertEquals(listOf("rome_session=fresh"), cookies.toList())
    }
}
