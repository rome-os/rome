import Foundation

enum BlockedApps {
    // Neither Computer Use nor Point and Chat reads these: secrets, iPhone
    // Mirroring and macOS security prompts. Computer Use checks
    // them before it reads a window or sends it input, and Point and Chat before
    // it reads or pictures one. Nothing on the Mac changes the lists.
    static let secrets: Set<String> = [
        "com.apple.ScreenContinuity",
        "com.apple.keychainaccess",
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
        "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.apple.Passwords",
        "com.lastpass.LastPass", "com.nordsecurity.nordpass", "me.proton.pass.electron", "me.proton.pass.catalyst",
        "ch.protonmail.pass", "com.dashlane.dashlane", "com.apple.passwords.menubarextra",
        "com.apple.netauthagent", "com.apple.security.keychain-circle-notification", "com.apple.escrowsecurityalert",
        "com.apple.coreauthentication.useragent",
        "in.sinew.Enpass-Desktop", "in.sinew.Enpass-Desktop.App", "com.hicknhacksoftware.MacPass",
        "com.apple.accessibility.universalAccessAuthWarn", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.coreservices.uiagent",
    ]

    // Only Computer Use stays out of these: Rome itself and System Settings,
    // where an agent could change what it may do, and terminals, where it could
    // run commands. Point and Chat, which only the person at the Mac starts and
    // which only reads, picks from them.
    static let agentOnly: Set<String> = [
        "com.rome.desktop", "com.apple.systempreferences",
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "net.kovidgoyal.kitty",
        "io.alacritty", "org.alacritty", "com.mitchellh.ghostty", "co.zeit.hyper", "org.tabby", "com.github.wez.wezterm",
    ]

    /// Every app Computer Use stays out of.
    static let bundles = secrets.union(agentOnly)

    static func blockedBundle(_ bundleID: String) -> Bool {
        bundles.contains(bundleID) || bundleID.hasPrefix("com.rome.desktop.")
    }

    /// Whether Computer Use stays out of the app.
    static func blocked(bundleID: String?) -> Bool {
        bundleID.map(blockedBundle) ?? false
    }

    /// Whether Point and Chat stays out of the app.
    static func pickBlocked(bundleID: String?) -> Bool {
        bundleID.map(secrets.contains) ?? false
    }
}
