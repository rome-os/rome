package cc.romeos.mobile.settings

import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class SettingsWebSupportTest {
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    @Test fun anOlderDashboardKeepsSettingsInTheBrowser() = runBlocking {
        server.enqueue(MockResponse.Builder().code(200).body("<html>Dashboard</html>").build())
        val support = SettingsWebSupport(server.url("/").toString(), this)
        assertFalse(support.check())
        assertFalse(support.supported.value)
        assertFalse(support.claimPreparation())
        assertNull(server.takeRequest().headers["Cookie"])
    }

    @Test fun aRecreatedShellKeepsTheWorkspacesOneCapabilityReadAndPreparation() = runBlocking {
        server.enqueue(MockResponse.Builder().code(200).body("rome-settings-prerender-v1\n").build())
        val support = SettingsWebSupport(server.url("/").toString(), this)
        assertTrue(support.check())
        assertTrue(support.supported.value)
        assertTrue(support.claimPreparation())
        assertTrue(support.check())
        assertFalse(support.claimPreparation())
        assertEquals(1, server.requestCount)
        assertEquals("/native-settings-prerender.txt", server.takeRequest().url.encodedPath)
    }

    @Test fun aTemporaryFailureCanRecoverOnTheNextForeground() = runBlocking {
        server.enqueue(MockResponse.Builder().code(503).build())
        server.enqueue(MockResponse.Builder().code(200).body("rome-settings-prerender-v1").build())
        val support = SettingsWebSupport(server.url("/").toString(), this)
        assertFalse(support.check())
        assertFalse(support.claimPreparation())
        assertTrue(support.check())
        assertTrue(support.supported.value)
        assertTrue(support.claimPreparation())
        assertFalse(support.claimPreparation())
        assertEquals(2, server.requestCount)
    }

    @Test fun anInstanceUpgradeRechecksTheMarkerAndKeepsTheOnePreparation() = runBlocking {
        server.enqueue(MockResponse.Builder().code(404).build())
        val support = SettingsWebSupport(server.url("/").toString(), this)
        assertFalse(support.check())
        assertFalse(support.check())
        assertEquals(1, server.requestCount)

        fun marker() = MockResponse.Builder().code(200).body("rome-settings-prerender-v1").build()
        server.enqueue(marker())
        support.refreshAfterUpgrade()
        assertTrue(support.supported.value)
        assertTrue(support.claimPreparation())
        val preparedRevision = support.revision

        server.enqueue(marker())
        support.refreshAfterUpgrade()
        assertTrue(support.supported.value)
        assertEquals(preparedRevision + 1, support.revision)
        assertFalse(support.claimPreparation())
        assertEquals(3, server.requestCount)
    }
}
