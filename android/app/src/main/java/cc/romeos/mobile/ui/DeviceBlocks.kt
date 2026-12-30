package cc.romeos.mobile.ui

import android.content.ClipData
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.OutputTransformation
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.PlatformTextInputMethodRequest
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import cc.romeos.mobile.chat.DeviceLinks
import cc.romeos.mobile.chat.startsDevice

/*
 * A device in the message field (docs/domains/chats.md#device-link). The field holds the device's
 * link, and shows it as one block, an icon and the name: Compose keeps the cursor out of a text it
 * shows in place of another, and deletes it whole.
 */

/**
 * A link as the field shows it: room for the icon, then the name. No keyboard types these signs,
 * and no line breaks at them: a joiner holds the icon's space, which a line could end after. The
 * last is no joiner: Gboard deletes one together with the space after it.
 */
private const val HEAD = "\u00A0\u2003\u2060\u00A0"
private const val TAIL = "\u2060\u00A0"
private val block = Regex("$HEAD([^\u2060]*)$TAIL")

private fun shown(name: String) = HEAD + name.replace("\u2060", "").replace(' ', '\u00A0') + TAIL

/** The field's text as it shows, to measure. */
internal fun shownDevices(text: String) = DeviceLinks.link.replace(text) { shown(it.groupValues[1]) }

internal val ShowDevices = OutputTransformation {
    for (link in DeviceLinks.link.findAll(asCharSequence().toString()).toList().asReversed()) {
        replace(link.range.first, link.range.last + 1, shown(link.groupValues[1]))
    }
}

/** Keeps the devices in the field whole and to those picked, and tells of each edit, with the place of an `@` it typed. */
internal class DeviceEdits(private val onEdit: (typedAt: Int?) -> Unit) : InputTransformation {
    /** The links the field held, by what it showed for them; a name that stood for two devices is its text. */
    private val links = mutableMapOf<String, String>()

    /** The edit comes from the keyboard on the screen, whose deletes take just what they name. */
    private var fromKeyboard = false

    fun byKeyboard(edit: () -> Boolean): Boolean {
        fromKeyboard = true
        return try {
            edit()
        } finally {
            fromKeyboard = false
        }
    }

    override fun TextFieldBuffer.transformInput() {
        if (changes.changeCount == 0) return
        for (link in DeviceLinks.link.findAll(originalText)) {
            // Two devices with one name show the same, so an undo cannot tell which one it brings back: it brings back the name.
            links.merge(shown(link.groupValues[1]), link.value) { held, new -> if (held == new) held else DeviceLinks.plain(new) }
        }
        flattenAdded()
        keepBeside()
        onEdit(typedAt())
    }

    /**
     * Only picking puts a device in: a link that is pasted or dropped in is its text. But a
     * keyboard's undo writes back what it saw, and that is the device again.
     */
    private fun TextFieldBuffer.flattenAdded() {
        for (at in changes.changeCount - 1 downTo 0) {
            val range = changes.getRange(at)
            val added = asCharSequence().substring(range.min, range.max)
            val plain = block.replace(DeviceLinks.plain(added)) { links[it.value] ?: copiedDevices(it.value) }
            if (plain == added) continue
            replace(range.min, range.max, plain)
            selection = TextRange(range.min + plain.length)
        }
    }

    /** A delete key beside a block reaches over its edge and takes it along: the block goes only by a delete of its own. */
    private fun TextFieldBuffer.keepBeside() {
        if (fromKeyboard || changes.changeCount != 1 || !originalSelection.collapsed) return
        val left = changes.getRange(0)
        if (left.length != 0) return
        val gone = changes.getOriginalRange(0).let { originalText.substring(it.min, it.max) }
        val link = DeviceLinks.link.find(gone)?.takeIf { it.value.length < gone.length } ?: return
        replace(left.min, left.min, link.value)
        selection = TextRange(if (link.range.first == 0) left.min + link.value.length else left.min)
    }

    /** The place of the `@` this edit typed at the cursor, when it is all the edit put in. */
    private fun TextFieldBuffer.typedAt(): Int? {
        val at = selection.takeIf { it.collapsed }?.let { it.start - 1 } ?: return null
        val now = asCharSequence()
        if (!startsDevice(now, at)) return null
        val before = originalText.removeRange(originalSelection.min, originalSelection.max)
        return at.takeIf { now.removeRange(at, at + 1).contentEquals(before) }
    }
}

/** The field's keyboard, whose places stay right beside a device: see [ShownPlaces]. */
@Composable
internal fun WithDeviceKeyboard(edits: DeviceEdits, field: @Composable () -> Unit) = InterceptPlatformTextInput(
    interceptor = { request, next -> next.startInputMethod(PlatformTextInputMethodRequest { ShownPlaces(request.createInputConnection(it), edits) }) },
    content = field,
)

/**
 * A keyboard names places in the text it sees, where a device is shorter than its link. Compose
 * finds them in the text as it was before the running batch of edits, and fails when the batch made
 * the text shorter. So the batch so far is applied before each command that names a place.
 */
internal class ShownPlaces(target: InputConnection, private val edits: DeviceEdits) : InputConnectionWrapper(target, false) {
    private var depth = 0

    override fun beginBatchEdit(): Boolean {
        depth++
        return super.beginBatchEdit()
    }

    override fun endBatchEdit(): Boolean {
        depth = maxOf(0, depth - 1)
        return edits.byKeyboard { super.endBatchEdit() }
    }

    override fun setSelection(start: Int, end: Int) = applied { super.setSelection(start, end) }

    override fun setComposingRegion(start: Int, end: Int) = applied { super.setComposingRegion(start, end) }

    override fun deleteSurroundingText(beforeLength: Int, afterLength: Int) = applied { super.deleteSurroundingText(beforeLength, afterLength) }

    /** Compose counts these in the link itself, and would cut into it. */
    override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int) = applied {
        val before = super.getTextBeforeCursor(beforeLength * 2, 0) ?: ""
        val after = super.getTextAfterCursor(afterLength * 2, 0) ?: ""
        val start = Character.offsetByCodePoints(before, before.length, -minOf(beforeLength, Character.codePointCount(before, 0, before.length)))
        val end = Character.offsetByCodePoints(after, 0, minOf(afterLength, Character.codePointCount(after, 0, after.length)))
        super.deleteSurroundingText(before.length - start, end)
    }

    private fun applied(command: () -> Boolean): Boolean = edits.byKeyboard {
        repeat(depth) { super.endBatchEdit() }
        repeat(depth) { super.beginBatchEdit() }
        command()
    }
}

/** A copy or a cut in the field takes a device as `@name`, not as what the field shows for it. */
@Composable
internal fun rememberDeviceClipboard(): Clipboard {
    val clipboard = LocalClipboard.current
    return remember(clipboard) {
        object : Clipboard by clipboard {
            override suspend fun setClipEntry(clipEntry: ClipEntry?) {
                val copied = clipEntry?.clipData?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.text
                val plain = copied?.let(::copiedDevices)
                clipboard.setClipEntry(if (plain == null || plain == copied.toString()) clipEntry else ClipEntry(ClipData.newPlainText(null, plain)))
            }
        }
    }
}

internal fun copiedDevices(text: CharSequence) = block.replace(text) { "@" + it.groupValues[1].replace('\u00A0', ' ') }

/** The fill and the icon of each device in the field, behind its text as it is laid out. */
internal fun DrawScope.drawDevices(layout: TextLayoutResult, fill: Color, icon: Painter, tint: Color) {
    for (device in block.findAll(layout.layoutInput.text)) {
        val start = device.range.first
        val end = device.range.last
        val inset = 1.dp.toPx()
        // A name longer than a line runs on to the next.
        for (line in layout.getLineForOffset(start)..layout.getLineForOffset(end)) {
            val left = layout.getBoundingBox(maxOf(start, layout.getLineStart(line))).left
            val right = layout.getBoundingBox(minOf(end, layout.getLineEnd(line) - 1)).right
            val top = layout.getLineTop(line) + inset
            val height = layout.getLineBottom(line) - inset - top
            drawRoundRect(fill, Offset(left, top), Size(right - left, height), CornerRadius(DEVICE_CORNER.toPx()))
        }
        val room = layout.getBoundingBox(start + 1)
        val size = layout.layoutInput.style.fontSize.toPx()
        translate(room.left, room.center.y - size / 2) {
            with(icon) { draw(Size(size, size), colorFilter = ColorFilter.tint(tint)) }
        }
    }
}

/** The corners of a device's fill, in the field and in a message. */
internal val DEVICE_CORNER = 8.dp
