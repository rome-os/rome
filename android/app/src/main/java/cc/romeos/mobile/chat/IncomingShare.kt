package cc.romeos.mobile.chat

import android.content.ComponentName
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.IntentCompat
import cc.romeos.mobile.MainActivity

/** What another app shared with Rome from the system's share sheet. The files are read once a chat takes them. */
class IncomingShare(val text: String?, val uris: List<Uri>) {
    /** The photos, then the other files. It asks each file's own app for its type, so not on the main thread. */
    fun photosAndFiles(context: Context): Pair<List<Uri>, List<Uri>> = uris.partition { uri ->
        runCatching { context.contentResolver.getType(uri) }.getOrNull()?.startsWith("image/") == true
    }

    companion object {
        /** Null when `intent` shares nothing Rome can take, or holds what the phone cannot unpack: an app can put anything in it. */
        fun of(context: Context, intent: Intent): IncomingShare? = runCatching { read(context, intent) }.getOrNull()

        private fun read(context: Context, intent: Intent): IncomingShare? {
            val streams = when (intent.action) {
                Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
                Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                else -> return null
            }
            val uris = streams.filter { takes(context, it) }
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.takeIf { it.isNotBlank() }
            return if (text == null && uris.isEmpty()) null else IncomingShare(text, uris)
        }

        /**
         * Only a file another app offers. Rome can read its own files without a grant, so an app
         * naming one could have Rome send what it holds: a `file://` path, or Rome's own provider,
         * which an address can also name with a user id before it (`0@authority`).
         */
        private fun takes(context: Context, uri: Uri): Boolean {
            if (uri.scheme != ContentResolver.SCHEME_CONTENT) return false
            val authority = uri.authority?.substringAfterLast('@') ?: return false
            return context.packageManager.resolveContentProvider(authority, 0)?.packageName != context.packageName
        }
    }
}

/** Offers a link in the system share sheet, with its title as a mail's subject. */
fun sendLink(context: Context, url: String, title: String?) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url)
    title?.takeIf { it.isNotBlank() }?.let { send.putExtra(Intent.EXTRA_SUBJECT, it) }
    runCatching { context.startActivity(shareSheet(context, send)) }
}

/** The system share sheet for `send`, without Rome in it: a file of Rome's does not come back to it. */
fun shareSheet(context: Context, send: Intent): Intent =
    Intent.createChooser(send, null).putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(ComponentName(context, MainActivity::class.java)))
