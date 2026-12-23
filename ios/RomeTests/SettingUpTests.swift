import Foundation
import Testing
@testable import Rome

/// A new account's Rome while Rome Cloud sets it up, through the whole model.
extension LastInstanceDefaults {
    @MainActor
    @Suite(.serialized) struct SettingUpTests {
        private static let keys = ["lastInstanceID", "lastInstanceRecord"]

        private func model() -> AppModel {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [InstanceListProtocol.self]
            let store = MemoryStore()
            store.set(CloudCredential(accessToken: "phone-token", deviceSessionId: "d1"), for: "cloud.credential")
            // A fresh session for B, so opening it asks Rome Cloud for nothing more.
            let future = Date().addingTimeInterval(3600)
            store.set(InstanceSession(token: "t", expiresAt: ISO8601DateFormatter().string(from: future), origin: "https://b.example"), for: "instance.session.https://b.example")
            return AppModel(cloud: CloudAuth(origin: URL(string: "https://romeos.cc")!, configuration: configuration, store: store), images: StoredImageCache(), update: InstanceUpdater(minimums: .demo))
        }

        private func list(b: String) {
            InstanceListProtocol.state.list = #"{"items":[{"id":"b","name":"B","slug":"b","origin":"https://b.example","status":"\#(b)"}]}"#
        }

        private func withCleanDefaults(_ body: () async -> Void) async {
            let saved = Self.keys.map { UserDefaults.standard.object(forKey: $0) }
            for key in Self.keys { UserDefaults.standard.removeObject(forKey: key) }
            await body()
            for (key, value) in zip(Self.keys, saved) { UserDefaults.standard.set(value, forKey: key) }
        }

        @Test func eachStatusHasItsPage() {
            let rome = { (status: String) in CloudInstance(id: "b", name: "B", slug: "b", origin: "https://b.example", status: status) }
            #expect(AppModel.Phase.waiting(on: rome("provisioning")) == .settingUp(instanceName: "B"))
            #expect(AppModel.Phase.waiting(on: rome("starting")) == .settingUp(instanceName: "B"))
            #expect(AppModel.Phase.waiting(on: rome("failed")) == .setupFailed(instanceName: "B"))
            for status in ["stopped", "stopping", "upgrading", "unhealthy"] {
                #expect(AppModel.Phase.waiting(on: rome(status)) == .stopped(instanceName: "B"), "\(status)")
            }
        }

        /// Fails before the change: a Rome being set up showed the stopped page.
        @Test func aRomeBeingSetUpOpensOnceItRuns() async {
            await withCleanDefaults {
                list(b: "provisioning")
                let app = model()
                await app.openInstance(preferring: nil)
                #expect(app.phase == .settingUp(instanceName: "B"))
                // A list that cannot be read leaves the page as it is.
                InstanceListProtocol.state.list = "not json"
                await app.checkQuietly()
                #expect(app.phase == .settingUp(instanceName: "B"))
                list(b: "failed")
                await app.checkQuietly()
                #expect(app.phase == .setupFailed(instanceName: "B"))
                // Tried again in Rome Cloud, and running now: it opens.
                list(b: "running")
                await app.checkQuietly()
                #expect(app.currentInstanceID == "b")
                #expect(!app.phase.waitsOnAnInstance)
                app.workspace?.stop()
            }
        }

        /// A quiet look never acts once the page is gone.
        @Test func aQuietLookOffThePageDoesNothing() async {
            await withCleanDefaults {
                list(b: "running")
                let app = model()
                app.debugSetPhase(.signedOut)
                await app.checkQuietly()
                #expect(app.phase == .signedOut)
                #expect(app.currentInstanceID == nil)
            }
        }
    }
}
