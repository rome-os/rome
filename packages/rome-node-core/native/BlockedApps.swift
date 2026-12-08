import Foundation

// A configured Rome instance origin. Origins only add blocks, so a wrong one can hide a page but never expose one.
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
        "com.apple.accessibility.universalAccessAuthWarn", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.coreservices.uiagent",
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

    static func browser(bundleID: String?, appURL: URL?, schemes: [String], handlers: (URL) -> [URL]) -> Bool {
        if bundleID.map(browsers.contains) == true || schemes.contains(where: { ["http", "https"].contains($0.lowercased()) }) {
            return true
        }
        return ["http", "https"].contains { scheme in
            let probe = URL(string: "\(scheme)://example.invalid/")!
            return handlers(probe).contains { url in
                if appURL?.standardizedFileURL == url.standardizedFileURL { return true }
                if let bundleID { return Bundle(url: url)?.bundleIdentifier == bundleID }
                return false
            }
        }
    }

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

    private static func pageURL(_ text: String) -> URL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 4096 else { return nil }
        // Address fields can show a page without its scheme.
        let candidate = trimmed.contains("://") ? trimmed : "https://" + trimmed
        guard let url = URL(string: candidate), let host = url.host, !host.isEmpty else { return nil }
        return url
    }

    static func blockedAddress(_ url: URL, origins: Set<BlockedOrigin>) -> Bool {
        guard let host = url.host.flatMap(normalizedHost) else { return false }
        return host == cloudDomain || host.hasSuffix("." + cloudDomain) || origins.contains { $0.matches(url) }
    }

    // Drop known blocked rows before matching their accessibility windows.
    static func hiddenFromList(bundleID: String?, title: () -> String?) -> Bool {
        guard let bundleID else { return false }
        if blockedBundle(bundleID) { return true }
        return bundleID == systemSettings && title().map(privacyPaneNames.contains) == true
    }

    // System Settings is blocked unless the helper can read that it shows another pane.
    static func blocked(bundleID: String?, browser: Bool = false, blockAllBrowsers: Bool = false, settingsPane: () -> SettingsPane, addresses: () -> [String],
                        origins: Set<BlockedOrigin>) -> Bool {
        if let bundleID, blockedBundle(bundleID) { return true }
        if bundleID == systemSettings { return settingsPane() != .other }
        if browser || bundleID.map(browsers.contains) == true {
            if blockAllBrowsers { return true }
            let pages = addresses()
            return pages.isEmpty || pages.contains { address in
                guard let url = pageURL(address) else { return true }
                return blockedAddress(url, origins: origins)
            }
        }
        return false
    }
}

// A host that cannot list its instance origins can still work with native applications.
struct BlockedPages: Sendable {
    let arguments: [String]
    let origins: Set<BlockedOrigin>
    let allBrowsers: Bool

    init(_ arguments: [String] = []) {
        self.arguments = arguments
        origins = Set(arguments.compactMap(BlockedOrigin.init))
        allBrowsers = arguments.contains { BlockedOrigin($0) == nil }
    }
}
