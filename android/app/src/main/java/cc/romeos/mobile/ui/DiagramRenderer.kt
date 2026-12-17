package cc.romeos.mobile.ui

import android.annotation.SuppressLint
import android.content.Context
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import cc.romeos.mobile.chat.Diagrams
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonPrimitive

/** A diagram as drawn: the picture in the app's cache, and the diagram's own size in SVG pixels (a pixel to a dp). */
class DiagramDrawing(val file: File, val width: Int, val height: Int) {
    /** The address the chat and the viewer load it from. */
    val link: String get() = "file://${file.path}"
}

/**
 * Draws a reply's Mermaid diagrams. Each is drawn once, by Pele (assets/diagrams) in a
 * WebView that is never shown, into a PNG in the app's cache; the newest [Diagrams.KEEP]
 * are kept, so a diagram scrolled back to, or seen after the app opens again, is not drawn
 * again. One that cannot be drawn is not tried again until the app restarts. The WebView
 * is made for the first diagram, from the application's context, and let go a while after the last.
 */
@SuppressLint("StaticFieldLeak")
object DiagramRenderer {
    private const val FOLDER = "diagrams"
    private const val TIMEOUT_MS = 15_000L
    private const val IDLE_MS = 30_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val turns = Mutex()
    private val ids = AtomicInteger()
    private val answers = ConcurrentHashMap<Int, CompletableDeferred<Answer?>>()
    private val failed = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var index: ConcurrentHashMap<String, DiagramDrawing>? = null
    private var web: WebView? = null
    private var ready: CompletableDeferred<Unit>? = null
    private var idle: Job? = null

    private class Answer(val png: String, val width: Int, val height: Int)

    /** The drawing kept under `key`, if there is one; reads the cache's folder the first time. */
    fun cached(context: Context, key: String): DiagramDrawing? = index(context)[key]

    /** Whether drawing `key` failed since the app started. */
    fun hasFailed(key: String): Boolean = key in failed

    /**
     * The drawing of `source` in `theme`, kept under `key`, drawn now if it is not kept yet;
     * null when Pele cannot draw it. `density` is the screen's pixels per dp.
     */
    suspend fun draw(context: Context, key: String, source: String, theme: String, density: Float): DiagramDrawing? {
        cached(context, key)?.let { return it }
        if (hasFailed(key)) return null
        val app = context.applicationContext
        val answer = turns.withLock {
            cached(app, key)?.let { return it }
            try {
                ask(app, source, theme, density)
            } finally {
                letGoLater()
            }
        }
        if (answer == null) {
            failed += key
            return null
        }
        return withContext(Dispatchers.IO) { keep(app, key, answer) }
    }

    private fun folder(context: Context) = File(context.cacheDir, FOLDER)

    private fun index(context: Context): ConcurrentHashMap<String, DiagramDrawing> {
        index?.let { return it }
        synchronized(this) {
            index?.let { return it }
            val found = ConcurrentHashMap<String, DiagramDrawing>()
            folder(context).listFiles()?.forEach { file ->
                val (key, width, height) = Diagrams.parseFileName(file.name) ?: return@forEach
                found[key] = DiagramDrawing(file, width, height)
            }
            index = found
            return found
        }
    }

    /** Writes a drawing into the cache, and lets the oldest go past [Diagrams.KEEP]. */
    private fun keep(context: Context, key: String, answer: Answer): DiagramDrawing? = try {
        val dir = folder(context).apply { mkdirs() }
        val file = File(dir, Diagrams.fileName(key, answer.width, answer.height))
        val part = File(dir, "${file.name}.part")
        part.writeBytes(Base64.decode(answer.png, Base64.DEFAULT))
        if (!part.renameTo(file)) throw java.io.IOException("rename failed")
        val drawing = DiagramDrawing(file, answer.width, answer.height)
        val index = index(context)
        index[key] = drawing
        val files = dir.listFiles { file: File -> file.name.endsWith(".png") }.orEmpty().sortedByDescending(File::lastModified)
        for (old in files.drop(Diagrams.KEEP)) {
            Diagrams.parseFileName(old.name)?.let { index.remove(it.first) }
            old.delete()
        }
        drawing
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    /** Has the page draw one diagram; null when it cannot, or does not answer in time. */
    private suspend fun ask(context: Context, source: String, theme: String, density: Float): Answer? {
        val view = page(context) ?: return null
        val id = ids.incrementAndGet()
        val answer = CompletableDeferred<Answer?>()
        answers[id] = answer
        try {
            val call = "draw($id, ${JsonPrimitive(source)}, ${JsonPrimitive(theme)}, ${JsonPrimitive(FONT)}, ${Diagrams.FONT_SIZE}, " +
                "${density * Diagrams.ZOOM}, ${Diagrams.MAX_SIDE}, ${Diagrams.MAX_PIXELS})"
            view.evaluateJavascript(call, null)
            val result = withTimeoutOrNull(TIMEOUT_MS) { answer.await() }
            // A page that does not answer is let go; the next diagram makes a new one.
            if (result == null && !answer.isCompleted) letGo()
            return result
        } finally {
            answers.remove(id)
        }
    }

    /** The drawing page, loaded and ready; made on the first call. */
    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private suspend fun page(context: Context): WebView? {
        idle?.cancel()
        web?.let { view -> ready?.await(); return view }
        val loaded = CompletableDeferred<Unit>()
        val view = try {
            WebView(context)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // No WebView on this phone (being updated, or turned off): diagrams stay code.
            return null
        }
        view.settings.apply {
            javaScriptEnabled = true
            // The page reads its two files from the app; a diagram's text never reaches the network.
            blockNetworkLoads = true
            allowContentAccess = false
            allowFileAccess = false
        }
        view.addJavascriptInterface(Bridge(loaded), "Rome")
        web = view
        ready = loaded
        view.loadUrl("file:///android_asset/diagrams/draw.html")
        val ok = withTimeoutOrNull(TIMEOUT_MS) { loaded.await() } != null
        if (!ok) {
            letGo()
            return null
        }
        return view
    }

    private fun letGoLater() {
        idle?.cancel()
        idle = scope.launch {
            delay(IDLE_MS)
            turns.withLock { letGo() }
        }
    }

    private fun letGo() {
        web?.destroy()
        web = null
        ready = null
    }

    /** The font the page measures and draws a diagram's text in: the app's own. */
    private const val FONT = "sans-serif"

    /** What the page calls back; it runs on the WebView's own thread. */
    private class Bridge(private val loaded: CompletableDeferred<Unit>) {
        @JavascriptInterface
        fun ready() {
            loaded.complete(Unit)
        }

        @JavascriptInterface
        fun drawn(id: Int, png: String, width: Int, height: Int) {
            answers[id]?.complete(Answer(png, width, height))
        }

        @JavascriptInterface
        fun failed(id: Int, @Suppress("UNUSED_PARAMETER") reason: String) {
            answers[id]?.complete(null)
        }
    }
}
