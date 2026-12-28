package cc.romeos.mobile.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import cc.romeos.mobile.R
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

/** The image before it is shared or saved. Closing it goes back to share mode, with the turns still picked. */
@Composable
fun ChatImagePreview(image: ChatImage, onClose: () -> Unit) {
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val context = LocalContext.current
        val resources = LocalResources.current
        val scope = rememberCoroutineScope()
        val notices = remember { SnackbarHostState() }
        var saving by remember { mutableStateOf(false) }
        val save: () -> Unit = {
            saving = true
            scope.launch {
                val said = try {
                    image.save(context)
                    R.string.image_saved
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    R.string.image_save_failed
                }
                saving = false
                notices.showSnackbar(resources.getString(said))
            }
        }
        PageBarIcons()
        Column(Modifier.fillMaxSize().background(settingsColors().page).safeDrawingPadding()) {
            Box(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
                GlassCircleButton(onClick = onClose, label = stringResource(R.string.close)) { Icon(RomeIcons.Close, contentDescription = null) }
            }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                Strips(image.picture)
                SnackbarHost(notices, Modifier.align(Alignment.BottomCenter))
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.align(Alignment.CenterHorizontally).widthIn(max = 420.dp).padding(horizontal = 16.dp, vertical = 8.dp),
            ) {
                val size = Modifier.weight(1f).heightIn(min = 52.dp)
                if (ChatImage.canSave) {
                    FilledTonalButton(onClick = save, enabled = !saving, shapes = ButtonDefaults.shapes(), modifier = size.testTag("image-save")) {
                        Text(stringResource(R.string.save), style = MaterialTheme.typography.titleMedium)
                    }
                }
                Button(onClick = { PictureFiles.share(context, image.file, "image/png") }, shapes = ButtonDefaults.shapes(), modifier = size.testTag("image-share")) {
                    Text(stringResource(R.string.share), style = MaterialTheme.typography.titleMedium)
                }
            }
        }
    }
}

/** The picture in pieces the screen can draw, each cut only while it is near: a tall one is past what Android draws at once. */
@Composable
private fun Strips(picture: Bitmap) {
    val count = (picture.height + IMAGE_STRIP - 1) / IMAGE_STRIP
    val label = stringResource(R.string.image)
    LazyColumn(
        horizontalAlignment = Alignment.CenterHorizontally,
        contentPadding = PaddingValues(horizontal = 36.dp, vertical = 12.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        items(count) { index ->
            val strip = remember(picture, index) {
                val top = index * IMAGE_STRIP
                Bitmap.createBitmap(picture, 0, top, picture.width, minOf(IMAGE_STRIP, picture.height - top)).asImageBitmap()
            }
            val corner = 12.dp
            val top = if (index == 0) corner else 0.dp
            val bottom = if (index == count - 1) corner else 0.dp
            Image(
                strip,
                contentDescription = if (index == 0) label else null,
                contentScale = ContentScale.FillWidth,
                modifier = Modifier.widthIn(max = 420.dp).fillMaxWidth().clip(RoundedCornerShape(top, top, bottom, bottom)),
            )
        }
    }
}
