import SwiftUI
import WebKit

/// Settings → Privacy policy or Terms of service: Rome Cloud's page, pushed
/// from the right inside Settings like any other page, with Back to return.
/// A link to another site opens in the browser, outside the app.
struct LegalPageScreen: View {
    let page: LegalPage
    @Environment(AppModel.self) private var model
    @State private var phase: LegalWebView.Phase = .loading
    /// Try again bumps it, which loads the page again.
    @State private var attempt = 0

    var body: some View {
        ZStack {
            // To the screen's bottom edge: the page scrolls under the home indicator.
            LegalWebView(url: page.url(origin: model.cloud.origin), attempt: attempt, phase: $phase)
                .ignoresSafeArea(edges: .bottom)
                .opacity(phase == .loaded ? 1 : 0)
            switch phase {
            case .loading:
                Spinner(size: 20, color: Palette.sub)
                    .accessibilityLabel("Loading")
            case .failed:
                VStack(spacing: 12) {
                    Text("Could not load this page")
                        .romeFont(15)
                        .foregroundStyle(Palette.sub)
                    Button("Try again") {
                        phase = .loading
                        attempt += 1
                    }
                    .romeFont(15, .semibold)
                    .foregroundStyle(Palette.primaryText)
                    .buttonStyle(PressScaleStyle())
                }
            case .loaded:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .floatingTopBar { PageHeader(title: page.title, inSheet: true) }
        .secondaryPageBackground()
        .toolbar(.hidden, for: .navigationBar)
    }
}

/// A web page in a `WKWebView` that keeps nothing on the phone: no cookies,
/// no cache between visits.
struct LegalWebView: UIViewRepresentable {
    enum Phase: Equatable { case loading, loaded, failed }

    let url: URL
    let attempt: Int
    @Binding var phase: Phase

    func makeCoordinator() -> Coordinator { Coordinator(phase: $phase) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        context.coordinator.load(url, in: view, attempt: attempt)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.phase = $phase
        context.coordinator.load(url, in: view, attempt: attempt)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var phase: Binding<Phase>
        private var loaded: (url: URL, attempt: Int)?

        init(phase: Binding<Phase>) {
            self.phase = phase
        }

        /// Loads the page once per address and attempt.
        func load(_ url: URL, in view: WKWebView, attempt: Int) {
            guard loaded?.url != url || loaded?.attempt != attempt else { return }
            loaded = (url, attempt)
            view.load(URLRequest(url: url))
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            // A tapped link to another site leaves the app for the browser.
            if action.navigationType == .linkActivated, let target = action.request.url,
               target.host() != loaded?.url.host() {
                UIApplication.shared.open(target)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        /// A link that asks for a new window: Rome Cloud's own page opens
        /// here, another site in the browser.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let target = action.request.url {
                if target.host() == loaded?.url.host() {
                    webView.load(action.request)
                } else {
                    UIApplication.shared.open(target)
                }
            }
            return nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            phase.wrappedValue = .loaded
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        private func fail(_ error: Error) {
            // A load replaced by the next one is not a failure.
            if (error as NSError).code == NSURLErrorCancelled { return }
            phase.wrappedValue = .failed
        }
    }
}
