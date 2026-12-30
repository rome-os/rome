package cc.romeos.mobile.auth

import cc.romeos.mobile.net.CloudInstance
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class CloudAuthTest {
    private val cloud = MockWebServer()
    private val instance = MockWebServer()
    private val store = MemoryStore()

    @Before fun start() {
        cloud.start()
        instance.start()
    }

    @After fun stop() {
        cloud.close()
        instance.close()
    }

    /** Rome Cloud on `localhost`, the instance on `127.0.0.1`: two hosts, as in production. */
    private fun auth(store: SecretStore = this.store, onExpired: () -> Unit = {}) =
        CloudAuth("http://localhost:${cloud.port}".toHttpUrl(), store, onExpired = onExpired).apply { restoreCredential() }
    private val instanceOrigin get() = "http://127.0.0.1:${instance.port}"

    @Test fun unreadableCredentialSurvivesUntilRetry() {
        signedIn()
        val disk = object : SecretStore by store {
            var available = false
            override fun get(key: String) = if (available) store.get(key) else null
        }
        val auth = CloudAuth(cloud.url("/"), disk)
        expectError(AuthError.StorageUnavailable) { auth.restoreCredential() }
        assertFalse(auth.hasCredential)
        assertTrue("cloud.credential" in store.keys())
        disk.available = true
        auth.restoreCredential()
        assertTrue(auth.hasCredential)
    }

    @Test fun onlyAnEmptyStoreCanReplaceItsKeyAndRetryTheSameRequestOnce() {
        val disk = object : SecretStore by store {
            var writes = 0
            var deletions = 0
            override fun set(key: String, value: String?): Boolean {
                writes++
                return deletions > 0 && store.set(key, value)
            }
            override fun deleteKey(): Boolean {
                deletions++
                return true
            }
        }
        val auth = auth(disk)
        store.set("lastInstance", "saved")
        expectError(AuthError.StorageUnavailable) { auth.beginSignIn(LoginProvider.Google) }
        assertEquals("saved", store.get("lastInstance"))
        assertEquals(0, disk.deletions)
        assertEquals(1, disk.writes)
        store.clear()
        val request = auth.beginSignIn(LoginProvider.Google)
        assertEquals(1, disk.deletions)
        assertEquals(3, disk.writes)
        assertTrue(store.get("cloud.pendingSignIn")!!.contains(request.state))
    }

    @Test fun anUnreadableBrowserRequestIsPreservedAndNeverExchanged() = runTest {
        val request = auth().beginSignIn(LoginProvider.Google)
        val disk = object : SecretStore by store {
            override fun get(key: String): String? = null
        }
        expectError(AuthError.StorageUnavailable) {
            auth(disk).completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", callback(request.state)) { fail() }
        }
        assertTrue(store.get("cloud.pendingSignIn")!!.contains(request.state))
        assertEquals(0, cloud.requestCount)
    }

    @Test fun failedTokenWriteNeverSignsInEvenIfTheKeyWasReplaced() = runTest {
        val disk = object : SecretStore by store {
            var attempts = 0
            override fun set(key: String, value: String?): Boolean {
                if (key != "cloud.credential") return store.set(key, value)
                attempts++
                return false
            }
        }
        val auth = auth(disk)
        val request = auth.beginSignIn(LoginProvider.Google)
        cloud.enqueue(json("""{"access_token":"t","token_type":"Bearer","device_session_id":"d"}"""))
        expectError(AuthError.StorageUnavailable) {
            auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", callback(request.state)) {}
        }
        assertFalse(auth.hasCredential)
        assertEquals(2, disk.attempts)
    }

    @Test fun resetEndsTheAccountButOnlyDeletesTheKeyAfterACheckedClear() = runTest {
        signedIn()
        val disk = object : SecretStore by store {
            var writable = false
            var deletions = 0
            override fun clear() = writable && store.clear()
            override fun deleteKey(): Boolean {
                assertTrue(store.keys().isEmpty())
                deletions++
                return deletions > 1
            }
        }
        val auth = auth(disk)
        assertFalse(auth.endAccount(resetKey = true).cleared)
        assertFalse(auth.hasCredential)
        assertEquals(0, disk.deletions)
        disk.writable = true
        assertFalse(auth.endAccount(resetKey = true).cleared)
        assertTrue(auth.endAccount(resetKey = true).cleared)
        assertEquals(2, disk.deletions)
    }

    private inline fun expectError(expected: AuthError, block: () -> Unit) {
        try {
            block()
            fail("Expected $expected")
        } catch (e: AuthException) {
            assertEquals(expected, e.error)
        }
    }

    @Test fun signInStartsAtTheProviderAndReturnsToTheAuthorizePage() {
        val request = auth().beginSignIn(LoginProvider.Google)
        val url = request.url.toHttpUrl()
        assertEquals("/api/auth/google/start", url.encodedPath)
        val returnTo = url.queryParameter("returnTo")!!
        assertTrue(returnTo.startsWith("/oauth2/authorize?"))
        val authorize = "http://x$returnTo".toHttpUrl()
        assertEquals("rome-mobile-android", authorize.queryParameter("client_id"))
        assertEquals("cc.romeos.mobile:/oauth/callback", authorize.queryParameter("redirect_uri"))
        assertEquals(request.state, authorize.queryParameter("state"))
        assertEquals("S256", authorize.queryParameter("code_challenge_method"))
        assertTrue(store.get("cloud.pendingSignIn")!!.contains(request.verifier))
    }

    @Test fun callbackCodeNeedsItsStateAndIssuer() {
        val issuer = "https://romeos.cc".toHttpUrl()
        val good = mapOf("code" to "c1", "state" to "s1", "iss" to "https://romeos.cc")
        assertEquals("c1", CloudAuth.codeFrom("cc.romeos.mobile", "/oauth/callback", good, "s1", issuer))
        for (bad in listOf(good + ("state" to "other"), good + ("iss" to "https://evil.example"), good - "code")) {
            try {
                CloudAuth.codeFrom("cc.romeos.mobile", "/oauth/callback", bad, "s1", issuer)
                fail("accepted $bad")
            } catch (e: AuthException) {
                assertEquals(AuthError.InvalidResponse, e.error)
            }
        }
        try {
            CloudAuth.codeFrom("cc.romeos.mobile", "/oauth/callback", good + ("error" to "access_denied"), "s1", issuer)
            fail("accepted an error")
        } catch (e: AuthException) {
            assertEquals(AuthError.SessionRejected, e.error)
        }
    }

    private fun callback(state: String) =
        mapOf("state" to state, "iss" to "http://localhost:${cloud.port}", "code" to "code")

    @Test fun aStrayLinkCannotStartOrConsumeASignIn() = runTest {
        val request = auth().beginSignIn(LoginProvider.Google)
        val auth = auth() // The browser can return after Android restarted the app.
        val good = callback(request.state)
        for (bad in listOf(callback("other"), good + ("iss" to "https://other.example"), good - "code")) {
            assertFalse(auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", bad) { fail() })
        }
        assertEquals(0, cloud.requestCount)
        cloud.enqueue(json("""{"access_token":"t","token_type":"Bearer","device_session_id":"d"}"""))
        var accepted = 0
        assertTrue(auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", good) { accepted++ })
        assertFalse(auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", good) { fail() })
        assertEquals(1, accepted)
        assertTrue(auth.hasCredential)
        assertEquals(1, cloud.requestCount)
    }

    @Test fun aMatchedDenialEndsOnlyThatSignIn() = runTest {
        val auth = auth()
        val query = callback(auth.beginSignIn(LoginProvider.Google).state) + ("error" to "access_denied")
        try {
            auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", query) { fail() }
            fail()
        } catch (e: AuthException) {
            assertEquals(AuthError.SessionRejected, e.error)
        }
        assertNull(store.get("cloud.pendingSignIn"))
        assertEquals(0, cloud.requestCount)
    }

    @Test fun signOutFinishesLocallyBeforeAnOldRevokeCanTouchANewLogin() = runTest {
        signedIn()
        val auth = auth()
        store.set("instance.session.one", "old")
        val result = auth.endAccount()
        assertTrue(result.cleared)
        val old = requireNotNull(result.credential)
        assertTrue(store.keys().isEmpty())
        assertFalse(auth().hasCredential)
        assertEquals(0, cloud.requestCount)
        store.set("cloud.credential", "new")
        cloud.enqueue(MockResponse.Builder().code(503).build())
        auth.revoke(old)
        val request = cloud.takeRequest()
        assertEquals("DELETE", request.method)
        assertEquals("Bearer t", request.headers["Authorization"])
        assertEquals("new", store.get("cloud.credential"))
    }

    @Test fun aFailedLocalSignOutCanBeRetried() = runTest {
        signedIn()
        val disk = object : SecretStore by store {
            var writable = false
            override fun clear() = writable && store.clear()
        }
        val auth = CloudAuth(cloud.url("/"), disk).apply { restoreCredential() }
        val result = auth.endAccount()
        assertFalse(result.cleared)
        assertEquals("t", result.credential?.accessToken)
        assertTrue(auth().hasCredential)
        disk.writable = true
        assertTrue(auth.endAccount().cleared)
        assertFalse(auth().hasCredential)
    }

    @Test fun cloudExpiryCancelsARenewalBeforeTheNextSignIn() = runBlocking {
        signedIn()
        val auth = auth()
        val target = CloudInstance(id = "a", name = "Mine", origin = instanceOrigin, status = "running")
        val renewal = async(start = CoroutineStart.UNDISPATCHED) { auth.session(target, forceRefresh = true) }
        try {
            requireNotNull(instance.takeRequest(5, TimeUnit.SECONDS))
            cloud.enqueue(MockResponse.Builder().code(401).build())
            try {
                auth.listInstances()
                fail()
            } catch (e: AuthException) {
                assertEquals(AuthError.CloudUnauthorized, e.error)
            }
            auth.beginSignIn(LoginProvider.Google)
        } finally {
            instance.enqueue(json("""{"authorization_request":{"client_id":"rome-instance","state":"st"},"origin":"$instanceOrigin"}"""))
        }
        renewal.join()
        assertTrue(renewal.isCancelled)
        assertTrue(store.get("cloud.pendingSignIn") != null)
        assertEquals(1, cloud.requestCount)
    }

    @Test fun aLateNetworkFailureCannotReplaceTheStartupTimeout() = runBlocking {
        signedIn()
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val http = OkHttpClient.Builder().addInterceptor {
            started.countDown()
            check(release.await(5, TimeUnit.SECONDS))
            throw IOException("late failure")
        }.build()
        val auth = CloudAuth(instanceOrigin.toHttpUrl(), store, http).apply { restoreCredential() }
        var error: AuthError? = null
        val startup = async(start = CoroutineStart.UNDISPATCHED) {
            try {
                auth.listInstances()
            } catch (e: AuthException) {
                error = e.error
            }
        }
        assertTrue(started.await(5, TimeUnit.SECONDS))
        startup.cancel()
        release.countDown()
        startup.join()
        assertNull(error)
    }

    @Test fun settingsExpiryEndsTheSessionEvenWhileStartupIsWaiting() = runBlocking {
        signedIn()
        var expirations = 0
        val auth = auth { expirations++ }
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        cloud.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (started.count == 0L) return MockResponse.Builder().code(401).build()
                started.countDown()
                check(release.await(5, TimeUnit.SECONDS))
                return json("""{"items":[]}""")
            }
        }
        val startup = async(start = CoroutineStart.UNDISPATCHED) { auth.listInstances() }
        try {
            assertTrue(started.await(5, TimeUnit.SECONDS))
            // Settings handles a list failure locally. The account must still close.
            val failure = runCatching { auth.listInstances() }.exceptionOrNull()
            assertEquals(AuthError.CloudUnauthorized, (failure as AuthException).error)
            assertEquals(1, expirations)
            assertFalse(auth.hasCredential)
        } finally {
            release.countDown()
        }
        startup.join()
        assertTrue(startup.isCancelled)
        assertEquals(1, expirations)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun aLate401AndAnOldWorkspaceCannotTouchTheNextSignIn() = runBlocking {
        signedIn()
        val auth = auth { fail("Expired a new sign-in") }
        val target = CloudInstance(id = "a", name = "Mine", origin = instanceOrigin, status = "running")
        val workspace = auth.instanceSession(target, "old")
        val release = CountDownLatch(1)
        cloud.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.url.encodedPath == "/oauth2/token") {
                    return json("""{"access_token":"new","token_type":"Bearer","device_session_id":"next"}""")
                }
                check(release.await(5, TimeUnit.SECONDS))
                return MockResponse.Builder().code(401).build()
            }
        }
        val old = async(start = CoroutineStart.UNDISPATCHED) { auth.listInstances() }
        try {
            requireNotNull(cloud.takeRequest(5, TimeUnit.SECONDS))
            auth.endAccount()
            val request = auth.beginSignIn(LoginProvider.Google)
            assertTrue(auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", callback(request.state)) {})
        } finally {
            release.countDown()
        }
        old.join()
        assertTrue(old.isCancelled)
        assertTrue(auth.hasCredential)
        assertTrue(store.get("cloud.credential")!!.contains("next"))
        Dispatchers.setMain(Dispatchers.Unconfined)
        try {
            assertNull(workspace.renewed("old"))
            assertEquals(0, instance.requestCount)
        } finally {
            Dispatchers.resetMain()
        }
    }

    @Test fun accountCheckOnlyExpiresTheSessionOnACloudRefusal() = runTest {
        signedIn()
        var expirations = 0
        val auth = auth { expirations++ }
        cloud.enqueue(MockResponse.Builder().code(503).build())
        auth.checkAccount()
        assertTrue(auth.hasCredential)
        assertEquals(0, expirations)
        cloud.enqueue(MockResponse.Builder().code(401).build())
        auth.checkAccount()
        assertFalse(auth.hasCredential)
        assertEquals(1, expirations)
    }

    @Test fun theGatewaysAddressEndsTheSignInOnlyWhenRomeCloudSaysTheDeviceIsOver() = runTest {
        signedIn()
        var expirations = 0
        val auth = auth { expirations++ }
        cloud.enqueue(MockResponse.Builder().code(401).build())
        assertEquals(AuthError.SessionRejected, (runCatching { auth.gatewayUrl() }.exceptionOrNull() as AuthException).error)
        assertTrue(auth.hasCredential)
        assertEquals(0, expirations)
        cloud.enqueue(MockResponse.Builder().code(401).body("""{"error":"invalid_device_session"}""").build())
        assertEquals(AuthError.CloudUnauthorized, (runCatching { auth.gatewayUrl() }.exceptionOrNull() as AuthException).error)
        assertFalse(auth.hasCredential)
        assertEquals(1, expirations)
    }

    @Test fun tokenAnswerNeedsABearerAndADeviceSession() {
        assertEquals(
            CloudCredential("t", "d"),
            CloudAuth.credentialFrom("""{"access_token":"t","token_type":"Bearer","device_session_id":"d"}"""),
        )
        assertNull(CloudAuth.credentialFrom("""{"access_token":"t","token_type":"MAC","device_session_id":"d"}"""))
        assertNull(CloudAuth.credentialFrom("""{"access_token":"t","token_type":"Bearer"}"""))
    }

    @Test fun listsOnlyInstancesTheAppOpens() = runTest {
        signedIn()
        cloud.enqueue(
            json(
                """{"items":[
                {"id":"a","name":"Mine","slug":"a","origin":"$instanceOrigin","status":"running"},
                {"id":"b","name":"Cloud itself","slug":"b","origin":"http://localhost:${cloud.port}","status":"running"},
                {"id":"c","name":"Broken","slug":"c","origin":"not a url","status":"running"}
                ]}""",
            ),
        )
        assertEquals(listOf("a"), auth().listInstances().map { it.id })
        assertEquals("Bearer t", cloud.takeRequest().headers["Authorization"])
    }

    @Test fun aBusyCloudKeepsTheCredentialAndOffersALaterRetry() = runTest {
        signedIn()
        for (code in listOf(429, 500, 502, 503)) {
            cloud.enqueue(MockResponse.Builder().code(code).build())
            expectError(AuthError.ServiceUnavailable) { auth().listInstances() }
        }
        assertTrue(auth().hasCredential)
    }

    @Test fun tokenExchangeDistinguishesAServiceOutageFromARejectedCode() = runTest {
        val auth = auth()
        for (code in listOf(429, 503, 400)) {
            val request = auth.beginSignIn(LoginProvider.Google)
            cloud.enqueue(MockResponse.Builder().code(code).build())
            expectError(if (code == 400) AuthError.SessionRejected else AuthError.ServiceUnavailable) {
                auth.completeSignIn(CloudAuth.CALLBACK_SCHEME, "/oauth/callback", callback(request.state)) {}
            }
            assertFalse(auth.hasCredential)
        }
    }

    @Test fun eitherInstanceSessionStepCanReportAServiceOutage() = runTest {
        signedIn()
        val target = CloudInstance(id = "a", name = "Mine", origin = instanceOrigin, status = "running")
        instance.enqueue(MockResponse.Builder().code(502).build())
        expectError(AuthError.ServiceUnavailable) { auth().session(target) }
        assertEquals(0, cloud.requestCount)

        instance.enqueue(json("""{"authorization_request":{"client_id":"rome-instance","state":"st"},"origin":"$instanceOrigin"}"""))
        cloud.enqueue(json("""{"code":"cd","state":"st","iss":"http://localhost:${cloud.port}"}"""))
        instance.enqueue(MockResponse.Builder().code(503).build())
        expectError(AuthError.ServiceUnavailable) { auth().session(target) }
        assertEquals(3, instance.requestCount)
        assertTrue(auth().hasCredential)
    }

    @Test fun aTransportFailureKeepsTheCredentialAndReportsAConnectionFailure() = runTest {
        signedIn()
        val http = OkHttpClient.Builder().addInterceptor { throw IOException("connection failed") }.build()
        val auth = CloudAuth(instanceOrigin.toHttpUrl(), store, http).apply { restoreCredential() }
        expectError(AuthError.Network) { auth.listInstances() }
        assertTrue(auth.hasCredential)
    }

    @Test fun aRefusedCredentialSignsOut() = runTest {
        signedIn()
        cloud.enqueue(MockResponse.Builder().code(401).build())
        try {
            auth().listInstances()
            fail("no error")
        } catch (e: AuthException) {
            assertEquals(AuthError.CloudUnauthorized, e.error)
        }
        assertFalse(auth().hasCredential)
    }

    @Test fun instanceSessionRunsTheThreeSteps() = runTest {
        signedIn()
        val expires = java.time.Instant.now().plusSeconds(3600).toString()
        instance.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.url.encodedPath) {
                "/api/auth/cloud/native/start" -> json(
                    """{"authorization_request":{"client_id":"rome-instance","state":"st"},"origin":"$instanceOrigin"}""",
                )
                "/api/auth/cloud/native/complete" -> json(
                    """{"cookie_name":"rome_session","session_token":"sess","expires_at":"$expires","origin":"$instanceOrigin"}""",
                )
                else -> MockResponse.Builder().code(404).build()
            }
        }
        cloud.enqueue(json("""{"code":"cd","state":"st","iss":"http://localhost:${cloud.port}"}"""))
        val target = CloudInstance(id = "a", name = "Mine", origin = instanceOrigin, status = "running")

        val session = auth().session(target)

        assertEquals("sess", session.token)
        val authorize = cloud.takeRequest()
        assertEquals("/v1/instances/a/authorizations", authorize.url.encodedPath)
        assertTrue(authorize.body!!.utf8().contains("\"client_id\":\"rome-instance\""))
        instance.takeRequest()
        assertTrue(instance.takeRequest().body!!.utf8().contains("\"code\":\"cd\""))
        // Kept: the next open asks nobody.
        assertEquals("sess", auth().session(target).token)
        assertEquals(2, instance.requestCount)
    }


    @Test fun aStoppedInstanceIsNotReady() = runTest {
        signedIn()
        try {
            auth().session(CloudInstance(id = "a", name = "Mine", origin = instanceOrigin, status = "stopped"))
            fail("no error")
        } catch (e: AuthException) {
            assertEquals(AuthError.InstanceNotReady, e.error)
        }
    }

    private fun signedIn() = store.set("cloud.credential", """{"accessToken":"t","deviceSessionId":"d"}""")

    private fun json(body: String) = MockResponse.Builder().code(200).addHeader("Content-Type", "application/json").body(body).build()
}
