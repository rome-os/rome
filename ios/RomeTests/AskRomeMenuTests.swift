import SwiftUI
import Testing
import UIKit
@testable import Rome

/// Ask Rome in the edit menus of select mode: the one a tap on the selection
/// shows, and the one select mode opens with.
@MainActor
@Suite struct AskRomeMenuTests {
    /// Keeps the window while a test runs: a text view selects only in one.
    private static var windows: [UIWindow] = []

    private func textView(askRome: AskRomeTarget?) -> (SelectingTextView, SelectableTextView.Coordinator) {
        let view = SelectingTextView(wraps: true)
        view.attributedText = NSAttributedString(string: "Book the 9:40 train, then the hotel.")
        view.frame = CGRect(x: 0, y: 0, width: 300, height: 60)
        if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 320, height: 200)
            window.addSubview(view)
            window.isHidden = false
            Self.windows.append(window)
        }
        let coordinator = SelectableTextView.Coordinator()
        var environment = EnvironmentValues()
        environment.askRome = askRome
        coordinator.environment = environment
        view.delegate = coordinator
        view.selectedRange = NSRange(location: 9, length: 10)
        #expect(view.selectedRange.length == 10)
        return (view, coordinator)
    }

    @Test func theMenuSelectModeOpensWithOffersAskRomeFirst() {
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: FakeBackend())
        let (view, coordinator) = textView(askRome: AskRomeTarget(messageId: "a1", store: store))
        let copy = UIAction(title: "Copy") { _ in }
        // The menu a tap on the selection shows.
        let tapped = coordinator.textView(view, editMenuForTextIn: view.selectedRange, suggestedActions: [copy])
        #expect(tapped?.children.compactMap { ($0 as? UIAction)?.title } == [CommentCopy.askRome, "Copy"])
        let menu = view.editMenuInteraction(UIEditMenuInteraction(delegate: nil), menuFor: UIEditMenuConfiguration(identifier: nil, sourcePoint: .zero), suggestedActions: [copy])
        let titles = menu?.children.compactMap { ($0 as? UIAction)?.title }
        #expect(titles == [CommentCopy.askRome, "Copy"])
    }

    @Test func withoutCommentsTheOpeningMenuKeepsTheSystemItems() {
        let (view, _) = textView(askRome: nil)
        let copy = UIAction(title: "Copy") { _ in }
        let menu = view.editMenuInteraction(UIEditMenuInteraction(delegate: nil), menuFor: UIEditMenuConfiguration(identifier: nil, sourcePoint: .zero), suggestedActions: [copy])
        #expect(menu?.children.compactMap { ($0 as? UIAction)?.title } == ["Copy"])
    }
}
