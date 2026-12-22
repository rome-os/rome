package cc.romeos.mobile.apps

import cc.romeos.mobile.net.AppUpgrade
import cc.romeos.mobile.net.ConciergeChat
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.RomeJson
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The rules the iOS app's `AppLinks`, `AppAction` and `AppQuote` tests check, for the Android app's apps. */
class AppLinksTest {
    private val origin = "https://jessie.romeos.cc"

    private fun app(
        id: String = "habits",
        enabled: Boolean = true,
        version: String = "1.0.0",
    ) = InstalledApp(
        id = id, displayName = "Habits", version = version, fullHref = "/full/apps/$id", origin = "local",
        phase = "installed", isEnabled = enabled, canToggle = true, canUninstall = true, canPublish = true,
        canManagePublicAccess = true, hasFrontend = true, href = "/apps/$id", canRemix = false, canPin = true,
    )

    private fun upgrade(current: String = "1.0.0") =
        AppUpgrade("habits", current, "1.1.0", JsonObject(emptyMap()))

    @Test fun mineLeavesOutWhatShipsWithRomeAndWhatTheLauncherHides() {
        val apps = listOf(
            InstalledApp("system", origin = "builtin"),
            InstalledApp("habits", origin = "local"),
            InstalledApp("meals", origin = "appstore", isInLauncher = false),
            InstalledApp("user-skills", origin = "local"),
            InstalledApp("old"),
        )
        assertEquals(listOf("habits"), AppLinks.mine(apps).map { it.id })
    }

    @Test fun anAppChatGoesByItsAppElsewhereTheAgent() {
        val apps = listOf(app(), InstalledApp("notes", displayName = "Notes"))
        assertNull(ChatApps.of(null, apps))
        assertNull(ChatApps.of(ConciergeChat("concierge", main = true), apps))
        assertNull(ChatApps.of(ConciergeChat("t", name = "Hi"), apps))
        // A topic chat with the app: the app's name, not the topic's.
        val topic = ConciergeChat("t", name = "Today's list", appId = "habits")
        assertEquals("Habits", ChatApps.of(topic, apps)?.name)
        // The apps are not read yet: its main chat has the app's name, a topic only the app's id.
        assertEquals("habits", ChatApps.of(topic, null)?.name)
        assertEquals("Habits", ChatApps.of(ConciergeChat("am", name = "Habits", appId = "habits", appMain = true), null)?.name)
    }

    @Test fun anAvatarOpensItsAppUnlessItIsStopped() {
        val habits = InstalledApp("habits")
        assertTrue(ChatApps.opens(habits, listOf(app())))
        assertTrue(ChatApps.opens(habits, null))
        assertTrue(ChatApps.opens(habits, listOf(app("notes"))))
        assertFalse(ChatApps.opens(app(), listOf(InstalledApp("habits", displayName = "Habits"))))
    }

    @Test fun theFullPageIsTheServersOrBuiltTheSameWay() {
        assertEquals("$origin/full/apps/habits", AppLinks.fullUrl("$origin/", app()))
        assertEquals("$origin/full/apps/%40alice%2Fmeals", AppLinks.fullUrl(origin, InstalledApp("@alice/meals")))
        assertEquals("$origin/x/y", AppLinks.fullUrl(origin, InstalledApp("a", fullHref = "/x/y")))
    }

    @Test fun theDetailsPageNamesAStoreAppAsOneSegment() {
        assertEquals("$origin/app-details/habits", AppLinks.detailsUrl(origin, "habits"))
        assertEquals("$origin/app-details/%40alice%2Fmeals", AppLinks.detailsUrl(origin, "@alice/meals"))
    }

    @Test fun onlyTheRomesOwnOriginStaysInTheWebView() {
        assertTrue(AppLinks.staysInApp("$origin/apps/habits", origin))
        assertTrue(AppLinks.staysInApp("https://JESSIE.romeos.cc:443/x", origin))
        assertTrue(AppLinks.staysInApp("about:blank", origin))
        assertTrue(AppLinks.staysInApp("blob:https://jessie.romeos.cc/1", origin))
        assertFalse(AppLinks.staysInApp("http://jessie.romeos.cc/x", origin))
        assertFalse(AppLinks.staysInApp("https://jessie.romeos.cc:8443/x", origin))
        assertFalse(AppLinks.staysInApp("https://example.com/", origin))
        assertFalse(AppLinks.staysInApp("mailto:a@b.c", origin))
        assertTrue(AppLinks.staysInApp("http://main.rome.localhost:3000/full/apps/a", "http://main.rome.localhost:3000"))
    }

    @Test fun aChatsPageOnTheDashboard() {
        assertEquals("$origin/message", InstancePages.chat(origin, "concierge", "m1"))
        assertEquals("$origin/message", InstancePages.chat(origin, "m1", "m1"))
        assertEquals("$origin/chat/t%201", InstancePages.chat(origin, "t 1", "m1"))
        assertEquals(origin, InstancePages.chat("$origin/", null, null))
    }

    @Test fun theUserAgentEndsWithTheApp() {
        assertEquals("Mozilla/5.0 (Linux) RomeAndroid/1.2.3", InstancePages.userAgent("Mozilla/5.0 (Linux)", "1.2.3"))
        assertEquals("RomeAndroid/0", InstancePages.userAgent(null, null))
    }

    @Test fun aManagedAppHasTheWebsGroupsInItsOrder() {
        val store = app().copy(origin = "appstore", canRemix = true)
        assertEquals(
            listOf(
                listOf(AppAction.Remix),
                listOf(AppAction.Upgrade("1.1.0")),
                listOf(AppAction.Details, AppAction.Unpin),
                listOf(AppAction.Access, AppAction.Publish),
                listOf(AppAction.Disable, AppAction.Uninstall, AppAction.UninstallAndErase),
            ),
            AppAction.menu(store, upgrade(), pinned = true),
        )
    }

    @Test fun eachEntryFollowsItsOwnField() {
        val app = app(enabled = false).copy(canUninstall = false, canPublish = false, canManagePublicAccess = false)
        assertEquals(listOf(listOf(AppAction.Details, AppAction.Pin), listOf(AppAction.Enable)), AppAction.menu(app, null, pinned = false))
    }

    @Test fun anAppWithoutTheFieldsOffersItsDetailsOnly() {
        assertEquals(listOf(listOf(AppAction.Details)), AppAction.menu(InstalledApp("old"), null, pinned = false))
    }

    @Test fun theFieldsDecodeFromTheList() {
        val app = RomeJson.decodeFromString<InstalledApp>(
            """{"id":"habits","phase":"installed","isEnabled":false,"canToggle":true,"canPublish":false,"canManagePublicAccess":true,
               "includeSource":true,"hasFrontend":true,"href":"/apps/habits","version":"1.0.0","origin":"local","extra":1}""",
        )
        assertEquals("installed", app.phase)
        assertEquals(false, app.isEnabled)
        assertEquals(true, app.canManagePublicAccess)
        assertEquals("/apps/habits", app.href)
        assertEquals("1.0.0", app.version)
    }

    @Test fun aStaleUpgradeIsNotOffered() {
        assertTrue(AppAction.menu(app(version = "1.0.1"), upgrade(), pinned = false).flatten().none { it is AppAction.Upgrade })
        assertNull(AppAction.fresh(upgrade(), app(version = "1.0.1")))
    }

    @Test fun anOlderServersRulesForRemixAndPin() {
        val store = InstalledApp("meals", origin = "appstore", phase = "installed", includeSource = true)
        assertTrue(AppAction.canRemix(store))
        assertFalse(AppAction.canRemix(store.copy(includeSource = false)))
        assertFalse(AppAction.canRemix(store.copy(phase = "failed")))
        assertFalse(AppAction.canRemix(store.copy(origin = "local")))
        // The server's answers win.
        assertFalse(AppAction.canRemix(store.copy(canRemix = false)))
        assertTrue(AppAction.canPin(InstalledApp("a", hasFrontend = true, href = "/apps/a")))
        assertFalse(AppAction.canPin(InstalledApp("a", hasFrontend = true)))
        assertFalse(AppAction.canPin(InstalledApp("a", hasFrontend = true, href = "/apps/a", canPin = false)))
    }

    @Test fun theDialogEntriesOpenTheDetailsPage() {
        assertTrue(listOf(AppAction.Remix, AppAction.Details, AppAction.Access, AppAction.Publish).all { it.opensDetails })
        assertTrue(listOf(AppAction.Pin, AppAction.Disable, AppAction.Uninstall, AppAction.Upgrade("1")).none { it.opensDetails })
        assertTrue(AppAction.Uninstall.confirms && AppAction.UninstallAndErase.confirms && !AppAction.Disable.confirms)
        assertTrue(AppAction.Disable.destructive && !AppAction.Enable.destructive)
        assertFalse(AppAction.Pin.changesApp)
    }

    @Test fun theRecentAppsTheListStillHasNewestFirst() {
        val apps = listOf("a", "b", "c", "d", "e", "f").map { InstalledApp(it) }
        assertEquals(listOf("f", "b", "c", "d"), RecentApps.pick(listOf("f", "gone", "b", "c", "d", "e"), apps).map { it.id })
    }

    @Test fun aPromptGoesAfterTheDraftOnce() {
        assertEquals("Make an app: ", ComposerPrefill.merged("  \n", "Make an app: "))
        assertEquals("Hi\nMake an app: ", ComposerPrefill.merged("Hi  ", "Make an app: "))
        assertEquals("Hi\nMake an app: ", ComposerPrefill.merged("Hi\nMake an app: ", "Make an app: "))
    }

    @Test fun thePageIsTheDashboardsAddressOfTheOneShown() {
        assertEquals("/apps/mirror/weekly?week=48", AppQuote.page("https://rome.example/full/apps/mirror/weekly?week=48", "mirror"))
        assertEquals("/apps/mirror", AppQuote.page(null, "mirror"))
        assertEquals("/apps/mirror", AppQuote.page("https://rome.example/settings", "mirror"))
        assertEquals("/apps/%40alice%2Fmeals", AppQuote.page(null, "@alice/meals"))
    }

    @Test fun theLabelNamesTheAppAndThePagesRoute() {
        assertEquals("Mirror · weekly", AppQuote.label("Mirror", "mirror", "/apps/mirror/weekly?week=48"))
        assertEquals("Mirror", AppQuote.label("Mirror", "mirror", "/apps/mirror"))
        assertEquals("Mirror", AppQuote.label("Mirror", "mirror", "/apps/mirror/?tab=1"))
    }

    @Test fun aQuoteIsTrimmedAndCutAsAReplysQuote() {
        assertEquals("12 this week", AppQuote.text("  12 this week\n"))
        assertNull(AppQuote.text(" \n "))
        val long = AppQuote.text("a".repeat(1200))!!
        assertEquals(AppQuote.MAX_LENGTH, long.length)
        assertTrue(long.endsWith("…"))
    }

    /** The same text the dashboard and iOS send for the same comment. */
    @Test fun itIsABlockQuoteThatLinksItsPage() {
        assertEquals(
            "> Chats\n>\n> 12 this week\n> — [Mirror · weekly](</apps/mirror/weekly?week=48>)",
            AppQuote.markdown("Chats\n\n12 this week", "Mirror", "mirror", "/apps/mirror/weekly?week=48"),
        )
        assertEquals(
            "> x\n> — [My \\[notes\\] · a b<c>](</apps/notes/a%20b%3Cc%3E>)",
            AppQuote.markdown("x", "My [notes]", "notes", "/apps/notes/a b<c>"),
        )
    }
}
