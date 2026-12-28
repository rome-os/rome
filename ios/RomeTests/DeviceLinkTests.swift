import Foundation
import Testing
@testable import Rome

/// Naming a device in a message: the link, the field's `@name`, and the menu.
@MainActor
@Suite struct DeviceLinkTests {
    private struct Case: Decodable {
        struct Picked: Decodable { let id: String; let label: String }
        let `case`: String
        let text: String
        let picked: [Picked]
        let sent: String
    }

    /// The cases the dashboard reads too: what the field shows, and what it sends.
    @Test func sharedCases() throws {
        let source = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tests/fixtures/device-mentions.json")
        let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: source))
        #expect(!cases.isEmpty)
        for example in cases {
            let picked = example.picked.map { PickedDevice(id: $0.id, label: $0.label) }
            #expect(DeviceMentions.linked(example.text, picked: picked) == example.sent, "\(example.case)")
            // The field shows the draft as it was typed.
            #expect(DeviceMentions.shown(example.sent).text == example.text, "\(example.case)")
            #expect(DeviceLink.plain(example.sent) == example.text, "\(example.case)")
        }
    }

    @Test func readsADeviceLinkAndNoOther() {
        #expect(DeviceLink.deviceId(ofHref: "#rome-device=24674d86") == "24674d86")
        #expect(DeviceLink.deviceId(ofHref: "#rome-device=a%20b") == "a b")
        #expect(DeviceLink.deviceId(ofHref: "#rome-device=") == nil)
        #expect(DeviceLink.deviceId(ofHref: "#rome-task=c1") == nil)
        #expect(DeviceLink.deviceId(ofHref: nil) == nil)
    }

    @Test func twoDraftsWithOneNameKeepBothDevices() {
        let shown = DeviceMentions.shown("[@Pixel](#rome-device=a)\n\n[@Pixel](#rome-device=b)")
        #expect(shown.text == "@Pixel\n\n@Pixel (2)")
        #expect(DeviceMentions.linked(shown.text, picked: shown.picked) == "[@Pixel](#rome-device=a)\n\n[@Pixel (2)](#rome-device=b)")
    }

    @Test func findsTheNameBeingTyped() {
        func token(_ text: String, _ picked: [PickedDevice] = []) -> DeviceMentions.Token? {
            DeviceMentions.token(in: text, cursor: (text as NSString).length, picked: picked)
        }
        let mac = [PickedDevice(id: "a", label: "Mac")]
        #expect(token("@") == .init(start: 0, query: ""))
        #expect(token("放到@mac") == .init(start: 2, query: "mac"))
        #expect(token("😀 @Mac mi") == .init(start: 3, query: "Mac mi"))
        #expect(token("@Macb", mac) == .init(start: 0, query: "Macb"))
        #expect(token("@Mac", mac) == nil)
        #expect(token("@Mac ", mac) == nil)
        #expect(token("ray@mac") == nil)
        #expect(token("@ mac") == nil)
        #expect(token("@mac\nmini") == nil)
        #expect(token("") == nil)
    }

    /// A name broken by an edit is text, and its device again once it is whole.
    @Test func anEditedNameIsItsDeviceAgainOnceWhole() {
        let mention = DeviceMention()
        let draft = "[@Mac](#rome-device=a)"
        let broken = mention.draft(for: "@Ma", replacing: draft)
        #expect(broken == "@Ma")
        #expect(mention.draft(for: "@Mac", replacing: broken) == draft)
    }

    @Test func listsThisPhoneThenTheConnectedOnes() {
        let device = { (id: String, name: String, status: String) in ChatDevice(id: id, name: name, platform: nil, status: status) }
        let devices = [device("t", "Tower", "not_connected"), device("p", "Phone", "not_connected"), device("m", "Mac", "connected"), device("a", "Air", "unknown")]
        #expect(ChatDevice.ordered(devices, thisDevice: "P").map(\.id) == ["p", "m", "a", "t"])
        #expect(ChatDevice.ordered(devices, thisDevice: nil).map(\.id) == ["m", "a", "p", "t"])
    }

    @Test func aChipSelectsAsItsName() {
        let style = SelectableTextStyle(color: .white)
        let text = SelectableText.sent("On [@Mac](#rome-device=a)", style: style).string
        #expect(SelectableText.copied(text).replacingOccurrences(of: "\u{00A0}", with: "") == "On @Mac")
        #expect(SelectableText.sent("**plain**", style: style).string == "**plain**")
    }
}
