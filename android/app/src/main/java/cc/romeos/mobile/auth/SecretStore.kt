package cc.romeos.mobile.auth

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import java.security.InvalidKeyException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where the app keeps its credentials: string values by key. */
interface SecretStore {
    fun get(key: String): String?
    /** False if the value could not be sealed. Only sign-in requires the write to succeed. */
    fun set(key: String, value: String?): Boolean
    fun deleteKey(): Boolean
    fun keys(): Set<String>
    fun clear(): Boolean
}

/** Tests: a store in memory. */
class MemoryStore : SecretStore {
    private val values = mutableMapOf<String, String>()
    override fun get(key: String) = values[key]
    override fun set(key: String, value: String?): Boolean {
        if (value == null) values.remove(key) else values[key] = value
        return true
    }
    override fun deleteKey() = values.isEmpty()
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
class KeystoreStore(context: Context) : SecretStore {
    private val prefs = context.getSharedPreferences("secrets", Context.MODE_PRIVATE)

    override fun get(key: String): String? {
        return runCatching {
            val sealed = prefs.getString(key, null) ?: return null
            val bytes = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV))
            String(cipher.doFinal(bytes, IV, bytes.size - IV), Charsets.UTF_8)
        }.getOrNull()
    }

    override fun set(key: String, value: String?): Boolean = runCatching {
        if (value == null) {
            prefs.edit { remove(key) }
        } else {
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val sealed = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
            prefs.edit { putString(key, Base64.encodeToString(sealed, Base64.NO_WRAP)) }
        }
    }.isSuccess

    override fun keys(): Set<String> = prefs.all.keys

    override fun clear() = runCatching { prefs.edit().clear().commit() }.getOrDefault(false)

    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    override fun deleteKey() = keys().isEmpty() && runCatching { keystore().deleteEntry(ALIAS) }.isSuccess

    private fun key(): SecretKey {
        (keystore().getKey(ALIAS, null) as? SecretKey)?.let { return it }
        // A failed lookup does not prove the key is gone. Never replace it under saved data.
        if (keys().isNotEmpty()) throw InvalidKeyException()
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
    }
}
