package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatDevice
import cc.romeos.mobile.net.InstanceApi
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * A device the guardian names in a message to the Concierge, a plain Markdown link:
 * `[@name](#rome-device=DEVICE_ID)` (docs/domains/chats.md#device-link), as iOS reads it (`DeviceLink`).
 */
object DeviceLinks {
    /** The start of the href of a link to a device, followed by its id. */
    const val PREFIX = "#rome-device="

    /** The device a link names, or null for any other href. */
    fun deviceId(href: String?): String? = LinkId.read(href, PREFIX)

    fun markdown(label: String, id: String) = "[@$label]($PREFIX${LinkId.encode(id)})"

    sealed interface Piece {
        data class Text(val text: String) : Piece

        data class Device(val id: String, val label: String) : Piece
    }

    private val link = Regex("""\[@([^\[\]\n]+)]\((#rome-device=[^()\s]+)\)""")

    /**
     * A message's words, with each device link in them apart. The guardian's own words are not
     * Markdown on this phone, so only these links are read.
     */
    fun pieces(text: String): List<Piece> {
        if (PREFIX !in text) return listOf(Piece.Text(text))
        return buildList {
            var end = 0
            for (match in link.findAll(text)) {
                val id = deviceId(match.groupValues[2]) ?: continue
                if (match.range.first > end) add(Piece.Text(text.substring(end, match.range.first)))
                add(Piece.Device(id, match.groupValues[1]))
                end = match.range.last + 1
            }
            if (end < text.length) add(Piece.Text(text.substring(end)))
        }
    }

    /** The text with each device link as its name, `@name`. */
    fun plain(text: String): String = pieces(text).joinToString("") {
        when (it) {
            is Piece.Text -> it.text
            is Piece.Device -> "@${it.label}"
        }
    }
}

/** A device picked in the message field, where it reads `@label`. */
data class PickedDevice(val id: String, val label: String)

/**
 * The message field's side of device links. The field shows `@label`, and the draft behind it holds
 * the link, so what is kept, sent or put back after a failed send is one text.
 * `tests/fixtures/device-mentions.json` holds cases the dashboard and iOS read too.
 */
object DeviceMentions {
    /**
     * The label a device gets in a field that already names `picked`: its name, or with a number
     * when another device there has that name.
     */
    fun label(name: String, id: String, picked: List<PickedDevice>): String {
        // A bracket or a line break would end the link's text early.
        val base = name.filter { it != '[' && it != ']' }.trim().replace(Regex("""\s+"""), " ").ifEmpty { "Device" }
        var label = base
        var number = 2
        while (picked.any { it.id != id && it.label == label }) label = "$base (${number++})"
        return label
    }

    /**
     * `text` with each `@label` of a picked device turned into its link. A label that runs on into
     * another word, such as one edited since, stays as text, and so does an `@` inside a word, as
     * in a mail address.
     */
    fun linked(text: String, picked: List<PickedDevice>): String {
        if (picked.isEmpty() || '@' !in text) return text
        // The longest label first, so `iPhone 17` is not read as `iPhone`.
        val labels = picked.map { it.label }.sortedByDescending { it.length }.joinToString("|", transform = Regex::escape)
        return Regex("(?<![A-Za-z0-9_])@($labels)(?![A-Za-z0-9_])").replace(text) { match ->
            val label = match.groupValues[1]
            DeviceLinks.markdown(label, picked.last { it.label == label }.id)
        }
    }

    data class Shown(val text: String, val picked: List<PickedDevice>)

    /** What the field shows for a draft: its links as `@label`, and their devices. */
    fun shown(draft: String): Shown {
        if (DeviceLinks.PREFIX !in draft) return Shown(draft, emptyList())
        val picked = mutableListOf<PickedDevice>()
        val text = DeviceLinks.pieces(draft).joinToString("") { piece ->
            when (piece) {
                is DeviceLinks.Piece.Text -> piece.text
                is DeviceLinks.Piece.Device -> {
                    // Two drafts put together can name two devices alike.
                    val label = label(piece.label, piece.id, picked)
                    if (picked.none { it.label == label }) picked += PickedDevice(piece.id, label)
                    "@$label"
                }
            }
        }
        return Shown(text, picked)
    }

    /** An `@` being typed and what follows it. */
    data class Token(val start: Int, val query: String) {
        val end get() = start + 1 + query.length
    }

    /**
     * The `@` the cursor is typing a device's name after: on the cursor's line, not inside a word,
     * as in a mail address. A name can hold spaces, and text around it needs none, as in Chinese.
     * Null in and after a name already picked, so text typed on after `@Mac` never reads as the
     * start of `Mac mini`.
     */
    fun token(text: String, cursor: Int, picked: List<PickedDevice>): Token? {
        if (cursor !in 1..text.length) return null
        val at = text.lastIndexOf('@', cursor - 1)
        if (at < 0) return null
        val query = text.substring(at + 1, cursor)
        if ('\n' in query || query.firstOrNull()?.isWhitespace() == true || text.getOrNull(at - 1).isWord()) return null
        if (picked.any { query.startsWith(it.label) && !query.getOrNull(it.label.length).isWord() }) return null
        return Token(at, query)
    }

    private fun Char?.isWord() = this != null && (this in 'a'..'z' || this in 'A'..'Z' || this in '0'..'9' || this == '_')
}

/**
 * The guardian's devices for the `@` menu, read as the dashboard's Devices page reads them.
 * One per workspace.
 */
class ChatDevices(private val api: InstanceApi) {
    private val _all = MutableStateFlow<List<ChatDevice>?>(null)
    /** Null until read, and where the Rome does not list them. */
    val all: StateFlow<List<ChatDevice>?> = _all.asStateFlow()

    /**
     * Reads the devices, and again every 15 seconds, until cancelled. A read waits until the
     * devices say whether they are online, so before the first one ends these are the server's last ones.
     */
    suspend fun watch(): Unit = coroutineScope {
        val last = if (_all.value != null) null else launch {
            // An empty last list may only mean that none was read.
            attempt { api.lastDevices().devices }?.takeIf { it.isNotEmpty() }?.let { _all.value = it }
        }
        while (true) {
            attempt { api.devices().devices }?.let {
                last?.cancel()
                _all.value = it
            }
            delay(READ_AGAIN_MS)
        }
    }

    private suspend fun <T> attempt(read: suspend () -> T): T? = try {
        read()
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    private companion object {
        const val READ_AGAIN_MS = 15_000L
    }
}
