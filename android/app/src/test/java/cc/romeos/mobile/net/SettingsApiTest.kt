package cc.romeos.mobile.net

import cc.romeos.mobile.chat.FailureAction
import cc.romeos.mobile.settings.AiModelStore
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

    @Test fun aReportAddsItsKindAndIdsButKeepsTheAppsOwn() = runTest {
        server.enqueue(MockResponse.Builder().code(201).body("""{"ok":true}""").build())
        api().sendFeedback("Reported", "1.2.3", mapOf("kind" to "report", "chatId" to "c1", "messageId" to "m1", "app" to "web"))
        assertEquals(
            """{"body":"Reported","client":{"kind":"report","chatId":"c1","messageId":"m1","app":"android","version":"1.2.3"}}""",
            server.takeRequest().body!!.utf8(),
        )
    }

    @Test fun theLanguageGoesToTheSettings() = runTest {
        server.enqueue(ok("{}"))
        api().setGuardianLanguage("zh-CN")
        val request = server.takeRequest()
        assertEquals("PUT", request.method)
        assertEquals("/api/settings", request.url.encodedPath)
        assertEquals("""{"guardianLanguage":"zh-CN"}""", request.body!!.utf8())
    }

    @Test fun aiToolsReadTheDefaultAndCreditsSignIn() = runTest {
        server.enqueue(ok("""{"claude":{"loggedIn":true,"usage":{"fiveHour":{"usedPercent":12}}},"codex":{"loggedIn":false},"defaultProvider":{"provider":"anthropic","signedIn":{"anthropic":true,"openai":false,"rome_credits":false},"followingChats":29,"romeCreditsUsable":false},"extra":1}"""))
        val status = api().aiTools()
        assertEquals("/api/ai-tools/status", server.takeRequest().url.encodedPath)
        assertEquals("anthropic", status.defaultProvider?.provider)
        assertEquals(false, status.defaultProvider?.signedIn?.romeCredits)
        assertEquals(29, status.defaultProvider?.followingChats)
        assertEquals(12.0, status.claude?.usage?.fiveHour?.usedPercent)
    }

    @Test fun theDefaultAndALogoutSayWhetherChatsMove() = runTest {
        server.enqueue(ok("{}"))
        server.enqueue(ok("{}"))
        api().setDefaultProvider("openai", moveExisting = false)
        api().logOutAi(AiAccount.ChatGpt, moveExisting = true)
        val set = server.takeRequest()
        assertEquals("PUT", set.method)
        assertEquals("/api/ai-tools/default", set.url.encodedPath)
        assertEquals("""{"provider":"openai","moveExisting":false}""", set.body!!.utf8())
        val logout = server.takeRequest()
        assertEquals("/api/ai-tools/codex/logout", logout.url.encodedPath)
        assertEquals("""{"moveExisting":true}""", logout.body!!.utf8())
    }

    @Test fun creditsAreDollarsFromMicros() = runTest {
        server.enqueue(ok("""{"credits":{"availableMicros":"2500000"}}"""))
        assertEquals(2.5, api().romeCredits()?.availableDollars)
        server.enqueue(ok("""{"credits":null}"""))
        assertNull(api().romeCredits())
    }

    @Test fun aFailureCardInvalidatesThePreparedAccountOnlyWhenItChangesTheDefault() = runTest {
        val api = api()
        val model = AiModelStore(api, backgroundScope)
        server.enqueue(ok("""{"ok":true}"""))
        api.switchProviderFailure("m1", FailureAction.SwitchTo("openai").switchBody!!)
        assertEquals(0, model.accountRevision)
        server.enqueue(ok("""{"ok":true,"refreshed":true}"""))
        api.switchProviderFailure("m2", FailureAction.UseCredits.switchBody!!)
        assertEquals(0, model.accountRevision)
        server.enqueue(ok("""{"ok":true}"""))
        api.switchProviderFailure("m3", FailureAction.SwitchAndMakeDefault("openai").switchBody!!)
        assertEquals(1, model.accountRevision)
    }
}
