package cc.romeos.mobile.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.BitmapFactory
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.content.edit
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
 * again. One that cannot be drawn is not tried again until the app restarts, and one that
 * took the page's renderer down [Diagrams.CRASH_LIMIT] times is never tried again. The
 * WebView is made for the first diagram, from the application's context, and let go a while
 * after the last, or as soon as its renderer goes.
 */
@SuppressLint("StaticFieldLeak")
object DiagramRenderer {
    private const val FOLDER = "diagrams"
    private const val CRASHES = "diagram_crashes"
    private const val TIMEOUT_MS = 15_000L
    private const val IDLE_MS = 30_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val turns = Mutex()
    private val ids = AtomicInteger()
    private val answers = ConcurrentHashMap<Int, CompletableDeferred<Outcome>>()
    private val failed = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var index: ConcurrentHashMap<String, DiagramDrawing>? = null
    private var web: WebView? = null
    private var ready: CompletableDeferred<Boolean>? = null
    private var idle: Job? = null

    /** What the page answered for one diagram. */
    private sealed interface Outcome {
        class Drawn(val png: String, val width: Int, val height: Int) : Outcome
        /** Pele could not draw it, or the page did not answer in time. */
        data object Failed : Outcome
        /** The page's renderer went while drawing it. */
        data object Crashed : Outcome
    }

    /** The drawing kept under `key`, if there is one; reads the cache's folder the first time. */
    fun cached(context: Context, key: String): DiagramDrawing? = index(context)[key]

    /** Whether `key` stays code: it failed since the app started, or took the renderer down too often. */
    fun hasFailed(context: Context, key: String): Boolean =
        key in failed || crashes(context).getInt(key, 0) >= Diagrams.CRASH_LIMIT

    /**
     * Drops a kept drawing whose file did not decode, so the next [draw] makes it again; a
     * second time, the diagram stays code until the app restarts.
     */
    fun forget(context: Context, key: String, again: Boolean) {
        index(context).remove(key)?.file?.delete()
        if (again) failed += key
    }

    /** Sign-out: the drawings made from the account's chats go, and what failed or crashed is forgotten. */
    fun forgetAll(context: Context) {
        synchronized(this) { index = null }
        failed.clear()
        crashes(context).edit().clear().apply()
        folder(context).deleteRecursively()
    }

    /**
     * The drawing of `source` in `theme`, kept under `key`, drawn now if it is not kept yet;
     * null when it stays code. `density` is the screen's pixels per dp.
     */
    suspend fun draw(context: Context, key: String, source: String, theme: String, density: Float): DiagramDrawing? {
        cached(context, key)?.let { return it }
        if (hasFailed(context, key)) return null
        val app = context.applicationContext
        val outcome = turns.withLock {
            cached(app, key)?.let { return it }
            try {
                ask(app, source, theme, density)
            } finally {
                letGoLater()
            }
        }
        return when (outcome) {
            is Outcome.Drawn -> withContext(Dispatchers.IO) { keep(app, key, outcome) }.also { if (it == null) failed += key }
            Outcome.Failed -> {
                failed += key
                null
            }
            Outcome.Crashed -> {
                failed += key
                val prefs = crashes(app)
                prefs.edit { putInt(key, prefs.getInt(key, 0) + 1) }
                null
            }
        }
    }

    /** Whether `file` is a drawing this renderer made: a PNG named as [Diagrams.fileName] in its folder. */
    fun owns(context: Context, file: File): Boolean = runCatching {
        file.canonicalFile.parentFile == folder(context).canonicalFile && Diagrams.parseFileName(file.name) != null
    }.getOrDefault(false)

    private fun folder(context: Context) = File(context.cacheDir, FOLDER)

    private fun crashes(context: Context) = context.applicationContext.getSharedPreferences(CRASHES, Context.MODE_PRIVATE)

    /** The kept drawings; one whose picture is past the size caps (an older build's) is dropped. */
    private fun index(context: Context): ConcurrentHashMap<String, DiagramDrawing> {
        index?.let { return it }
        synchronized(this) {
            index?.let { return it }
            val found = ConcurrentHashMap<String, DiagramDrawing>()
            folder(context).listFiles()?.forEach { file ->
                val (key, width, height) = Diagrams.parseFileName(file.name) ?: return@forEach
                if (fits(file)) found[key] = DiagramDrawing(file, width, height) else file.delete()
            }
            index = found
            return found
        }
    }

    /** Whether the PNG in `file` is within [Diagrams.MAX_SIDE] and [Diagrams.MAX_PIXELS]. */
    private fun fits(file: File): Boolean {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        return Diagrams.fits(bounds.outWidth, bounds.outHeight)
    }

    /** Writes a drawing into the cache, and lets the oldest go past [Diagrams.KEEP]; null for one past the size caps. */
    private fun keep(context: Context, key: String, drawn: Outcome.Drawn): DiagramDrawing? = try {
        val dir = folder(context).apply { mkdirs() }
        val file = File(dir, Diagrams.fileName(key, drawn.width, drawn.height))
        val part = File(dir, "${file.name}.part")
        part.writeBytes(Base64.decode(drawn.png, Base64.DEFAULT))
        if (!fits(part)) {
            part.delete()
            throw java.io.IOException("past the size caps")
        }
        if (!part.renameTo(file)) throw java.io.IOException("rename failed")
        val drawing = DiagramDrawing(file, drawn.width, drawn.height)
        val index = index(context)
        index[key] = drawing
        val files = dir.listFiles { kept: File -> kept.name.endsWith(".png") }.orEmpty().sortedByDescending(File::lastModified)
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

    /**
     * Has the page draw one diagram, the page's loading included, within [TIMEOUT_MS]. A page
     * that does not answer in time is let go, so the next diagram starts from a new one. A
     * caller that gives up (its row scrolled away) leaves the page to the next diagram; the
     * answer it no longer waits for is dropped.
     */
    private suspend fun ask(context: Context, source: String, theme: String, density: Float): Outcome {
        val id = ids.incrementAndGet()
        val answer = CompletableDeferred<Outcome>()
        answers[id] = answer
        try {
            val outcome = withTimeoutOrNull(TIMEOUT_MS) {
                val view = page(context) ?: return@withTimeoutOrNull Outcome.Failed
                val call = "draw($id, ${JsonPrimitive(source)}, ${JsonPrimitive(theme)}, ${JsonPrimitive(FONT)}, ${Diagrams.FONT_SIZE}, " +
                    "${density * Diagrams.ZOOM}, ${Diagrams.MAX_SIDE}, ${Diagrams.MAX_PIXELS})"
                view.evaluateJavascript(call, null)
                answer.await()
            }
            if (outcome == null) letGo()
            return outcome ?: Outcome.Failed
        } finally {
            answers.remove(id)
        }
    }

    /** The drawing page, loaded and ready; made on the first call, and again after one is let go. */
    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private suspend fun page(context: Context): WebView? {
        idle?.cancel()
        web?.let { view ->
            if (ready?.await() == true) return view
            letGo()
        }
        val loaded = CompletableDeferred<Boolean>()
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
        view.webViewClient = Client
        view.addJavascriptInterface(Bridge(loaded), "Rome")
        web = view
        ready = loaded
        view.loadUrl("file:///android_asset/diagrams/draw.html")
        if (!loaded.await()) {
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
        ready?.complete(false)
        web?.destroy()
        web = null
        ready = null
    }

    /**
     * The page's renderer went (it crashed, or the system took its memory). Saying so keeps
     * the app running; the WebView cannot be used again, so it is let go, and the diagram it
     * was drawing counts the crash.
     */
    private object Client : WebViewClient() {
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (view === web) {
                web = null
                ready?.complete(false)
                ready = null
            }
            view.destroy()
            for (answer in answers.values) answer.complete(Outcome.Crashed)
            return true
        }
    }

    /** The font the page measures and draws a diagram's text in: the app's own. */
    private const val FONT = "sans-serif"

    /** What the page calls back; it runs on the WebView's own thread. */
    private class Bridge(private val loaded: CompletableDeferred<Boolean>) {
        @JavascriptInterface
        fun ready() {
            loaded.complete(true)
        }

        @JavascriptInterface
        fun drawn(id: Int, png: String, width: Int, height: Int) {
            answers[id]?.complete(Outcome.Drawn(png, width, height))
        }

        @JavascriptInterface
        fun failed(id: Int, @Suppress("UNUSED_PARAMETER") reason: String) {
            answers[id]?.complete(Outcome.Failed)
        }
    }
}
