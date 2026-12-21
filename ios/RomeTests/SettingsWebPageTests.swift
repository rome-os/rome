import Foundation
import Observation
import Testing
@testable import Rome

@MainActor
@Suite struct SettingsWebPageTests {
    @Test func theNewSettingsEntryRequiresTheDashboardMarker() async {
        let load: SettingsWebPages.CapabilityLoader = { request in
            try settingsMarkerResponse(to: request, supported: request.url?.host == "current.rome.test")
        }
        let legacy = SettingsWebPages(loadCapability: load)
        let current = SettingsWebPages(loadCapability: load)
        #expect(!legacy.supported)
        #expect(!current.supported)
        let legacySupported = await legacy.checkSupport(at: URL(string: "https://legacy.rome.test")!)
        let currentSupported = await current.checkSupport(at: URL(string: "https://current.rome.test")!)
        #expect(!legacySupported)
        #expect(currentSupported)
        #expect(!legacy.supported)
        #expect(current.supported)
    }

    @Test func twoPresentationsOwnIndependentPages() async {
        let pages = SettingsWebPages()
        let firstID = UUID()
        let secondID = UUID()

        let first = pages.page(for: firstID)
        let second = pages.page(for: secondID)
        #expect(first === pages.preload)
        #expect(second !== first)

        await pages.dismiss(secondID)
        #expect(pages.page(for: firstID) === first)
        #expect(pages.page(for: UUID()) !== first)
    }

    @Test func anInstanceUpgradeRechecksTheMarkerInTheSameWorkspace() async {
        var reads = 0
        let pages = SettingsWebPages { request in
            reads += 1
            return try settingsMarkerResponse(to: request, supported: reads > 1)
        }
        let preload = pages.preload
        let origin = URL(string: "https://upgraded.rome.test")!
        let original = await pages.checkSupport(at: origin)
        let cached = await pages.checkSupport(at: origin)
        #expect(!original && !cached)
        #expect(reads == 1)
        await pages.refreshSupport(at: origin)
        #expect(pages.supported)
        #expect(reads == 2)
        #expect(pages.preload === preload)
    }

    @Test func aServerErrorOnTheDirectFallbackOffersRetry() {
        #expect(SettingsWebPage.failsSettingsLoad(status: 503, preparing: true, directSettings: false))
        #expect(SettingsWebPage.failsSettingsLoad(status: 503, preparing: false, directSettings: true))
        #expect(!SettingsWebPage.failsSettingsLoad(status: 401, preparing: false, directSettings: true))
        #expect(!SettingsWebPage.failsSettingsLoad(status: 503, preparing: false, directSettings: false))
    }

    @Test func returningFromWebSettingsRefreshesTheNativeSummaries() async {
        let backend = FakeBackend()
        let drafts = DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-web-settings-\(UUID().uuidString)/Drafts"), instance: "test")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "Before", drafts: drafts)
        backend.aiStatus = AIToolsStatus(defaultProvider: .init(provider: .anthropic))
        await workspace.aiModel.refresh()
        #expect(workspace.aiModel.defaultProvider == .anthropic)
        #expect(workspace.aiModel.showsUsage)

        backend.identity = .success(AccountIdentity(name: "After"))
        backend.aiStatus = AIToolsStatus(defaultProvider: .init(provider: .openai))
        backend.instanceSettingsAnswer = InstanceSettings(showsAIToolUsage: false)
        await workspace.refreshAfterWebSettings()
        #expect(workspace.accountLabel == "After")
        #expect(workspace.aiModel.defaultProvider == .openai)
        #expect(!workspace.aiModel.showsUsage)
    }

    @Test func aChatDefaultSwitchNotifiesTheObservedSettingsRevision() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DefaultSwitchResponse.self]
        let client = APIClient(origin: URL(string: "https://switch.rome.test")!, token: { "test" }, configuration: configuration)
        let backend = LiveBackend(client: client)
        let model = AIModelStore(backend: backend)
        try await confirmation { changed in
            withObservationTracking {
                #expect(model.accountRevision == 0)
            } onChange: {
                changed()
            }
            let refreshed = try await backend.switchProviderFailure(messageId: "card", change: .object(["makeDefault": .bool(true)]))
            #expect(!refreshed)
            #expect(model.accountRevision == 1)
        }
    }

    @Test func aForegroundRetryRecoversTheGuardianInTheStartedWorkspace() async {
        let backend = FakeBackend()
        backend.identity = .failure(APIError.network)
        let drafts = DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-web-settings-\(UUID().uuidString)/Drafts"), instance: "test")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "Before", drafts: drafts)
        await workspace.start()
        await workspace.readRole()
        #expect(workspace.role == .unknown)

        backend.identity = .success(AccountIdentity(name: "Guardian"))
        await workspace.retryUnknownRole()
        #expect(workspace.isGuardian)
        #expect(workspace.accountLabel == "Guardian")

        backend.identity = .success(AccountIdentity(name: "Visitor", isGuardian: false))
        await workspace.retryUnknownRole()
        #expect(workspace.isGuardian)
        workspace.stop()
    }

    @Test func aPreparedNavigationMayCompleteAtItsCanonicalRoute() {
        let target = "/settings/connections/github?installed=1"
        let canonical = "/settings/connections/github_app?installed=1"
        #expect(SettingsWebPage.matchesReadyRoute(expected: target, actual: canonical, navigationID: "request", readyID: "request"))
        #expect(!SettingsWebPage.matchesReadyRoute(expected: target, actual: "/settings/general", navigationID: "request", readyID: ""))
        #expect(!SettingsWebPage.matchesReadyRoute(expected: target, actual: canonical, navigationID: "request", readyID: "old-request"))
        #expect(!SettingsWebPage.matchesReadyRoute(expected: target, actual: canonical, navigationID: nil, readyID: ""))
    }

    @Test func aReloadAfterBootstrapStripsTheFlagCannotLoadWhileHidden() {
        let origin = URL(string: "https://rome.test")!
        let general = origin.appending(path: "settings/general")
        let preload = general.appending(queryItems: [URLQueryItem(name: "romePrerender", value: "1")])
        #expect(SettingsWebPage.allowsPreload(URLRequest(url: preload), origin: origin))
        #expect(!SettingsWebPage.allowsPreload(URLRequest(url: general), origin: origin))
    }
}

private func settingsMarkerResponse(to request: URLRequest, supported: Bool) throws -> (Data, URLResponse) {
    let url = try #require(request.url)
    #expect(url.path == "/native-settings-prerender.txt")
    let response = HTTPURLResponse(url: url, statusCode: supported ? 200 : 404, httpVersion: nil, headerFields: nil)!
    return (Data((supported ? "rome-settings-prerender-v1\n" : "").utf8), response)
}

private final class DefaultSwitchResponse: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let isSwitch = url.host() == "switch.rome.test" && url.path.hasSuffix("/provider-failures/card/switch")
        let response = HTTPURLResponse(url: url, statusCode: isSwitch ? 200 : 404, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
