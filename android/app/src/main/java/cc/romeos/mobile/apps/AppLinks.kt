package cc.romeos.mobile.apps

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import cc.romeos.mobile.net.AppUpgrade
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

// What the phone needs to know about the instance's apps, kept apart from the screens so tests
// read it (ios/Rome/Features/Apps/AppLinks.swift, AppActions.swift, AppsScreen.swift).

object AppLinks {
    /** The apps the guardian made or installed: not the ones that ship with Rome, not those off the launcher. The web splits them the same way. */
    fun mine(apps: List<InstalledApp>): List<InstalledApp> =
        apps.filter { app -> app.origin != null && app.origin != "builtin" && app.inLauncher }

    /** The app's full-screen page on the instance: its `fullHref`, or `/full/apps/<id>` built the way the server builds it. */
    fun fullUrl(origin: String, app: InstalledApp): String {
        val path = app.fullHref?.takeIf { it.startsWith("/") } ?: "/full/apps/${segment(app.id)}"
        return origin.trimEnd('/') + path
    }

    /** The app's details page on the dashboard, `/app-details/<id>`: where the web's app menu has its access, publish and remix dialogs. */
    fun detailsUrl(origin: String, appId: String): String = origin.trimEnd('/') + "/app-details/" + segment(appId)

    /** A page of the app past its first, `/full/apps/<id>/<rest>`, as a chat link names it with `/apps/<id>/<rest>`. */
    fun startUrl(origin: String, appId: String, rest: String): String =
        origin.trimEnd('/') + "/full/apps/" + segment(appId) + "/" + rest

    /** One path segment with all but the unreserved characters percent-encoded, as iOS writes it: `@alice/meals` is `%40alice%2Fmeals`. */
    fun segment(value: String): String = buildString {
        for (byte in value.toByteArray(Charsets.UTF_8)) {
            val c = (byte.toInt() and 0xff).toChar()
            if (c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c in "-._~") append(c) else append(String.format("%%%02X", c.code))
        }
    }

    /**
     * Whether a page stays in the app's web view: only the instance's own origin, which alone
     * gets the session cookie, and pages with no network origin of their own. Anything else
     * opens in the browser.
     */
    fun staysInApp(url: String, origin: String): Boolean {
        val scheme = url.substringBefore(':', "").lowercase()
        if (scheme in setOf("about", "blob", "data")) return true
        if (scheme != "http" && scheme != "https") return false
        val page = url.toHttpUrlOrNull() ?: return false
        val home = origin.toHttpUrlOrNull() ?: return false
        return page.scheme == home.scheme && page.host == home.host && page.port == home.port
    }
}

/** The app a Concierge chat goes by (`chatApp` and `headerApp` in ios/Rome/App/AppModel.swift). */
object ChatApps {
    /**
     * The app whose icon and name [chat] shows in place of the Agent's: an app chat's, its main
     * chat or a topic with it. One [apps] does not hold, or not read yet, goes by the main chat's
     * name, else by its id. Null for any other chat.
     */
    fun of(chat: ConciergeChat?, apps: List<InstalledApp>?): InstalledApp? {
        val id = chat?.appId ?: return null
        return apps?.firstOrNull { it.id == id } ?: InstalledApp(id, displayName = chat.name.takeIf { chat.appMain && it.isNotBlank() })
    }

    /** Whether a tap on the avatar opens [app]: not one the list says is stopped, which has no page; the tap opens the Agent page then. */
    fun opens(app: InstalledApp, apps: List<InstalledApp>?): Boolean = apps?.firstOrNull { it.id == app.id }?.let { it.fullHref != null } ?: true
}

/** The dashboard pages the app links to, opened in the app's web view, signed in with the app's session. */
object InstancePages {
    /**
     * A chat's page: `/chat/<id>` for a topic or task chat. The main chat is `/message`: the
     * dashboard opens the signed-in person's main chat there, while `/chat` starts a new chat.
     */
    fun chat(origin: String, sessionId: String?, mainId: String?): String {
        val home = origin.trimEnd('/')
        if (sessionId.isNullOrEmpty()) return home
        if (sessionId == "concierge" || sessionId == mainId) return "$home/message"
        return "$home/chat/${InstanceApi.seg(sessionId)}"
    }

    /** The dashboard's Settings, for what the app has no page of its own for. */
    fun settings(origin: String): String = origin.trimEnd('/') + "/settings/general"

    /** GitHub's page in Settings, where Chat sends the guardian to pick repositories. */
    fun gitHubSettings(origin: String): String = origin.trimEnd('/') + "/settings/connections/github"

    /** `RomeAndroid/<version>` at the end of the web view's user agent: the dashboard tells its page in this app from a browser by it. */
    fun userAgent(webViewDefault: String?, version: String?): String {
        val rome = "RomeAndroid/${version?.takeIf { it.isNotBlank() } ?: "0"}"
        return if (webViewDefault.isNullOrBlank()) rome else "$webViewDefault $rome"
    }
}

/**
 * One entry of an app's menu: the set the web's app menu offers
 * (`packages/web/src/components/app-action-menu.tsx`), in its order and under its rules, minus
 * what only a browser or the Mac app has. The writes go to the instance from here; the entries
 * whose web dialog is not drawn natively open the app's details page on the dashboard.
 */
sealed interface AppAction {
    data object Remix : AppAction
    data class Upgrade(val version: String) : AppAction
    data object Details : AppAction
    data object Pin : AppAction
    data object Unpin : AppAction
    data object Access : AppAction
    data object Publish : AppAction
    data object Disable : AppAction
    data object Enable : AppAction
    data object Uninstall : AppAction
    data object UninstallAndErase : AppAction

    /** Opens the app's details page on the dashboard instead of acting here. */
    val opensDetails: Boolean get() = this == Remix || this == Details || this == Access || this == Publish

    /** Asks first: it cannot be undone from the menu. */
    val confirms: Boolean get() = this == Uninstall || this == UninstallAndErase

    /** A write to the app itself; one runs at a time, as on the web. */
    val changesApp: Boolean get() = this is Upgrade || this == Disable || this == Enable || confirms

    /** Red in the menu, as the web draws it. */
    val destructive: Boolean get() = this == Disable || confirms

    companion object {
        /** The menu of `app`, in the web's groups, a divider between them. Details is always there, so it is never empty. */
        fun menu(app: InstalledApp, upgrade: AppUpgrade?, pinned: Boolean): List<List<AppAction>> = buildList {
            if (canRemix(app)) add(listOf(Remix))
            fresh(upgrade, app)?.let { add(listOf(Upgrade(it.availableVersion))) }
            add(listOfNotNull(Details, if (canPin(app)) (if (pinned) Unpin else Pin) else null))
            val distribution = listOfNotNull(Access.takeIf { app.canManagePublicAccess == true }, Publish.takeIf { app.canPublish == true })
            if (distribution.isNotEmpty()) add(distribution)
            val danger = buildList {
                if (app.canToggle == true) add(if (app.isEnabled == true) Disable else Enable)
                if (app.canUninstall == true) addAll(listOf(Uninstall, UninstallAndErase))
            }
            if (danger.isNotEmpty()) add(danger)
        }

        /** The server's `canRemix`, or an older server's rule: a Store app, installed, that ships its source. */
        fun canRemix(app: InstalledApp): Boolean =
            app.canRemix ?: (app.origin == "appstore" && app.phase == "installed" && app.includeSource == true)

        /** The server's `canPin`, or an older server's rule: a running app with a page. */
        fun canPin(app: InstalledApp): Boolean = app.canPin ?: (app.hasFrontend == true && app.href != null)

        /** The upgrade, only while it was worked out against the installed version: a stale one could install an older release. */
        fun fresh(upgrade: AppUpgrade?, app: InstalledApp): AppUpgrade? = upgrade?.takeIf { it.currentVersion == app.version }
    }
}

/** The apps last opened from this phone, newest first, per Rome. */
class RecentApps(private val prefs: SharedPreferences, host: String) {
    private val key = PREFIX + host

    fun ids(): List<String> = prefs.getString(key, null)?.split('\n')?.filter { it.isNotEmpty() }.orEmpty()

    fun record(appId: String) {
        val list = (listOf(appId) + ids().filter { it != appId }).take(KEPT)
        prefs.edit { putString(key, list.joinToString("\n")) }
    }

    companion object {
        const val SHOWN = 4
        const val KEPT = 16
        private const val FILE = "apps"
        private const val PREFIX = "recentApps."

        fun of(context: Context, host: String) = RecentApps(context.getSharedPreferences(FILE, Context.MODE_PRIVATE), host)

        /** Sign-out: every Rome's list goes. */
        fun removeAll(context: Context) {
            context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit { clear() }
        }

        /** The recent apps the list still has, newest first, at most [SHOWN]. */
        fun pick(ids: List<String>, apps: List<InstalledApp>): List<InstalledApp> =
            ids.mapNotNull { id -> apps.firstOrNull { it.id == id } }.take(SHOWN)
    }
}

/** A starting prompt put into a composer that may already hold a draft. */
object ComposerPrefill {
    /**
     * The draft stays and the prompt goes after it on a new line; an empty draft gives way to
     * the prompt. A draft already ending with the prompt, as after a second tap, stays as it is.
     */
    fun merged(draft: String, prompt: String): String {
        val kept = draft.trimEnd()
        if (kept.isEmpty()) return prompt
        if (kept.endsWith(prompt.trim())) return draft
        return kept + "\n" + prompt
    }
}

/**
 * Ask Rome on text selected in an app (docs/domains/chats.md#comment). The selection goes into
 * the app's app main chat the way the dashboard sends such a comment: a block quote that ends
 * with a link to the app's page, the guardian's note under it.
 */
object AppQuote {
    /** Most characters a quote keeps, as a reply's quote does (`REPLY_TO_TEXT_MAX_LENGTH`). */
    const val MAX_LENGTH = 1000

    /** `text` trimmed and cut to [MAX_LENGTH] with an ellipsis; null when nothing is left. */
    fun text(text: String): String? {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return null
        return if (trimmed.length > MAX_LENGTH) trimmed.take(MAX_LENGTH - 1) + "…" else trimmed
    }

    /** The page as the dashboard names it, `/apps/<id>/…` for the web view's `/full/apps/<id>/…`, with its query. The app's home without one. */
    fun page(url: String?, appId: String): String {
        val home = "/apps/${component(appId)}"
        val parsed = url?.toHttpUrlOrNull() ?: return home
        var path = parsed.encodedPath
        if (path.startsWith("/full/apps/")) path = path.removePrefix("/full")
        if (!path.startsWith("/apps/")) return home
        return path + (parsed.encodedQuery?.let { "?$it" } ?: "")
    }

    /** The app's name and, on a page other than its home, the page's route: "Mirror · weekly". */
    fun label(name: String, appId: String, page: String): String {
        val home = "/apps/${component(appId)}/"
        val path = page.substringBefore('?')
        if (!path.startsWith(home)) return name
        val route = path.removePrefix(home).split('/').filter { it.isNotEmpty() }
            .joinToString("/") { runCatching { java.net.URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrDefault(it) }
        return if (route.isEmpty()) name else "$name · $route"
    }

    /** The quote as Markdown: a block quote that ends with a link to the page. The note goes under it. */
    fun markdown(text: String, name: String, appId: String, page: String): String {
        val quote = text.split('\n').joinToString("\n") { if (it.isBlank()) ">" else "> $it" }
        val title = label(name, appId, page).replace(Regex("""([\[\]\\])"""), "\\\\$1")
        val link = buildString {
            for (c in page) {
                if (c == '<' || c == '>' || c.isWhitespace()) {
                    for (byte in c.toString().toByteArray(Charsets.UTF_8)) append(String.format("%%%02X", byte.toInt() and 0xff))
                } else {
                    append(c)
                }
            }
        }
        return "$quote\n> — [$title](<$link>)"
    }

    /** One path segment, as `encodeURIComponent` writes it. */
    private fun component(value: String): String = buildString {
        for (byte in value.toByteArray(Charsets.UTF_8)) {
            val c = byte.toInt() and 0xff
            val ch = c.toChar()
            if (ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch in "-_.!~*'()") append(ch) else append(String.format("%%%02X", c))
        }
    }
}

/**
 * A page open full screen in the app's web view: one of the Rome's apps ([app], at [url], its
 * first page or the one a chat linked to), or a page of the dashboard ([app] null). Each open is
 * its own page, with its own web view.
 */
class AppPage(val app: InstalledApp?, val url: String)
