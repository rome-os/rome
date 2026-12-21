package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import coil3.compose.SubcomposeAsyncImage

@Composable
internal fun AccountAvatar(name: String, avatarUrl: String?, size: Dp, fontSize: TextUnit) {
    @Composable
    fun Initial() {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(name.trim().take(1).uppercase(), fontSize = fontSize, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.tertiary)
        }
    }

    SubcomposeAsyncImage(
        model = avatarUrl,
        contentDescription = null,
        contentScale = ContentScale.Crop,
        modifier = Modifier.size(size).clip(CircleShape).background(surfaceColors().primarySoft).clearAndSetSemantics {},
        loading = { Initial() },
        error = { Initial() },
    )
}
