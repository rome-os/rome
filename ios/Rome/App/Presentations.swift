import UIKit

/// Whatever is presented over the app's window.
@MainActor
enum Presentations {
    /// Dismisses every sheet, cover and system sheet over the window, the
    /// screens' own included, and returns once they are gone.
    static func dismissAll() async {
        guard let root = rootController(), let top = root.presentedViewController else { return }
        // UIKit may skip a dismissal while another transition runs, and then
        // never calls back: wait for it, but never longer than a moment.
        if top.isBeingPresented || top.isBeingDismissed { try? await Task.sleep(for: .milliseconds(400)) }
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            let once = Once(done)
            root.dismiss(animated: true) { once.resume() }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(1))
                once.resume()
            }
        }
    }

    /// Resumes its continuation the first time only.
    @MainActor
    private final class Once {
        private var done: CheckedContinuation<Void, Never>?
        init(_ done: CheckedContinuation<Void, Never>) { self.done = done }
        func resume() {
            done?.resume()
            done = nil
        }
    }

    private static func rootController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap(\.windows)
        return (windows.first(where: \.isKeyWindow) ?? windows.first)?.rootViewController
    }
}
