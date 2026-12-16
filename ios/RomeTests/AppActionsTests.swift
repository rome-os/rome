import Foundation
import Testing
@testable import Rome

/// An app's menu, in the app's header and on a long press in Apps: the web's
/// app menu entries under the web's rules, and the writes behind them.
@MainActor
@Suite struct AppActionsTests {
    private func app(
        id: String = "habits",
        version: String = "1.0.0",
        origin: String = "local",
        manages: Bool = true,
        enabled: Bool = true
    ) -> InstalledApp {
        var app = InstalledApp(id: id, displayName: "Habits", version: version, fullHref: "/full/apps/\(id)", origin: origin)
        app.phase = "installed"
        app.hasFrontend = true
        app.href = "/apps/\(id)"
        app.isEnabled = enabled
        app.canToggle = manages
        app.canUninstall = manages
        app.canPublish = manages
        app.canManagePublicAccess = manages
        return app
    }

    private func upgrade(_ id: String = "habits", from current: String = "1.0.0", to available: String = "1.1.0") -> AppUpgrade {
        AppUpgrade(appId: id, currentVersion: current, availableVersion: available, targetSource: .object(["mode": .string("appstore"), "version": .string(available)]))
    }

    private func store(_ backend: FakeBackend) -> AppActionsStore {
        let store = AppActionsStore(backend: backend)
        store.reloadApps = { try? await backend.apps() }
        return store
    }

    @Test func aManagedAppHasTheWebsGroupsInItsOrder() {
        let menu = AppAction.menu(for: app(), upgrade: upgrade(), pinned: false)
        #expect(menu == [
            [.upgrade(version: "1.1.0")],
            [.details, .pin],
            [.access, .publish],
            [.disable, .uninstall, .uninstallAndErase],
        ])
    }

    @Test func eachEntryFollowsItsOwnField() {
        var plain = app(manages: false, enabled: false)
        plain.canToggle = true
        let menu = AppAction.menu(for: plain, upgrade: nil, pinned: true)
        #expect(menu == [[.details, .unpin], [.enable]])
    }

    /// An older server sends none of the fields: only the details page shows.
    @Test func anAppWithoutTheFieldsOffersItsDetailsOnly() throws {
        let json = #"{"id":"habits","displayName":"Habits","version":"1.0.0","fullHref":"/full/apps/habits","origin":"local"}"#
        let old = try JSONDecoder().decode(InstalledApp.self, from: Data(json.utf8))
        #expect(AppAction.menu(for: old, upgrade: nil, pinned: false) == [[.details]])
    }

    @Test func theFieldsDecodeFromTheList() throws {
        let json = #"{"id":"habits","phase":"installed","isEnabled":false,"canToggle":true,"canUninstall":true,"canPublish":false,"canManagePublicAccess":true,"includeSource":true,"hasFrontend":true,"href":"/apps/habits"}"#
        let app = try JSONDecoder().decode(InstalledApp.self, from: Data(json.utf8))
        #expect(app.phase == "installed" && app.isEnabled == false && app.canToggle == true)
        #expect(app.canPublish == false && app.canManagePublicAccess == true && app.includeSource == true)
        #expect(app.hasFrontend == true && app.href == "/apps/habits")
    }

    /// Worked out against another version, an upgrade could install an older release.
    @Test func aStaleUpgradeIsNotOffered() {
        let menu = AppAction.menu(for: app(version: "1.1.0"), upgrade: upgrade(from: "1.0.0", to: "1.1.0"), pinned: false)
        #expect(!menu.joined().contains(.upgrade(version: "1.1.0")))
    }

    @Test func onlyAnInstalledStoreAppWithItsSourceIsRemixed() {
        var store = app(origin: "appstore")
        #expect(!AppAction.canRemix(store))
        store.includeSource = true
        #expect(AppAction.canRemix(store))
        #expect(AppAction.menu(for: store, upgrade: nil, pinned: false).first == [.remix])
        store.phase = "installing"
        #expect(!AppAction.canRemix(store))
        var local = app()
        local.includeSource = true
        #expect(!AppAction.canRemix(local))
    }

    @Test func theDialogEntriesOpenTheDetailsPage() {
        // Worked out before `#expect`: its expansion takes a closure argument as one that throws.
        let pages = [AppAction.remix, .details, .access, .publish].allSatisfy { $0.opensDetails }
        let writes = [AppAction.upgrade(version: "1"), .pin, .disable, .uninstall].contains { $0.opensDetails }
        #expect(pages && !writes)
        #expect(AppAction.uninstall.confirms && AppAction.uninstallAndErase.confirms && !AppAction.disable.confirms)
    }

    @Test func theDetailsPageNamesAStoreAppAsOneSegment() throws {
        let origin = try #require(URL(string: "https://jessie.romeos.cc"))
        #expect(AppLinks.detailsURL(origin: origin, appId: "habits")?.absoluteString == "https://jessie.romeos.cc/app-details/habits")
        #expect(AppLinks.detailsURL(origin: origin, appId: "@alice/meals")?.absoluteString == "https://jessie.romeos.cc/app-details/%40alice%2Fmeals")
    }

    /// The server pins one app and answers the new list, which the menu draws.
    @Test func aPinIsOneWriteAndTheServerAnswersTheList() async {
        let backend = FakeBackend()
        backend.pinnedIds = ["notes"]
        let store = store(backend)
        await store.refresh()
        #expect(!store.isPinned(app()))
        #expect(await store.perform(.pin, on: app()))
        #expect(backend.pinWrites == ["pin habits"] && backend.savedPins.isEmpty)
        #expect(store.pinned == ["notes", "habits"])
        #expect(await store.perform(.unpin, on: app()))
        #expect(store.pinned == ["notes"])
    }

    /// An older server has no write for one app: the whole list is written,
    /// read again first, so a pin made elsewhere since stays.
    @Test func anOlderServerGetsTheWholeListReadAgainFirst() async {
        let backend = FakeBackend()
        backend.pinsOneApp = false
        let store = store(backend)
        await store.refresh()
        let other: JSONValue = .object(["type": .string("app"), "id": .string("notes")])
        backend.storedPins = [other]
        #expect(await store.perform(.pin, on: app()))
        #expect(backend.storedPins == [other, .object(["type": .string("app"), "id": .string("habits")])])
        #expect(store.isPinned(app()))
        #expect(await store.perform(.unpin, on: app()))
        #expect(backend.storedPins == [other])
    }

    /// The server's answers win over the rules the app keeps for an older server.
    @Test func theServersAnswersWin() {
        var store = app(origin: "appstore")
        store.includeSource = true
        store.canRemix = false
        store.canPin = false
        #expect(AppAction.menu(for: store, upgrade: nil, pinned: false).first == [.details])
        var local = app()
        local.canRemix = true
        #expect(AppAction.canRemix(local))
    }

    /// Each read of the upgrades asks Rome Cloud once per app: it holds a while.
    @Test func theUpgradesAreReadOnceInAWhile() async {
        let backend = FakeBackend()
        backend.upgradeList = [upgrade()]
        let store = store(backend)
        await store.refresh()
        await store.refresh()
        #expect(backend.upgradeReads == 1)
        #expect(store.menu(for: app()).first == [.upgrade(version: "1.1.0")])
    }

    @Test func anUpgradeSendsItsSourceAndIsNoLongerOffered() async {
        let backend = FakeBackend()
        backend.appList = [app()]
        backend.upgradeList = [upgrade()]
        let store = store(backend)
        await store.refresh()
        #expect(await store.perform(.upgrade(version: "1.1.0"), on: app()))
        #expect(backend.appWrites == ["upgrade habits"])
        #expect(store.upgrades["habits"] == nil)
        #expect(store.acting == nil && store.failure == nil)
    }

    /// The request can end before the install does; the list tells.
    @Test func anUpgradeTheListShowsDoneIsNoFailure() async {
        let backend = FakeBackend()
        var upgraded = app()
        upgraded.version = "1.1.0"
        backend.appList = [upgraded]
        backend.upgradeList = [upgrade()]
        backend.appWriteError = .network
        let store = store(backend)
        await store.refresh()
        #expect(await store.perform(.upgrade(version: "1.1.0"), on: app()))
        #expect(store.failure == nil)
    }

    /// An uninstall or a switch whose request dropped while the server
    /// finished it: the list shows it done, so it is no failure.
    @Test func aWriteTheListShowsDoneIsNoFailure() async {
        let backend = FakeBackend()
        backend.appList = [app(enabled: false)]
        backend.appWriteError = .network
        let store = store(backend)
        #expect(await store.perform(.disable, on: app()))
        backend.appList = []
        #expect(await store.perform(.uninstall, on: app()))
        #expect(store.failure == nil)
    }

    /// The server removes the app before its data: an app gone from the
    /// list says nothing of a failed erase.
    @Test func aFailedEraseSaysSoThoughTheAppIsGone() async {
        let backend = FakeBackend()
        backend.appWriteError = .server(status: 500, message: nil)
        let store = store(backend)
        #expect(!(await store.perform(.uninstallAndErase, on: app())))
        #expect(store.failure == AppActionsStore.failure(.uninstallAndErase, name: "Habits"))
    }

    @Test func aFailedWriteSaysSoAndKeepsTheUpgrade() async {
        let backend = FakeBackend()
        backend.appList = [app()]
        backend.upgradeList = [upgrade()]
        backend.appWriteError = .server(status: 500, message: nil)
        let store = store(backend)
        await store.refresh()
        #expect(!(await store.perform(.upgrade(version: "1.1.0"), on: app())))
        #expect(store.failure == AppActionsStore.failure(.upgrade(version: "1.1.0"), name: "Habits"))
        #expect(store.upgrades["habits"] != nil)
    }

    @Test func theWritesGoToTheirRoutes() async {
        let backend = FakeBackend()
        backend.appList = [app()]
        let store = store(backend)
        #expect(await store.perform(.disable, on: app()))
        #expect(await store.perform(.enable, on: app(enabled: false)))
        #expect(await store.perform(.uninstallAndErase, on: app()))
        #expect(backend.appWrites == ["disable habits", "enable habits", "erase habits"])
        // A page entry is the screen's to open: nothing is written.
        #expect(!(await store.perform(.details, on: app())))
        #expect(backend.appWrites.count == 3)
    }
}
