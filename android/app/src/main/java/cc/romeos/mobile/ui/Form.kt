package cc.romeos.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// The grouped form a settings page is drawn as, as iOS's inset-grouped lists: a header over
// each group, its rows on one rounded card with hairlines between them, a footer under it.
// A chat's Settings and the app's Settings share them.

/**
 * A two-line row's title and the line under it, set close as iOS sets them (2 pt apart, each line
 * its own height): a 13 sp line would otherwise take the body style's 24 sp line height.
 */
internal val RowTitle @Composable get() = MaterialTheme.typography.bodyLarge.copy(lineHeight = 20.sp)
internal val RowLine @Composable get() = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 16.sp)

/** A header over a section, as a grouped list has it; [part] is a part of a group, a size smaller. */
@Composable
internal fun SectionHeader(text: String, part: Boolean = false) {
    Text(
        text,
        style = if (part) MaterialTheme.typography.labelLarge else MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier
            .padding(start = 16.dp, end = 16.dp, top = if (part) 8.dp else 24.dp, bottom = 8.dp)
            .semantics { heading() },
    )
}

/** The color of a group's card: the page's own, which the app's Settings set to theirs. */
internal val LocalFormCard = compositionLocalOf<Color?> { null }

/** One group of the page: its header, a rounded card of rows (none when [empty]), and a footer under it. */
@Composable
internal fun FormSection(
    header: String? = null,
    part: Boolean = false,
    empty: Boolean = false,
    footer: @Composable () -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    header?.let { SectionHeader(it, part) }
    if (header == null) Spacer(Modifier.size(16.dp))
    if (!empty) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(16.dp))
                .background(LocalFormCard.current ?: surfaceColors().elevated),
            content = content,
        )
    }
    footer()
}

@Composable
internal fun FormFooter(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
    )
}

@Composable
internal fun FormRow(onClick: (() -> Unit)? = null, top: Boolean = false, content: @Composable () -> Unit) {
    Row(
        verticalAlignment = if (top) Alignment.Top else Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .let { if (onClick != null) it.clickable(onClick = onClick) else it }
            .padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
    ) { content() }
}

@Composable
internal fun FormText(text: String, muted: Boolean = false, color: Color? = null) {
    Text(
        text,
        style = MaterialTheme.typography.bodyLarge,
        color = color ?: if (muted) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 15.dp),
    )
}

/** A hairline between two rows of a card, from [start], where the rows' text starts. */
@Composable
internal fun FormDivider(start: Dp = 16.dp) {
    // iOS's `hair`: the ink at 9% in light, white at 8% in dark, so it shows on any card.
    val hair = if (isSystemInDarkTheme()) Color.White.copy(alpha = 0.08f) else MaterialTheme.colorScheme.onBackground.copy(alpha = 0.09f)
    HorizontalDivider(Modifier.padding(start = start), color = hair)
}

/** A text field drawn as a row of the card: no box or underline of its own. */
@Composable
internal fun FormField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    singleLine: Boolean = false,
    minLines: Int = 1,
    maxLines: Int = if (singleLine) 1 else Int.MAX_VALUE,
    enabled: Boolean = true,
) {
    val clear = Color.Transparent
    TextField(
        value = value,
        onValueChange = onValueChange,
        placeholder = { Text(placeholder) },
        singleLine = singleLine,
        minLines = minLines,
        maxLines = maxLines,
        enabled = enabled,
        textStyle = MaterialTheme.typography.bodyLarge,
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.Sentences,
            imeAction = if (singleLine) ImeAction.Done else ImeAction.Default,
        ),
        colors = TextFieldDefaults.colors(
            focusedContainerColor = clear,
            unfocusedContainerColor = clear,
            disabledContainerColor = clear,
            focusedIndicatorColor = clear,
            unfocusedIndicatorColor = clear,
            disabledIndicatorColor = clear,
            disabledTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
            focusedLabelColor = MaterialTheme.colorScheme.tertiary,
            cursorColor = MaterialTheme.colorScheme.tertiary,
        ),
        modifier = modifier.fillMaxWidth(),
    )
}
