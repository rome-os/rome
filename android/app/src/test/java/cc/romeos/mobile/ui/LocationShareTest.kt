package cc.romeos.mobile.ui

import android.Manifest
import android.app.Application
import android.location.Location
import android.location.LocationManager
import android.os.Looper
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LocationShareTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val manager = shadowOf(app.getSystemService(LocationManager::class.java))

    @Before fun aPhoneWithTheNetworkProviderOnly() {
        manager.setLocationEnabled(true)
        manager.setProviderEnabled(LocationManager.FUSED_PROVIDER, false)
        manager.setProviderEnabled(LocationManager.GPS_PROVIDER, false)
        manager.setProviderEnabled(LocationManager.NETWORK_PROVIDER, true)
    }

    private fun read(fix: Location? = null): PositionRead {
        val reading = CoroutineScope(Dispatchers.Unconfined).async { readPosition(app) }
        shadowOf(Looper.getMainLooper()).idle()
        fix?.let(manager::simulateLocation)
        shadowOf(Looper.getMainLooper()).idle()
        return runBlocking { reading.await() }
    }

    private fun fix() = Location(LocationManager.NETWORK_PROVIDER).apply {
        latitude = 30.25
        longitude = 120.125
        accuracy = 18.5f
        time = 1_798_598_971_000
        elapsedRealtimeNanos = SystemClock.elapsedRealtimeNanos()
    }

    @Test fun anApproximatePermissionIsEnoughForAPosition() {
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_COARSE_LOCATION)
        val found = read(fix()) as PositionRead.Found
        assertEquals(30.25, found.location.latitude, 0.0)
        assertEquals(120.125, found.location.longitude, 0.0)
    }

    /** Every provider looks at once: a silent one holds nobody up. */
    @Test fun theFirstProviderToFindThePhoneWins() {
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION)
        manager.setProviderEnabled(LocationManager.FUSED_PROVIDER, true)
        manager.setProviderEnabled(LocationManager.GPS_PROVIDER, true)
        val fromGps = fix().apply { provider = LocationManager.GPS_PROVIDER }
        assertEquals(LocationManager.GPS_PROVIDER, (read(fromGps) as PositionRead.Found).location.provider)
    }

    /** Android 9 and 10 throw when GPS is asked with an approximate permission only. */
    @Test fun aProviderThatRefusesThePermissionLeavesTheOthersLooking() {
        val found = runBlocking {
            firstFix(listOf("gps", "network")) { provider ->
                if (provider == "gps") throw SecurityException("requires ACCESS_FINE_LOCATION")
                yield()
                fix()
            }
        }
        assertEquals(LocationManager.NETWORK_PROVIDER, found?.provider)
        // None can: it ends without a position, and does not crash.
        assertNull(runBlocking { firstFix(listOf("gps")) { throw SecurityException("requires ACCESS_FINE_LOCATION") } })
    }

    @Test fun withoutAPositionItSaysWhy() {
        assertEquals(PositionRead.Refused, read())
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION)
        manager.setProviderEnabled(LocationManager.NETWORK_PROVIDER, false)
        assertEquals(PositionRead.NotFound, read())
        manager.setLocationEnabled(false)
        assertEquals(PositionRead.Off, read())
    }

    /** What core's `sharedLocationAnswer` reads: four numbers, the time in epoch milliseconds. */
    @Test fun shareCarriesThePositionBesideItsOwnContext() {
        val context = Json.parseToJsonElement("""{"from":"card"}""").jsonObject
        val sent = """{"from":"card","latitude":30.25,"longitude":120.125,"accuracy":18.5,"timestamp":1798598971000}"""
        assertEquals(Json.parseToJsonElement(sent), Json.parseToJsonElement(withPosition(context, fix()).toString()))
    }
}
