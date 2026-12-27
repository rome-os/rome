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

    private final class Player: StreamPlayer.ClosingPlayer {
        var overlay: UIViewController?
        var dismissing = false
        override var presentedViewController: UIViewController? { overlay }
        override var isBeingDismissed: Bool { dismissing }
    }

    @Test func onlyFullScreenVideoCanRotateOnPhone() {
        let player = Player()
        let chat = Presenter()
        #expect(StreamPlayer.orientations(for: .phone, root: nil) == .portrait)
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
        let cover = Presenter()
        chat.presented = cover
        cover.presented = player
        player.kind = .audio
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
        player.kind = .video
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .allButUpsideDown)
        #expect(StreamPlayer.orientations(for: .pad, root: chat) == .all)
        player.overlay = UIViewController()
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .allButUpsideDown)
        player.dismissing = true
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
        #expect(StreamPlayer.orientations(for: .pad, root: chat) == .all)
        chat.presented = nil
        #expect(StreamPlayer.orientations(for: .phone, root: chat) == .portrait)
    }
}
