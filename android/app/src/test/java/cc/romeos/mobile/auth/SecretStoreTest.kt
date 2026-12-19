package cc.romeos.mobile.auth

import android.security.keystore.KeyPermanentlyInvalidatedException
import java.io.IOException
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SecretStoreTest {
    private val disk = MemoryStore()
    private var readFailure: Exception? = null
    private var writeFailure: Exception? = null
    private var deleted = 0
    private var deleteFailure = false
    private val raw = object : SecretStore by disk {
        override fun get(key: String): String? {
            readFailure?.let { throw it }
            return disk.get(key)
        }

        override fun set(key: String, value: String?) {
            if (value != null) writeFailure?.let { throw it }
            disk.set(key, value)
        }
    }
    private val store = RecoveringStore(raw) {
        if (deleteFailure) throw ProviderException()
        deleted++
        readFailure = null
        writeFailure = null
    }
    private val auth = CloudAuth("https://romeos.cc".toHttpUrl(), store)

    @Test fun temporaryFailuresPreserveTheAccountAndAllowRetry() {
        disk.set("cloud.credential", "saved")
        for (error in listOf(ProviderException(), IOException(), UnrecoverableKeyException())) {
            readFailure = error
            writeFailure = error
            assertTrue(auth.hasCredential)
            assertNull(store.optional.get("consent"))
            store.optional.set("last", "new")
            assertEquals(AuthError.StorageUnavailable, failure { store.get("cloud.credential") })
            assertEquals(AuthError.StorageUnavailable, failure { auth.beginSignIn(LoginProvider.Google) })
            assertEquals(setOf("cloud.credential"), disk.keys())
        }
        assertEquals(0, deleted)
        readFailure = null
        writeFailure = null
        assertEquals("saved", store.get("cloud.credential"))
        auth.beginSignIn(LoginProvider.Google)
        assertTrue("cloud.pendingSignIn" in disk.keys())
    }

    @Test fun aMissingKeyOnLaunchClearsOrphanedValuesAndAsksForSignIn() = runTest {
        disk.set("cloud.credential", "sealed")
        disk.set("consent", "sealed")
        readFailure = MissingKey()
        assertNull(store.optional.get("consent"))
        assertTrue(auth.hasCredential)
        val before = auth.generation
        assertEquals(AuthError.CredentialsReset, failure { auth.listInstances() })
        assertFalse(auth.hasCredential)
        assertTrue(disk.keys().isEmpty())
        assertEquals(0, deleted)
        assertTrue(auth.generation > before)
        readFailure = null
        auth.beginSignIn(LoginProvider.Google)
        assertTrue("cloud.pendingSignIn" in disk.keys())
    }

    @Test fun anInvalidKeyOnWriteIsReplacedOnTheNextAttempt() {
        disk.set("cloud.pendingSignIn", "old")
        writeFailure = ProviderException(KeyPermanentlyInvalidatedException())
        assertEquals(AuthError.CredentialsReset, failure { auth.beginSignIn(LoginProvider.Google) })
        assertTrue(disk.keys().isEmpty())
        assertEquals(1, deleted)
        val next = auth.beginSignIn(LoginProvider.Google)
        assertTrue(store.get("cloud.pendingSignIn")!!.contains(next.state))
    }

    @Test fun aFailedKeyDeletionCanBeRetried() {
        disk.set("cloud.credential", "sealed")
        deleteFailure = true
        readFailure = KeyPermanentlyInvalidatedException()
        assertEquals(AuthError.StorageUnavailable, failure { store.get("cloud.credential") })
        assertTrue(auth.hasCredential)
        deleteFailure = false
        assertEquals(AuthError.CredentialsReset, failure { store.get("cloud.credential") })
        assertFalse(auth.hasCredential)
    }

    @Test fun badCiphertextOnlyDropsTheAffectedEntry() {
        disk.set("cloud.credential", "saved")
        for (error in listOf(AEADBadTagException(), CorruptSecret())) {
            disk.set("session", "broken")
            readFailure = error
            assertNull(store.get("session"))
            assertEquals(setOf("cloud.credential"), disk.keys())
        }
        assertEquals(0, deleted)
    }

    @Test fun signOutCanStillClearAnUnreadableCredential() = runTest {
        disk.set("cloud.credential", "sealed")
        readFailure = ProviderException()
        val result = auth.endAccount()
        assertTrue(result.cleared)
        assertNull(result.credential)
        assertTrue(disk.keys().isEmpty())
    }

    private inline fun failure(block: () -> Any?): AuthError = try {
        block()
        error("Expected an authentication error")
    } catch (e: AuthException) {
        e.error
    }
}
