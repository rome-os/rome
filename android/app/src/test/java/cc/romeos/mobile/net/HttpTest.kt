package cc.romeos.mobile.net

import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

class HttpTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun get(client: OkHttpClient, request: Request.Builder) =
        client.newCall(request.build()).execute().use { it.body.string() }

    /** Sign-in, the Rome's API and its pictures reach a host over one connection: one TLS handshake, not one per client. */
    @Test fun signInApiAndPicturesShareOneConnection() {
        repeat(3) { server.enqueue(MockResponse.Builder().body("ok").build()) }
        val api = InstanceApi(InstanceSession(server.url("/").toString().trimEnd('/'), "tok") { null })

        get(Http.client.newBuilder().followRedirects(false).build(), Request.Builder().url(server.url("/api/auth/login")))
        get(api.http, api.signed(Request.Builder().url(api.url("/voice-input"))))
        get(Http.pictures, Request.Builder().url(server.url("/api/assets/a.png")))

        assertEquals(listOf(0, 0, 0), List(3) { server.takeRequest().connectionIndex })
    }
}
