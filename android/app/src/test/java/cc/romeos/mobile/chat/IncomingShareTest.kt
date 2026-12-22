package cc.romeos.mobile.chat

import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ProviderInfo
import android.net.Uri
import android.os.BadParcelableException
import android.os.Parcel
import android.os.Parcelable
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class IncomingShareTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val photo = Uri.parse("content://photos/1.jpg")
    private val paper = Uri.parse("content://photos/2.pdf")

    /** Another app's files, typed by their names. */
    class Photos : ContentProvider() {
        override fun onCreate() = true
        override fun getType(uri: Uri) = when (uri.lastPathSegment?.substringAfterLast('.')) {
            "jpg" -> "image/jpeg"
            "pdf" -> "application/pdf"
            else -> throw SecurityException("no grant")
        }
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, sort: String?) = null
        override fun insert(uri: Uri, values: ContentValues?) = null
        override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
    }

    @Before fun otherApp() {
        Robolectric.buildContentProvider(Photos::class.java).create(ProviderInfo().apply { authority = "photos" })
    }

    private fun send(uri: Uri?, text: String? = null) =
        IncomingShare.of(app, Intent(Intent.ACTION_SEND).setType("*/*").putExtra(Intent.EXTRA_STREAM, uri).putExtra(Intent.EXTRA_TEXT, text))

    /** Of a class Rome does not have, once it has gone from one app to the other. */
    class Note : Parcelable {
        override fun describeContents() = 0
        override fun writeToParcel(dest: Parcel, flags: Int) = Unit
        companion object CREATOR : Parcelable.Creator<Note> {
            override fun createFromParcel(source: Parcel) = Note()
            override fun newArray(size: Int) = arrayOfNulls<Note>(size)
        }
    }

    // Android 12L and older unpack every extra to read one.
    @Config(sdk = [32])
    @Test fun aShareThePhoneCannotUnpackIsNone() {
        val parcel = Parcel.obtain()
        Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "look").putExtra("note", Note()).writeToParcel(parcel, 0)
        parcel.setDataPosition(0)
        val arrived = Intent.CREATOR.createFromParcel(parcel).apply { setExtrasClassLoader(object : ClassLoader(null) {}) }
        assertThrows(BadParcelableException::class.java) { arrived.getCharSequenceExtra(Intent.EXTRA_TEXT) }
        assertNull(IncomingShare.of(app, arrived))
    }

    @Test fun severalFilesSplitIntoPhotosAndFilesByTheirOwnTypes() {
        val unreadable = Uri.parse("content://photos/3")
        val shared = IncomingShare.of(
            app,
            Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/*").putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(paper, photo, unreadable)),
        )!!
        // The composer says why a file could not be read.
        assertEquals(listOf(photo) to listOf(paper, unreadable), shared.photosAndFiles(app))
        assertNull(shared.text)
    }

    @Test fun aLinkIsTextAndAFileCanBringItsOwn() {
        val link = send(null, "https://example.com")!!
        assertEquals("https://example.com", link.text)
        assertEquals(emptyList<Uri>(), link.uris)
        val both = send(paper, "for you")!!
        assertEquals("for you", both.text)
        assertEquals(listOf(paper), both.uris)
    }

    @Test fun romesOwnFilesAreNeverTaken() {
        val own = "${app.packageName}.files"
        assertNull(send(Uri.parse("file:///data/data/${app.packageName}/no_backup/Drafts/a")))
        assertNull(send(Uri.parse("content://$own/outputs/a.pdf")))
        assertNull(send(Uri.parse("content://0@$own/outputs/a.pdf")))
        assertEquals("look", send(Uri.parse("content://$own/outputs/a.pdf"), "look")!!.let { assertEquals(0, it.uris.size); it.text })
    }

    @Test fun anotherIntentOrAnEmptyShareIsNone() {
        assertNull(IncomingShare.of(app, Intent(Intent.ACTION_MAIN)))
        assertNull(send(null, "  "))
    }
}
