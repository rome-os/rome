package cc.romeos.mobile.settings

import cc.romeos.mobile.net.Http
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request

/** The open workspace keeps its Dashboard capability and its one preparation attempt. */
internal class SettingsWebSupport(origin: String, private val scope: CoroutineScope) {
    private val capability = origin.toHttpUrl().newBuilder().encodedPath("/native-settings-prerender.txt").build()
    private val _supported = MutableStateFlow(false)
    val supported = _supported.asStateFlow()
    private var capabilityRead: Deferred<Boolean>? = null
    private var attempted = false

    suspend fun check(): Boolean {
        val read = capabilityRead ?: scope.async {
            withContext(Dispatchers.IO) {
                try {
                    client.newCall(Request.Builder().url(capability).header("Cache-Control", "no-cache").build())
                        .execute().use { it.isSuccessful && it.peekBody(128).string().trim() == "rome-settings-prerender-v1" }
                } catch (_: IOException) {
                    false
                }
            }.also { _supported.value = it }
        }.also { capabilityRead = it }
        return read.await()
    }

    fun claimPreparation(): Boolean {
        if (attempted || !supported.value) return false
        attempted = true
        return true
    }

    private companion object {
        val client by lazy { Http.client.newBuilder().followRedirects(false).callTimeout(3, TimeUnit.SECONDS).build() }
    }
}
