package cc.romeos.mobile.voice

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioRecord
import android.os.Build
import androidx.core.content.edit

/** A microphone the phone can record from. `name` is null for the phone's own. */
data class MicrophoneOption(val id: String, val name: String?, val type: Int)

/**
 * Which microphone dictation and a voice conversation record from, kept on this phone
 * (ios/Rome/Features/VoiceInput/MicrophoneChoice.swift). None chosen is the system default. A
 * chosen microphone that is unplugged switches the choice to the system default, which stays
 * chosen when it comes back.
 */
class MicrophoneChoice(private val context: Context) {
    private val manager = context.getSystemService(AudioManager::class.java)
    private val prefs = context.getSharedPreferences("voice", Context.MODE_PRIVATE)

    var chosen: String?
        get() = prefs.getString(KEY, null)
        set(value) = prefs.edit { if (value == null) remove(KEY) else putString(KEY, value) }

    /** The microphones connected now, the phone's own first. */
    fun options(): List<MicrophoneOption> = inputs().map(::option).distinctBy { it.id }.sortedBy { it.type != AudioDeviceInfo.TYPE_BUILTIN_MIC }

    /** The chosen microphone while it is connected; else null, and the choice goes back to the system default. */
    fun settle(): MicrophoneOption? {
        val id = chosen ?: return null
        val options = options()
        val option = options.firstOrNull { it.id == id }
        // An empty list is the system not having answered, not every microphone gone.
        if (option == null && options.isNotEmpty()) chosen = null
        return option
    }

    /** The device behind the chosen microphone, for a recorder's `preferredDevice`; null for the system default. */
    fun device(): AudioDeviceInfo? = settle()?.let { picked -> inputs().firstOrNull { option(it).id == picked.id } }

    /** Points `record` at the chosen microphone. A Bluetooth one records only over a call's link, until [close]. */
    fun open(record: AudioRecord) {
        val device = device() ?: return
        record.preferredDevice = device
        if (device.type in BLUETOOTH) link(true)
    }

    fun close() {
        if (linked) link(false)
    }

    private var linked = false

    private fun link(on: Boolean) {
        linked = on
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (!on) return manager.clearCommunicationDevice()
            manager.availableCommunicationDevices.firstOrNull { it.type in BLUETOOTH }?.let { runCatching { manager.setCommunicationDevice(it) } }
        } else {
            @Suppress("DEPRECATION") // Before Android 12 there is no setCommunicationDevice.
            if (on) manager.startBluetoothSco() else manager.stopBluetoothSco()
        }
    }

    /** Calls `onChange` as microphones and speakers come and go, on the main thread, until the answer is called. */
    fun watch(onChange: () -> Unit): () -> Unit {
        val callback = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = onChange()
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = onChange()
        }
        manager.registerAudioDeviceCallback(callback, null)
        return { manager.unregisterAudioDeviceCallback(callback) }
    }

    private fun inputs() = manager.getDevices(AudioManager.GET_DEVICES_INPUTS).filter { it.type in MICROPHONES }

    private fun option(device: AudioDeviceInfo): MicrophoneOption {
        val own = device.type == AudioDeviceInfo.TYPE_BUILTIN_MIC
        val name = if (own) null else device.productName?.toString()?.takeIf { it.isNotBlank() && it != Build.MODEL }
        return MicrophoneOption(if (own) PHONE else "${device.type}:${name.orEmpty()}", name, device.type)
    }

    internal companion object {
        private const val KEY = "microphone"
        const val PHONE = "phone"
        val BLUETOOTH = setOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET)
        private val MICROPHONES = BLUETOOTH + setOf(
            AudioDeviceInfo.TYPE_BUILTIN_MIC,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_DEVICE,
        )

        /** Where a voice conversation plays, best first: a headset when one is on, else the loudspeaker. */
        private val SPEAKERS = listOf(
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_HEARING_AID,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
        )

        /**
         * The device type a conversation plays on, among the `connected` ones, with the microphone
         * `chosen` (null for the system default). A headset chosen as the microphone plays too: a
         * Bluetooth one does both or neither, so any other choice leaves it.
         */
        fun speaker(connected: Collection<Int>, chosen: Int?): Int? {
            if (chosen != null && chosen != AudioDeviceInfo.TYPE_BUILTIN_MIC && chosen in connected) return chosen
            return SPEAKERS.firstOrNull { it in connected && (chosen == null || it !in BLUETOOTH) }
        }
    }
}
