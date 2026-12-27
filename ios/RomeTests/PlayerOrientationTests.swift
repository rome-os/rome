import AVKit
import Testing
import UIKit
@testable import Rome

@MainActor
@Suite struct PlayerOrientationTests {
    private final class Presenter: UIViewController {
        var presented: UIViewController?
        override var presentedViewController: UIViewController? { presented }
    }

    @Test func onlyFullScreenVideoCanRotateOnPhone() {
        let player = StreamPlayer.ClosingPlayer()
        let chat = Presenter()
        #expect(StreamPlayer.orientations(for: .phone, root: nil) == .portrait)
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
        chat.presented = player
        player.kind = .audio
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
        player.kind = .video
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .allButUpsideDown)
        #expect(StreamPlayer.orientations(for: .pad, root: chat) == .all)
        chat.presented = nil
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
    }
}
