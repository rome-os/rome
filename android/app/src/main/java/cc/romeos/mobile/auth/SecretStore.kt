package cc.romeos.mobile.auth

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.util.concurrent.CancellationException
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where the app keeps its credentials: string values by key. */
interface SecretStore {
    fun get(key: String): String?
    fun set(key: String, value: String?)
    fun keys(): Set<String>
    fun clear(): Boolean
}

/** Tests: a store in memory. */
class MemoryStore : SecretStore {
    private val values = mutableMapOf<String, String>()
    override fun get(key: String) = values[key]
    override fun set(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }
    override fun keys() = values.keys.toSet()
    override fun clear(): Boolean {
        values.clear()
        return true
    }
}

/**
 * Values sealed with an AES-GCM key that stays in the Android Keystore, kept
 * in private preferences. Backup is off for the app, and the key never leaves
 * this phone, so a copied file opens nowhere else.
 */
internal class KeystoreStore(context: Context) : SecretStore {
    private val prefs = context.getSharedPreferences("secrets", Context.MODE_PRIVATE)

    override fun get(key: String): String? {
        val sealed = prefs.getString(key, null) ?: return null
        val bytes = try {
            Base64.decode(sealed, Base64.NO_WRAP)
        } catch (_: IllegalArgumentException) {
            throw CorruptSecret()
        }
        if (bytes.size < IV + TAG_BYTES) throw CorruptSecret()
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BYTES * 8, bytes, 0, IV))
        return String(cipher.doFinal(bytes, IV, bytes.size - IV), Charsets.UTF_8)
    }

    override fun set(key: String, value: String?) {
        if (value == null) {
            prefs.edit { remove(key) }
            return
        }
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        prefs.edit { putString(key, Base64.encodeToString(sealed, Base64.NO_WRAP)) }
    }

    override fun keys(): Set<String> = prefs.all.keys

    override fun clear() = prefs.edit().clear().commit()

    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun deleteKey() = keystore().deleteEntry(ALIAS)

    private fun key(): SecretKey {
        val keystore = keystore()
        (keystore.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        // Never generate a replacement over an entry the provider temporarily cannot read.
        if (keystore.containsAlias(ALIAS)) throw GeneralSecurityException()
        if (prefs.all.isNotEmpty()) throw MissingKey()
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val ALIAS = "rome-secrets"
        const val TRANSFORM = "AES/GCM/NoPadding"
        const val IV = 12
        const val TAG_BYTES = 16
    }
}

internal class MissingKey : GeneralSecurityException()
internal class CorruptSecret : BadPaddingException()

/** Only a lost key makes every value unreadable. A busy provider leaves the account intact. */
internal class RecoveringStore(
    private val raw: SecretStore,
    private val deleteKey: () -> Unit,
) : SecretStore by raw {
    override fun get(key: String): String? = access {
        try {
            raw.get(key)
        } catch (_: BadPaddingException) {
            // A failed GCM tag identifies one bad value, not a broken key.
            raw.set(key, null)
            null
        }
    }

    override fun set(key: String, value: String?) = access { raw.set(key, value) }

    private inline fun <T> access(block: () -> T): T = try {
        block()
    } catch (e: Exception) {
        if (!e.isStorageFailure()) throw e
        val lost = generateSequence<Throwable>(e) { it.cause }.firstOrNull {
            it is KeyPermanentlyInvalidatedException || it is MissingKey
        }
        if (lost != null && reset(lost)) throw AuthException(AuthError.CredentialsReset)
        throw AuthException(AuthError.StorageUnavailable)
    }

    private fun reset(cause: Throwable): Boolean = try {
        if (cause !is MissingKey) deleteKey()
        raw.clear()
    } catch (failure: Exception) {
        if (!failure.isStorageFailure()) throw failure
        false
    }

    // Consent and the last opened Rome load before sign-in. Leave recovery and its message to auth.
    val optional = object : SecretStore by raw {
        override fun get(key: String) = try {
            raw.get(key)
        } catch (e: Exception) {
            if (!e.isStorageFailure()) throw e
            null
        }

        override fun set(key: String, value: String?) {
            try {
                raw.set(key, value)
            } catch (e: Exception) {
                if (!e.isStorageFailure()) throw e
            }
        }
    }

    private fun Exception.isStorageFailure() =
        this is GeneralSecurityException || this is ProviderException || this is IOException ||
            (this is IllegalStateException && this !is CancellationException)
}
