import UIKit
import UniformTypeIdentifiers

/// Rome in the share sheet. It has no page of its own: it copies what is
/// shared for the app, opens the app, which asks for the chat, and closes.
final class ShareViewController: UIViewController {
    private var started = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(spinner)
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        spinner.startAnimating()
    }

    // On screen, so the responder chain reaches the application.
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { await share() }
    }

    private func share() async {
        guard let inbox = ShareInbox.shared else { return close() }
        inbox.clear()
        let providers = (extensionContext?.inputItems ?? []).compactMap { $0 as? NSExtensionItem }.flatMap { $0.attachments ?? [] }
        var lines: [String] = []
        var missed = false
        for (index, provider) in providers.enumerated() {
            switch ShareInbox.Content(provider.registeredContentTypes) {
            case .file(let type):
                if await !copy(provider, as: type, to: inbox, at: index) { missed = true }
            case .link:
                if let link = await link(provider) { lines.append(link) } else { missed = true }
            case .text:
                if let text = await text(provider) { lines.append(text) } else { missed = true }
            case nil:
                missed = true
            }
        }
        // An app may offer a link both alone and inside its text.
        let text = lines.enumerated().filter { index, line in
            !lines.enumerated().contains { $0.offset != index && $0.element != line && $0.element.contains(line) }
        }.map(\.element).joined(separator: "\n")
        do {
            try inbox.finish(ShareInbox.Note(text: text, missed: missed))
            openRome(inbox)
        } catch {
            inbox.clear()
            close()
        }
    }

    /// The file is lent only inside the callback, and copied on disk, never
    /// read into the little memory an extension has.
    private func copy(_ provider: NSItemProvider, as type: UTType, to inbox: ShareInbox, at index: Int) async -> Bool {
        await withCheckedContinuation { done in
            _ = provider.loadFileRepresentation(for: type) { url, _, _ in
                done.resume(returning: url.map { (try? inbox.add($0, at: index)) != nil } ?? false)
            }
        }
    }

    private func link(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in done.resume(returning: url?.absoluteString) }
        }
    }

    private func text(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: String.self) { text, _ in done.resume(returning: text) }
        }
    }

    /// iOS has no supported way for a share extension to open its app. The
    /// application is on the responder chain, and this form of `open` works
    /// from there. The older `openURL:` is refused, and `UIWindowScene`,
    /// earlier on the chain, takes other options, so only the type is asked.
    /// The extension closes once the request went out: closing sooner can cancel it.
    private func openRome(_ inbox: ShareInbox) {
        let scheme = Bundle.main.object(forInfoDictionaryKey: "RomeURLScheme") as? String ?? ""
        var responder: UIResponder? = self
        while let current = responder {
            if let app = current as? UIApplication, let url = URL(string: "\(scheme)://share") {
                app.open(url, options: [:]) { [weak self] opened in
                    if !opened { inbox.clear() }
                    self?.close()
                }
                return
            }
            responder = current.next
        }
        inbox.clear()
        close()
    }

    private func close() { extensionContext?.completeRequest(returningItems: nil) }
}
