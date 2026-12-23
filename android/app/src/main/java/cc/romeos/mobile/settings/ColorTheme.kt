package cc.romeos.mobile.settings

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.Resources
import android.content.res.TypedArray
import androidx.annotation.ColorInt
import androidx.annotation.ColorRes
import androidx.core.content.edit
import cc.romeos.mobile.R

/**
 * One of the dashboard's themes, as iOS's Settings › Theme: the app's colors with some changed
 * (`design/themes.json`). Kept on this phone across sign-out, apart from the web dashboard's.
 */
class ColorTheme private constructor(val id: String, val name: String, private val changed: Map<Int, Int>) {
    /** The theme's own value for the color [id], or null where it keeps the app's. Light or dark as the resources it was read from. */
    @ColorInt
    fun color(@ColorRes id: Int): Int? = changed[id]

    companion object {
        private const val PREFS = "settings"
        private const val KEY = "theme"

        /** Every theme, in the order the picker shows them. The first, Ember, changes nothing. */
        // Lint reads every typed array as a styleable of one type; these hold ids, text and colors by place.
        @SuppressLint("ResourceType", "ResourceAsColor")
        fun all(resources: Resources): List<ColorTheme> = resources.array(R.array.color_themes) { themes ->
            List(themes.length()) { at ->
                resources.array(themes.getResourceId(at, 0)) { theme ->
                    val pairs = (2 until theme.length() step 2).associate { theme.getResourceId(it, 0) to theme.getColor(it + 1, 0) }
                    ColorTheme(theme.getString(0).orEmpty(), theme.getString(1).orEmpty(), pairs)
                }
            }
        }

        /** The theme picked in Settings; Ember until one is, or when this build does not have it. */
        fun read(context: Context): ColorTheme {
            val key = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
            val themes = all(context.resources)
            return themes.firstOrNull { it.id == key } ?: themes.first()
        }

        fun save(context: Context, theme: ColorTheme) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit { putString(KEY, theme.id) }
        }

        private fun <T> Resources.array(id: Int, read: (TypedArray) -> T): T {
            val array = obtainTypedArray(id)
            return try {
                read(array)
            } finally {
                array.recycle()
            }
        }
    }
}
