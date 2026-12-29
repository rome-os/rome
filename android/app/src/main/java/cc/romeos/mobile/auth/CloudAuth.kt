package cc.romeos.mobile.auth

import androidx.annotation.MainThread
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.net.Http
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.RomeJson
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody

/** Why a sign-in did not finish. */
enum class AuthError {
    Cancelled, SignOutFailed, StorageUnavailable, ResetFailed, CloudUnauthorized, InstanceNotReady,
    AccessDenied, NotOwner, SessionRejected, Network, ServiceUnavailable, Offline, TimedOut, InvalidResponse,
}

class AuthException(val error: AuthError) : Exception(error.name)

/** Accounts Rome Cloud signs in with in the browser. */
enum class LoginProvider(val path: String) { Google("google"), Microsoft("microsoft") }

/** A started Cloud sign-in: the page to open, and what checks its callback. */
@Serializable
data class SignInRequest(val url: String, val verifier: String, val state: String)

@Serializable
data class CloudCredential(val accessToken: String, val deviceSessionId: String)

/** A guardian session on one instance (`rome_session`). */
@Serializable
data class StoredSession(val token: String, val expiresAt: String, val origin: String) {
    val isFresh: Boolean
        get() = runCatching { Instant.parse(expiresAt).isAfter(Instant.now().plusSeconds(30)) }.getOrDefault(false)
}

/**
 * Native sign-in, as ios/Rome/Auth/CloudAuth.swift runs it (RFC 065). Rome
 * Cloud signs the phone in once (PKCE, in the browser) and returns a device
 * credential. For each instance the app then asks the instance for an
 * authorization request, has Cloud authorize it, and trades the code at the
 * instance for a `rome_session`.
 */
@MainThread
class CloudAuth(
    val origin: HttpUrl,
    private val store: SecretStore,
    private val http: OkHttpClient = Http.client.newBuilder().followRedirects(false).build(),
    private val device: DeviceInfo = DeviceInfo("Android", "Android", "", ""),
    private val onExpired: () -> Unit = {},
) {
    /** What Rome Cloud is told about this phone. */
    data class DeviceInfo(val name: String, val model: String, val osVersion: String, val appVersion: String)

    private var credential: CloudCredential? = null
    val hasCredential: Boolean get() = credential != null

    /** The sign-in, for this phone's own connection to Rome Cloud's Gateway (`node/NodeHost.kt`). */
    val deviceCredential: CloudCredential? get() = credential

    /** An unreadable credential must not look like an empty phone. Retry reads the same entry. */
    fun restoreCredential() {
        if (KEY_CREDENTIAL !in store.keys()) return
        credential = store.get(KEY_CREDENTIAL)?.let {
            runCatching { RomeJson.decodeFromString(CloudCredential.serializer(), it) }.getOrNull()
        } ?: throw AuthException(AuthError.StorageUnavailable)
    }

    // Cloud sign-in

    private fun saveSignIn(key: String, value: String) {
        if (store.set(key, value)) return
        // Only an empty phone can replace its key without the guardian choosing to reset.
        if (store.keys().isEmpty() && store.deleteKey() && store.set(key, value)) return
        throw AuthException(AuthError.StorageUnavailable)
    }

    /** Starts a sign-in at `provider`. The request is kept, so a callback after the app was killed still finishes. */
    fun beginSignIn(provider: LoginProvider): SignInRequest {
        val verifier = randomBase64Url(32)
        val state = randomBase64Url(16)
        val challenge = base64Url(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()))
        val authorize = origin.newBuilder().addPathSegments("oauth2/authorize")
            .addQueryParameter("response_type", "code")
            .addQueryParameter("client_id", CLIENT_ID)
            .addQueryParameter("redirect_uri", REDIRECT_URI)
            .addQueryParameter("state", state)
            .addQueryParameter("code_challenge", challenge)
            .addQueryParameter("code_challenge_method", "S256")
            .addQueryParameter("display_name", device.name)
            .build()
        // Rome Cloud returns only to a path on its own site.
        val returnTo = authorize.encodedPath + "?" + authorize.encodedQuery
        val start = origin.newBuilder().addPathSegments("api/auth/${provider.path}/start")
            .addQueryParameter("returnTo", returnTo)
            .build()
        val request = SignInRequest(start.toString(), verifier, state)
        saveSignIn(KEY_PENDING, RomeJson.encodeToString(SignInRequest.serializer(), request))
        return request
    }

    /** An unrelated link leaves both the current screen and the pending sign-in alone. */
    suspend fun completeSignIn(
        scheme: String?,
        path: String?,
        query: Map<String, String>,
        onAccepted: () -> Unit,
    ): Boolean {
        if (KEY_PENDING !in store.keys()) return false
        val pending = store.get(KEY_PENDING)?.let {
            runCatching { RomeJson.decodeFromString(SignInRequest.serializer(), it) }.getOrNull()
        } ?: throw AuthException(AuthError.StorageUnavailable)
        val code = try {
            codeFrom(scheme, path, query, pending.state, origin)
        } catch (e: AuthException) {
            if (e.error != AuthError.SessionRejected) return false
            store.set(KEY_PENDING, null)
            throw e
        }
        store.set(KEY_PENDING, null)
        onAccepted()
        val form = FormBody.Builder()
            .add("grant_type", "authorization_code")
            .add("code", code)
            .add("code_verifier", pending.verifier)
            .add("client_id", CLIENT_ID)
            .add("redirect_uri", REDIRECT_URI)
            .add("device_model", device.model)
            .add("os_version", device.osVersion)
            .add("app_version", device.appVersion)
            .build()
        val (status, body) = perform(Request.Builder().url(origin.newBuilder().addPathSegments("oauth2/token").build()).post(form).build())
        if (status !in 200..299) throw AuthException(AuthError.SessionRejected)
        val next = credentialFrom(body) ?: throw AuthException(AuthError.InvalidResponse)
        // The new credential may be another account's: no session of the last one survives it.
        forgetInstanceSessions()
        saveSignIn(KEY_CREDENTIAL, RomeJson.encodeToString(CloudCredential.serializer(), next))
        credential = next
        return true
    }

    // Instances

    suspend fun listInstances(): List<CloudInstance> {
        val body = cloudRequest("v1/instances")
        val items = runCatching { RomeJson.parseToJsonElement(body).jsonObject["items"]!!.jsonArray }.getOrNull()
            ?: throw AuthException(AuthError.InvalidResponse)
        return items.mapNotNull { item ->
            runCatching { RomeJson.decodeFromJsonElement(CloudInstance.serializer(), item) }.getOrNull()
                ?.takeIf { opens(it.origin) }
        }
    }

    /**
     * Where the device Gateway is, which relays the Rome's requests to this phone; null while Rome
     * Cloud has none. It is asked again and again in the background, so only Rome Cloud's own word
     * that the device session is over ends the sign-in, not any 401 on the way.
     */
    suspend fun gatewayUrl(): String? =
        parse(cloudRequest("v1/gateway/config", endsSignIn = { parse(it)?.string("error") == "invalid_device_session" }))?.string("gatewayUrl")

    /** Recheck after the account page closes. Only a refusal ends the sign-in. */
    suspend fun checkAccount() {
        try {
            cloudRequest("v1/instances")
        } catch (_: AuthException) {
            // A temporary failure leaves the current Rome open.
        }
    }

    /** An instance origin the app opens: https, never Rome Cloud's own host. */
    fun opens(instanceOrigin: String): Boolean {
        val url = runCatching { instanceOrigin.toHttpUrl() }.getOrNull() ?: return false
        if (url.host == origin.host) return false
        return url.scheme == "https" || (url.scheme == "http" && origin.scheme == "http")
    }

    /** A closed workspace must never renew with a later sign-in, even for the same guardian. */
    fun instanceSession(instance: CloudInstance, token: String, held: Boolean = false): InstanceSession {
        val id = credential?.deviceSessionId
        return InstanceSession(instance.origin, token, held = held) {
            withContext(Dispatchers.Main.immediate) {
                if (id == null || id != credential?.deviceSessionId) return@withContext null
                try {
                    session(instance, forceRefresh = true).token
                } catch (_: AuthException) {
                    null
                }
            }
        }
    }

    /** A fresh session for `instance`: the kept one while it has time left, else a new one. */
    suspend fun session(instance: CloudInstance, forceRefresh: Boolean = false): StoredSession {
        val key = KEY_SESSION_PREFIX + instance.origin
        if (!forceRefresh) {
            store.get(key)?.let { RomeJson.decodeFromString(StoredSession.serializer(), it) }?.takeIf { it.isFresh }?.let { return it }
        }
        val session = createSession(instance)
        store.set(key, RomeJson.encodeToString(StoredSession.serializer(), session))
        return session
    }

    private suspend fun createSession(instance: CloudInstance, retry: Boolean = true): StoredSession {
        if (!instance.isRunning) throw AuthException(AuthError.InstanceNotReady)
        // A visitor's sign-in is not in this version.
        if (instance.isVisitor) throw AuthException(AuthError.AccessDenied)
        val instanceOrigin = runCatching { instance.origin.toHttpUrl() }.getOrNull() ?: throw AuthException(AuthError.InvalidResponse)

        val (startStatus, startText) = perform(
            Request.Builder().url(instanceOrigin.newBuilder().addPathSegments("api/auth/cloud/native/start").build())
                .header("Accept", "application/json").post(EMPTY).build(),
        )
        if (startStatus !in 200..299) {
            throw AuthException(if (startStatus == 404 || startStatus == 409) AuthError.SessionRejected else AuthError.Network)
        }
        val start = parse(startText)
        val authorizationRequest = start?.get("authorization_request") as? JsonObject
        val state = authorizationRequest?.string("state")
        if (authorizationRequest?.string("client_id") != "rome-instance" || state == null || start.string("origin") != instance.origin) {
            throw AuthException(AuthError.InvalidResponse)
        }

        val authorization = parse(
            cloudRequest("v1/instances/${instance.id}/authorizations", "POST", JsonObject(mapOf("authorization_request" to authorizationRequest))),
        )
        val code = authorization?.string("code")
        val issuer = authorization?.string("iss")
        if (code == null || issuer == null || authorization.string("state") != state) throw AuthException(AuthError.InvalidResponse)

        val complete = JsonObject(mapOf("code" to JsonPrimitive(code), "state" to JsonPrimitive(state), "iss" to JsonPrimitive(issuer)))
        val (status, text) = perform(
            Request.Builder().url(instanceOrigin.newBuilder().addPathSegments("api/auth/cloud/native/complete").build())
                .header("Accept", "application/json")
                .post(complete.toString().toRequestBody(JSON)).build(),
        )
        if (status == 400 && retry) return createSession(instance, retry = false)
        if (status !in 200..299) {
            throw AuthException(
                when {
                    status == 403 && parse(text)?.string("error") == "not_owner" -> AuthError.NotOwner
                    status == 401 -> AuthError.SessionRejected
                    else -> AuthError.Network
                },
            )
        }
        val body = parse(text)
        val token = body?.string("session_token")
        val expiresAt = body?.string("expires_at")
        if (body?.string("cookie_name") != "rome_session" || token == null || expiresAt == null || body.string("origin") != instance.origin) {
            throw AuthException(AuthError.InvalidResponse)
        }
        return StoredSession(token, expiresAt, instance.origin).takeIf { it.isFresh } ?: throw AuthException(AuthError.InvalidResponse)
    }

    fun forgetInstanceSessions() {
        for (key in store.keys()) if (key.startsWith(KEY_SESSION_PREFIX)) store.set(key, null)
    }

    data class SignOutResult(val cleared: Boolean, val credential: CloudCredential?)

    /** Invalidate outstanding reads before the next account can sign in. */
    suspend fun endAccount(resetKey: Boolean = false): SignOutResult {
        val old = credential
        credential = null
        // Finish the local write even if the activity closes. Revocation stays cancellable.
        return withContext(NonCancellable + Dispatchers.IO) {
            val cleared = store.clear() && (!resetKey || store.deleteKey())
            SignOutResult(cleared, old)
        }
    }

    /** This can finish after another sign-in. It only uses the credential captured at sign-out. */
    suspend fun revoke(old: CloudCredential) {
        try {
            send(
                Request.Builder().url(origin.newBuilder().addPathSegments("v1/mobile/session").build())
                    .header("Authorization", "Bearer ${old.accessToken}").delete().build(),
            )
        } catch (_: AuthException) {
            // Offline sign-out still ends the session on this phone.
        }
    }

    // Plumbing

    /**
     * A call to Rome Cloud with this phone's credential. A 401 drops the credential: the sign-in has
     * ended. `endsSignIn` can ask its body first.
     */
    private suspend fun cloudRequest(path: String, method: String = "GET", body: JsonObject? = null, endsSignIn: (String) -> Boolean = { true }): String {
        val current = credential ?: throw AuthException(AuthError.CloudUnauthorized)
        val request = Request.Builder().url(origin.newBuilder().addPathSegments(path).build())
            .header("Authorization", "Bearer ${current.accessToken}")
            .header("Accept", "application/json")
            .method(method, body?.toString()?.toRequestBody(JSON))
            .build()
        val (status, text) = perform(request)
        when (status) {
            in 200..299 -> return text
            401 -> {
                if (!endsSignIn(text)) throw AuthException(AuthError.SessionRejected)
                credential = null
                store.set(KEY_CREDENTIAL, null)
                onExpired()
                throw AuthException(AuthError.CloudUnauthorized)
            }
            403 -> throw AuthException(AuthError.AccessDenied)
            409 -> throw AuthException(AuthError.InstanceNotReady)
            else -> throw AuthException(AuthError.SessionRejected)
        }
    }

    private suspend fun perform(request: Request): Pair<Int, String> {
        val id = credential?.deviceSessionId
        try {
            val response = send(request)
            if (Http.isServiceUnavailable(response.first)) throw AuthException(AuthError.ServiceUnavailable)
            return response
        } finally {
            currentCoroutineContext().ensureActive()
            if (credential?.deviceSessionId != id) throw CancellationException("Account changed")
        }
    }

    private suspend fun send(request: Request): Pair<Int, String> = withContext(Dispatchers.IO) {
        try {
            http.newCall(request).execute().use { it.code to it.body.string() }
        } catch (_: IOException) {
            throw AuthException(AuthError.Network)
        }
    }

    companion object {
        const val CLIENT_ID = "rome-mobile-android"
        const val REDIRECT_URI = "cc.romeos.mobile:/oauth/callback"
        const val CALLBACK_SCHEME = "cc.romeos.mobile"
        private const val KEY_CREDENTIAL = "cloud.credential"
        private const val KEY_PENDING = "cloud.pendingSignIn"
        private const val KEY_SESSION_PREFIX = "instance.session."
        private val JSON = "application/json".toMediaType()
        private val EMPTY: RequestBody = ByteArray(0).toRequestBody(null)

        /** The code of a sign-in callback, once its scheme, path, state and issuer check out. */
        fun codeFrom(scheme: String?, path: String?, query: Map<String, String>, state: String, issuer: HttpUrl): String {
            if (scheme != CALLBACK_SCHEME || path != "/oauth/callback") throw AuthException(AuthError.InvalidResponse)
            if (query["state"] != state) throw AuthException(AuthError.InvalidResponse)
            if (query["iss"] != InstanceApi.originOf(issuer)) throw AuthException(AuthError.InvalidResponse)
            if (query["error"] != null) throw AuthException(AuthError.SessionRejected)
            return query["code"]?.takeIf { it.isNotEmpty() } ?: throw AuthException(AuthError.InvalidResponse)
        }

        /** The device credential in a token answer. */
        fun credentialFrom(body: String): CloudCredential? {
            val json = parse(body) ?: return null
            val token = json.string("access_token")?.takeIf { it.isNotEmpty() } ?: return null
            if (json.string("token_type") != "Bearer") return null
            val device = json.string("device_session_id")?.takeIf { it.isNotEmpty() } ?: return null
            return CloudCredential(token, device)
        }

        private fun parse(text: String): JsonObject? = runCatching { RomeJson.parseToJsonElement(text).jsonObject }.getOrNull()
        private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

        private val random = SecureRandom()
        private fun randomBase64Url(count: Int) = base64Url(ByteArray(count).also(random::nextBytes))
        fun base64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }
}

