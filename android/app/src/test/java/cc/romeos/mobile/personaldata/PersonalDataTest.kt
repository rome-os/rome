package cc.romeos.mobile.personaldata

import cc.romeos.mobile.net.ApiException
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test

class PersonalDataTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    @Test fun onlyTheRomesOwnWordSaysThereIsNothingToDelete() = runBlocking {
        val rome = InstancePersonalData(InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null })))
        server.enqueue(MockResponse.Builder().code(404).body("""{"error":"unknown_origin"}""").build())
        rome.deleteOrigin("apple_calendar", "install-1")
        assertEquals("/api/personal-data/sources/apple_calendar/origins/install-1", server.takeRequest().url.encodedPath)
        server.enqueue(MockResponse.Builder().code(404).body("Not Found").build())
        assertThrows(ApiException::class.java) { runBlocking { rome.deleteOrigin("apple_calendar", "install-1") } }
        Unit
    }
}
