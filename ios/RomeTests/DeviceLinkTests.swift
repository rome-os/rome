import SwiftUI
import Testing
import UIKit
@testable import Rome

/// Naming a device in a message: the link, its block in the field, and the page.
@MainActor
@Suite struct DeviceLinkTests {
    private struct Case: Decodable {
        enum Part: Decodable, Equatable {
            case text(String)
            case device(id: String, name: String)

            init(from decoder: Decoder) throws {
                struct Device: Decodable { let id: String; let name: String }
                if let text = try? decoder.singleValueContainer().decode(String.self) { self = .text(text); return }
                let device = try Device(from: decoder)
                self = .device(id: device.id, name: device.name)
            }
        }
        let `case`: String
        let text: String
        let parts: [Part]
        let plain: String
    }

    /// The cases the dashboard and Android read too.
    @Test func sharedCases() throws {
        let source = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tests/fixtures/device-mentions.json")
        let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: source))
        #expect(!cases.isEmpty)
        for example in cases {
            let parts = DeviceLink.pieces(of: example.text).map { piece -> Case.Part in
                switch piece {
                case .text(let words): .text(words)
                case .device(let id, let name, _): .device(id: id, name: name)
                }
            }
            #expect(parts == example.parts, "\(example.case)")
            #expect(DeviceLink.plain(example.text) == example.plain, "\(example.case)")
            // The field gives back the draft it shows.
            let view = PastingTextView()
            view.draft = example.text
            #expect(view.draft == example.text, "\(example.case)")
        }
    }

    @Test func readsADeviceLinkAndNoOther() {
        #expect(DeviceLink.deviceId(ofHref: "#rome-device=24674d86") == "24674d86")
        #expect(DeviceLink.deviceId(ofHref: "#rome-device=a%20b") == "a b")
        #expect(DeviceLink.deviceId(ofHref: "#rome-device=") == nil)
        #expect(DeviceLink.deviceId(ofHref: "#rome-task=c1") == nil)
        #expect(DeviceLink.deviceId(ofHref: nil) == nil)
    }

    @Test func writesALinkItCanRead() {
        #expect(DeviceLink.markdown(name: "Ray's [old]\n Mac", id: "a b") == "[@Ray's old Mac](#rome-device=a%20b)")
        #expect(DeviceLink.markdown(name: "[]", id: "a") == "[@Device](#rome-device=a)")
    }

    @Test func anAtInsideAWordNamesNoDevice() {
        #expect(DeviceLink.starts(in: "@", at: 0))
        #expect(DeviceLink.starts(in: "放到@", at: 2))
        #expect(DeviceLink.starts(in: "😀@", at: 2))
        #expect(!DeviceLink.starts(in: "ray@", at: 3))
        #expect(!DeviceLink.starts(in: "a_@", at: 2))
        #expect(!DeviceLink.starts(in: "/@", at: 1))
        #expect(!DeviceLink.starts(in: "https://example.com/@", at: 20))
        #expect(!DeviceLink.starts(in: "a", at: 0))
        #expect(!DeviceLink.starts(in: "", at: 0))
    }

    @Test func aDeviceRightAfterAnExclamationMarkIsNotSentAsAnImage() {
        let mac = "[@Mac](#rome-device=a)"
        #expect(DeviceLink.sent("Use this!\(mac) and that!!\(mac)") == "Use this! \(mac) and that!! \(mac)")
        for text in ["Use \(mac)!", "Hi! \(mac)\(mac)", "![cat](cat.png)", "Hi!@Mac"] { #expect(DeviceLink.sent(text) == text) }
    }

    @Test func listsThisPhoneThenTheConnectedOnes() {
        let device = { (id: String, name: String, status: String) in ChatDevice(id: id, name: name, platform: nil, status: status) }
        let devices = [device("t", "Tower", "not_connected"), device("p", "Phone", "not_connected"), device("m", "Mac", "connected"), device("a", "Air", "unknown")]
        #expect(ChatDevice.ordered(devices, thisDevice: "P").map(\.id) == ["p", "m", "a", "t"])
        #expect(ChatDevice.ordered(devices, thisDevice: nil).map(\.id) == ["m", "a", "p", "t"])
    }

    @Test func aChipShowsTheNameAndCopiesWithItsAt() {
        let style = SelectableTextStyle(color: .white)
        let text = SelectableText.sent("On [@Mac mini](#rome-device=a), now", style: style)
        #expect(!text.string.contains("@"))
        #expect(SelectableText.copied(text) == "On @Mac mini, now")
        #expect(SelectableText.sent("**plain**", style: style).string == "**plain**")
    }

    /// Headings and quotes draw a device link as a link, so select mode does too.
    @Test func aHeadingsDeviceIsNoChip() {
        let link = "[@Mac](#rome-device=a)"
        for block in [MarkdownBlock.heading(level: 2, text: link), .quote(link)] {
            let text = SelectableText.attributed([block], style: SelectableTextStyle(color: .black)).text
            #expect(text.string == "@Mac")
        }
        #expect(SelectableText.attributed([.paragraph(link)], style: SelectableTextStyle(color: .black)).text.string.contains("\u{FFFC}"))
    }
}

/// A device in the message field, as one block.
@MainActor
@Suite struct DeviceBlockTests {
    private let mac = "[@Mac mini](#rome-device=m)"

    /// The field in a window, as the composer holds it, with its draft and the `@` it offers.
    @MainActor
    private final class Field {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 800))
        let view = PastingTextView(frame: CGRect(x: 0, y: 100, width: 390, height: 60))
        let handle = ComposerTextHandle()
        let coordinator: ComposerTextView.Coordinator
        var text = ""
        var at: Int?
        let board = UIPasteboard.withUniqueName()

        init(_ draft: String = "") {
            coordinator = ComposerTextView.Coordinator(parent: ComposerTextView(text: .constant(""), focused: .constant(true), placeholder: ""))
            coordinator.parent = ComposerTextView(text: Binding { [unowned self] in text } set: { [unowned self] in text = $0 },
                                                  focused: .constant(true), placeholder: "", handle: handle, onAt: { [unowned self] in at = $0 })
            handle.view = view
            view.font = .systemFont(ofSize: 16)
            view.textColor = .black
            view.pasteboard = board
            window.rootViewController = UIViewController()
            window.rootViewController?.view.addSubview(view)
            window.makeKeyAndVisible()
            view.draft = draft
            text = draft
            view.delegate = coordinator
            view.becomeFirstResponder()
            view.selectedRange = NSRange(location: view.textStorage.length, length: 0)
        }

        func type(_ words: String) {
            // As a key does: the delegate is asked first.
            if coordinator.textView(view, shouldChangeTextIn: view.selectedRange, replacementText: words) { view.insertText(words) }
        }
    }

    private let device = ChatDevice(id: "m", name: "Mac mini", platform: "macos", status: "connected")

    @Test func aPickedDeviceIsOneCharacterThatGoesWhole() {
        let field = Field()
        field.type("on ")
        field.type("@")
        #expect(field.at == 3)
        field.handle.pick(device, at: 3)
        #expect(field.text == "on \(mac) ")
        #expect(field.view.textStorage.length == 5)
        #expect(field.view.accessibilityValue == "on @Mac mini ")
        #expect(field.view.selectedRange == NSRange(location: 5, length: 0))
        field.type("now")
        #expect(field.text == "on \(mac) now")
        #expect(field.view.font?.pointSize == 16)
        for _ in 0..<4 { field.view.deleteBackward() }
        #expect(field.text == "on \(mac)")
        field.view.deleteBackward()
        #expect(field.text == "on ")
    }

    @Test func anAtGoesOnceTheFieldIsEditedOn() {
        let field = Field()
        field.type("@")
        #expect(field.at == 0)
        field.type("m")
        #expect(field.at == nil)
        field.type("@")
        #expect(field.at == nil, "inside a word")
        field.type(" ")
        field.type("@")
        #expect(field.at == 4)
        field.view.selectedRange = NSRange(location: 0, length: 0)
        #expect(field.at == nil)
    }

    /// What comes from outside the field is text; a copy out of it too.
    @Test func onlyAPickMakesABlock() {
        let field = Field()
        field.type("see \(mac)")
        #expect(field.text == "see @Mac mini")
        field.view.draft = "on \(mac)"
        field.view.selectAll(nil)
        field.view.copy(nil)
        #expect(field.board.string == "on @Mac mini")
        field.view.cut(nil)
        #expect(field.text == "")
        #expect(field.view.text.isEmpty)
    }

    @Test func undoTakesAPickBack() {
        let field = Field()
        field.type("@")
        field.handle.pick(device, at: 0)
        field.view.undoManager?.undo()
        #expect(!field.view.draft.contains("rome-device"))
        #expect(!field.view.draft.contains("\u{FFFC}"))
    }

    @Test func pinyinBesideABlockIsNotCommitted() {
        let field = Field("\(mac)")
        field.view.setMarkedText("hao", selectedRange: NSRange(location: 3, length: 0))
        #expect(field.view.draft == "\(mac)hao")
        #expect(ComposerTextView.Coordinator.committed(in: field.view) == mac)
        field.view.setMarkedText("好", selectedRange: NSRange(location: 1, length: 0))
        field.view.unmarkText()
        #expect(field.view.draft == "\(mac)好")
    }

    @Test func spokenWordsGoBesideABlock() {
        let draft = "on \(mac) now"
        let field = Field(draft)
        // After the block, before " now".
        field.view.selectedRange = NSRange(location: 4, length: 0)
        let range = field.handle.cursor(in: draft)
        #expect((draft as NSString).substring(to: range.location) == "on \(mac)")
        #expect(field.handle.type(" today", replacing: range, in: draft))
        #expect(field.text == "on \(mac) today now")
        #expect(field.view.selectedRange == NSRange(location: 10, length: 0))

        var drawn = ""
        let revealer = SpokenTextRevealer(view: field.view, before: "on \(mac)", after: " now", onDraw: { drawn = $0 })
        revealer.show(" check")
        revealer.stop()
        #expect(drawn == "on \(mac) check now")
        #expect(field.view.draft == drawn)
    }

    /// A block is a picture of its name, so another appearance or text size draws it anew.
    @Test func aBlockFollowsTheAppearanceAndTheTextSize() async {
        let field = Field("on \(mac)")
        let block = { field.view.textStorage.attribute(.attachment, at: 3, effectiveRange: nil) as? DeviceBlock }
        field.window.overrideUserInterfaceStyle = .light
        field.window.layoutIfNeeded()
        let light = block()?.image?.pngData()
        field.window.overrideUserInterfaceStyle = .dark
        field.window.layoutIfNeeded()
        #expect(light != nil)
        #expect(block()?.image?.pngData() != light)
        field.view.font = .systemFont(ofSize: 24)
        field.view.redrawBlocks()
        #expect(block()?.bounds.height == UIFont.systemFont(ofSize: 24).lineHeight)
        #expect(field.view.draft == "on \(mac)")
    }

    @Test func aLongNameFitsALine() {
        let font = UIFont.systemFont(ofSize: 16)
        let block = DeviceBlock(link: mac, name: String(repeating: "Mac mini ", count: 20), font: font, traits: .current)
        #expect(block.bounds.width <= 200)
        #expect(block.bounds.height == font.lineHeight)
    }
}
