import Foundation
import Testing
@testable import Rome

/// Answers Rome Cloud's instance list with one status, for the account check.
final class AccountCheckProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var status = 200

    static func answer(_ status: Int) { lock.withLock { self.status = status } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url!.path()
        let status = path == "/v1/instances" ? Self.lock.withLock { Self.status } : 404
        let body = status == 200 ? #"{"items":[]}"# : "{}"
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// Delete account opens Rome Cloud's account page; once it closes, an
/// account deleted there signs the phone out, and one still there stays.
@MainActor
@Suite(.serialized) struct AccountDeletionTests {
    private static let cloud = URL(string: "https://romeos.cc")!

    private func auth(_ status: Int, credential: Bool = true) -> (CloudAuth, MemoryStore) {
        AccountCheckProtocol.answer(status)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AccountCheckProtocol.self]
        let store = MemoryStore()
        if credential {
            store.set(CloudCredential(accessToken: "token", deviceSessionId: "d1"), for: "cloud.credential")
        }
        return (CloudAuth(origin: Self.cloud, configuration: configuration, store: store), store)
    }

    @Test func cloudPagesAreOnRomeCloud() {
        #expect(CloudPages.account(origin: Self.cloud).absoluteString == "https://romeos.cc/dashboard/account")
        #expect(CloudPages.privacy(origin: Self.cloud).absoluteString == "https://romeos.cc/privacy")
        #expect(CloudPages.terms(origin: Self.cloud).absoluteString == "https://romeos.cc/terms")
    }

    @Test func aRefusedCredentialMeansTheAccountIsGone() async {
        let (cloud, store) = auth(401)
        #expect(await cloud.accountExists() == false)
        #expect(store.value(CloudCredential.self, for: "cloud.credential") == nil)
    }

    @Test func aListedAccountStillExists() async {
        let (cloud, store) = auth(200)
        #expect(await cloud.accountExists() == true)
        #expect(store.value(CloudCredential.self, for: "cloud.credential") != nil)
    }

    /// A Rome Cloud that cannot answer says nothing about the account.
    @Test func aServerErrorSaysNothing() async {
        let (cloud, store) = auth(503)
        #expect(await cloud.accountExists() == nil)
        #expect(store.value(CloudCredential.self, for: "cloud.credential") != nil)
    }

    @Test func aDeletedAccountSignsThePhoneOut() async {
        let (cloud, store) = auth(401)
        let model = AppModel(cloud: cloud, images: StoredImageCache())
        model.debugSetPhase(.ready)
        await model.accountPageClosed(hadCredential: true)
        #expect(model.phase == .signedOut)
        #expect(store.items.isEmpty)
    }

    @Test func anAccountStillThereStaysSignedIn() async {
        let (cloud, store) = auth(200)
        let model = AppModel(cloud: cloud, images: StoredImageCache())
        model.debugSetPhase(.ready)
        await model.accountPageClosed(hadCredential: true)
        #expect(model.phase == .ready)
        #expect(store.value(CloudCredential.self, for: "cloud.credential") != nil)
    }

    /// Demo data and a local Rome have no Cloud account to check.
    @Test func withoutACredentialNothingChanges() async {
        let (cloud, _) = auth(401, credential: false)
        let model = AppModel(cloud: cloud, images: StoredImageCache())
        model.debugSetPhase(.ready)
        await model.accountPageClosed(hadCredential: false)
        #expect(model.phase == .ready)
    }

    /// Another call's 401 took the credential while the page was open: the
    /// account is over all the same, and its data goes.
    @Test func aCredentialRefusedMeanwhileSignsOut() async {
        let (cloud, _) = auth(200, credential: false)
        let model = AppModel(cloud: cloud, images: StoredImageCache())
        model.debugSetPhase(.ready)
        await model.accountPageClosed(hadCredential: true)
        #expect(model.phase == .signedOut)
    }

    /// Signed in with no Rome to open, the page under Try again offers it too.
    @Test func theSignedInPageWithoutARomeOffersDeletion() {
        #expect(LoginView.deletesAccount(in: .noInstance))
        #expect(LoginView.deletesAccount(in: .stopped(instanceName: "Mine")))
        #expect(!LoginView.deletesAccount(in: .signedOut))
    }
}
