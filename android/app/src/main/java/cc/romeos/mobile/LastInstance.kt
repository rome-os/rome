package cc.romeos.mobile

import cc.romeos.mobile.auth.SecretStore
import cc.romeos.mobile.net.CloudInstance
import cc.romeos.mobile.net.RomeJson

/**
 * The Rome this phone opened last, kept with the sign-in (`lastInstanceID` and `lastInstanceRecord`
 * on iOS): the next launch opens it again, and shows what was kept of it from its record while
 * the open runs.
 */
class LastInstance(private val store: SecretStore) {
    /** The id of the Rome opened last. */
    var id: String?
        get() = store.get(KEY_ID)
        set(value) { store.set(KEY_ID, value) }

    /** Its record as Rome Cloud listed it when it last opened: name, origin and role. */
    var record: CloudInstance?
        get() = store.get(KEY_RECORD)?.let { runCatching { RomeJson.decodeFromString(CloudInstance.serializer(), it) }.getOrNull() }
        set(value) {
            store.set(KEY_RECORD, value?.let { RomeJson.encodeToString(CloudInstance.serializer(), it) })
        }

    /** The record a launch shows a preview of: the one opened last, running then, and the account's own. */
    fun cached(): CloudInstance? = record?.takeIf { it.id == id && it.isRunning && !it.isVisitor }

    /** Sign-out: nothing of the account's Romes is kept. */
    fun forget() {
        id = null
        record = null
    }

    companion object {
        private const val KEY_ID = "app.lastInstance"
        private const val KEY_RECORD = "app.lastInstanceRecord"

        /**
         * The Rome opened last, down for an upgrade this phone may be waiting on: the account's own
         * only, never one it now only visits.
         */
        fun upgrading(list: List<CloudInstance>, lastId: String?): CloudInstance? =
            list.firstOrNull { it.id == lastId && !it.isRunning && !it.isVisitor }

        /** The Rome an upgrade wait opens once it runs again: the account's own only. */
        fun backFromUpgrade(list: List<CloudInstance>, id: String): CloudInstance? =
            list.firstOrNull { it.id == id && it.isRunning && !it.isVisitor }
    }
}
