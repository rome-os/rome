package cc.romeos.mobile.settings

import cc.romeos.mobile.auth.SecretStore
import kotlinx.coroutines.CancellationException

/**
 * Tells the instance when the guardian switched the app's language, so what the server writes
 * (notices, the Concierge's language) follows it, as iOS's `LanguageSync`. Like the dashboard,
 * it writes only on a change, never on a first sight: a first run or a new instance only
 * remembers the language, so it never overwrites a choice made on another device. What it
 * remembers lives in the sign-in's store, so sign-out forgets it.
 */
class LanguageSync(private val store: SecretStore) {
    private var writing = false

    /**
     * Compares the app's language with the last one seen on this instance, and writes it when it
     * changed. A failed write is tried again next time. A visitor leaves the setting alone.
     */
    suspend fun check(host: String, current: String, isGuardian: suspend () -> Boolean, write: suspend (String) -> Unit) {
        val key = key(host)
        val seen = store.get(key)
        if (seen == null) {
            store.set(key, current)
            return
        }
        if (seen == current || writing) return
        writing = true
        try {
            if (!isGuardian()) return
            write(current)
            store.set(key, current)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Remembered as it was, so the next start tries again.
        } finally {
            writing = false
        }
    }

    companion object {
        /** The server's code for the app's language, as the dashboard names it. */
        fun code(language: String?): String = if (language?.startsWith("zh") == true) "zh-CN" else "en"

        fun key(host: String) = "guardianLanguage.$host"
    }
}
