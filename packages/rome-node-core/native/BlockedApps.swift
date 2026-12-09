import Foundation

enum BlockedApps {
    enum SettingsPane { case privacy, other, unknown }

    // The helper checks these before it reads a window or sends it input. Nothing on the Mac changes the list.
    static let bundles: Set<String> = [
        "com.rome.desktop", bundleIdentifier,
        "com.apple.ScreenContinuity",
        "com.apple.keychainaccess",
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
        "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.apple.Passwords",
        "com.apple.accessibility.universalAccessAuthWarn", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.coreservices.uiagent",
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "net.kovidgoyal.kitty",
        "io.alacritty", "org.alacritty", "com.mitchellh.ghostty", "co.zeit.hyper", "org.tabby", "com.github.wez.wezterm",
    ]

    static let systemSettings = "com.apple.systempreferences"

    // System Settings names the pane in the person's language. These cover the helper's locales
    // when the extension bundle cannot be read.
    static let privacyPaneNames: Set<String> = {
        var names: Set<String> = ["Privacy & Security", "隐私与安全性", "隱私權與安全性", "プライバシーとセキュリティ"]
        let path = "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex"
        if let bundle = Bundle(path: path) {
            for key in ["CFBundleDisplayName", "CFBundleName"] {
                if let name = bundle.localizedInfoDictionary?[key] as? String, !name.isEmpty { names.insert(name) }
            }
        }
        return names
    }()

    static func blockedBundle(_ bundleID: String) -> Bool {
        bundles.contains(bundleID) || bundleID.hasPrefix("com.rome.desktop.")
    }

    // Drop known blocked rows before matching their accessibility windows.
    static func hiddenFromList(bundleID: String?, title: () -> String?) -> Bool {
        guard let bundleID else { return false }
        if blockedBundle(bundleID) { return true }
        return bundleID == systemSettings && title().map(privacyPaneNames.contains) == true
    }

    // System Settings is blocked unless the helper can read that it shows another pane.
    static func blocked(bundleID: String?, settingsPane: () -> SettingsPane) -> Bool {
        if let bundleID, blockedBundle(bundleID) { return true }
        if bundleID == systemSettings { return settingsPane() != .other }
        return false
    }
}
