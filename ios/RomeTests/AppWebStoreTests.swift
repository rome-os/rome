import Foundation
import Testing
import WebKit
@testable import Rome

@MainActor
struct AppWebStoreTests {
    private func defaults() -> UserDefaults {
        UserDefaults(suiteName: "app-web-store-\(UUID().uuidString)")!
    }

    @Test func eachInstanceKeepsOneId() {
        let defaults = defaults()
        let me = AppWebStoreIDs(defaults: defaults).id(host: "me.romeos.cc")
        #expect(AppWebStoreIDs(defaults: defaults).id(host: "me.romeos.cc") == me)
        #expect(AppWebStoreIDs(defaults: defaults).id(host: "team.romeos.cc") != me)
    }

    @Test func anInstanceNoLongerListedLosesItsId() {
        let defaults = defaults()
        let ids = AppWebStoreIDs(defaults: defaults)
        let me = ids.id(host: "me.romeos.cc")
        let team = ids.id(host: "team.romeos.cc")
        #expect(ids.keep(only: ["me.romeos.cc", "team.romeos.cc"]).isEmpty)
        #expect(ids.keep(only: ["me.romeos.cc"]) == [team])
        #expect(ids.all() == ["me.romeos.cc": me])
    }

    @Test func anotherAccountGetsNewStores() {
        let defaults = defaults()
        let ids = AppWebStoreIDs(defaults: defaults)
        let before = ids.id(host: "me.romeos.cc")
        #expect(ids.removeAll() == [before])
        #expect(ids.all().isEmpty)
        #expect(ids.id(host: "me.romeos.cc") != before)
    }

    @Test func pagesOfOneInstanceShareItsStoreOnDisk() {
        let defaults = defaults()
        let store = AppWebStore.dataStore(host: "me.romeos.cc", defaults: defaults)
        #expect(store.isPersistent)
        #expect(store.identifier == AppWebStoreIDs(defaults: defaults).id(host: "me.romeos.cc"))
        #expect(AppWebStore.dataStore(host: "me.romeos.cc", defaults: defaults) === store)
        #expect(AppWebStore.dataStore(host: "team.romeos.cc", defaults: defaults) !== store)
        AppWebStore.removeInstances(keeping: ["team.romeos.cc"], defaults: defaults)
        let next = AppWebStore.dataStore(host: "me.romeos.cc", defaults: defaults)
        #expect(next !== store)
        #expect(next.identifier != store.identifier)
        AppWebStore.removeAll(defaults: defaults)
        #expect(AppWebStoreIDs(defaults: defaults).all().isEmpty)
    }
}
