import SwiftUI
import Observation

/// One entry of an app's menu: the set the web's app menu offers
/// (`packages/web/src/components/app-action-menu.tsx`), in its order and
/// under its rules, minus what only a browser or the Mac app has. The
/// writes go to the instance from here; the entries whose web dialog is
/// not drawn natively open the app's details page on the dashboard, where
/// that dialog is.
enum AppAction: Hashable, Sendable {
    case remix
    case upgrade(version: String)
    case details
    case pin
    case unpin
    case access
    case publish
    case disable
    case enable
    case uninstall
    case uninstallAndErase

    /// The menu of `app`, in the web's groups: each group is a section, with
    /// a divider between. Details is always there, so the menu is never empty.
    static func menu(for app: InstalledApp, upgrade: AppUpgrade?, pinned: Bool) -> [[AppAction]] {
        var groups: [[AppAction]] = []
        if canRemix(app) { groups.append([.remix]) }
        if let upgrade = fresh(upgrade, for: app) { groups.append([.upgrade(version: upgrade.availableVersion)]) }
        var general: [AppAction] = [.details]
        if canPin(app) { general.append(pinned ? .unpin : .pin) }
        groups.append(general)
        var distribution: [AppAction] = []
        if app.canManagePublicAccess == true { distribution.append(.access) }
        if app.canPublish == true { distribution.append(.publish) }
        if !distribution.isEmpty { groups.append(distribution) }
        var danger: [AppAction] = []
        if app.canToggle == true { danger.append(app.isEnabled == true ? .disable : .enable) }
        if app.canUninstall == true { danger += [.uninstall, .uninstallAndErase] }
        if !danger.isEmpty { groups.append(danger) }
        return groups
    }

    /// The server's `canRemix`. An older server leaves it out, and the app
    /// keeps that server's rule: a Store app, installed, that ships its source.
    static func canRemix(_ app: InstalledApp) -> Bool {
        app.canRemix ?? (app.origin == "appstore" && app.phase == "installed" && app.includeSource == true)
    }

    /// The server's `canPin`. An older server leaves it out, and the app
    /// keeps that server's rule: a running app with a page.
    static func canPin(_ app: InstalledApp) -> Bool {
        app.canPin ?? (app.hasFrontend == true && app.href != nil)
    }

    /// The upgrade, only while it was worked out against the installed
    /// version: a stale one could install an older release.
    static func fresh(_ upgrade: AppUpgrade?, for app: InstalledApp) -> AppUpgrade? {
        guard let upgrade, upgrade.currentVersion == app.version else { return nil }
        return upgrade
    }

    /// Opens the app's details page on the dashboard instead of acting here.
    var opensDetails: Bool {
        switch self {
        case .remix, .details, .access, .publish: return true
        default: return false
        }
    }

    /// Asks first: it cannot be undone from the menu.
    var confirms: Bool { self == .uninstall || self == .uninstallAndErase }

    /// A write to the app itself; one runs at a time, as on the web.
    var changesApp: Bool {
        switch self {
        case .upgrade, .disable, .enable, .uninstall, .uninstallAndErase: return true
        default: return false
        }
    }

    /// Red in the menu, as the web draws it.
    var destructive: Bool { self == .disable || self == .uninstall || self == .uninstallAndErase }

    /// The entry's words, as the web's menu says them; `acting` while its
    /// write is under way.
    func title(acting: Bool) -> LocalizedStringKey {
        switch self {
        case .remix: return "Remix…"
        case .upgrade(let version):
            if acting { return "Upgrading…" }
            return "Upgrade to v\(version)"
        case .details: return "View details"
        case .pin: return "Pin to sidebar"
        case .unpin: return "Unpin from sidebar"
        case .access: return "Access"
        case .publish: return "Publish"
        case .disable: return acting ? LocalizedStringKey("Disabling…") : LocalizedStringKey("Disable")
        case .enable: return acting ? LocalizedStringKey("Enabling…") : LocalizedStringKey("Enable")
        case .uninstall: return "Uninstall"
        case .uninstallAndErase: return "Uninstall and erase data"
        }
    }

    var symbol: String {
        switch self {
        case .remix: return "arrow.triangle.branch"
        case .upgrade: return "arrow.up.circle"
        case .details: return "info.circle"
        case .pin: return "pin"
        case .unpin: return "pin.slash"
        case .access: return "globe"
        case .publish: return "square.and.arrow.up"
        case .disable, .enable: return "power"
        case .uninstall, .uninstallAndErase: return "trash"
        }
    }
}

/// The app menu's state on one instance: the upgrades on offer, the apps
/// pinned to the dashboard sidebar, and the write under way. Writes go to the same routes
/// the web's app menu uses, and the apps list is read again after each, so
/// every screen shows what the server now says.
@MainActor
@Observable
final class AppActionsStore {
    struct Acting: Equatable {
        let appId: String
        let action: AppAction
    }

    /// The upgrade of each app that has one, by app id.
    private(set) var upgrades: [String: AppUpgrade] = [:]
    /// The ids of the apps pinned to the dashboard sidebar, as last read or written.
    private(set) var pinned: Set<String> = []
    /// Whether the server lists and writes pins one app at a time; nil
    /// until the pins are read.
    @ObservationIgnored private var pinsOneApp: Bool?
    /// The write under way; one at a time.
    private(set) var acting: Acting?
    /// A brief notice after a write failed; cleared after a few seconds.
    private(set) var failure: String?

    /// Reads the apps list again and keeps it where the screens read it;
    /// answers the whole list, or nil when the read failed. The workspace sets it.
    @ObservationIgnored var reloadApps: @MainActor () async -> [InstalledApp]? = { nil }
    /// How long a read of the upgrades holds: each read asks Rome Cloud
    /// once per app, so it is the web's five minutes.
    @ObservationIgnored var upgradesSpan: TimeInterval = 300
    @ObservationIgnored var noticeSpan: Duration = .seconds(3)
    @ObservationIgnored private var upgradesRead: Date?
    @ObservationIgnored private var readingUpgrades = false
    @ObservationIgnored private var failureClear: Task<Void, Never>?
    @ObservationIgnored private let backend: RomeBackend

    init(backend: RomeBackend) {
        self.backend = backend
    }

    func menu(for app: InstalledApp) -> [[AppAction]] {
        AppAction.menu(for: app, upgrade: upgrades[app.id], pinned: isPinned(app))
    }

    func isPinned(_ app: InstalledApp) -> Bool {
        pinned.contains(app.id)
    }

    /// Whether the entry's write runs now, for its words.
    func isActing(_ action: AppAction, on app: InstalledApp) -> Bool {
        acting == Acting(appId: app.id, action: action)
    }

    /// Reads the pins, and the upgrades once they are older than
    /// `upgradesSpan`; with `apps`, the apps list too.
    func refresh(apps: Bool = false) async {
        if apps { _ = await reloadApps() }
        await readPins()
        await readUpgrades()
    }

    /// The server's list of pinned apps. An older server has none: it answers
    /// the dashboard's page in place of JSON, or a 404. The app reads the
    /// dashboard's stored pins there.
    private func readPins() async {
        do {
            pinned = Set(try await backend.appPins())
            pinsOneApp = true
        } catch APIError.decoding, APIError.notFound {
            pinsOneApp = false
            guard let stored = try? await backend.sidebarPins() else { return }
            pinned = Self.pinnedIds(stored)
        } catch {
            // A failed read says nothing about the server: the next one decides.
        }
    }

    private func readUpgrades() async {
        guard !readingUpgrades else { return }
        if let upgradesRead, Date().timeIntervalSince(upgradesRead) < upgradesSpan { return }
        readingUpgrades = true
        defer { readingUpgrades = false }
        do {
            let list = try await backend.appUpgrades()
            upgrades = Dictionary(list.map { ($0.appId, $0) }, uniquingKeysWith: { first, _ in first })
            upgradesRead = Date()
        } catch {
            // As on the web, a failed read offers no upgrade rather than an old one.
            upgrades = [:]
            upgradesRead = nil
        }
    }

    /// Runs a write of the menu on `app`. Answers whether it went through.
    /// The entries that open the details page are the screen's to handle.
    @discardableResult
    func perform(_ action: AppAction, on app: InstalledApp) async -> Bool {
        switch action {
        case .pin, .unpin:
            return await setPinned(action == .pin, app: app)
        case .upgrade, .disable, .enable, .uninstall, .uninstallAndErase:
            guard acting == nil else { return false }
            acting = Acting(appId: app.id, action: action)
            defer { acting = nil }
            return await write(action, on: app)
        case .remix, .details, .access, .publish:
            return false
        }
    }

    private func write(_ action: AppAction, on app: InstalledApp) async -> Bool {
        var wrote = true
        switch action {
        case .upgrade:
            guard let upgrade = AppAction.fresh(upgrades[app.id], for: app) else { return false }
            do {
                try await backend.upgradeApp(id: app.id, source: upgrade.targetSource)
            } catch {
                wrote = false
            }
            let apps = await reloadApps()
            // An upgrade can outlast the request: when the list shows the
            // new release, it went through.
            if !wrote, apps?.first(where: { $0.id == app.id })?.version == upgrade.availableVersion { wrote = true }
            if wrote {
                upgrades[app.id] = nil
                upgradesRead = nil
            }
        case .disable, .enable:
            let enabled = action == .enable
            do { try await backend.setAppEnabled(id: app.id, enabled: enabled) } catch { wrote = false }
            let apps = await reloadApps()
            // As for an upgrade: the list says whether it went through.
            if !wrote, let apps, apps.first(where: { $0.id == app.id })?.isEnabled == enabled { wrote = true }
        case .uninstall, .uninstallAndErase:
            do { try await backend.uninstallApp(id: app.id, purge: action == .uninstallAndErase) } catch { wrote = false }
            let apps = await reloadApps()
            // A plain uninstall is done once the list no longer has the app.
            // An erase is not: the server removes the app before its data,
            // so only its own answer says the data is gone.
            if !wrote, action == .uninstall, let apps, !apps.contains(where: { $0.id == app.id }) { wrote = true }
            if wrote { upgrades[app.id] = nil }
        default:
            return false
        }
        if !wrote { fail(Self.failure(action, name: app.name)) }
        return wrote
    }

    /// Pins or unpins the app on the dashboard's sidebar. The server keeps
    /// every other pin and answers the new list. An older server has no such
    /// write, so the app writes the whole list there, read again first so a
    /// pin made elsewhere since is kept.
    private func setPinned(_ pin: Bool, app: InstalledApp) async -> Bool {
        if pinsOneApp == nil { await readPins() }
        do {
            switch pinsOneApp {
            case true?:
                pinned = Set(try await backend.setAppPinned(id: app.id, pinned: pin))
            case nil:
                // The pins could not be read, so which write the server takes is unknown.
                throw APIError.network
            case false?:
                let next = Self.pins(try await backend.sidebarPins() ?? [], setting: app.id, pinned: pin)
                try await backend.saveSidebarPins(next)
                pinned = Self.pinnedIds(next)
            }
            return true
        } catch {
            fail(pin ? String(localized: "Failed to pin \(app.name)") : String(localized: "Failed to unpin \(app.name)"))
            return false
        }
    }

    /// The ids of the apps in the dashboard's stored pins.
    nonisolated static func pinnedIds(_ pins: [JSONValue]) -> Set<String> {
        Set(pins.compactMap { $0["type"]?.string == "app" ? $0["id"]?.string : nil })
    }

    /// `pins` with the app's pin added at the end or removed; the rest stays as it is.
    nonisolated static func pins(_ pins: [JSONValue], setting appId: String, pinned: Bool) -> [JSONValue] {
        let others = pins.filter { !isAppPin($0, appId) }
        return pinned ? others + [.object(["type": .string("app"), "id": .string(appId)])] : others
    }

    nonisolated static func isAppPin(_ pin: JSONValue, _ appId: String) -> Bool {
        pin["type"]?.string == "app" && pin["id"]?.string == appId
    }

    nonisolated static func failure(_ action: AppAction, name: String) -> String {
        switch action {
        case .upgrade: return String(localized: "Failed to upgrade \(name)")
        case .enable: return String(localized: "Failed to enable \(name)")
        case .disable: return String(localized: "Failed to disable \(name)")
        default: return String(localized: "Failed to uninstall \(name)")
        }
    }

    func fail(_ text: String) {
        failure = text
        failureClear?.cancel()
        failureClear = Task { [weak self, span = noticeSpan] in
            try? await Task.sleep(for: span)
            guard !Task.isCancelled else { return }
            self?.failure = nil
        }
    }
}

/// An app's entries in a menu, a section per group, so the menu draws a
/// divider between groups as the web's does. A write is grayed while one runs.
struct AppActionsMenu: View {
    let app: InstalledApp
    let store: AppActionsStore
    let onAction: (AppAction) -> Void

    var body: some View {
        ForEach(Array(store.menu(for: app).enumerated()), id: \.offset) { _, group in
            Section {
                ForEach(group, id: \.self) { action in
                    Button(role: action.destructive ? .destructive : nil) { onAction(action) } label: {
                        Label(action.title(acting: store.isActing(action, on: app)), systemImage: action.symbol)
                    }
                    .disabled(action.changesApp && store.acting != nil)
                }
            }
        }
    }
}

/// A page of the instance a menu opens in a sheet: the app's details page.
struct InstancePageLink: Identifiable, Sendable {
    let url: URL
    var id: URL { url }
}

/// The uninstall the alert asks about.
struct AppUninstallConfirm: Identifiable, Sendable {
    let app: InstalledApp
    let erase: Bool
    var id: String { app.id }
    var action: AppAction { erase ? .uninstallAndErase : .uninstall }
}

extension View {
    /// What every screen with an app's menu shows around it: the alert an
    /// uninstall asks first with, as the web's dialog words it, and, unless
    /// the screen places it itself, the notice at its top when a write
    /// failed. `onDone` runs after the uninstall went through.
    func appActionsHost(store: AppActionsStore, confirming: Binding<AppUninstallConfirm?>, showsNotice: Bool = true, onDone: @escaping @MainActor (AppAction) -> Void = { _ in }) -> some View {
        self
            .overlay(alignment: .top) {
                if showsNotice, let notice = store.failure {
                    TopBanner(kind: .error, text: notice)
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.spring(response: 0.35, dampingFraction: 0.85), value: store.failure)
            // An alert, not an action sheet: on current iOS an action sheet
            // opens as a popover at the button and drops Cancel.
            .alert(
                confirming.wrappedValue.map { Text("Uninstall \($0.app.name)?") } ?? Text(verbatim: ""),
                isPresented: Binding(get: { confirming.wrappedValue != nil }, set: { if !$0 { confirming.wrappedValue = nil } }),
                presenting: confirming.wrappedValue
            ) { asked in
                Button(role: .destructive) {
                    Task { if await store.perform(asked.action, on: asked.app) { onDone(asked.action) } }
                } label: {
                    asked.erase ? Text("Uninstall and erase data") : Text("Uninstall")
                }
                Button("Cancel", role: .cancel) {}
            } message: { asked in
                asked.erase
                    ? Text("Its data is deleted permanently and cannot be recovered.")
                    : Text("Its data is kept for a later reinstall. The routines it manages are deleted.")
            }
    }
}
