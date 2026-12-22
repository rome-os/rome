package cc.romeos.mobile.ui

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import cc.romeos.mobile.R
import java.text.BreakIterator

/**
 * "Message in <name>" on one line. A long name is shortened with "…" until the whole sentence
 * fits, so the words around it stay (`NamedPlaceholder` on iOS). A screen reader hears it whole.
 */
@Composable
internal fun NamedPlaceholder(name: String, style: TextStyle) {
    val resources = LocalResources.current
    val measurer = rememberTextMeasurer()
    val sentence = { shown: String -> resources.getString(R.string.message_in, shown) }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val width = constraints.maxWidth
        val shown = remember(name, style, width, resources, measurer) {
            fittedName(name, sentence) { measurer.measure(it, style, softWrap = false, maxLines = 1).size.width <= width }
        }
        Text(shown, style = style, softWrap = false, maxLines = 1, modifier = Modifier.semantics { contentDescription = sentence(name) })
    }
}

/** The sentence with the longest start of `name`, plus "…", that fits. It never splits a character, such as an emoji. */
internal fun fittedName(name: String, sentence: (String) -> String, fits: (String) -> Boolean): String {
    val full = sentence(name)
    if (fits(full)) return full
    val characters = BreakIterator.getCharacterInstance().apply { setText(name) }
    val ends = generateSequence(characters.first()) { characters.next().takeIf { it != BreakIterator.DONE } }.toList()
    val cut = { count: Int -> sentence(name.take(ends[count]).trim() + "…") }
    var low = 0
    var high = ends.lastIndex
    while (low < high) {
        val mid = (low + high + 1) / 2
        if (fits(cut(mid))) low = mid else high = mid - 1
    }
    return cut(low)
}
