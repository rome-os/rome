import Foundation

// A Rome instance origin named by a lease. Origins only add blocks, so a wrong one can hide a page but never expose one.
struct BlockedOrigin: Hashable, Sendable {
    let host: String
    let port: Int

    init?(_ text: String) {
        guard text.utf8.count <= 256, let components = URLComponents(string: text), components.scheme == "https",
              let host = components.host.flatMap(BlockedApps.normalizedHost), components.user == nil,
              components.password == nil, components.path.isEmpty || components.path == "/",
              components.query == nil, components.fragment == nil else { return nil }
        self.host = host
        port = components.port ?? 443
    }

    func matches(_ url: URL) -> Bool {
        guard let host = url.host.flatMap(BlockedApps.normalizedHost) else { return false }
        let port = url.port ?? (url.scheme?.lowercased() == "http" ? 80 : 443)
        return host == self.host && port == self.port
    }
}

enum BlockedApps {
    enum SettingsPane { case privacy, other, unknown }

    // The helper checks these before it reads a window or sends it input. Nothing on the Mac changes the list.
    static let bundles: Set<String> = [
        "com.rome.desktop", bundleIdentifier,
        "com.apple.ScreenContinuity",
        "com.apple.keychainaccess",
        "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
        "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.apple.Passwords",
        "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.coreservices.uiagent",
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "net.kovidgoyal.kitty",
        "io.alacritty", "org.alacritty", "com.mitchellh.ghostty", "co.zeit.hyper", "org.tabby", "com.github.wez.wezterm",
    ]

    static let systemSettings = "com.apple.systempreferences"

    static let browsers: Set<String> = [
        "com.apple.Safari", "com.apple.SafariTechnologyPreview",
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
        "org.chromium.Chromium", "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev",
        "com.brave.Browser", "company.thebrowser.Browser", "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition",
        "org.mozilla.nightly", "com.vivaldi.Vivaldi", "com.operasoftware.Opera",
    ]

    static let cloudDomain = "romeos.cc"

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

    static func normalizedHost(_ host: String) -> String? {
        var host = host.lowercased()
        while host.hasSuffix(".") { host.removeLast() }
        return host.isEmpty ? nil : host
    }

    static func blockedBundle(_ bundleID: String) -> Bool {
        bundles.contains(bundleID) || bundleID.hasPrefix("com.rome.desktop.")
    }

    static func blockedAddress(_ text: String, origins: Set<BlockedOrigin>) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 4096 else { return false }
        // Address fields can show a page without its scheme.
        let candidates = trimmed.contains("://") ? [trimmed] : ["https://" + trimmed]
        return candidates.contains { candidate in
            guard let url = URL(string: candidate), let host = url.host.flatMap(normalizedHost) else { return false }
            return host == cloudDomain || host.hasSuffix("." + cloudDomain) || origins.contains { $0.matches(url) }
        }
    }

    // The windows list hides only what it can tell without walking a window: a blocked app, and System Settings when its
    // title names Privacy & Security. Walking a browser's pages would spend the list's deadline and leave out other apps.
    // Every call that reaches a window runs the full check.
    static func hiddenFromList(bundleID: String?, title: () -> String?) -> Bool {
        guard let bundleID else { return false }
        if blockedBundle(bundleID) { return true }
        return bundleID == systemSettings && title().map(privacyPaneNames.contains) == true
    }

    // System Settings is blocked unless the helper can read that it shows another pane.
    static func blocked(bundleID: String?, settingsPane: () -> SettingsPane, addresses: () -> [String],
                        origins: Set<BlockedOrigin>) -> Bool {
        guard let bundleID else { return false }
        if blockedBundle(bundleID) { return true }
        if bundleID == systemSettings { return settingsPane() != .other }
        if browsers.contains(bundleID) { return addresses().contains { blockedAddress($0, origins: origins) } }
        return false
    }
}
