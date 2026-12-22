package cc.romeos.mobile.ui

import android.annotation.SuppressLint
import android.content.Context
import android.util.Log
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Downloads the files the dashboard's Settings pages run on, so a page opened later finds them in
 * WebView's cache (`SettingsPreload` on iOS). The Rome's `static/settings-preload.html` lists and
 * fetches them. They are the same for everyone, so the page needs no session.
 *
 * Only a WebView can fill WebView's cache, so one loads the page off screen and is destroyed with
 * it. The files stay on disk, past this launch, until WebView needs the room.
 */
internal object SettingsPreload {
    private const val TAG = "SettingsPreload"
    private const val LONGEST_WAIT = 60_000L

    /** The Romes whose files came down since launch, each with its release. */
    private val filled = mutableSetOf<String>()

    /** On the main thread. Does nothing when this launch already has the files of `release`. A download that fails is tried again on the next call. */
    suspend fun run(context: Context, origin: String, release: String) {
        val key = "$origin $release"
        if (key in filled) return
        val done = download(context, page(origin, System.currentTimeMillis()))
        Log.i(TAG, "Settings files ${if (done) "done" else "failed"}")
        if (done) filled += key
    }

    /** What the page's title says once its downloads settle; null while they run. */
    fun outcome(title: String?): Boolean? = when (title) {
        "rome-settings-preload-done" -> true
        "rome-settings-preload-failed" -> false
        else -> null
    }

    /** `static/` is cached for a year by its address, so each read of the list has its own. */
    fun page(origin: String, now: Long): String = "${origin.trimEnd('/')}/static/settings-preload.html?t=$now"

    @SuppressLint("SetJavaScriptEnabled")
    private suspend fun download(context: Context, page: String): Boolean {
        // A phone whose WebView is missing or updating throws here.
        val view = try { WebView(context.applicationContext) } catch (error: RuntimeException) {
            Log.w(TAG, "Could not create WebView", error)
            return false
        }
        val settled = CompletableDeferred<Boolean>()
        view.settings.javaScriptEnabled = true
        view.settings.allowFileAccess = false
        view.settings.allowContentAccess = false
        view.webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(view: WebView, title: String?) {
                outcome(title)?.let(settled::complete)
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) settled.complete(false)
            }

            // An older Rome has no list.
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (request.isForMainFrame) settled.complete(false)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                settled.complete(false)
                return true
            }
        }
        return try {
            view.loadUrl(page)
            withTimeoutOrNull(LONGEST_WAIT) { settled.await() } == true
        } finally {
            view.destroy()
        }
    }
}
