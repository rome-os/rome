package cc.romeos.mobile.ui

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.os.IBinder
import android.os.ParcelFileDescriptor
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.R
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun PdfPreview(file: File, onFailure: () -> Unit) {
    val context = LocalContext.current
    var service by remember(file) { mutableStateOf<IPdf?>(null) }
    DisposableEffect(context, file) {
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                service = IPdf.Stub.asInterface(binder)
            }

            override fun onServiceDisconnected(name: ComponentName) = onFailure()
            override fun onBindingDied(name: ComponentName) = onFailure()
            override fun onNullBinding(name: ComponentName) = onFailure()
        }
        val bound = context.bindService(Intent(context, PdfService::class.java), connection, Context.BIND_AUTO_CREATE)
        if (!bound) onFailure()
        onDispose { context.unbindService(connection) }
    }
    val pdf = service
    var count by remember(pdf, file) { mutableIntStateOf(0) }
    LaunchedEffect(pdf, file) {
        if (pdf == null) return@LaunchedEffect
        count = withContext(Dispatchers.IO) {
            runCatching {
                ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { pdf.open(it) }
            }.getOrDefault(0)
        }
        if (count <= 0) onFailure()
    }
    if (pdf == null || count <= 0) {
        CircularProgressIndicator()
        return
    }
    val pager = rememberPagerState { count }
    val size = LocalWindowInfo.current.containerSize
    val edge = (maxOf(size.width, size.height) * 2).coerceIn(1200, 2400)
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        HorizontalPager(state = pager, modifier = Modifier.weight(1f)) { index ->
            var bitmap by remember(pdf, index) { mutableStateOf<Bitmap?>(null) }
            val zoom = remember { Zoom() }
            LaunchedEffect(pdf, index, edge) {
                val page = withContext(Dispatchers.IO) { runCatching { pdf.page(index, edge) }.getOrNull() }
                if (page == null) onFailure() else {
                    zoom.image = Size(page.width.toFloat(), page.height.toFloat())
                    bitmap = page
                }
            }
            LaunchedEffect(pager.settledPage) { if (pager.settledPage != index) zoom.reset() }
            Box(Modifier.fillMaxSize().clipToBounds().zoomGestures(zoom), contentAlignment = Alignment.Center) {
                val image = bitmap
                if (image == null) CircularProgressIndicator()
                else Image(image.asImageBitmap(), null, Modifier.fillMaxSize().zoomLayer(zoom))
            }
        }
        Text(
            stringResource(R.string.pdf_page, pager.currentPage + 1, count),
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.padding(12.dp),
        )
    }
}
