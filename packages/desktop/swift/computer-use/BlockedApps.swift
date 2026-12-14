import Foundation

enum BlockedApps {
    // Computer Use checks these before it reads a window or sends it input, and Point and Chat
    // before it reads or pictures one. Nothing on the Mac changes the list.
    static let bundles: Set<String> = [
        "com.rome.desktop",
        "com.apple.ScreenContinuity",
        "com.apple.systempreferences",
        "com.apple.keychainaccess",
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
        "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.apple.Passwords",
        "com.lastpass.LastPass", "com.nordsecurity.nordpass", "me.proton.pass.electron", "me.proton.pass.catalyst",
        "ch.protonmail.pass", "com.dashlane.dashlane", "com.apple.passwords.menubarextra",
        "com.apple.netauthagent", "com.apple.security.keychain-circle-notification", "com.apple.escrowsecurityalert",
        "com.apple.coreauthentication.useragent",
        "in.sinew.Enpass-Desktop", "in.sinew.Enpass-Desktop.App", "com.hicknhacksoftware.MacPass",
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
