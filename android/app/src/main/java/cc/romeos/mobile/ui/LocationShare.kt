package cc.romeos.mobile.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.CardReply
import kotlin.coroutines.resume
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// The share-location card's part on the phone, as iOS's `LocationCard` does it: core draws the
// card and decides what its events mean, and the app adds the phone's position to Share. The
// position is read once, on the press, and kept nowhere.

/** The one event a client fills in itself (`SHARE_LOCATION_EVENT` in packages/api-types/src/location-card.ts). */
private const val SHARE_LOCATION = "share-location"

private val LOCATION_PERMISSIONS = arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)

/** How long one provider may take to find the phone. */
private const val FIX_MILLIS = 10_000L

/** What a read of the phone's position gave. */
internal sealed interface PositionRead {
    data class Found(val location: Location) : PositionRead
    /** The guardian refused Rome the permission. */
    data object Refused : PositionRead
    /** Location is off for the whole phone. */
    data object Off : PositionRead
    data object NotFound : PositionRead
}

/**
 * `send` for the share-location card: Share asks Android for the permission if it must, and
 * carries the position. Without one nothing is sent, and the card says why and stays open.
 */
@Composable
internal fun sharingLocation(send: suspend (String, JsonObject?) -> CardReply): suspend (String, JsonObject?) -> CardReply {
    val context = LocalContext.current
    val permission = remember { PermissionWait() }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { permission.answered?.complete(Unit) }
    val refused = stringResource(R.string.location_refused)
    val off = stringResource(R.string.location_off)
    val notFound = stringResource(R.string.location_not_found)
    return { name, eventContext ->
        if (name != SHARE_LOCATION) {
            send(name, eventContext)
        } else {
            if (!mayLocate(context)) {
                val answered = CompletableDeferred<Unit>()
                permission.answered = answered
                ask.launch(LOCATION_PERMISSIONS)
                answered.await()
            }
            when (val read = readPosition(context)) {
                is PositionRead.Found -> send(name, withPosition(eventContext, read.location))
                PositionRead.Refused -> CardReply(ok = false, error = refused)
                PositionRead.Off -> CardReply(ok = false, error = off)
                PositionRead.NotFound -> CardReply(ok = false, error = notFound)
            }
        }
    }
}

/** The press that waits for Android's permission dialog. */
private class PermissionWait {
    var answered: CompletableDeferred<Unit>? = null
}

/** An approximate position is enough: the agent is told how precise it is. */
private fun mayLocate(context: Context) =
    LOCATION_PERMISSIONS.any { ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED }

/** The event's context with the position in it, as core reads it (`SharedPosition`). */
internal fun withPosition(context: JsonObject?, location: Location) = JsonObject(
    context.orEmpty() + mapOf(
        "latitude" to JsonPrimitive(location.latitude),
        "longitude" to JsonPrimitive(location.longitude),
        "accuracy" to JsonPrimitive(location.accuracy.toDouble()),
        "timestamp" to JsonPrimitive(location.time),
    ),
)

/**
 * Where the phone is now, from Android's own providers, so a phone without Google's services
 * answers too: the fused one where there is one, else the network, else GPS.
 */
internal suspend fun readPosition(context: Context): PositionRead {
    if (!mayLocate(context)) return PositionRead.Refused
    val manager = context.getSystemService(LocationManager::class.java) ?: return PositionRead.NotFound
    if (!LocationManagerCompat.isLocationEnabled(manager)) return PositionRead.Off
    val providers = listOfNotNull(
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) LocationManager.FUSED_PROVIDER else null,
        LocationManager.NETWORK_PROVIDER,
        LocationManager.GPS_PROVIDER,
    )
    for (provider in providers) {
        if (!manager.isProviderEnabled(provider)) continue
        // Without its accuracy a position would read as exact.
        val fix = withTimeoutOrNull(FIX_MILLIS) { currentLocation(context, manager, provider) }?.takeIf { it.hasAccuracy() }
        if (fix != null) return PositionRead.Found(fix)
    }
    return PositionRead.NotFound
}

@SuppressLint("MissingPermission") // readPosition checks it.
private suspend fun currentLocation(context: Context, manager: LocationManager, provider: String): Location? =
    suspendCancellableCoroutine { waiting ->
        val cancel = CancellationSignal()
        waiting.invokeOnCancellation { cancel.cancel() }
        LocationManagerCompat.getCurrentLocation(manager, provider, cancel, ContextCompat.getMainExecutor(context)) {
            if (waiting.isActive) waiting.resume(it)
        }
    }
