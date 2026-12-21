import Foundation
import Testing
@testable import Rome

@MainActor
@Suite struct SettingsWebPageTests {
    @Test func theNewSettingsEntryRequiresTheDashboardMarker() async {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SettingsMarkerResponse.self]
        let session = URLSession(configuration: configuration)
        let legacy = SettingsWebPages(capabilitySession: session)
        let current = SettingsWebPages(capabilitySession: session)
        #expect(!legacy.supported)
        #expect(!current.supported)
        let legacySupported = await legacy.checkSupport(at: URL(string: "https://legacy.rome.test")!)
        let currentSupported = await current.checkSupport(at: URL(string: "https://current.rome.test")!)
        #expect(!legacySupported)
        #expect(currentSupported)
        #expect(!legacy.supported)
        #expect(current.supported)
    }

    @Test func twoPresentationsOwnIndependentPages() {
        let pages = SettingsWebPages()
        let firstID = UUID()
        let secondID = UUID()

        let first = pages.page(for: firstID)
        let second = pages.page(for: secondID)
        #expect(first === pages.preload)
        #expect(second !== first)

        pages.close(secondID)
        #expect(pages.page(for: firstID) === first)
        #expect(pages.page(for: UUID()) !== first)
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

private final class SettingsMarkerResponse: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let supported = url.host() == "current.rome.test" && url.path == "/native-settings-prerender.txt"
        let response = HTTPURLResponse(url: url, statusCode: supported ? 200 : 404, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((supported ? "rome-settings-prerender-v1\n" : "").utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
