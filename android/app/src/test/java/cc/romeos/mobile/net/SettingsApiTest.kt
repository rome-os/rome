package cc.romeos.mobile.net

import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

class SettingsApiTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun api() = InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }))

    private fun ok(body: String) = MockResponse.Builder().code(200).body(body).build()

    @Test fun theReleaseIsBuildInfosVersion() = runTest {
        server.enqueue(ok("""{"version":"1.1.290","sha":"abc"}"""))
        assertEquals("1.1.290", api().release())
        assertEquals("/api/build-info", server.takeRequest().url.encodedPath)
        server.enqueue(ok("""{"sha":"abc"}"""))
        assertNull(api().release())
    }

    @Test fun feedbackCarriesTheAppAndItsVersion() = runTest {
        server.enqueue(MockResponse.Builder().code(201).body("""{"ok":true}""").build())
        api().sendFeedback("Works well", "1.2.3")
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/feedback", request.url.encodedPath)
        assertEquals("""{"body":"Works well","client":{"app":"android","version":"1.2.3"}}""", request.body!!.utf8())
    }

    @Test fun theLanguageGoesToTheSettings() = runTest {
        server.enqueue(ok("{}"))
        api().setGuardianLanguage("zh-CN")
        val request = server.takeRequest()
        assertEquals("PUT", request.method)
        assertEquals("/api/settings", request.url.encodedPath)
        assertEquals("""{"guardianLanguage":"zh-CN"}""", request.body!!.utf8())
    }
}
