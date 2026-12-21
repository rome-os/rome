package cc.romeos.mobile.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import cc.romeos.mobile.BuildConfig
import cc.romeos.mobile.R
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.settings.SettingsWebSupport
import java.io.ByteArrayInputStream
import java.util.UUID
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject

/** The Activity's Settings WebView for one open native instance session. */
internal class SettingsWeb(
    private val context: Context,
    private val session: InstanceSession,
    private val support: SettingsWebSupport,
    private val scope: CoroutineScope,
    private val aiAccountRevision: () -> Int,
    private val onCoverChanged: (Boolean) -> Unit,
    private val onDismissed: () -> Unit,
) {
    class Opening(val url: HttpUrl) {
        var destination: HttpUrl = url
    }

    private enum class Phase { Warming, Prepared, Routing, Presented, Direct }

    private val origin = session.origin.toHttpUrl()
    private val main = Handler(Looper.getMainLooper())
    private val home = origin.newBuilder().encodedPath("/settings/general").build()
    private val preloadUrl = home.newBuilder().addQueryParameter("romePrerender", "1").build()
    private var phase by mutableStateOf<Phase?>(null)
    private var generation = 0
    private var disposed = false
    private var view: WebView? = null
    private var popup: WebView? = null
    private var backgroundHost: FrameLayout? = null
    private var sheetHost: FrameLayout? = null
    private var opening: Opening? = null
    private var preparedToken: String? = null
    private var preparedAccountRevision = 0
    private var preparedDashboardRevision = 0
    private var document: String? = null
    private var startedAt = 0L
    private var openedAt = 0L
    private var mode = "direct"
    private var recovered = false
    private var wroteCookie = false
    private var readiness: Job? = null
    private var expiration: Job? = null
    private var dismissing = false
    private val dismissOnTimeout = Runnable { close() }
    @Volatile private var readOnlyView: WebView? = null

    var shown by mutableStateOf<Opening?>(null)
        private set
    var failed by mutableStateOf(false)
        private set
    var loading by mutableStateOf(false)
        private set
    var canGoBack by mutableStateOf(false)
        private set
    val covering: Boolean get() = phase != Phase.Presented && phase != Phase.Direct

    fun attach(host: FrameLayout, foreground: Boolean) {
        if (foreground) sheetHost = host else backgroundHost = host
        if (foreground == (opening != null)) moveView(host)
    }

    fun detach(host: FrameLayout) {
        if (host === sheetHost) sheetHost = null
        if (host === backgroundHost) backgroundHost = null
        host.removeAllViews()
    }

    suspend fun prepare() {
        if (disposed || backgroundHost?.isAttachedToWindow != true || !session.isOpen.value ||
            session.token.isEmpty() || session.cookieName != InstanceSession.GUARDIAN_COOKIE) return
        val stamp = generation
        if (!support.check() || generation != stamp || disposed || backgroundHost?.isAttachedToWindow != true) return
        val token = session.token.takeIf(String::isNotEmpty) ?: return
        if (!support.claimPreparation()) return
        val web = makeView(Phase.Warming) ?: return
        preparedToken = token
        preparedAccountRevision = aiAccountRevision()
        preparedDashboardRevision = support.revision
        startedAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "preparing General")
        load(web, preloadUrl, token)
        waitFor(home, web, Phase.Warming)
        expiration = scope.launch {
            delay(LIFETIME_MS)
            cancelPreload()
        }
    }

    fun openHome() { open(home.toString()) }

    /** The caller keeps routing other links as it did before. */
    fun open(raw: String): Boolean {
        if (disposed || !support.supported.value || !session.isOpen.value || session.token.isEmpty() ||
            session.cookieName != InstanceSession.GUARDIAN_COOKIE) return false
        val requested = settingsUrl(raw, origin) ?: return false
        if (shown?.url == requested) return true
        support.claimPreparation()
        generation++
        expiration?.cancel()
        cancelDismissal()
        val web = view
        val warming = phase == Phase.Warming && readiness?.isActive == true
        val reuse = web != null && (warming || phase == Phase.Prepared) &&
            preparationIsCurrent() && SystemClock.elapsedRealtime() - startedAt < LIFETIME_MS
        val request = Opening(requested)
        opening = request
        onCoverChanged(true)
        shown = request
        openedAt = SystemClock.elapsedRealtime()
        loading = true
        failed = false
        recovered = false
        if (reuse) {
            mode = if (phase == Phase.Prepared) "prepared" else "loading"
            moveView(sheetHost)
            if (phase == Phase.Prepared) route(requested, web)
        } else {
            mode = "direct"
            val pending = support.pendingClose
            if (pending == null) startDirect(requested) else scope.launch {
                pending.await()
                if (!disposed && shown === request) startDirect(requested)
            }
        }
        return true
    }

    fun requestClose() {
        if (shown == null || dismissing) return
        val web = dismissibleView()
        if (web == null) close() else beginDismissal(web)
    }

    private fun dismissibleView(): WebView? {
        if (shown == null || covering || !session.isOpen.value) return null
        return view?.takeIf { it.url?.let { url -> settingsUrl(url, origin) } != null }
    }

    private fun beginDismissal(web: WebView) {
        if (dismissing) return
        dismissing = true
        canGoBack = false
        setInteractive(web, false)
        main.postDelayed(dismissOnTimeout, DISMISS_TIMEOUT_MS)
        web.evaluateJavascript("window.dispatchEvent(new Event('rome:host-close-settings'))", null)
    }

    private fun cancelDismissal() {
        dismissing = false
        main.removeCallbacks(dismissOnTimeout)
    }

    private fun close() {
        cancelDismissal()
        // The sheet keeps its WebView attached through the exit animation.
        readiness?.cancel()
        shown = null
        if (disposed) support.releaseClosingView() else dropPopup()
    }

    fun didClose(closed: Opening) {
        if (disposed || opening !== closed || shown != null) return
        opening = null
        dropView()
        onCoverChanged(false)
        onDismissed()
    }

    fun back() {
        view?.takeIf { it.canGoBack() }?.goBack()
    }

    fun refreshAiTools() {
        if (dismissing) return
        dismissibleView()?.evaluateJavascript("window.dispatchEvent(new Event('rome:ai-tools-changed'))", null)
    }

    fun retry() {
        val url = opening?.destination ?: return
        recovered = false
        openedAt = SystemClock.elapsedRealtime()
        mode = "reload"
        startDirect(url)
    }

    fun cancelPreload() {
        if (disposed || opening != null) return
        generation++
        dropView()
    }

    fun dispose(recreatingActivity: Boolean = false) {
        if (disposed) return
        val web = if (recreatingActivity) dismissibleView() else null
        disposed = true
        generation++
        shown = null
        if (opening != null) {
            opening = null
            onCoverChanged(false)
        }
        if (web == null) {
            destroy()
            return
        }

        // The Activity's scope is ending. The workspace lets this WebView finish
        // setup cleanup before its next Activity can write the session cookie.
        readiness?.cancel()
        expiration?.cancel()
        dropPopup()
        support.holdClosingView {
            destroy()
            onDismissed()
        }
        beginDismissal(web)
    }

    private fun destroy() {
        cancelDismissal()
        dropView()
        if (wroteCookie) {
            WebStorage.getInstance().deleteOrigin(origin.toString().trimEnd('/'))
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun makeView(phase: Phase): WebView? {
        val web = try { WebView(context) } catch (error: RuntimeException) {
            Log.w(TAG, "Could not create WebView", error)
            return null
        }
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(true)
            userAgentString = "$userAgentString RomeAndroid/${BuildConfig.VERSION_NAME} RomeSettings/1"
        }
        web.webViewClient = Client()
        web.webChromeClient = PopupClient()
        view = web
        this.phase = phase
        readOnlyView = if (phase == Phase.Warming) web else null
        setInteractive(web, phase == Phase.Direct)
        moveView(if (opening == null) backgroundHost else sheetHost)
        return web
    }

    private fun moveView(host: FrameLayout?) {
        val web = view ?: return
        if (host == null || web.parent === host) return
        (web.parent as? ViewGroup)?.removeView(web)
        host.addView(web, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setInteractive(web: WebView, interactive: Boolean) {
        // Touches can fall through a blank part of Chat to the attached preparation host.
        web.setOnTouchListener(if (interactive) null else View.OnTouchListener { _, _ -> true })
        web.isFocusableInTouchMode = interactive
        web.isFocusable = interactive
        web.descendantFocusability = if (interactive) ViewGroup.FOCUS_AFTER_DESCENDANTS else ViewGroup.FOCUS_BLOCK_DESCENDANTS
        web.importantForAccessibility = if (interactive) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        web.setRendererPriorityPolicy(if (interactive) WebView.RENDERER_PRIORITY_IMPORTANT else WebView.RENDERER_PRIORITY_BOUND, true)
    }

    private fun dropView(rendererExited: Boolean = false) {
        dropPopup()
        readiness?.cancel()
        expiration?.cancel()
        val web = view
        view = null
        readOnlyView = null
        phase = null
        document = null
        preparedToken = null
        canGoBack = false
        if (web != null) {
            if (!rendererExited) web.stopLoading()
            (web.parent as? ViewGroup)?.removeView(web)
            web.destroy()
            if (wroteCookie) {
                CookieManager.getInstance().setCookie(origin.toString(), cookie("", "; Max-Age=0"))
            }
        }
    }

    private fun startDirect(url: HttpUrl, rendererExited: Boolean = false) {
        dropView(rendererExited)
        opening?.destination = url
        failed = false
        loading = true
        val web = makeView(Phase.Direct)
        if (web == null) {
            failed = true
            loading = false
            return
        }
        Log.i(TAG, "loading Settings mode=$mode")
        load(web, url, session.token)
    }

    private fun cookie(token: String, suffix: String = ""): String {
        val secure = if (origin.isHttps) "; Secure" else ""
        return "${session.cookieName}=$token; Path=/; HttpOnly; SameSite=Lax$secure$suffix"
    }

    private fun load(web: WebView, url: HttpUrl, token: String) {
        if (!session.isOpen.value || token.isEmpty()) { invalidate(web); return }
        wroteCookie = true
        CookieManager.getInstance().setCookie(origin.toString(), cookie(token)) { accepted ->
            if (view !== web) return@setCookie
            if (accepted && token == session.token) web.loadUrl(url.toString()) else invalidate(web)
        }
    }

    private fun preparationIsCurrent() =
        preparedToken == session.token && preparedAccountRevision == aiAccountRevision() &&
            preparedDashboardRevision == support.revision

    private fun route(url: HttpUrl, web: WebView) {
        if (!preparationIsCurrent()) { invalidate(web); return }
        if (web.url == url.toString()) {
            reveal(web)
        } else {
            phase = Phase.Routing
            waitFor(url, web, Phase.Routing, UUID.randomUUID().toString())
        }
    }

    private fun waitFor(url: HttpUrl, web: WebView, expected: Phase, navigationId: String? = null) {
        readiness?.cancel()
        val expectedPath = path(url)
        val pendingPresentation = expected == Phase.Warming || expected == Phase.Routing
        val site = JSONObject.quote(origin.toString())
        val script = """
            (() => {
              if (location.origin !== new URL($site).origin) return null;
              if (location.pathname !== '/settings' && !location.pathname.startsWith('/settings/')) return null;
              const path = location.pathname + location.search + location.hash;
              const ready = [...document.querySelectorAll('[data-rome-settings-ready]')]
                .find(element => element.dataset.romeSettingsReady === path && element.parentElement?.getClientRects().length);
              return ready ? [path, String(performance.timeOrigin), document.documentElement.dataset.romeSettingsPrerender ?? '',
                ready.dataset.romeSettingsNavigationId ?? ''] : null;
            })()
        """.trimIndent()
        readiness = scope.launch {
            val rendered = withTimeoutOrNull(READY_TIMEOUT_MS) {
                if (navigationId != null) {
                    val id = JSONObject.quote(navigationId)
                    val target = JSONObject.quote(expectedPath)
                    val preparedDocument = JSONObject.quote(document.orEmpty())
                    val navigate = """
                        (() => {
                          if (location.origin !== new URL($site).origin || String(performance.timeOrigin) !== $preparedDocument) return false;
                          if (document.documentElement.dataset.romeSettingsPrerenderRouting !== '1') return false;
                          window.dispatchEvent(new CustomEvent('rome:host-navigate',
                            {detail: {path: $target, replace: true, settingsNavigationId: $id}}));
                          return document.documentElement.dataset.romeSettingsNavigationId === $id;
                        })()
                    """.trimIndent()
                    if (web.evaluate(navigate) != "true") return@withTimeoutOrNull null
                }
                var found: String? = null
                while (view === web && phase == expected && found == null) {
                    if (pendingPresentation && !preparationIsCurrent()) break
                    if (web.isAttachedToWindow && web.width > 0 && web.height > 0) {
                        val probe = web.evaluate(script)
                        val result = probe?.let { runCatching { JSONArray(it) }.getOrNull() }
                        if (result != null && matchesReadyRoute(expectedPath, result.optString(0), navigationId, result.optString(3)) &&
                            (readOnlyView !== web || result.optString(2) == "waiting")) {
                            val id = result.optString(1)
                            if (expected == Phase.Routing && document != id) break
                            web.awaitVisualState()
                            if (view === web && web.evaluate(script) == probe) found = id
                        }
                    }
                    if (found == null) delay(80)
                }
                found
            }
            if (view !== web || phase != expected) return@launch
            if (rendered == null || (pendingPresentation && !preparationIsCurrent())) {
                if (pendingPresentation) invalidate(web)
                return@launch
            }
            document = rendered
            when (expected) {
                Phase.Warming -> {
                    phase = Phase.Prepared
                    Log.i(TAG, "prepared document=$rendered ms=${SystemClock.elapsedRealtime() - startedAt}")
                    opening?.let { route(it.url, web) }
                }
                Phase.Routing -> reveal(web)
                Phase.Direct, Phase.Presented -> {
                    loading = false
                    Log.i(TAG, "drawable mode=$mode document=$rendered ms=${SystemClock.elapsedRealtime() - openedAt}")
                }
                Phase.Prepared -> Unit
            }
        }
    }

    private fun reveal(web: WebView) {
        phase = Phase.Presented
        web.url?.let { settingsUrl(it, origin) }?.let { opening?.destination = it }
        readOnlyView = null
        loading = false
        canGoBack = web.canGoBack()
        setInteractive(web, true)
        web.evaluateJavascript("window.dispatchEvent(new Event('rome:settings-open'))", null)
        val opened = openedAt
        val id = document
        val kind = mode
        scope.launch {
            withTimeoutOrNull(READY_TIMEOUT_MS) {
                while (view === web && !web.isAttachedToWindow) delay(16)
                if (view === web) web.awaitVisualState()
                if (view === web) Log.i(TAG, "presented mode=$kind document=$id ms=${SystemClock.elapsedRealtime() - opened}")
            }
        }
    }

    private fun invalidate(web: WebView, rendererExited: Boolean = false) {
        if (view !== web) return
        if (dismissing) {
            dropView(rendererExited)
            close()
            return
        }
        val request = opening
        when {
            request == null -> dropView(rendererExited)
            shown == null -> dropView(rendererExited)
            !recovered && (phase != Phase.Direct || rendererExited) -> {
                recovered = true
                mode = "fallback"
                startDirect(request.destination, rendererExited)
            }
            else -> {
                dropView(rendererExited)
                failed = true
                loading = false
            }
        }
    }

    private fun sameOrigin(url: HttpUrl) = url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port

    private fun rejectHiddenNavigation(web: WebView) {
        main.post { if (readOnlyView === web) invalidate(web) }
    }

    private fun dropPopup() {
        val window = popup ?: return
        popup = null
        main.post { window.destroy() }
    }

    private fun openPopupDestination(window: WebView, raw: String) {
        if (window !== popup) return
        val url = raw.toHttpUrlOrNull() ?: return
        dropPopup()
        if (url.username.isEmpty() && url.password.isEmpty()) openInTab(context, url.toString())
    }

    private inner class PopupClient : WebChromeClient() {
        override fun onCreateWindow(web: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            if (web !== view || dismissing || readOnlyView === web || !isUserGesture) return false
            val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
            val window = try { WebView(context) } catch (error: RuntimeException) {
                Log.w(TAG, "Could not reserve a platform page", error)
                return false
            }
            dropPopup()
            popup = window
            window.settings.allowFileAccess = false
            window.settings.allowContentAccess = false
            window.webChromeClient = this
            window.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(window: WebView, request: WebResourceRequest): Boolean {
                    if (!request.isForMainFrame) return true
                    val raw = request.url.toString()
                    if (raw == "about:blank") return false
                    openPopupDestination(window, raw)
                    return true
                }

                override fun onPageStarted(window: WebView, url: String, favicon: Bitmap?) {
                    openPopupDestination(window, url)
                }

                override fun shouldInterceptRequest(window: WebView, request: WebResourceRequest): WebResourceResponse =
                    forbidden()

                override fun onRenderProcessGone(window: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (window === popup) dropPopup()
                    return true
                }
            }
            transport.webView = window
            resultMsg.sendToTarget()
            return true
        }

        override fun onCloseWindow(window: WebView) {
            if (window === popup) dropPopup()
        }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return false
            if (web !== view || dismissing) return true
            val url = request.url.toString().toHttpUrlOrNull()
            if (readOnlyView === web) {
                if (phase == Phase.Warming && url == preloadUrl && request.method == "GET") return false
                rejectHiddenNavigation(web)
                return true
            }
            if (url != null && sameOrigin(url)) return false
            if (url != null) openInTab(context, url.toString())
            return true
        }

        override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (readOnlyView !== web) return null
            val url = request.url.toString().toHttpUrlOrNull()
            if (request.isForMainFrame) {
                if (request.method == "GET" && url == preloadUrl) return null
                rejectHiddenNavigation(web)
            } else if ((request.method == "GET" || request.method == "HEAD") &&
                url != null && (sameOrigin(url) || isDashboardFont(url))) return null
            return forbidden()
        }

        override fun onPageFinished(web: WebView, url: String) {
            if (view !== web || dismissing || phase != Phase.Direct) return
            loading = false
            canGoBack = web.canGoBack()
            settingsUrl(url, origin)?.let { waitFor(it, web, Phase.Direct) }
        }

        override fun doUpdateVisitedHistory(web: WebView, url: String, isReload: Boolean) {
            if (view !== web) return
            val target = settingsUrl(url, origin)
            if (readOnlyView !== web && (shown != null || dismissing) && target?.fragment == "rome-close-settings") {
                close()
                return
            }
            if (dismissing) return
            canGoBack = web.canGoBack()
            if (readOnlyView !== web && shown != null && target != null) {
                opening?.destination = target
            }
            if (phase != Phase.Presented) return
            if (target?.encodedPath?.startsWith("/settings/connections") == true) {
                openedAt = SystemClock.elapsedRealtime()
                mode = "in-page"
                waitFor(target, web, Phase.Presented)
            } else {
                readiness?.cancel()
            }
        }

        override fun onReceivedError(web: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) invalidate(web)
        }

        override fun onReceivedHttpError(web: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (!request.isForMainFrame || web !== view) return
            val directSettings = phase == Phase.Direct && settingsUrl(request.url.toString(), origin) != null
            if (failsSettingsLoad(response.statusCode, readOnlyView === web, directSettings)) invalidate(web)
        }

        override fun onRenderProcessGone(web: WebView, detail: RenderProcessGoneDetail): Boolean {
            invalidate(web, rendererExited = true)
            return true
        }
    }

    companion object {
        private const val TAG = "SettingsWeb"
        private const val LIFETIME_MS = 60_000L
        private const val READY_TIMEOUT_MS = 12_000L
        private const val DISMISS_TIMEOUT_MS = 500L
        private fun forbidden() =
            WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()))

        internal fun failsSettingsLoad(status: Int, preparing: Boolean, directSettings: Boolean): Boolean =
            (preparing && status >= 400) || (directSettings && status in 500..599)

        /** The Dashboard's two font endpoints. Other third-party requests wait for the visible page. */
        internal fun isDashboardFont(url: HttpUrl): Boolean =
            url.isHttps && url.port == 443 && url.username.isEmpty() && url.password.isEmpty() &&
                ((url.host == "fonts.googleapis.com" && url.encodedPath == "/css2") ||
                    (url.host == "fonts.gstatic.com" && url.encodedPath.startsWith("/s/")))

        /** The Dashboard keeps the navigation ID through its canonical redirects. */
        internal fun matchesReadyRoute(expected: String, actual: String, navigationId: String?, readyId: String): Boolean =
            if (navigationId == null) actual == expected else readyId == navigationId

        /** Sign-out can happen before the Chat shell that wrote the cookie is recreated. */
        internal suspend fun forgetAccount() {
            try {
                WebStorage.getInstance().deleteAllData()
                suspendCancellableCoroutine<Unit> { continuation ->
                    CookieManager.getInstance().removeAllCookies {
                        if (continuation.isActive) continuation.resume(Unit)
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: RuntimeException) {
                Log.w(TAG, "Could not clear Settings WebView data", error)
            }
        }

        internal fun settingsUrl(raw: String, origin: HttpUrl): HttpUrl? {
            val url = raw.toHttpUrlOrNull() ?: return null
            if (url.scheme != origin.scheme || url.host != origin.host || url.port != origin.port ||
                url.username.isNotEmpty() || url.password.isNotEmpty()) return null
            val path = when (url.encodedPath) {
                "/settings", "/settings/" -> "/settings/general"
                else -> url.encodedPath.takeIf { it.startsWith("/settings/") } ?: return null
            }
            return if (path == url.encodedPath && "romePrerender" !in url.queryParameterNames) url
            else url.newBuilder().encodedPath(path).apply {
                if (url.queryParameterNames == setOf("romePrerender")) query(null)
                else removeAllQueryParameters("romePrerender")
            }.build()
        }

        private fun path(url: HttpUrl): String = url.encodedPath + url.encodedQuery?.let { "?$it" }.orEmpty() + url.encodedFragment?.let { "#$it" }.orEmpty()
    }
}

private suspend fun WebView.evaluate(script: String): String? = suspendCancellableCoroutine { continuation ->
    evaluateJavascript(script) { if (continuation.isActive) continuation.resume(it) }
}

private suspend fun WebView.awaitVisualState(): Unit = suspendCancellableCoroutine { continuation ->
    postVisualStateCallback(0, object : WebView.VisualStateCallback() {
        override fun onComplete(requestId: Long) {
            if (continuation.isActive) continuation.resume(Unit)
        }
    })
}

@Composable
internal fun SettingsWebHost(web: SettingsWeb, modifier: Modifier, foreground: Boolean = false) {
    AndroidView(
        modifier = modifier,
        factory = { context -> FrameLayout(context).also { web.attach(it, foreground) } },
        onRelease = web::detach,
        update = {},
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsWebSheet(web: SettingsWeb) {
    FullScreenSheet(shown = web.shown, onDismiss = web::requestClose) { opening ->
        DisposableEffect(opening) { onDispose { web.didClose(opening) } }
        BackHandler(enabled = web.canGoBack && web.shown != null, onBack = web::back)
        Scaffold(
            topBar = {
                TopAppBar(
                    title = { Text(stringResource(R.string.settings_web)) },
                    navigationIcon = {
                        IconButton(onClick = web::requestClose) { Icon(RomeIcons.Close, contentDescription = stringResource(R.string.close)) }
                    },
                )
            },
        ) { padding ->
            Box(Modifier.fillMaxSize().padding(padding).imePadding()) {
                SettingsWebHost(web, Modifier.fillMaxSize(), foreground = true)
                if (web.covering) {
                    Surface(Modifier.fillMaxSize()) {}
                }
                if (web.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (web.failed) Box(Modifier.align(Alignment.Center).widthIn(max = Layout.ReadableWidth)) {
                    Button(onClick = web::retry) { Text(stringResource(R.string.try_again)) }
                }
            }
        }
    }
}
