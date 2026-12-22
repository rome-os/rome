package cc.romeos.mobile.ui

import android.content.Context
import android.util.Log
import android.view.View
import android.webkit.WebView
import cc.romeos.mobile.apps.AppPage
import cc.romeos.mobile.apps.InstancePages
import cc.romeos.mobile.chat.Workspace
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Loads the dashboard's Settings once, out of sight, so the files it runs on are in WebView's
 * cache when the guardian opens it (`SettingsPreload` on iOS). A page asks for some of them only
 * as it draws, so each loads as if opened, until it asks for no more, and is then thrown away.
 *
 * Only the files stay: the next open reads the accounts and the rest of the data itself. They stay
 * on disk, past this launch, until WebView needs the room.
 */
internal object SettingsPreload {
    private const val TAG = "SettingsPreload"
    private const val LONGEST_LOAD = 60_000L
    /** A drawn page that loaded no file this long has them all. */
    private const val QUIET = 5_000L

    /** The Romes loaded since launch, each with its release: another release brings other files. */
    private val loaded = mutableSetOf<String>()

    /** On the main thread. Does nothing when this launch already loaded the Rome's release. A load that fails is tried again on the next call. */
    suspend fun run(context: Context, workspace: Workspace) {
        val origin = workspace.api.session.origin
        val release = try { workspace.api.release() } catch (e: CancellationException) { throw e } catch (_: Exception) { return }
        val key = "$origin $release"
        if (key in loaded) return
        val done = listOf(InstancePages.settings(origin), InstancePages.gitHubSettings(origin)).all { load(context, workspace, it) }
        Log.i(TAG, "Settings files ${if (done) "loaded" else "not loaded"}")
        if (done) loaded += key
    }

    private suspend fun load(context: Context, workspace: Workspace, url: String): Boolean {
        // A phone whose WebView is missing or updating throws here.
        val view = try { AppWebView(context) } catch (error: RuntimeException) {
            Log.w(TAG, "Could not create WebView", error)
            return false
        }
        // A page with no size lays nothing out, and asks for no font.
        val screen = context.resources.displayMetrics
        view.measure(exactly(screen.widthPixels), exactly(screen.heightPixels))
        view.layout(0, 0, screen.widthPixels, screen.heightPixels)
        val web = AppWeb(AppPage(null, url), view)
        return try {
            view.setUp(web, workspace, hidden = true)
            withTimeoutOrNull(LONGEST_LOAD) {
                var files: String? = null
                var quiet = 0L
                while (quiet < QUIET && !web.failed) {
                    delay(500)
                    val now = view.read(AppScripts.SETTINGS_FILES)
                    quiet = if (now != "null" && now == files) quiet + 500 else 0
                    files = now
                }
                !web.failed
            } == true
        } finally {
            view.destroyQuietly()
        }
    }

    private fun exactly(pixels: Int) = View.MeasureSpec.makeMeasureSpec(pixels, View.MeasureSpec.EXACTLY)

    private suspend fun WebView.read(script: String): String = suspendCancellableCoroutine { answer ->
        evaluateJavascript(script) { if (answer.isActive) answer.resume(it) }
    }
}
