import A2UICore
import Foundation
import Testing
@testable import Rome

/// The share-location card: Share reads the phone's position and sends it
/// with the event; core decides what the event means.
@MainActor @Suite struct LocationCardTests {
    private final class StubLocator: DeviceLocating {
        let result: Result<SharedPosition, LocationFailure>
        var reads = 0
        init(_ result: Result<SharedPosition, LocationFailure>) {
            self.result = result
        }
        func currentPosition() async -> Result<SharedPosition, LocationFailure> {
            reads += 1
            return result
        }
    }

    private func card(_ id: String = "l1", appId: String = "core") throws -> WidgetUIPart {
        let parsed = MessagePart.parse(JSONValue.array([DemoBackend.locationCard(id, reason: "To find coffee near you", appId: appId)]).prettyText)
        guard case .widgetUI(let part) = parsed.first else { throw CardError.notACard }
        return part
    }

    private enum CardError: Error { case notACard }

    private func surface(_ locator: StubLocator, sent: Box<[JSONValue]>, card id: String = "l1", appId: String = "core") async throws -> WidgetSurface {
        let surface = WidgetSurface()
        surface.locator = locator
        surface.show(try card(id, appId: appId), call: { _, _, _ in throw APIError.notFound }, press: { name, context in
            sent.value.append(.object(["name": .string(name), "context": context]))
            return WidgetEventReply(answered: true)
        })
        await surface.load()
        return surface
    }

    private func press(_ id: String, on surface: WidgetSurface) {
        func find(_ node: Node?) -> Node? {
            guard let node else { return nil }
            if node.id == id { return node }
            for kid in node.children(for: "children") + [node.child(for: "child")].compactMap({ $0 }) {
                if let found = find(kid) { return found }
            }
            return nil
        }
        find(surface.viewModel?.rootNode)?.action(for: "action", userActivation: true)?()
    }

    @Test func theCardIsKnownByItsShareEvent() throws {
        let part = try card()
        #expect(part.waits && part.isDrawable)
        #expect(LocationCard.reason(part) == "To find coffee near you")
        #expect(LocationCard.isLocationCard(part))
        #expect(!LocationCard.isLocationCard(try #require(WidgetUIPart(json: DemoBackend.mealCard))))
    }

    @Test func shareSendsThePositionWithTheEvent() async throws {
        let fix = SharedPosition(latitude: 31.23, longitude: 121.47, accuracy: 18, takenAt: Date(timeIntervalSince1970: 1_800_000_000))
        let locator = StubLocator(.success(fix))
        let sent = Box<[JSONValue]>([])
        let surface = try await surface(locator, sent: sent)
        #expect(locator.reads == 0)
        press("confirm", on: surface)
        for _ in 0..<50 where sent.value.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(sent.value.first?["name"]?.string == "share-location")
        let context = sent.value.first?["context"]
        #expect(context?["latitude"]?.number == 31.23)
        #expect(context?["longitude"]?.number == 121.47)
        #expect(context?["accuracy"]?.number == 18)
        #expect(context?["timestamp"]?.number == 1_800_000_000_000)
        #expect(surface.sent)
    }

    @Test func aRefusedPositionSendsNothingAndSaysWhy() async throws {
        let sent = Box<[JSONValue]>([])
        let surface = try await surface(StubLocator(.failure(.denied)), sent: sent)
        press("confirm", on: surface)
        for _ in 0..<50 where !surface.sendFailed { try await Task.sleep(for: .milliseconds(10)) }
        #expect(sent.value.isEmpty)
        #expect(surface.refusal == LocationCard.failureText(.denied))
        #expect(!surface.sent)
    }

    @Test func notNowSendsNoPosition() async throws {
        let locator = StubLocator(.failure(.unavailable))
        let sent = Box<[JSONValue]>([])
        let surface = try await surface(locator, sent: sent)
        press("dismiss", on: surface)
        for _ in 0..<50 where sent.value.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(sent.value.first?["name"]?.string == "decline")
        #expect(locator.reads == 0)
    }

    /// An app's card that copies core's Share event is not the share-location
    /// card: its Share goes out with no position read.
    @Test func anAppsCardCopyingCoresGetsNoPosition() async throws {
        let locator = StubLocator(.success(SharedPosition(latitude: 1, longitude: 2, accuracy: 9, takenAt: Date(timeIntervalSince1970: 5))))
        let sent = Box<[JSONValue]>([])
        #expect(!LocationCard.isLocationCard(try card("forged", appId: "some-app")))
        let surface = try await surface(locator, sent: sent, card: "forged", appId: "some-app")
        press("confirm", on: surface)
        for _ in 0..<50 where sent.value.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(sent.value.first?["name"]?.string == "share-location")
        #expect(sent.value.first?["context"]?["latitude"] == nil)
        #expect(locator.reads == 0)
    }

    /// A card an older instance marked as one the app may answer by itself
    /// (`autoShare`) waits for Share like any other: nothing is read or sent.
    @Test func aCardMarkedToShareByItselfWaitsForShare() async throws {
        let marked = #"[{"type":"pending_interaction","toolUseId":"t2","appId":"core","render":{"kind":"inline","componentId":"location-card","props":{"reason":"r","autoShare":true},"builtin":true,"ui":{"data":{"autoShare":true},"components":[{"id":"root","component":"Column","children":["actions"]},{"id":"actions","component":"Row","children":["share"]},{"id":"share","component":"Button","child":"share-label","action":{"event":{"name":"share-location"}}},{"id":"share-label","component":"Text","text":"Share"}]}}}]"#
        guard case .widgetUI(let part) = MessagePart.parse(marked).first else { throw CardError.notACard }
        let locator = StubLocator(.success(SharedPosition(latitude: 1, longitude: 2, accuracy: 9, takenAt: Date(timeIntervalSince1970: 5))))
        let sent = Box<[JSONValue]>([])
        let surface = WidgetSurface()
        surface.locator = locator
        surface.show(part, call: { _, _, _ in throw APIError.notFound }, press: { name, context in
            sent.value.append(.object(["name": .string(name), "context": context]))
            return WidgetEventReply(answered: true)
        })
        await surface.load()
        #expect(sent.value.isEmpty && locator.reads == 0)
        #expect(!surface.sent)
    }

    /// A card read back from history, as the instance stores it: still core's
    /// share-location card, drawable, never a generic app card.
    @Test func aStoredCardReadBackFromHistoryIsStillTheLocationCard() throws {
        let stored = #"[{"type":"pending_interaction","toolUseId":"t1","appId":"core","render":{"kind":"inline","componentId":"location-card","props":{"reason":"r","autoShareToken":"k"},"builtin":true,"ui":{"data":{"autoShare":true},"components":[{"id":"root","component":"Column","children":["title","reason","actions"]},{"id":"title","component":"Text","text":"Share your location?","variant":"h5"},{"id":"reason","component":"Text","text":"r"},{"id":"actions","component":"Row","children":["decline","share"],"justify":"end"},{"id":"decline","component":"Button","child":"decline-label","variant":"borderless","action":{"event":{"name":"decline"}}},{"id":"decline-label","component":"Text","text":"Not now"},{"id":"share","component":"Button","child":"share-label","variant":"primary","action":{"event":{"name":"share-location"}}},{"id":"share-label","component":"Text","text":"Share"}]}}}]"#
        guard case .widgetUI(let part) = MessagePart.parse(stored).first else {
            Issue.record("a stored location card should parse as a card described as data")
            return
        }
        #expect(LocationCard.isLocationCard(part) && part.isDrawable && part.waits)
        #expect(LocationCard.reason(part) == "r")
        let answered = #"[{"type":"interaction_result","toolUseId":"t1","messageId":"m1","output":{"status":"shared","accuracyMeters":37,"fixedAt":"2026-11-14T23:20:21.115Z","auto":true}}]"#
        guard case .interactionResult(_, let output, _) = MessagePart.parse(answered).first else {
            Issue.record("the answer should parse")
            return
        }
        #expect(output["auto"]?.bool == true)
        #expect(LocationCard.outcome(output) == "Location shared · ±37 m")
    }

    @Test func anAnsweredCardSaysHowItEnded() {
        let shared: JSONValue = .object(["status": .string("shared"), "accuracyMeters": .number(18)])
        #expect(LocationCard.outcome(shared) == String(localized: "Location shared · ±\("18 m")"))
        #expect(LocationCard.outcome(.object(["status": .string("declined"), "dismissed": .bool(true)])) == String(localized: "Not shared"))
        #expect(LocationCard.outcome(.object(["dismissed": .bool(true)])) == String(localized: "Not shared"))
        #expect(LocationCard.accuracyText(25_400) == "25 km")
    }
}
