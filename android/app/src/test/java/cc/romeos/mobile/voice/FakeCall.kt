package cc.romeos.mobile.voice

import java.io.IOException
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.encodeUtf8
import okio.ByteString.Companion.toByteString

/** Rome's end of a voice conversation: one per connection the phone opened. */
internal class FakeSocket(private val listener: WebSocketListener) : WebSocket {
    val sent = mutableListOf<Any>()
    var canceled = false
    var closed = false
    /** Still opening: what is sent waits in the queue. */
    var opening = false

    override fun request() = Request.Builder().url("https://example.com/ws/voice-conversation").build()
    override fun queueSize() = if (opening) chunks.sumOf { it.size.toLong() } else 0L
    override fun send(text: String) = sent.add(text)
    override fun send(bytes: ByteString) = sent.add(bytes)
    override fun close(code: Int, reason: String?) = true.also { closed = true }
    override fun cancel() { canceled = true }

    val chunks get() = sent.filterIsInstance<ByteString>()
    fun says(text: String) = listener.onMessage(this, text)
    fun plays(bytes: ByteString) = listener.onMessage(this, bytes)
    fun ready() = says("""{"type":"ready","sampleRate":24000}""")
    fun state(name: String) = says("""{"type":"state","state":"$name"}""")
    fun drop() = listener.onFailure(this, IOException("dropped"), null)
}

/** The phone's sound, with no phone. */
internal class FakeAudio : ConversationAudio {
    val played = mutableListOf<ByteString>()
    val log = mutableListOf<String>()
    var refuses = false
    lateinit var microphone: (ByteString) -> Unit
    lateinit var lost: () -> Unit

    override fun start(onChunk: (ByteString) -> Unit, onLost: () -> Unit) {
        if (refuses) throw IOException("no microphone")
        log += "start"
        microphone = onChunk
        lost = onLost
    }
    override fun play(chunk: ByteString, sampleRate: Int) { played += chunk }
    override fun clear() { log += "clear" }
    override fun pause() { log += "pause" }
    override fun resume() {
        if (refuses) throw IOException("in a phone call")
        log += "resume"
    }
    override val microphoneLevel = 0.25f
    override val replyLevel = 0.75f
    override fun close() { log += "close" }
}

internal fun sound(name: String): ByteString = name.encodeUtf8()

internal fun samples(vararg values: Int): ByteString =
    ByteArray(values.size * 2) { (values[it / 2] shr (8 * (it % 2))).toByte() }.toByteString()
