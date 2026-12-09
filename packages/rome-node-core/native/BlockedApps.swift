import Foundation

enum BlockedApps {
    // The helper checks these before it reads a window or sends it input. Nothing on the Mac changes the list.
    static let bundles: Set<String> = [
        "com.rome.desktop", bundleIdentifier,
        "com.apple.ScreenContinuity",
        "com.apple.systempreferences",
        "com.apple.keychainaccess",
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
        "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.apple.Passwords",
        "com.apple.accessibility.universalAccessAuthWarn", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.coreservices.uiagent",
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "net.kovidgoyal.kitty",
        "io.alacritty", "org.alacritty", "com.mitchellh.ghostty", "co.zeit.hyper", "org.tabby", "com.github.wez.wezterm",
    ]

    static func blockedBundle(_ bundleID: String) -> Bool {
        bundles.contains(bundleID) || bundleID.hasPrefix("com.rome.desktop.")
    }

    static func blocked(bundleID: String?) -> Bool {
        bundleID.map(blockedBundle) ?? false
    }
}
