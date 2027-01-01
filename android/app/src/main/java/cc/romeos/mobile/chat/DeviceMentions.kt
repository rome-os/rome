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

    /** The link to a device. A bracket or a line break in its name would end the link's text early. */
    fun markdown(name: String, id: String): String {
        val label = name.filter { it != '[' && it != ']' }.trim().replace(Regex("""\s+"""), " ").ifEmpty { "Device" }
        return "[@$label]($PREFIX${LinkId.encode(id)})"
    }

    sealed interface Piece {
        data class Text(val text: String) : Piece

        data class Device(val id: String, val name: String) : Piece
    }

    /** A device's link in a text, its name the first group. */
    val link = Regex("""\[@([^\[\]\n]+)]\((#rome-device=[^()\s]+)\)""")

    /**
     * A message's words, with each device link in them apart. The guardian's own words are not
     * Markdown on this phone, so only these links are read. `tests/fixtures/device-mentions.json`
     * holds cases the dashboard and iOS read too.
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

    private val image = Regex("!(?=${link.pattern})")

    /** The text as it is sent. Markdown reads a `!` right before a link as an image, so a space parts them. */
    fun sent(text: String): String = text.replace(image, "! ")

    /** The text with each device link as `@name`: what a copy holds, and what a text from outside the field becomes. */
    fun plain(text: String): String = pieces(text).joinToString("") {
        when (it) {
            is Piece.Text -> it.text
            is Piece.Device -> "@${it.name}"
        }
    }
}

/**
 * Whether an `@` typed at `at` starts a device's name: not inside a word, as in a mail address,
 * nor after a slash, as in a web address. Text around it needs no space, as in Chinese.
 */
fun startsDevice(text: CharSequence, at: Int): Boolean =
    text.getOrNull(at) == '@' && text.getOrNull(at - 1).let { it == null || !(it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '_' || it == '/') }

/**
 * The guardian's devices for the page an `@` opens, read as the dashboard's Devices page reads them.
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
