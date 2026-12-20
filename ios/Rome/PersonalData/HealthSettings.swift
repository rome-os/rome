import Foundation
import Observation
import os
import UIKit
import UserNotifications

/// What the Health page's status line says.
enum HealthSyncStatus: Equatable, Sendable {
    case off
    /// On, with nothing sent yet.
    case waiting
    case syncing
    /// The backfill is reading this month.
    case syncingHistory(Date)
    case synced(Date)
    case locked
    case needsSignIn
    case failed

    /// From the switches, what the engine is doing, and the newest sync in the log.
    static func make(enabled: Bool, activity: SyncActivity, newest: SyncLogEntry?, lastGood: SyncLogEntry?) -> HealthSyncStatus {
        guard enabled else { return .off }
        if activity.running { return activity.historyMonth.map(HealthSyncStatus.syncingHistory) ?? .syncing }
        switch (newest?.outcome, newest?.errorCode) {
        case (.error?, "signed_out"?): return .needsSignIn
        case (.skipped?, "locked"?): return .locked
        case (.error?, _): return .failed
        default: break
        }
        return lastGood.map { .synced($0.time) } ?? .waiting
    }
}

/// How new the open Rome's Health data is. iOS hides a revoked Health
/// permission, so data that stopped coming is the only sign of one.
struct HealthFreshness: Equatable {
    /// The end of the newest data sent, by the sync history.
    let newest: Date?
    /// Syncs keep running, but nothing new for three days.
    let stale: Bool

    static let staleAfter: TimeInterval = 3 * 86_400

    init(history: [SyncLogEntry], enabled: Bool, now: Date) {
        let sent = history.filter { [.ok, .partial, .interrupted].contains($0.outcome) }
        newest = sent.flatMap { $0.types.values.filter { $0.items > 0 }.compactMap(\.end) }.max()
        // A sync must have run lately: an old date alone says only that none did.
        guard enabled, let lastSync = sent.first?.time, now.timeIntervalSince(lastSync) < 86_400 else {
            stale = false
            return
        }
        if let newest {
            stale = now.timeIntervalSince(newest) > Self.staleAfter
        } else {
            // Nothing ever came, over syncs that began three days ago.
            stale = sent.last.map { now.timeIntervalSince($0.time) > Self.staleAfter } ?? false
        }
    }
}

/// The Rome Health would sync to: the one open now.
struct HealthInstance: Equatable, Sendable {
    let id: String
    let name: String
    /// A visitor has no personal data to send to someone else's Rome.
    let isVisitor: Bool
}

/// Where one Rome's sync keeps its anchors and its history.
struct HealthStores: Sendable {
    let log: SyncLogging
    let progress: ProgressStoring

    /// Application Support/personal-data/<instance>/, one folder per Rome.
    static var root: URL { URL.applicationSupportDirectory.appending(path: "personal-data") }

    static func files(for instanceId: String) -> HealthStores {
        let safe = instanceId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? instanceId
        let folder = root.appending(path: safe)
        return HealthStores(
            log: SyncLog(url: folder.appending(path: "sync-history.jsonl")),
            progress: AnchorStore(url: folder.appending(path: "\(HealthSettings.sourceId)-progress.json"))
        )
    }

    static func removeAllFiles() {
        try? FileManager.default.removeItem(at: root)
    }
}

/// One Rome's sync: its engine, anchors and history. Only the open Rome's
/// lane runs; another Rome's waits, untouched, until it is open again.
final class HealthLane: Sendable {
    let instanceId: String
    let engine: SyncEngine
    let source: AppleHealthSource
    let log: SyncLogging
    let switches: SyncSwitchBox

    init(instanceId: String, engine: SyncEngine, source: AppleHealthSource, log: SyncLogging, switches: SyncSwitchBox) {
        self.instanceId = instanceId
        self.engine = engine
        self.source = source
        self.log = log
        self.switches = switches
    }
}

/// Apple Health's Sync with Rome, per Rome: each Rome has its own switch
/// (off until turned on there), anchors, history and Delete, and only the
/// Rome open now syncs. Live reads are not here: they follow the Health
/// connection's Live access, one per phone (`NodeHost`).
@MainActor
@Observable
final class HealthSettings {
    enum Defaults {
        static func enabled(_ instance: String) -> String { "personalData.health.sync.\(instance)" }
        static let lastSignInNotice = "personalData.health.lastSignInNotice"
        /// Every key of this account starts so.
        static let prefix = "personalData.health."
    }

    nonisolated static let originKey = "personalData.originId"
    nonisolated static let sourceId = "apple_health"

    /// The Rome open now; nil before one opens or after sign-out.
    private(set) var instance: HealthInstance?
    private(set) var isEnabled = false
    private(set) var activity = SyncActivity()
    /// The open Rome's syncs, newest first, at most 30 days.
    private(set) var history: [SyncLogEntry] = []

    /// The newest data the open Rome has from this phone, and whether it is
    /// old enough to say Health access may be off.
    func freshness(now: Date = Date()) -> HealthFreshness { HealthFreshness(history: history, enabled: isEnabled, now: now) }

    /// Romes whose Delete uploaded data is under way: their Sync stays off
    /// until it ends.
    private(set) var deleting: Set<String> = []

    /// The switch can be turned on: a Rome the guardian owns is open, and
    /// no Delete is under way for it.
    var canSync: Bool { instance.map { !$0.isVisitor && !deleting.contains($0.id) } ?? false }

    var status: HealthSyncStatus {
        HealthSyncStatus.make(
            enabled: isEnabled, activity: activity, newest: history.first(where: { $0.outcome != .deleted }),
            lastGood: history.first { [.ok, .partial, .interrupted].contains($0.outcome) }
        )
    }

    @ObservationIgnored let reader: HealthReading
    @ObservationIgnored private let sync: HealthSyncReading
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let stores: @Sendable (String) -> HealthStores
    @ObservationIgnored private let removeAllStores: @Sendable () -> Void
    @ObservationIgnored private let observers: HealthObserving
    /// The observers are listening: starting them again would only make
    /// HealthKit call each of them once more.
    @ObservationIgnored private var observing = false
    @ObservationIgnored private let target: @Sendable (String) async -> PersonalDataTarget?
    @ObservationIgnored private let connectionId: @Sendable () async -> String?
    @ObservationIgnored private let originStore: OriginStore
    @ObservationIgnored private let device: DeviceKind
    @ObservationIgnored private let notifies: Bool
    @ObservationIgnored private let protectedData: @Sendable () async -> Bool
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let pause: @Sendable (TimeInterval) async throws -> Void
    /// The open Rome's sync; nil without one, or for a visitor.
    @ObservationIgnored private(set) var lane: HealthLane?
    /// A tapped "sign in again" notification opens Sync history.
    @ObservationIgnored var onOpenHistory: (() -> Void)?

    /// `target`: where an instance's batches go, by its id; nil unless that
    /// instance is the one open, so another Rome never receives anything.
    init(
        reader: HealthReading = LiveHealth(),
        sync: HealthSyncReading = LiveHealthSync(),
        observers: HealthObserving = HealthObservers(),
        stores: @escaping @Sendable (String) -> HealthStores = HealthStores.files(for:),
        removeAllStores: @escaping @Sendable () -> Void = HealthStores.removeAllFiles,
        originStore: OriginStore = .keychain,
        defaults: UserDefaults = .standard,
        device: DeviceKind = .current,
        notifies: Bool = true,
        protectedData: (@Sendable () async -> Bool)? = nil,
        now: @escaping @Sendable () -> Date = { Date() },
        pause: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
        instance: HealthInstance? = nil,
        connectionId: @escaping @Sendable () async -> String? = { nil },
        target: @escaping @Sendable (String) async -> PersonalDataTarget?
    ) {
        self.reader = reader
        self.sync = sync
        self.observers = observers
        self.stores = stores
        self.removeAllStores = removeAllStores
        self.defaults = defaults
        self.originStore = originStore
        self.device = device
        self.notifies = notifies
        self.target = target
        self.connectionId = connectionId
        self.protectedData = protectedData ?? { await MainActor.run { UIApplication.shared.isProtectedDataAvailable } }
        self.now = now
        self.pause = pause
        open(instance)
    }

    // MARK: The open Rome

    /// Another Rome opened, or none is. Its own switch, anchors and history
    /// take over; the last Rome's sync stops where it is and goes on from
    /// there the next time that Rome is open.
    func select(_ instance: HealthInstance?) {
        guard instance != self.instance else { return }
        if let instance, instance.id == self.instance?.id, instance.isVisitor == self.instance?.isVisitor {
            self.instance = instance
            return
        }
        if let old = lane { Task { await old.engine.quiesce() } }
        open(instance)
        Task { await reloadHistory() }
    }

    private func open(_ instance: HealthInstance?) {
        self.instance = instance
        history = []
        activity = SyncActivity()
        guard let instance, !instance.isVisitor else {
            lane = nil
            isEnabled = false
            stopObservers()
            return
        }
        isEnabled = defaults.bool(forKey: Defaults.enabled(instance.id))
        lane = makeLane(instance.id, enabled: isEnabled)
        if isEnabled { startObservers() } else { stopObservers() }
    }

    private func makeLane(_ instanceId: String, enabled: Bool) -> HealthLane {
        let stores = stores(instanceId)
        let source = AppleHealthSource(reader: sync, store: stores.progress)
        let switches = SyncSwitchBox(enabled: enabled)
        let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let deviceName = device.name
        let originStore = originStore
        let target = target
        let engine = SyncEngine(
            source: source,
            // Only this Rome, and only while it is the one open.
            target: { await target(instanceId).flatMap { $0.instanceId == instanceId ? $0 : nil } },
            log: stores.log,
            origin: { originStore.id().map { .init(id: $0, name: deviceName, platform: "ios", appVersion: appVersion) } },
            connectionId: connectionId,
            switches: { switches.value },
            protectedData: protectedData,
            now: now, pause: pause,
            onActivity: { [weak self] activity in await self?.setActivity(activity, from: instanceId) },
            onLogged: { [weak self] entry in await self?.logged(entry, from: instanceId) },
            gather: SyncEngine.observerGather
        )
        return HealthLane(instanceId: instanceId, engine: engine, source: source, log: stores.log, switches: switches)
    }

    // MARK: Launch and foreground

    /// At launch, before `didFinishLaunching` returns: HealthKit relaunches
    /// the app in the background to deliver, and the observers must be there.
    func launch() {
        if isEnabled { startObservers() }
        Task { await reloadHistory() }
    }

    /// The app came to the front: a catch-up, at most every 15 minutes.
    func foreground() {
        guard isEnabled, let engine = lane?.engine else { return }
        run { await engine.sync(.foreground) }
    }

    /// A Rome opened: a foreground catch-up, since one asked at launch may
    /// have found no Rome yet. After the session ran out, sync goes on from
    /// the saved anchors at once.
    func instanceOpened() {
        guard isEnabled, let engine = lane?.engine else { return }
        let stuck = status == .needsSignIn
        run {
            if stuck { await engine.signedIn() }
            await engine.sync(stuck ? .manual : .foreground)
        }
    }

    /// A sync the app starts in front keeps going for the half minute iOS
    /// grants after the guardian leaves, so a week of history in progress
    /// is usually finished and kept.
    @discardableResult
    private func run(_ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        Task { @MainActor in
            let hold = BackgroundHold("health-sync")
            await work()
            hold.end()
        }
    }

    // MARK: Switches

    /// Sync with Rome, for the open Rome. On asks iOS for access if it never
    /// has, then starts the backfill. Off stops the observers and tells the
    /// Rome, which keeps what it has until Delete; on again goes on from the
    /// anchors, with no new history. The task is the whole of
    /// it, for tests.
    @discardableResult
    func setEnabled(_ on: Bool) -> Task<Void, Never> {
        guard let lane, let id = instance?.id else { return Task {} }
        // On during a Delete would upload from the old anchors after it.
        if on, deleting.contains(id) { return Task {} }
        isEnabled = on
        defaults.set(on, forKey: Defaults.enabled(id))
        lane.switches.set(enabled: on)
        let engine = lane.engine
        let reader = reader
        if on {
            return run {
                if await reader.shouldRequestAccess() { try? await reader.requestAccess() }
                self.startObservers()
                await engine.signedIn()
                // The first time, the history; after that, a catch-up from the anchors.
                await engine.sync(.manual)
                // The source row is the one record of sync state: back to
                // active, where an earlier Off left it off.
                if lane.switches.value.enabled { await self.tellRome("active", lane: lane) }
            }
        }
        stopObservers()
        return Task {
            // A sync under way stops before its next read or batch.
            await engine.quiesce()
            // Turned on again meanwhile: an `off` now would hide what the
            // phone has just sent.
            guard !lane.switches.value.enabled else { return }
            // Paused, not off: the Rome keeps answering from what it has.
            await self.tellRome("paused", lane: lane)
        }
    }

    /// Sync now: not throttled, and it waits for a sync under way.
    @discardableResult
    func syncNow() -> Task<Void, Never> {
        guard let engine = lane?.engine else { return Task {} }
        return run { await engine.sync(.manual) }
    }

    /// Delete uploaded data: everything this phone sent goes from the open
    /// Rome, its anchors go, and its sync turns off. Other Romes keep theirs.
    /// False when the Rome could not be reached, and nothing changed.
    func deleteUploaded() async -> Bool {
        guard let lane, let id = instance?.id, let target = await target(id), target.instanceId == id, let origin = originStore.id() else { return false }
        // Nothing may reach the Rome after the delete: a sync under way stops
        // first, and the engine is idle before the request goes.
        let before = lane.switches.value
        lane.switches.set(enabled: false)
        // Off is saved and shown before any wait: a lane rebuilt meanwhile
        // (this Rome left and opened again) must not upload what is being
        // deleted, and the switch cannot be turned on until it ends.
        defaults.set(false, forKey: Defaults.enabled(id))
        deleting.insert(id)
        isEnabled = false
        stopObservers()
        defer { deleting.remove(id) }
        await lane.engine.quiesce()
        do {
            _ = try await target.backend.deleteOrigin(source: Self.sourceId, origin: origin)
        } catch {
            lane.switches.set(enabled: before.enabled)
            defaults.set(before.enabled, forKey: Defaults.enabled(id))
            if self.lane === lane, before.enabled {
                isEnabled = true
                startObservers()
            }
            return false
        }
        // This Rome's sync is off from here, whichever Rome is open by now:
        // reopened, it must not upload the history the guardian just deleted.
        defaults.set(false, forKey: Defaults.enabled(id))
        lane.switches.set(enabled: false)
        await lane.source.reset()
        let entry = await lane.log.append(SyncLogEntry(seq: 0, time: Date(), trigger: .manual, outcome: .deleted))
        // The page's own state only for the Rome still open.
        guard self.lane === lane else { return true }
        stopObservers()
        isEnabled = false
        logged(entry, from: id)
        return true
    }

    /// This app install's origin id, the one its sync sends: the connection
    /// report names it, so the Rome knows which install's data a device reads.
    func originId() -> String? { originStore.id() }

    /// Sign-out: observers off, background delivery off, every Rome's
    /// anchors and history gone, every switch off. The origin id is kept,
    /// so Delete uploaded data still reaches what this phone sent.
    @discardableResult
    func forgetAccount() -> Task<Void, Never> {
        stopObservers()
        let old = lane
        lane = nil
        instance = nil
        isEnabled = false
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(Defaults.prefix) { defaults.removeObject(forKey: key) }
        // The origin id stays: it names this phone on the Romes, and Delete
        // after the next sign-in must still reach what it sent there.
        history = []
        activity = SyncActivity()
        let removeAllStores = removeAllStores
        return Task {
            if let old { await old.engine.quiesce() }
            removeAllStores()
        }
    }

    // MARK: Reading

    func reloadHistory() async {
        #if DEBUG
        if isDemo { return }
        #endif
        guard let lane else { return }
        // Every retained line (30 days): Sync history folds the quiet ones away,
        // and a cap would end the list days short of them.
        let entries = await lane.log.recent(limit: .max)
        guard self.lane === lane else { return }
        history = entries
    }

    // MARK: Engine

    private func startObservers() {
        guard !observing else { return }
        observing = true
        observers.start { type, done in
            Task { @MainActor [weak self] in
                // The Rome open when HealthKit wakes the app, if its switch is on.
                guard let self, let engine = self.lane?.engine, self.isEnabled else {
                    done()
                    return
                }
                let hold = BackgroundHold("health-sync")
                let background = UIApplication.shared.applicationState == .background
                await engine.sync(.observer, scope: .types([type]), budget: background ? SyncEngine.backgroundBudget : nil)
                hold.end()
                done()
            }
        }
    }

    /// Off, and iOS no longer wakes the app for Health.
    private func stopObservers() {
        observing = false
        observers.stop()
    }

    private func tellRome(_ state: String, lane: HealthLane) async {
        guard let target = await target(lane.instanceId), target.instanceId == lane.instanceId, let origin = originStore.id() else { return }
        try? await target.backend.setState(source: Self.sourceId, origin: origin, state: state)
    }

    private func setActivity(_ activity: SyncActivity, from instanceId: String) {
        guard lane?.instanceId == instanceId else { return }
        self.activity = activity
    }

    private func logged(_ entry: SyncLogEntry, from instanceId: String) {
        guard lane?.instanceId == instanceId else { return }
        history.insert(entry, at: 0)
        if entry.outcome == .error, entry.errorCode == "signed_out" { noticeSignIn() }
    }

    /// One local notification at most once a day, when notifications are
    /// allowed: background sync cannot sign in on its own.
    private func noticeSignIn() {
        guard notifies, UIApplication.shared.applicationState != .active else { return }
        if let last = defaults.object(forKey: Defaults.lastSignInNotice) as? Date, Date().timeIntervalSince(last) < 86_400 { return }
        defaults.set(Date(), forKey: Defaults.lastSignInNotice)
        let content = UNMutableNotificationContent()
        content.body = String(localized: "Health stopped syncing to your Rome. Open Rome to sign in again.")
        content.userInfo = [Self.notificationKey: Self.notificationValue]
        let request = UNNotificationRequest(identifier: "rome.health.sign-in", content: content, trigger: nil)
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return }
            UNUserNotificationCenter.current().add(request)
        }
    }

    nonisolated static let notificationKey = "romeLocal"
    nonisolated static let notificationValue = "healthSync"

    nonisolated static func isSyncNotice(_ userInfo: [AnyHashable: Any]) -> Bool {
        userInfo[notificationKey] as? String == notificationValue
    }

    #if DEBUG
    /// Demo data for the snapshot runner: a sync history and a status.
    @ObservationIgnored private var isDemo = false

    func showDemo(_ entries: [SyncLogEntry], enabled: Bool = true, activity: SyncActivity = SyncActivity()) {
        isDemo = true
        if instance == nil { instance = HealthInstance(id: "demo", name: "My Rome", isVisitor: false) }
        isEnabled = enabled
        history = entries
        self.activity = activity
    }
    #endif
}

/// The switches behind a lock, for the engine's threads.
final class SyncSwitchBox: Sendable {
    private let lock: OSAllocatedUnfairLock<SyncSwitches>

    init(enabled: Bool) { lock = OSAllocatedUnfairLock(initialState: SyncSwitches(enabled: enabled)) }

    var value: SyncSwitches { lock.withLock { $0 } }
    func set(enabled: Bool) { lock.withLock { $0 = SyncSwitches(enabled: enabled) } }
}

/// The origin id: made once per phone and kept in the Keychain, across
/// sign-outs, so Delete always reaches what this phone sent.
struct OriginStore: Sendable {
    let read: @Sendable () -> String?
    let write: @Sendable (String) -> Void
    let remove: @Sendable () -> Void

    func id() -> String? {
        if let id = read() { return id }
        let id = UUID().uuidString.lowercased()
        write(id)
        return read() ?? id
    }

    static let keychain = OriginStore(
        read: { Keychain.data(for: HealthSettings.originKey).flatMap { String(data: $0, encoding: .utf8) } },
        write: { Keychain.set(Data($0.utf8), for: HealthSettings.originKey) },
        remove: { Keychain.remove(HealthSettings.originKey) }
    )

    /// In memory, for tests.
    static func memory() -> OriginStore {
        let box = OSAllocatedUnfairLock<String?>(initialState: nil)
        return OriginStore(read: { box.withLock { $0 } }, write: { id in box.withLock { $0 = id } }, remove: { box.withLock { $0 = nil } })
    }
}
