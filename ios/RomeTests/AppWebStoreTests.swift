import Foundation
import Testing
import WebKit
@testable import Rome

/// Where an app's sheet keeps its pages' data: on the disk, one store per
/// instance for the account signed in now, gone with the account.
@MainActor
@Suite struct AppWebStoreTests {
    private let rome = URL(string: "https://rome.example")!

    private func defaults() -> UserDefaults {
        let name = "AppWebStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func anInstanceKeepsOneStoreOnTheDisk() {
        let defaults = defaults()
        let first = AppWebStore.store(origin: rome, account: .unchecked, defaults: defaults)
        let again = AppWebStore.store(origin: rome.appending(path: "full/apps/notes"), account: .unchecked, defaults: defaults)

        #expect(first.isPersistent)
        #expect(first === again)
    }

    @Test func eachInstanceHasItsOwnStore() {
        let salt = "account-1"
        let one = AppWebStore.identifier(origin: "https://one.example", salt: salt)
        #expect(one == AppWebStore.identifier(origin: "https://one.example", salt: salt))
        #expect(one != AppWebStore.identifier(origin: "https://two.example", salt: salt))
        #expect(one != AppWebStore.identifier(origin: "https://one.example:8443", salt: salt))
    }

    @Test func anotherAccountNeverOpensTheStoresOfTheLast() {
        let defaults = defaults()
        let before = AppWebStore.salt(defaults)
        let kept = AppWebStore.store(origin: rome, account: .unchecked, defaults: defaults)

        AppWebStore.removeAll(defaults: defaults)

        #expect(AppWebStore.salt(defaults) != before)
        #expect(AppWebStore.store(origin: rome, account: .unchecked, defaults: defaults) !== kept)
    }

    @Test func demoDataAndAnEndedAccountKeepNothingOnTheDisk() {
        let defaults = defaults()
        let generation = AccountGeneration()
        let ended = generation.stamp()
        generation.end()

        #expect(!AppWebStore.store(origin: nil, account: .unchecked, defaults: defaults).isPersistent)
        #expect(!AppWebStore.store(origin: rome, account: ended, defaults: defaults).isPersistent)
    }
}
