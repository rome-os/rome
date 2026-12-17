package cc.romeos.mobile.settings

import android.content.Context
import android.content.res.Configuration
import androidx.core.content.edit

/**
 * Light, dark, or the system's choice, as iOS's Settings › Appearance: one setting for the whole
 * app, kept on this phone across sign-out and apart from the web dashboard's.
 */
enum class Appearance(val key: String) {
    Automatic("automatic"),
    Light("light"),
    Dark("dark"),
    ;

    /**
     * The activity's configuration with this appearance laid over the system's: its night bits,
     * so every screen, dialog, system bar and resource follows it. Null for Automatic, which
     * leaves the system's as it is.
     */
    fun over(system: Configuration): Configuration? {
        val night = when (this) {
            Automatic -> return null
            Light -> Configuration.UI_MODE_NIGHT_NO
            Dark -> Configuration.UI_MODE_NIGHT_YES
        }
        return Configuration().apply { uiMode = (system.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or night }
    }

    companion object {
        private const val PREFS = "settings"
        private const val KEY = "appearance"

        fun of(key: String?): Appearance = entries.firstOrNull { it.key == key } ?: Automatic

        fun read(context: Context): Appearance = of(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null))

        fun save(context: Context, appearance: Appearance) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit { putString(KEY, appearance.key) }
        }
    }
}
