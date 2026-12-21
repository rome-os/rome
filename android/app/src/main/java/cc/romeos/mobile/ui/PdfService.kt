package cc.romeos.mobile.ui

import android.app.Service
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.core.graphics.createBitmap
import kotlin.math.roundToInt

/** Only the read-only descriptor and rendered pages cross the isolated process boundary. */
class PdfService : Service() {
    private var renderer: PdfRenderer? = null

    private val binder = object : IPdf.Stub() {
        override fun open(file: ParcelFileDescriptor): Int = synchronized(this) {
            renderer?.close()
            renderer = null
            try {
                PdfRenderer(file).also { renderer = it }.pageCount
            } catch (_: Exception) {
                file.close()
                0
            }
        }

        // A renderer permits only one open page, including while the pager prepares its neighbour.
        override fun page(index: Int, maxEdge: Int): Bitmap? = synchronized(this) {
            try {
                renderer?.openPage(index)?.use { page ->
                    val scale = maxEdge.coerceIn(1, 2400).toFloat() / maxOf(page.width, page.height)
                    val width = (page.width * scale).roundToInt().coerceAtLeast(1)
                    val height = (page.height * scale).roundToInt().coerceAtLeast(1)
                    createBitmap(width, height).also {
                        it.eraseColor(Color.WHITE)
                        page.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                    }
                }
            } catch (_: Exception) {
                null
            }
        }
    }

    override fun onBind(intent: Intent) = binder

    override fun onDestroy() {
        synchronized(binder) { renderer?.close() }
        super.onDestroy()
    }
}
