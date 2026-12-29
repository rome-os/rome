package cc.romeos.mobile.node

import android.Manifest
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import cc.romeos.mobile.net.RomeJson
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * What the actions pass on to the calendar store and what they refuse before it. What the store does
 * with it is for `CalendarProviderTest`, on a device: Robolectric has no calendar store.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CalendarCapabilityTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val calendar = CalendarCapability(DeviceKind.Phone, app)

    /** Writes down each call. */
    class Store : ContentProvider() {
        val calls = mutableListOf<String>()
        val values = mutableListOf<ContentValues>()
        var refuses: RuntimeException? = null
        override fun onCreate() = true
        override fun getType(uri: Uri): String? = null
        override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, sortOrder: String?): Cursor {
            refuses?.let { throw it }
            calls += "query $uri ${projection?.toList()} $selection ${args?.toList()} $sortOrder"
            return MatrixCursor(arrayOf("_id", "title", "share", "rrule")).apply {
                addRow(arrayOf<Any?>(1L, "Dentist", 0.5, null))
                addRow(arrayOf<Any?>(2L, "Lunch", 1.5, "FREQ=DAILY"))
            }
        }
        override fun insert(uri: Uri, values: ContentValues?): Uri {
            calls += "insert $uri"
            this.values += values!!
            return Uri.withAppendedPath(uri, "7")
        }
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?): Int {
            calls += "update $uri $selection ${args?.toList()}"
            this.values += values!!
            return 1
        }
        override fun delete(uri: Uri, selection: String?, args: Array<String>?): Int {
            calls += "delete $uri $selection ${args?.toList()}"
            return 2
        }
    }

    private lateinit var store: Store

    @Before fun install() {
        store = Robolectric.buildContentProvider(Store::class.java).create("com.android.calendar").get()
    }

    private fun run(action: String, args: String) = runBlocking { calendar.run(action, RomeJson.parseToJsonElement(args)) }
    private fun NodeResult.json() = (this as NodeResult.Ok).value
    private fun refusal(action: String, args: String) = (run(action, args) as NodeResult.Failed).also { assertEquals("invalid_args", it.code) }.message

    @Test fun aQueryGoesToTheStoreAsItIsAndLeavesNullsOut() {
        val answer = run(
            "calendar.query",
            """{"uri":"content://com.android.calendar/events","projection":["_id","title"],"selection":"title=?","selectionArgs":["Dentist"],"sortOrder":"dtstart DESC"}""",
        ).json()
        assertEquals(listOf("query content://com.android.calendar/events [_id, title] title=? [Dentist] dtstart DESC"), store.calls)
        assertEquals("""[{"_id":1,"title":"Dentist","share":0.5},{"_id":2,"title":"Lunch","share":1.5,"rrule":"FREQ=DAILY"}]""", answer.getValue("rows").toString())
        val one = run("calendar.query", """{"uri":"content://com.android.calendar/events","limit":1}""").json()
        assertEquals(1, one.getValue("rows").jsonArray.size)
        assertTrue("more" in one)
    }

    @Test fun aBatchGoesToTheStoreWithItsValuesAndReferences() {
        val answer = run(
            "calendar.apply_batch",
            """{"operations":[
            {"type":"insert","uri":"content://com.android.calendar/events","values":{"title":"A","dtstart":1795071600000,"allDay":true,"eventLocation":null}},
            {"type":"insert","uri":"content://com.android.calendar/reminders","values":{"minutes":30},"valueBackReferences":{"event_id":0}},
            {"type":"update","uri":"content://com.android.calendar/events/3","values":{"title":"B"},"expectedCount":1},
            {"type":"delete","uri":"content://com.android.calendar/events","selection":"original_id=?","selectionArgs":["3"]}]}""",
        ).json()
        assertEquals(
            listOf("insert content://com.android.calendar/events", "insert content://com.android.calendar/reminders", "update content://com.android.calendar/events/3 null null", "delete content://com.android.calendar/events original_id=? [3]"),
            store.calls,
        )
        assertEquals(1795071600000L, store.values[0].getAsLong("dtstart"))
        assertEquals(1, store.values[0].getAsInteger("allDay"))
        assertTrue(store.values[0].containsKey("eventLocation"))
        assertEquals(7L, store.values[1].getAsLong("event_id"))
        assertEquals("""[{"uri":"content://com.android.calendar/events/7"},{"uri":"content://com.android.calendar/reminders/7"},{"count":1},{"count":2}]""", answer.getValue("results").toString())
    }

    @Test fun argsWithoutASelectionReachTheStoreWhichRefusesThem() {
        run("calendar.apply_batch", """{"operations":[{"type":"delete","uri":"content://com.android.calendar/calendars","selectionArgs":["3"]}]}""")
        assertEquals(listOf("delete content://com.android.calendar/calendars null [3]"), store.calls)
    }

    @Test fun onlyTheCalendarStoreIsAsked() {
        for (uri in listOf("content://com.android.contacts/contacts", "file:///data/data/x", "content://user@com.android.calendar/events", "events")) {
            assertTrue(refusal("calendar.query", """{"uri":"$uri"}""").startsWith("uri must start with"))
            assertTrue(refusal("calendar.apply_batch", """{"operations":[{"type":"delete","uri":"$uri"}]}""").startsWith("uri must start with"))
        }
        assertTrue(store.calls.isEmpty())
    }

    @Test fun saysWhatIsWrongWithTheArguments() {
        assertEquals("uri is required.", refusal("calendar.query", "{}"))
        assertTrue(refusal("calendar.query", """{"url":"x"}""").startsWith("args has no \"url\""))
        assertEquals("operations must be an array with at least one operation.", refusal("calendar.apply_batch", """{"operations":[]}"""))
        val at = """"uri":"content://com.android.calendar/events""""
        assertTrue(refusal("calendar.apply_batch", """{"operations":[{"type":"upsert",$at}]}""").startsWith("type must be one of"))
        assertTrue(refusal("calendar.apply_batch", """{"operations":[{"type":"insert",$at,"values":{"title":["a"]}}]}""").startsWith("title must be"))
        assertTrue(refusal("calendar.query", """{$at,"limit":0}""").startsWith("limit must be"))
        assertTrue(store.calls.isEmpty())
    }

    @Test fun theStoresOwnWordsComeBack() {
        store.refuses = IllegalArgumentException("Invalid column nope")
        val failed = run("calendar.query", """{"uri":"content://com.android.calendar/events"}""") as NodeResult.Failed
        assertEquals("calendar_failed", failed.code)
        assertEquals("IllegalArgumentException: Invalid column nope", failed.message)
    }

    @Test fun itIsGrantedOnceAndroidGaveBothPermissions() {
        assertFalse(calendar.granted)
        shadowOf(app).grantPermissions(Manifest.permission.READ_CALENDAR)
        assertFalse(calendar.granted)
        shadowOf(app).grantPermissions(Manifest.permission.WRITE_CALENDAR)
        assertTrue(calendar.granted)
    }

    @Test fun itsUsageIsWithinWhatARomeTakesAndItsExamplesAreValidJson() {
        // `PUT /api/device-connections` refuses a longer description, and the whole report with it.
        for (action in calendar.actions) assertTrue("${action.name}: ${action.usage.length}", action.usage.length <= 4000)
        for (action in calendar.actions) RomeJson.parseToJsonElement(action.usage.substringAfter("Example").substringAfter(": ")).jsonObject
    }
}
