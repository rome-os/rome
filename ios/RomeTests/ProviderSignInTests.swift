import Foundation
import Testing
@testable import Rome

/// Google and Microsoft start at the provider, past Rome Cloud's own choice,
/// and come back to the app's authorize page with its PKCE challenge and state.
@MainActor
struct ProviderSignInTests {
    static let cloud = URL(string: "https://romeos.cc")!

    @Test(arguments: CloudLoginProvider.allCases)
    func startsAtTheProvidersOwnPage(provider: CloudLoginProvider) throws {
        let request = CloudAuth(origin: Self.cloud, store: MemoryStore()).beginSignIn()
        let url = CloudAuth.providerSignInURL(origin: Self.cloud, provider: provider, request: request)
        let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(url.host() == "romeos.cc")
        #expect(components.path == "/api/auth/\(provider.rawValue)/start")
        #expect(components.queryItems?.map(\.name) == ["returnTo"])
    }

    /// Rome Cloud reads `returnTo` as a path on its own site, decoded once,
    /// and that path is the app's own authorize request, unchanged.
    @Test func returnsToTheAppsAuthorizeRequest() throws {
        let request = CloudAuth(origin: Self.cloud, store: MemoryStore()).beginSignIn()
        let url = CloudAuth.providerSignInURL(origin: Self.cloud, provider: .google, request: request)
        let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        let returnTo = try #require(components.queryItems?.first?.value)
        #expect(returnTo.hasPrefix("/oauth2/authorize?"))
        #expect(URL(string: returnTo, relativeTo: Self.cloud)?.absoluteURL == request.authorizeURL)
        // Escaped whole, so no `&` or `+` in it reads as the start page's own.
        #expect(components.percentEncodedQuery?.contains("&") == false)
        #expect(components.percentEncodedQuery?.contains("+") == false)
    }
}
