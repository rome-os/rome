package cc.romeos.mobile.settings

import cc.romeos.mobile.net.Http
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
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
    private class ClosingView(val release: () -> Unit) {
        val released = CompletableDeferred<Unit>()
    }

    private val capability = origin.toHttpUrl().newBuilder().encodedPath("/native-settings-prerender.txt").build()
    private val _supported = MutableStateFlow(false)
    val supported = _supported.asStateFlow()
    private var capabilityRead: Deferred<Boolean>? = null
    private var attempted = false
    private var closingView: ClosingView? = null
    val pendingClose: Deferred<Unit>? get() = closingView?.released
    var revision = 0
        private set

    suspend fun check(): Boolean {
        val read = capabilityRead ?: scope.async(start = CoroutineStart.LAZY) {
            val answer = withContext(Dispatchers.IO) {
                try {
                    client.newCall(Request.Builder().url(capability).header("Cache-Control", "no-cache").build())
                        .execute().use { response ->
                            when {
                                response.isSuccessful -> response.peekBody(128).string().trim() == "rome-settings-prerender-v1"
                                response.code in 400..499 && response.code != 408 && response.code != 429 -> false
                                else -> null
                            }
                        }
                } catch (_: IOException) {
                    null
                }
            }
            // The workspace finishes the probe even if its Activity stops waiting for it.
            if (answer == null) capabilityRead = null else _supported.value = answer
            answer == true
        }.also { capabilityRead = it }
        return read.await()
    }

    fun claimPreparation(): Boolean {
        if (attempted || !supported.value) return false
        attempted = true
        return true
    }

    fun holdClosingView(release: () -> Unit) {
        closingView = ClosingView(release)
    }

    fun releaseClosingView() {
        val closing = closingView ?: return
        closingView = null
        try {
            closing.release()
        } finally {
            closing.released.complete(Unit)
        }
    }

    suspend fun refreshAfterUpgrade() {
        capabilityRead?.cancel()
        capabilityRead = null
        revision++
        _supported.value = false
        check()
    }

    private companion object {
        val client by lazy { Http.client.newBuilder().followRedirects(false).callTimeout(3, TimeUnit.SECONDS).build() }
    }
}
