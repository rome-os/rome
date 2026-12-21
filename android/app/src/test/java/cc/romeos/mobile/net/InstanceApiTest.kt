package cc.romeos.mobile.net

import java.io.File
import java.io.RandomAccessFile
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Request
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

internal fun File.upload(name: String, type: String, bytes: ByteArray): OutgoingFile {
    val content = File.createTempFile("upload", null, this)
    content.writeBytes(bytes)
    return OutgoingFile(name, type, content)
}

class InstanceApiTest {
    @get:Rule val temp = TemporaryFolder()
    private val server = MockWebServer()

    @Before fun start() = server.start()

    @After fun stop() = server.close()

    private fun api(renew: suspend () -> String? = { null }) =
        InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = renew))

    private fun ok(body: String = "{}") = MockResponse.Builder().code(200).body(body).build()

    @Test fun mediaSeeksSignOnlyTheRequestedFileAndKeepItsEncodedPath() {
        val api = api()
        val link = "/api/projects/asset?path=projects/my%20movie%2B1.mp4"
        val url = api.fileUrl(link)
        val client = api.mediaClient(url)
        val request = Request.Builder().url(url).header("Range", "bytes=1024-").build()
        server.enqueue(MockResponse.Builder().code(206).body("data").build())
        api.session.token = "new"
        client.newCall(request).execute().use { assertEquals(206, it.code) }
        val sent = server.takeRequest()
        assertEquals(link, sent.target)
        assertEquals("rome_session=new", sent.headers["Cookie"])
        assertEquals(api.session.origin, sent.headers["Origin"])
        assertEquals("bytes=1024-", sent.headers["Range"])

        server.enqueue(MockResponse.Builder().code(302).addHeader("Location", "/api/other").build())
        client.newCall(request).execute().use { assertEquals(302, it.code) }
        val other = request.newBuilder().url(api.fileUrl("/api/other")).build()
        assertTrue(runCatching { client.newCall(other).execute().close() }.isFailure)
        assertEquals(2, server.requestCount)
    }

    @Test fun vaultGrantSendsTheExactScopeAndPinInOneAuthenticatedPost() = runTest {
        val grant = requireNotNull(VaultGrant.from("ap", RomeJson.decodeFromString<JsonObject>(
            """{"kind":"secret_access","names":["Z","A"],"ttlMinutes":15}""",
        )))
        val client = api()
        assertTrue(runCatching { client.grantVault(grant, "12345") }.exceptionOrNull() is IllegalArgumentException)
        server.enqueue(ok("""{"ok":true}"""))
        client.grantVault(grant, "012345")
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/vault/grants", request.url.encodedPath)
        assertEquals("rome_session=tok", request.headers["Cookie"])
        assertEquals("http://127.0.0.1:${server.port}", request.headers["Origin"])
        assertEquals(RomeJson.parseToJsonElement("""{"approvalId":"ap","names":["Z","A"],"ttlMinutes":15,"pin":"012345"}"""),
            RomeJson.parseToJsonElement(request.body!!.utf8()))
        assertEquals(1, server.requestCount)
    }

    @Test fun aTimeoutDoesNotReplayThePin() = runTest {
        val grant = requireNotNull(VaultGrant.from("ap", RomeJson.decodeFromString<JsonObject>(
            """{"kind":"secret_access","name":"KEY","ttlMinutes":15}""",
        )))
        server.enqueue(MockResponse.Builder().code(408).build())
        server.enqueue(ok())
        val error = runCatching { api().grantVault(grant, "012345") }.exceptionOrNull()
        assertEquals(1, server.requestCount)
        assertEquals(408, (error as? ApiException)?.status)
    }

    @Test fun vaultGrantsNeverFollowRedirectsEvenAfterSessionRenewal() = runTest {
        val grant = requireNotNull(VaultGrant.from("ap", RomeJson.decodeFromString<JsonObject>(
            """{"kind":"secret_access","name":"KEY","ttlMinutes":15}""",
        )))
        MockWebServer().use { other ->
            other.start()
            suspend fun checkRedirect(status: Int, renew: Boolean) {
                val client = api { "new" }
                if (renew) server.enqueue(MockResponse.Builder().code(401).build())
                server.enqueue(MockResponse.Builder().code(status).addHeader("Location", other.url("/elsewhere")).build())
                other.enqueue(ok())
                val error = runCatching { client.grantVault(grant, "012345") }.exceptionOrNull()
                assertEquals(0, other.requestCount)
                assertEquals(status, (error as? ApiException)?.status)
                assertEquals("rome_session=tok", server.takeRequest().headers["Cookie"])
                if (renew) assertEquals("rome_session=new", server.takeRequest().headers["Cookie"])
            }
            for (status in listOf(307, 308)) {
                checkRedirect(status, renew = false)
                checkRedirect(status, renew = true)
            }
        }
    }

    @Test fun everyRequestCarriesTheCookieAndTheInstancesOrigin() = runTest {
        server.enqueue(ok("""{"turnId":"t"}"""))
        api().send("c1", "hi", "in-1", replyTo = "m0")
        val request = server.takeRequest()
        assertEquals("rome_session=tok", request.headers["Cookie"])
        assertEquals("http://127.0.0.1:${server.port}", request.headers["Origin"])
        assertEquals("/api/chat/sessions/c1/turns", request.url.encodedPath)
        val body = request.body!!.utf8()
        assertTrue(body.contains("\"replyToMessageId\":\"m0\""))
        assertTrue(body.contains("\"priority\":\"now\""))
    }

    @Test fun aHeldCallTakesTheOpensTokenAndRenewsItWhenRefused() = kotlinx.coroutines.runBlocking {
        // The open's token was revoked meanwhile: the held send gets a 401, renews, and goes.
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest): MockResponse =
                if (request.headers["Cookie"] == "rome_session=new") ok("""{"turnId":"t"}""") else MockResponse.Builder().code(401).build()
        }
        val session = InstanceSession("http://127.0.0.1:${server.port}", "", held = true) { "new" }
        val api = InstanceApi(session)
        val send = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Default).async { api.send("c1", "hi", "in-1") }
        kotlinx.coroutines.delay(200)
        assertEquals(0, server.requestCount)
        session.open("revoked")
        send.await()
        assertEquals(2, server.requestCount)
        assertEquals("rome_session=revoked", server.takeRequest().headers["Cookie"])
        assertEquals("rome_session=new", server.takeRequest().headers["Cookie"])
    }

    @Test fun everyRequestNamesTheAppsLanguage() = runTest {
        server.enqueue(ok("""{"kinds":[]}"""))
        InstanceApi(InstanceSession("http://127.0.0.1:${server.port}", "tok", renew = { null }), language = { "zh-CN" })
            .call("/connections")
        assertEquals("zh-CN", server.takeRequest().headers["Accept-Language"])
    }

    @Test fun attachmentsOverTheMessageLimitNeverReachTheServer() = runTest {
        val file = temp.newFile()
        RandomAccessFile(file, "rw").use { it.setLength(OutgoingFile.MESSAGE_LIMIT / 2 + 1) }
        val part = OutgoingFile("report.pdf", "application/pdf", file)
        val result = runCatching { api().send("c1", "", "in-1", files = listOf(part, part)) }
        assertTrue(result.exceptionOrNull() is IllegalArgumentException)
        assertEquals(0, server.requestCount)
    }

    @Test fun filesGoAsAForm() = runTest {
        server.enqueue(ok())
        api().send("c1", "look", "in-2", priority = "next", files = listOf(temp.root.upload("photo-1.jpg", "image/jpeg", byteArrayOf(1, 2, 3))))
        val request = server.takeRequest()
        assertTrue(request.headers["Content-Type"]!!.startsWith("multipart/form-data"))
        val body = request.body!!.utf8()
        assertTrue(body.contains("name=\"text\"\r\nContent-Length: 4\r\n\r\nlook") || body.contains("name=\"text\""))
        assertTrue(body.contains("name=\"priority\""))
        assertTrue(body.contains("name=\"files\"; filename=\"photo-1.jpg\""))
    }

    @Test fun aCardsAnswerGoesToItsMessage() = runTest {
        server.enqueue(ok("""{"answered":true}"""))
        val reply = api().widgetEvent("m9", "send", JsonObject(mapOf("answers" to JsonPrimitive("x"))))
        val request = server.takeRequest()
        assertEquals("/api/chat/widgets/m9/events", request.url.encodedPath)
        assertEquals("""{"name":"send","context":{"answers":"x"}}""", request.body!!.utf8())
        assertEquals(JsonPrimitive(true), reply["answered"])
    }

    @Test fun aRefusedSessionIsRenewedOnce() = runTest {
        server.enqueue(MockResponse.Builder().code(401).build())
        server.enqueue(ok("""[{"id":"c1","name":"Task","running":true}]"""))
        val sessions = api(renew = { "fresh" }).sessions()
        assertEquals(true, sessions.single().running)
        server.takeRequest()
        assertEquals("rome_session=fresh", server.takeRequest().headers["Cookie"])
    }

    @Test fun topicChatActionsGoWhereTheWebAndIosSendThem() = runTest {
        repeat(5) { server.enqueue(ok()) }
        api().pinChat("c1", pinned = true)
        api().archiveChat("c1", stoppingWork = true)
        api().unarchiveChat("c1", movingFollowsBack = true)
        api().deleteChat("c1", stoppingWork = true)
        api().deleteChat("c2")
        server.takeRequest().let {
            assertEquals("PATCH /api/chat/sessions/c1/pin", "${it.method} ${it.url.encodedPath}")
            assertEquals("""{"pinned":true}""", it.body!!.utf8())
        }
        server.takeRequest().let {
            assertEquals("PATCH /api/chat/sessions/c1/archive", "${it.method} ${it.url.encodedPath}")
            assertEquals("""{"archived":true,"followsAndTasks":"stop"}""", it.body!!.utf8())
        }
        server.takeRequest().let { assertEquals("""{"archived":false,"follows":"moveBack"}""", it.body!!.utf8()) }
        server.takeRequest().let {
            assertEquals("DELETE /api/chat/sessions/c1", "${it.method} ${it.url.encodedPath}")
            assertEquals("stop", it.url.queryParameter("followsAndTasks"))
        }
        server.takeRequest().let { assertEquals(null, it.url.queryParameter("followsAndTasks")) }
    }

    @Test fun oneChatListRequestIncludesActiveAndArchivedChats() = runTest {
        server.enqueue(ok("""{"chats":[{"id":"main","main":true},{"id":"a","archived":true,"appMain":null}]}"""))
        val chats = api().conciergeChats()
        assertEquals("all", server.takeRequest().url.queryParameter("status"))
        assertEquals(listOf("main" to false, "a" to true), chats.map { it.id to it.archived })
    }

    @Test fun theChatListAsksForChatsOnConnections() = runTest {
        server.enqueue(
            ok(
                """{"chats":[{"id":"main","main":true},{"id":"d","name":"plans","channels":true,"older":false,
                "connection":{"platform":"discord","iconUrl":"/service-icons/discord.svg","markUrl":"/service-icons/mark-discord.png","place":"plans","reachable":false,"unknown":1}}]}""",
            ),
        )
        val chats = api().conciergeChats()
        assertEquals("1", server.takeRequest().url.queryParameter("includeChannelChats"))
        val channel = chats.last()
        assertTrue(channel.channels)
        assertEquals("Discord", channel.connection?.platformName)
        assertEquals("/service-icons/mark-discord.png", channel.connection?.markUrl)
        assertFalse(channel.connection!!.reachable)
        assertNull(chats.first().connection)
    }
}
