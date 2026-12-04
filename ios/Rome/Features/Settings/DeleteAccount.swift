import AuthenticationServices
import SwiftUI

/// Delete account: Rome Cloud's account page, where the account is deleted.
/// It opens in the browser session the sign-in shares with Safari, so the
/// guardian is already signed in there; the page lists what must go first
/// (a hosted Rome, a plan) and asks for the email to confirm. Once the page
/// closes, an account deleted there signs this phone out. Settings offers
/// it, and so does the signed-in page without a Rome to open.
@MainActor
enum AccountDeletion {
    static func openPage(_ session: WebAuthenticationSession, model: AppModel) {
        let hadCredential = model.cloud.hasCredential
        let url = CloudPages.account(origin: model.cloud.origin)
        Task {
            // The page never calls back: the guardian closes it either way.
            _ = try? await session.authenticate(
                using: url,
                callbackURLScheme: CloudAuth.callbackScheme,
                preferredBrowserSession: .shared
            )
            await model.accountPageClosed(hadCredential: hadCredential)
        }
    }
}
