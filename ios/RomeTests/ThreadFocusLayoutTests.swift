import SwiftUI
import Testing
@testable import Rome

// These suites wait for conditions, never for a fixed time: the whole bundle
// runs at once on CI, so a sleep that is enough alone can miss a layout pass.

private struct TimedOut: Error {}

@MainActor private var aWaitTimedOut = false

/// Waits until `condition` holds, polling between run-loop turns. The
/// default deadline is long because CI's first seconds can starve the main
/// actor for most of a minute. After one wait times out, the rest give up
/// in 5 s, so a regression that fails every case still reports its named
/// failures inside the CI job's limit.
@MainActor
private func until(_ what: String, timeout: Duration = .seconds(60), _ condition: () throws -> Bool) async throws {
    let deadline = ContinuousClock.now + (aWaitTimedOut ? .seconds(5) : timeout)
    while try !condition() {
        guard ContinuousClock.now < deadline else {
            aWaitTimedOut = true
            Issue.record("Timed out waiting for \(what)")
            throw TimedOut()
        }
        try await Task.sleep(for: .milliseconds(10))
    }
}

/// Waits until `value` reads the same on `polls` polls in a row, 10 ms apart.
@MainActor
private func settled<T: Equatable>(_ what: String, polls: Int = 3, _ value: () -> T) async throws {
    var last = value()
    var same = 0
    try await until("\(what) to settle") {
        let now = value()
        same = now == last ? same + 1 : 0
        last = now
        return same >= polls
    }
}

/// Handoff animators the test holds and steps, instead of letting them run
/// against the wall clock.
@MainActor
private final class HeldAnimators {
    var all: [UIViewPropertyAnimator] = []

    func next(after count: Int) async throws -> UIViewPropertyAnimator {
        try await until("handoff \(count + 1) to start") { all.count > count }
        let animator = all[count]
        animator.pauseAnimation()
        return animator
    }

    func finish(_ animator: UIViewPropertyAnimator) {
        animator.stopAnimation(false)
        animator.finishAnimation(at: .end)
    }

    /// UIKit raises if an active animator is released, as on a failed test.
    func release() {
        for animator in all {
            if animator.state == .active { animator.stopAnimation(true) }
            if animator.state == .stopped { animator.finishAnimation(at: .current) }
        }
    }
}

@MainActor
@Suite(.serialized) struct ThreadFocusLayoutTests {
    @Test(arguments: [CGFloat(180), CGFloat(470), CGFloat(700)])
    func firstLayoutKeepsTheAnchorInWindowCoordinates(y: CGFloat) async throws {
        let backend = FakeBackend()
        let messages = (0..<12).map { index in
            ChatMessage(id: "m\(index)", sessionId: "s", role: "user", content: "Message \(index)", createdAt: "2026-11-22T10:00:00Z", chatThreadId: "m0")
        }
        let focus = ThreadFocus(sessionId: "s", anchor: "m10", row: "m10:0", bubbleY: y, page: ThreadPage(messages: messages, hasOlder: true, hasNewer: false), backend: backend)
        let host = UIHostingController(rootView:
            TranscriptList(store: focus.transcript, alignTop: true, thread: focus) { row, previous in
                Text(row.id).frame(height: 70)
                    .padding(.top, TranscriptSpacing.top(row, after: previous))
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { Color.clear.frame(height: 66) }
        )
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.rootViewController = host
        window.isHidden = false
        defer {
            window.isHidden = true
            window.rootViewController = nil
            window.windowScene = nil
        }
        func anchorCell() -> UICollectionViewCell? {
            guard let list = ColdLaunchAnchorTests.transcript(in: host.view) as? UICollectionView, list.alpha == 1 else { return nil }
            return list.visibleCells.first { $0.accessibilityIdentifier == "m10:0" }
        }
        try await until("the focused list shows its anchor") { anchorCell() != nil }
        try await settled("the anchor's frame") { anchorCell()?.convert(anchorCell()?.bounds ?? .zero, to: nil) }
        let list = try #require(ColdLaunchAnchorTests.transcript(in: host.view) as? UICollectionView)
        let cell = try #require(anchorCell())
        let index = try #require(focus.transcript.rows.firstIndex { $0.id == "m10:0" })
        let gap = TranscriptSpacing.top(focus.transcript.rows[index], after: index > 0 ? focus.transcript.rows[index - 1] : nil)
        let actual = cell.convert(cell.bounds, to: nil).minY + gap
        #expect(abs(actual - y) < 1, "Expected bubble at \(y), got \(actual)")
        #expect(list.alpha == 1)
        #expect(backend.threadReads.isEmpty, "Opening focus must not page before the reader scrolls")
    }
}

@MainActor
@Suite(.serialized) struct ThreadFocusHandoffTests {
    private func descendants(_ view: UIView) -> [UIView] {
        [view] + view.subviews.flatMap(descendants)
    }

    private func list(_ host: UIView, _ identifier: String) -> UICollectionView? {
        descendants(host).first { $0.accessibilityIdentifier == identifier } as? UICollectionView
    }

    private func bubbleY(_ list: UICollectionView, store: TranscriptStore, row: String) throws -> CGFloat {
        try #require(shownY(list, store: store, row: row), "Require visible row \(row), offset \(list.contentOffset), visible \(list.visibleCells.compactMap(\.accessibilityIdentifier))")
    }

    private func shownY(_ list: UICollectionView, store: TranscriptStore, row: String) -> CGFloat? {
        guard let cell = list.visibleCells.first(where: { $0.accessibilityIdentifier == row }),
              let at = store.rows.firstIndex(where: { $0.id == row }) else { return nil }
        return cell.convert(cell.bounds, to: nil).minY + TranscriptSpacing.top(store.rows[at], after: at > 0 ? store.rows[at - 1] : nil)
    }

    @Test(arguments: [CGFloat(180), CGFloat(440), CGFloat(660)], [8, 25])
    func cachedHandoffAndInverseKeepThePressedBubble(y: CGFloat, count: Int) async throws {
        try await exercise(y: y, count: count, width: 390)
    }

    @Test func wideLayoutKeepsOnePersistentComposer() async throws {
        try await exercise(y: 440, count: 25, width: 834)
    }

    @Test func aLongAgentRowKeepsItsPlaceInTheHandoff() async throws {
        try await exercise(y: 440, count: 25, width: 390, agent: true, longRows: true)
    }

    @Test func aWideAgentRowKeepsItsPlaceInTheHandoff() async throws {
        try await exercise(y: 440, count: 25, width: 834, agent: true)
    }

    @Test func reducedMotionOnlyFades() async throws {
        try await exercise(y: 440, count: 8, width: 390, reduced: true)
    }

    @Test(arguments: [CGFloat(180), CGFloat(440), CGFloat(660)], [8, 25])
    func agentRowsKeepTheirPlaceAtBothEdges(y: CGFloat, count: Int) async throws {
        try await exercise(y: y, count: count, width: 390, agent: true)
    }

    @Test func closingDuringEntryTurnsTheRowsBackWhileTheReadIsPending() async throws {
        try await exercise(y: 440, count: 8, width: 390, interrupted: true)
    }

    @Test func pinnedFooterStaysWithTheChatsList() async throws {
        try await exercise(y: 440, count: 8, width: 390, pinned: true)
    }

    /// The system scales the content of the scroll view under a zoomed cover
    /// with this transform, as while the Agent page is up. The rows are drawn
    /// smaller with it and never laid out again at a smaller width.
    @Test func aZoomedCoverLeavesTheRowsAtFullWidth() async throws {
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        backend.stored = (0..<6).map { index in
            ChatMessage(id: "m\(index)", sessionId: "concierge", role: "user", content: "Message \(index)", createdAt: "2026-11-22T10:00:00Z")
        }
        let directory = FileManager.default.temporaryDirectory.appending(path: "zoomed-cover-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "test"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        let host = UIHostingController(rootView: ChatScreen(workspace: workspace, shell: ShellActions()).environment(AppModel()))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 440, height: 956)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        func sizes() -> [CGSize] {
            (list(host.view, "transcript")?.visibleCells ?? []).filter { ($0 as? TranscriptCell)?.gap != nil }
                .sorted { $0.frame.minY < $1.frame.minY }.map(\.contentView.bounds.size)
        }
        try await until("the rows to show") { sizes().count >= 6 }
        try await settled("the rows") { sizes().map(\.height) }
        let before = sizes()
        #expect(before.allSatisfy { $0.width == 440 })

        let transcript = try #require(list(host.view, "transcript"))
        transcript.layer.sublayerTransform = CATransform3DMakeScale(0.92, 0.92, 1)
        transcript.setNeedsLayout()
        transcript.layoutIfNeeded()

        #expect(sizes() == before)
    }

    private func exercise(y: CGFloat, count: Int, width: CGFloat, reduced: Bool = false, agent: Bool = false, interrupted: Bool = false, longRows: Bool = false, pinned: Bool = false) async throws {
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        if pinned {
            backend.chatSessionRead = ChatSession(id: "concierge", name: "", followsDefault: false, pinnedModel: .init(by: "kept", providerId: "openai"))
        }
        struct Fixture: Decodable {
            let messages: [ChatMessage]
            let short: ThreadPage
            let long: ThreadPage
        }
        let fixtureURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "Fixtures/reply-chain-seeded.json")
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: fixtureURL))
        func key(_ number: Int) -> String { String(format: "5eedc4a1-0000-4000-8000-%012d", number) }
        let target = key((count == 8 ? 29 : 47) + (agent ? 1 : 0))
        let missing = key(count == 8 ? 12 : 36)
        var page = count == 8 ? fixture.short : fixture.long
        var messages = fixture.messages
        if longRows, let at = messages.firstIndex(where: { $0.id == target }) {
            var parts = messages[at].parts.compactMap { part -> [String: String]? in
                guard let quote = part.replyQuote else { return nil }
                return ["type": "reply_to", "messageId": quote.messageId, "author": "guardian", "text": quote.text]
            }
            parts.append(["type": "text", "content": (0..<40).map { "Long shared line \($0), shown whole in both collections." }.joined(separator: "\n\n")])
            messages[at].content = String(decoding: try JSONEncoder().encode(parts), as: UTF8.self)
            let replacement = messages[at]
            page = ThreadPage(messages: page.messages.map { $0.id == target ? replacement : $0 }, hasOlder: page.hasOlder, hasNewer: page.hasNewer)
        }
        let root = try #require(page.messages.first?.chatThreadId)
        let chainIDs = Set(fixture.messages.filter { $0.chatThreadId == root }.map(\.id))
        let allIDs = Set(fixture.messages.map(\.id))
        #expect(chainIDs.count == count)
        if pinned { messages = messages.filter { $0.chatThreadId == root } }
        backend.stored = messages.filter { $0.id != missing }
        // Exact API fixtures from the disposable seeded backend: B7 and C24,
        // including the original anchor±10 flags and a real missing chain row.
        backend.threadPages["open"] = page
        let directory = FileManager.default.temporaryDirectory.appending(path: "rcf-handoff-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "test"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        while workspace.concierge.hasOlder { await workspace.concierge.loadOlder() }
        let store = workspace.concierge
        if pinned { await store.readChatSession() }
        store.focusPosition.reduceMotion = { reduced }
        let animators = HeldAnimators()
        store.focusPosition.runAnimation = { animators.all.append($0) }
        defer { animators.release() }
        let model = AppModel()
        let host = UIHostingController(rootView: ChatScreen(workspace: workspace, shell: ShellActions()).environment(model))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: width, height: 844)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        try await until("the main transcript and composer to mount") {
            guard let main = list(host.view, "transcript"), !main.visibleCells.isEmpty else { return false }
            return descendants(host.view).contains { $0 is PastingTextView }
        }
        let mainList = try #require(list(host.view, "transcript"))
        try await settled("the main transcript") { [mainList.contentOffset.y, mainList.contentSize.height] }
        if pinned {
            #expect(descendants(mainList).contains { $0.accessibilityIdentifier == "transcript.footer" }, "Require a real main footer cell before testing its visibility")
        }
        let input = try #require(descendants(host.view).compactMap { $0 as? PastingTextView }.first)
        try await settled("the empty composer") { input.convert(input.bounds, to: nil) }
        let empty = input.convert(input.bounds, to: nil)
        input.text = "Unsent thread draft"
        input.delegate?.textViewDidChange?(input)
        // Send takes its place beside the field once there is a draft, so the field narrows.
        try await until("Send to take its place") { input.convert(input.bounds, to: nil).width < empty.width }
        // It narrows on a spring, which a busy runner can stall halfway: pin
        // the frame only once it has held still for about twice the spring's
        // length. Polls, not the clock: a stall then costs one poll, not the wait.
        try await settled("the composer", polls: 60) { input.convert(input.bounds, to: nil) }
        let inputFrame = input.convert(input.bounds, to: nil)
        let row = try #require(store.rows.first { $0.ownMessageId == target })
        if pinned {
            // This short fixture keeps its footer on screen. Install the
            // test's scroll budget before revealing the actual source row.
            mainList.contentInset.top = 1000
            mainList.contentInset.bottom = 1000
            mainList.layoutIfNeeded()
        }
        store.jump(to: target)
        try await until("the jump to reach the source row") { mainList.visibleCells.contains { $0.accessibilityIdentifier == row.id } }
        try await settled("the jump's scroll") { mainList.contentOffset }
        store.focusPosition.pause()
        // Allow the same top/middle/bottom positions as a real reader's scroll.
        mainList.contentInset.top = 1000
        mainList.contentInset.bottom = 1000
        // A row that finishes sizing late can still shift the bubble on a
        // busy runner, so scroll again until it rests at the requested Y.
        // A real pointer lands on a displayed frame, not a model-only scroll.
        var resting = 0
        try await until("the source bubble to rest at \(y)") {
            guard let shown = shownY(mainList, store: store, row: row.id) else { return false }
            if abs(shown - y) < 0.5 {
                resting += 1
            } else {
                resting = 0
                mainList.contentOffset.y += shown - y
                mainList.layoutIfNeeded()
                CATransaction.flush()
            }
            return resting >= 3
        }
        // A quote tap stops a pending reveal correction or glide before
        // taking its pointer anchor, as the actual quote action does.
        store.focusPosition.pause()
        let pressedY = try bubbleY(mainList, store: store, row: row.id)

        #expect(abs(pressedY - y) < 1, "The actual pointer test must start at the requested Y")
        let footerFrame: CGRect?
        if pinned {
            let footer = try #require(mainList.visibleCells.first { $0.accessibilityIdentifier == "transcript.footer" })
            let frame = footer.convert(footer.bounds, to: nil)
            let viewport = mainList.convert(mainList.bounds, to: nil)
            #expect(frame.minY > viewport.minY && frame.maxY < inputFrame.minY, "Require the actual main footer visibly above the composer at the tapped bubble's position")
            footerFrame = frame
        } else { footerFrame = nil }
        let originalOffset = mainList.contentOffset
        var release: CheckedContinuation<Void, Never>?
        backend.duringThreadFetch = { await withCheckedContinuation { release = $0 } }
        let opening = Task { await store.openThread(from: target, row: row.id, original: root) }
        var samples = 0
        var movingRows = Set<String>()
        var directions: [String: Set<Int>] = [:]
        func opacity(_ view: UIView) -> Float { view.layer.presentation()?.opacity ?? Float(view.alpha) }
        /// The rows a list draws now, by id: where each shows, and where it rests.
        func drawn(_ list: UICollectionView?) -> [String: (shown: CGFloat, rest: CGFloat)] {
            guard let list, opacity(list) > 0.01 else { return [:] }
            var rows: [String: (shown: CGFloat, rest: CGFloat)] = [:]
            for case let cell as TranscriptCell in list.visibleCells where cell.gap != nil && opacity(cell.contentView) > 0.01 {
                let glide = cell.contentView.layer.presentation()?.affineTransform().ty ?? cell.contentView.transform.ty
                rows[cell.accessibilityIdentifier ?? ""] = (cell.contentTop + glide, cell.contentTop)
            }
            return rows
        }
        func sample(_ phase: String, picture: Bool = false) throws {
            let focusList = list(host.view, "reply-chain-transcript")
            if pinned {
                #expect(!descendants(focusList ?? UIView()).contains { $0.accessibilityIdentifier == "transcript.footer" }, "The chain never shows the chat's pinned hint")
                let footer = try #require(mainList.visibleCells.first { $0.accessibilityIdentifier == "transcript.footer" })
                let actualFooter = footer.convert(footer.bounds, to: nil)
                let expectedFooter = try #require(footerFrame)
                #expect(abs(actualFooter.minY - expectedFooter.minY) < 0.001 && actualFooter.size == expectedFooter.size, "The chat's footer blurs in place")
            }
            if store.threadFocus != nil {
                #expect(!descendants(host.view).contains { $0.accessibilityIdentifier == "transcript-back-to-bottom" && $0.window != nil }, "No button during entry/focused/inverse, not only after settling")
            }
            let chat = drawn(mainList), chain = drawn(focusList)
            #expect(!chat.isEmpty || !chain.isEmpty, "Never an empty screen: \(phase)")
            for (id, place) in chat { #expect(place.shown == place.rest, "The chat's own rows never move: \(id)") }
            // Only a row that fades between the two may show in both.
            for (id, place) in chain where abs(place.shown - place.rest) > 0.5 {
                #expect(chat[id] == nil, "A gliding row \(id) shows once")
                movingRows.insert(id)
                directions[phase, default: []].insert(place.rest > place.shown ? 1 : -1)
            }
            let pressed = try #require((chain[row.id] ?? chat[row.id])?.shown, "The pressed row always shows")
            #expect(abs(pressed - pressedY) < 1, "The pressed row stays \(phase): \(pressed) vs \(pressedY)")
            // A picture of the held midpoint, for a reader of the test report.
            if picture && width == 390 && y == 440 && count == 25 {
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
                }
                if let data = image.pngData() { Attachment.record(data, named: "thread-\(phase)-\(samples).png") }
            }
            samples += 1
        }
        // Each handoff is held and stepped through its fractions, so every
        // run checks the same in-flight frames however busy the runner is.
        // A frame's wait at each fraction lets UIKit and SwiftUI lay out
        // while the handoff is in flight, as they do in the app.
        func step(_ animator: UIViewPropertyAnimator, _ phase: String, through fractions: [CGFloat]) async throws {
            for fraction in fractions {
                animator.fractionComplete = fraction
                CATransaction.flush()
                try await Task.sleep(for: .milliseconds(16))
                try sample(phase, picture: fraction == 0.5)
            }
        }
        await Task.yield()
        try sample("open")
        let entry = try await animators.next(after: 0)
        #expect((entry.timingParameters?.timingCurveType == .spring) == !reduced, "Rows glide on a spring; Reduce Motion only fades")
        if interrupted {
            try await step(entry, "open", through: [0, 0.25])
            store.closeThread(); store.closeThread()
            let close = try await animators.next(after: 1)
            #expect(entry.state == .active, "The close joins the opening, so the rows turn back without a stop")
            // The two add up only while both run.
            entry.startAnimation()
            close.startAnimation()
            try await until("the interrupted focus to close") { store.threadFocus == nil && drawn(mainList)[row.id] != nil }
            try sample("close")
            #expect(animators.all.count == 2, "Closing twice during entry starts one close")
            #expect(store.threadFocus == nil && mainList.alpha == 1)
            #expect(mainList.contentOffset == originalOffset)
            #expect(abs(try bubbleY(mainList, store: store, row: row.id) - pressedY) < 1)
            release?.resume()
            await opening.value
            #expect(store.threadFocus == nil, "Late response cannot reopen an interrupted focus")
            return
        }
        try await step(entry, "open", through: [0, 0.25, 0.5, 0.75, 1])
        animators.finish(entry)
        try await until("the open handoff to finish") { !store.focusPosition.transitioning }
        try sample("open")
        let focus = try #require(store.threadFocus)
        let focused = try #require(list(host.view, "reply-chain-transcript"))
        #expect(focus.initial == .loading && focused.alpha == 1)
        if pinned {
            #expect(PinnedHint.text(store.chatSession) == "On ChatGPT")
        }
        let backdropShown = store.focusPosition.backdrop.shown
        #expect(backdropShown && mainList.alpha == 1, "The chat stays behind the chain, blurred")
        #expect(Set(drawn(mainList).keys).isDisjoint(with: focus.transcript.rows.map(\.id)), "The chat hides its copies of the chain's rows")
        #expect(backend.threadReads.count == 1 && focus.transcript.message(missing) == nil)
        let focusedY = try bubbleY(focused, store: focus.transcript, row: row.id)
        #expect(abs(focusedY - pressedY) < 1, "Focused \(focusedY), pressed \(pressedY), wanted \(String(describing: focus.bubbleY))")
        #expect(!store.showsQuoteBar && store.quote == nil)
        #expect(input.text == "Unsent thread draft")
        #expect(input.placeholder == String(localized: "Message in thread"))
        #expect(descendants(host.view).compactMap { $0 as? PastingTextView }.first === input)
        #expect(input.convert(input.bounds, to: nil) == inputFrame)
        #expect(mainList.contentOffset == originalOffset)
        // A short chain hydrates at its entry pin. On the long chain the
        // reader scrolls first, so the current reading row, not the old pin, wins.
        var readingRow = row.id
        if count == 25 {
            focused.delegate?.scrollViewWillBeginDragging?(focused)
            focused.contentOffset.y -= 40
            focused.delegate?.scrollViewDidEndDragging?(focused, willDecelerate: false)
            let top = focused.contentOffset.y + focused.verticalScrollIndicatorInsets.top
            let visible = focused.visibleCells.sorted { $0.frame.minY < $1.frame.minY }
            let readingCell = visible.first { $0.frame.maxY > top }
            readingRow = try #require(readingCell?.accessibilityIdentifier)
        }
        let readingY = try bubbleY(focused, store: focus.transcript, row: readingRow)
        let heldItems = focused.numberOfItems(inSection: 0)
        release?.resume()
        await opening.value
        try await until("the hydrated page to reach the focused list") { focused.numberOfItems(inSection: 0) != heldItems }
        try await settled("the hydrated focused list") { [focused.contentOffset.y, focused.contentSize.height] }
        #expect(focus.initial == nil && focus.transcript.message(missing) != nil)
        let hydratedY = try bubbleY(focused, store: focus.transcript, row: readingRow)
        #expect(abs(hydratedY - readingY) < 1, "Hydration preserves CURRENT reading row \(readingRow): \(readingY) → \(hydratedY)")
        #expect(store.focusPosition.handoffs == 1 && !store.focusPosition.transitioning, "Hydration starts no second animation")
        #expect(Set(drawn(mainList).keys).isDisjoint(with: focus.transcript.rows.map(\.id)), "Rows the read added are hidden in the chat too")
        if pinned {
            for follows in [true, false] {
                backend.chatSessionRead = ChatSession(id: "concierge", name: "", followsDefault: follows, pinnedModel: follows ? nil : .init(by: "kept", providerId: "openai"))
                await store.readChatSession()
                try await until("the main footer to follow the session") {
                    mainList.visibleCells.contains { $0.accessibilityIdentifier == "transcript.footer" } != follows
                }
                try await settled("the focused list") { [focused.contentOffset.y, focused.contentSize.height] }
                #expect(focused.alpha == 1)
                #expect(abs(try bubbleY(focused, store: focus.transcript, row: readingRow) - readingY) < 1, "Changing the main footer cannot move the current focused reading anchor")
                #expect(mainList.contentOffset == originalOffset)
                #expect(input.convert(input.bounds, to: nil) == inputFrame)
                #expect(store.focusPosition.handoffs == 1)
            }
        }
        // Return to the entry reading position before testing the inverse pin.
        focused.delegate?.scrollViewWillBeginDragging?(focused)
        focused.contentOffset.y += try bubbleY(focused, store: focus.transcript, row: row.id) - pressedY
        focused.delegate?.scrollViewDidEndDragging?(focused, willDecelerate: false)
        store.closeThread()
        let close = try await animators.next(after: 1)
        try await step(close, "close", through: [0, 0.25, 0.5, 0.75, 1])
        animators.finish(close)
        try await until("the focused list to unmount") {
            store.threadFocus == nil && !store.focusPosition.transitioning && list(host.view, "reply-chain-transcript") == nil
        }
        try sample("close")
        #expect(animators.all.count == 2, "Hydration starts no handoff of its own")
        #expect(store.threadFocus == nil && mainList.alpha == 1)
        #expect(mainList.contentOffset == originalOffset)
        #expect(abs(try bubbleY(mainList, store: store, row: row.id) - pressedY) < 1)
        #expect(input.text == "Unsent thread draft")
        #expect(input.placeholder == String(localized: "Message"))
        #expect(input.convert(input.bounds, to: nil) == inputFrame)
        #expect(descendants(host.view).compactMap { $0 as? PastingTextView }.first === input)
        #expect(!store.focusPosition.backdrop.shown)
        #expect(mainList.visibleCells.allSatisfy { $0.contentView.alpha == 1 && $0.contentView.transform.isIdentity }, "The chat draws all its rows again")
        if reduced {
            #expect(movingRows.isEmpty, "Reduce Motion changes opacity, not message geometry")
        } else if !UIAccessibility.isReduceMotionEnabled {
            if y == 440 && count == 25 {
                #expect(!movingRows.isEmpty, "Visible matching bubbles actually move toward their own frames")
                #expect(directions["close"] == directions["open"], "Closing takes each row back to the side it came from")
            }
        }
    }

    /// The chat on screen with six short messages, each other one in the chain
    /// of "m0". The chat does not know yet that "m4" is in it.
    private func shortChat(_ body: (TranscriptStore, UIView, UICollectionView, FakeBackend, TranscriptRow) async throws -> Void) async throws {
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        let messages = (0..<6).map { index in
            ChatMessage(id: "m\(index)", sessionId: "concierge", role: "user", content: "Message \(index)", createdAt: String(format: "2026-11-22T10:%02d:00Z", index), chatThreadId: index.isMultiple(of: 2) ? "m0" : "m\(index)")
        }
        backend.stored = messages
        backend.stored[4].chatThreadId = "m4"
        backend.threadPages["open"] = ThreadPage(messages: messages.filter { $0.chatThreadId == "m0" }, hasOlder: false, hasNewer: false)
        let directory = FileManager.default.temporaryDirectory.appending(path: "rcf-short-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "test"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        let host = UIHostingController(rootView: ChatScreen(workspace: workspace, shell: ShellActions()).environment(AppModel()))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        try await until("the chat to mount") { (list(host.view, "transcript")?.visibleCells.count ?? 0) >= 6 }
        let chat = try #require(list(host.view, "transcript"))
        try await settled("the chat") { [chat.contentOffset.y, chat.contentSize.height] }
        let row = try #require(workspace.concierge.rows.first { $0.ownMessageId == "m2" })
        try await body(workspace.concierge, host.view, chat, backend, row)
    }

    @Test func aRowThatJoinsTheChainDuringTheOpeningLeavesTheChat() async throws {
        try await shortChat { store, _, chat, backend, row in
            let animators = HeldAnimators()
            store.focusPosition.runAnimation = { animators.all.append($0) }
            defer { animators.release() }
            let late = try #require(store.rows.first { $0.ownMessageId == "m4" })
            func shown() -> CGFloat? { chat.visibleCells.first { $0.accessibilityIdentifier == late.id }?.contentView.alpha }
            var release: CheckedContinuation<Void, Never>?
            backend.duringThreadFetch = { await withCheckedContinuation { release = $0 } }
            let opening = Task { await store.openThread(from: "m2", row: row.id, original: "m0") }
            let entry = try await animators.next(after: 0)
            #expect(shown() == 1, "The chain does not hold the row yet")
            try await until("the read to start") { release != nil }
            release?.resume()
            await opening.value
            let focus = try #require(store.threadFocus)
            try await until("the chain to draw the row") { focus.transcript.rows.contains { $0.id == late.id } }
            try await Task.sleep(for: .milliseconds(100))
            #expect(store.focusPosition.transitioning)
            animators.finish(entry)
            try await until("the opening to finish") { !store.focusPosition.transitioning }
            #expect(shown() == 0, "Only the chain draws the row")
        }
    }

    @Test func openingAChainTakesTheKeyboardFromTheChatsCards() async throws {
        try await shortChat { store, view, chat, _, row in
            let field = UITextField(frame: CGRect(x: 0, y: 0, width: 80, height: 30))
            try #require(chat.visibleCells.first).contentView.addSubview(field)
            try #require(field.becomeFirstResponder())
            await store.openThread(from: "m2", row: row.id, original: "m0")
            #expect(!field.isFirstResponder)
            store.closeThread()
            try await until("the chain to close") { store.threadFocus == nil }

            let input = try #require(descendants(view).compactMap { $0 as? PastingTextView }.first)
            try #require(input.becomeFirstResponder())
            await store.openThread(from: "m2", row: row.id, original: "m0")
            #expect(input.isFirstResponder, "The message box keeps its focus")
        }
    }

    /// Details opened in the chat are open in the chain too, so the row has
    /// one height in both and lands where it left.
    @Test func openedDetailsShowInBothLists() async throws {
        let pick = "```element_pick\napp: \"Safari\"\nlabel: \"Compare plans\"\nurl: \"https://acme.com/plans\"\n```"
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        backend.stored = (0..<6).map { index in
            ChatMessage(id: "m\(index)", sessionId: "concierge", role: index.isMultiple(of: 2) ? "user" : "assistant", content: index == 3 ? "Which plan?\n\n\(pick)" : "Message \(index)", createdAt: String(format: "2026-11-22T10:%02d:00Z", index), chatThreadId: index == 2 ? "m2" : "m0")
        }
        backend.threadPages["open"] = ThreadPage(messages: backend.stored.filter { $0.chatThreadId == "m0" }, hasOlder: false, hasNewer: false)
        let directory = FileManager.default.temporaryDirectory.appending(path: "rcf-details-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "test"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        let store = workspace.concierge
        let host = UIHostingController(rootView: ChatScreen(workspace: workspace, shell: ShellActions()).environment(AppModel()))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        let row = try #require(store.rows.first { $0.ownMessageId == "m3" })
        func cell(_ identifier: String) -> TranscriptCell? {
            list(host.view, identifier)?.visibleCells.first { $0.accessibilityIdentifier == row.id } as? TranscriptCell
        }
        func height(_ identifier: String) -> CGFloat? { cell(identifier).map { $0.bounds.height - ($0.gap?() ?? 0) } }
        try await until("the chat to show the pick") { height("transcript") != nil }
        try await settled("the chat") { height("transcript") }
        let folded = try #require(height("transcript"))
        let kept = try #require(store.focusPosition.kept)
        kept.opened(row: row.id, part: "pick Compare plans Safari · acme.com", at: false).isOpen = true
        try await until("the pick to open") { (height("transcript") ?? 0) > folded + 20 }
        try await settled("the open pick") { height("transcript") }
        let opened = try #require(height("transcript"))
        await store.openThread(from: "m3", row: row.id, original: "m0")
        try await until("the chain to open") { store.focusPosition.handoffs == 1 && !store.focusPosition.transitioning }
        #expect(abs(try #require(height("reply-chain-transcript")) - opened) < 0.5)
    }

    /// The same chat on screen twice, as when the shell fades out while a
    /// new one fades in: a chain opens over the newest, also once the old
    /// one has left.
    @Test func aChainOpensOverTheNewestCopyOfTheChat() async throws {
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        backend.stored = (0..<12).map { index in
            ChatMessage(id: "m\(index)", sessionId: "concierge", role: index.isMultiple(of: 2) ? "user" : "assistant", content: "Message \(index)", createdAt: String(format: "2026-11-22T10:%02d:00Z", index), chatThreadId: "m\(index)")
        }
        let directory = FileManager.default.temporaryDirectory.appending(path: "rcf-copies-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "test"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        let store = workspace.concierge
        let copies = ChatCopies()
        let host = UIHostingController(rootView: ChatCopiesView(workspace: workspace, copies: copies).environment(AppModel()))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        func lists() -> [UICollectionView] { descendants(host.view).compactMap { $0.accessibilityIdentifier == "transcript" ? $0 as? UICollectionView : nil } }
        try await until("the first copy to mount") { lists().count == 1 && !(lists().first?.visibleCells.isEmpty ?? true) }
        let old = try #require(lists().first)
        copies.new = true
        try await until("the second copy to mount") { lists().count == 2 }
        let new = try #require(lists().first { $0 !== old })
        try await settled("both copies") { [old.contentOffset.y, new.contentOffset.y, new.contentSize.height] }
        #expect(store.focusPosition.main === new, "The newest copy is the chat's list")
        copies.old = false
        try await until("the old copy to go") { lists().count == 1 }
        try await settled("the new copy") { [new.contentOffset.y, new.contentSize.height] }
        #expect(store.focusPosition.main === new)
        #expect(!new.visibleCells.isEmpty)
    }

    /// The same chat pushed over itself and popped again: a chain then opens
    /// over the copy that stayed.
    @Test func aChainOpensOverTheOlderCopyOnceTheNewestLeft() async throws {
        let backend = FakeBackend()
        backend.mainChat = ConciergeSessionInfo(id: "concierge", unread: 0)
        backend.stored = (0..<12).map { index in
            ChatMessage(id: "m\(index)", sessionId: "concierge", role: "user", content: "Message \(index)", createdAt: String(format: "2026-11-22T10:%02d:00Z", index), chatThreadId: index.isMultiple(of: 2) ? "m0" : "m\(index)")
        }
        backend.threadPages["open"] = ThreadPage(messages: backend.stored.filter { $0.chatThreadId == "m0" }, hasOlder: false, hasNewer: false)
        let directory = FileManager.default.temporaryDirectory.appending(path: "rcf-popped-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Test", host: "test", accountLabel: "test", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "test"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        let store = workspace.concierge
        let copies = ChatCopies()
        let host = UIHostingController(rootView: ChatCopiesView(workspace: workspace, copies: copies).environment(AppModel()))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        func lists() -> [UICollectionView] { descendants(host.view).compactMap { $0.accessibilityIdentifier == "transcript" ? $0 as? UICollectionView : nil } }
        try await until("the first copy to mount") { lists().count == 1 && !(lists().first?.visibleCells.isEmpty ?? true) }
        let old = try #require(lists().first)
        copies.new = true
        try await until("the second copy to mount") { lists().count == 2 }
        copies.new = false
        try await until("the second copy to go") { lists().count == 1 }
        try await settled("the first copy") { [old.contentOffset.y, old.contentSize.height] }
        #expect(lists().first === old)

        let row = try #require(store.rows.first { $0.ownMessageId == "m8" })
        let y = try bubbleY(old, store: store, row: row.id)
        await store.openThread(from: "m8", row: row.id, original: "m0")
        let focus = try #require(store.threadFocus)
        try await until("the chain to open") { list(host.view, "reply-chain-transcript")?.alpha == 1 && !store.focusPosition.transitioning }
        #expect(store.focusPosition.main === old)
        #expect(abs((focus.bubbleY ?? 0) - y) < 1, "The chain knows where the row was")
        let shown = store.focusPosition.backdrop.shown
        #expect(shown, "The chat blurs behind the chain")
        #expect(old.visibleCells.first { $0.accessibilityIdentifier == row.id }?.contentView.alpha == 0, "Only the chain draws the row")
    }

}

/// Read-only native proof against the disposable seeded stack. Unlike the
/// XCTest UI driver, a hosted view can sample the250ms animation without an
/// animation-idle wait outlasting the HTTP client's timeout.
@MainActor
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["ROME_RCF_ORIGIN"] != nil))
struct SeededThreadFocusHTTPTests {
    @Test func nativeMemoryRendersWhileRealHTTPIsHeldAndHydratesWithoutAnotherHandoff() async throws {
        let env = ProcessInfo.processInfo.environment
        let origin = try #require(env["ROME_RCF_ORIGIN"].flatMap(URL.init(string:)))
        #expect(origin.host() == "127.0.0.1" || origin.host()?.hasSuffix("localhost") == true)
        var request = URLRequest(url: origin.appending(path: "api/auth/login"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["userId": try #require(env["ROME_RCF_USER"]), "password": try #require(env["ROME_RCF_PASSWORD"])])
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        let (_, response) = try await URLSession(configuration: configuration).data(for: request)
        #expect((response as? HTTPURLResponse)?.statusCode == 200)
        let cookie = try #require((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Set-Cookie"))
        let token = try #require(cookie.components(separatedBy: ";").first?.components(separatedBy: "rome_session=").last)
        let backend = LiveBackend(client: APIClient(origin: origin, token: { token }))
        let directory = FileManager.default.temporaryDirectory.appending(path: "rcf-http-\(UUID().uuidString)")
        let workspace = Workspace(backend: backend, instanceName: "Seeded test", host: "rcf-http", accountLabel: "dev", drafts: DraftStore(root: directory.appending(path: "Drafts"), instance: "rcf-http"))
        defer { workspace.stop(); try? FileManager.default.removeItem(at: directory) }
        await workspace.openConcierge()
        await workspace.concierge.reload()
        let store = workspace.concierge
        let target = "5eedc4a1-0000-4000-8000-000000000047"
        let row = try #require(store.rows.first { $0.ownMessageId == target })
        let host = UIHostingController(rootView: ChatScreen(workspace: workspace, shell: ShellActions()).environment(AppModel()))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; window.windowScene = nil }
        func views(_ root: UIView) -> [UIView] { [root] + root.subviews.flatMap(views) }
        func focusedList() -> UICollectionView? { views(host.view).first { $0.accessibilityIdentifier == "reply-chain-transcript" } as? UICollectionView }
        func y(_ list: UICollectionView, transcript: TranscriptStore) throws -> CGFloat {
            let cell = try #require(list.visibleCells.first { $0.accessibilityIdentifier == row.id })
            let at = try #require(transcript.rows.firstIndex { $0.id == row.id })
            return cell.convert(cell.bounds, to: nil).minY + TranscriptSpacing.top(transcript.rows[at], after: at > 0 ? transcript.rows[at - 1] : nil)
        }
        func capture(_ name: String) {
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: false) }
            if let data = image.pngData() { Attachment.record(data, named: "http-\(name).png") }
        }
        try await Task.sleep(for: .milliseconds(600))
        store.jump(to: target)
        try await Task.sleep(for: .milliseconds(500))
        let main = try #require(store.focusPosition.main)
        let before = try y(main, transcript: store)
        let offset = main.contentOffset
        capture("before")
        let original = try #require(store.info(for: row).quote?.messageId)
        let opening = Task { await store.openThread(from: target, row: row.id, original: original) }
        for index in 0..<24 {
            try await Task.sleep(for: .milliseconds(16))
            if index.isMultiple(of: 3) { capture("open-\(index)") }
        }
        let focus = try #require(store.threadFocus)
        let list = try #require(focusedList())
        #expect(focus.initial == .loading, "The3s held HTTP response has not arrived")
        let memoryY = try y(list, transcript: focus.transcript)
        #expect(list.alpha == 1 && abs(memoryY - before) < 1)
        #expect(!store.showsQuoteBar)
        capture("memory-held")
        await opening.value
        #expect(focus.initial == nil, "The actual HTTP response must succeed, not time out")
        try await Task.sleep(for: .milliseconds(150))
        #expect(abs(try y(list, transcript: focus.transcript) - before) < 1)
        #expect(store.focusPosition.handoffs == 1 && !store.focusPosition.transitioning)
        capture("hydrated")
        store.closeThread()
        for index in 0..<24 {
            try await Task.sleep(for: .milliseconds(16))
            if index.isMultiple(of: 3) { capture("close-\(index)") }
        }
        #expect(store.threadFocus == nil && main.alpha == 1 && main.contentOffset == offset)
        #expect(abs(try y(main, transcript: store) - before) < 1)
        capture("closed")
        print("RCF real held HTTP native anchor=\(before), successful hydration and inverse, no sends")
    }
}

/// Two copies of Chat on one store, each shown on its own switch.
@MainActor @Observable private final class ChatCopies {
    var old = true
    var new = false
}

private struct ChatCopiesView: View {
    let workspace: Workspace
    let copies: ChatCopies
    var body: some View {
        ZStack {
            if copies.old { ChatScreen(workspace: workspace, shell: ShellActions()).id("old") }
            if copies.new { ChatScreen(workspace: workspace, shell: ShellActions()).id("new") }
        }
    }
}
