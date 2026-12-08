#if SELF_TEST_BUILD
import AppKit
import Darwin
import Foundation
import Security
import os

// Models the keychain's matching: a query finds only an item with the same class, group, service, account
// and keychain, which is how the helper names its item.
final class MemoryKeychainItems: KeychainItems, @unchecked Sendable {
    struct Key: Hashable {
        let group: String?
        let service: String?
        let account: String?
        let dataProtection: Bool
    }

    private let lock = NSLock()
    private var records: [Key: Data] = [:]
    private var failing = false

    var failWrites: Bool {
        get { lock.withLock { failing } }
        set { lock.withLock { failing = newValue } }
    }

    static func key(_ query: [String: Any]) -> Key? {
        guard query[kSecClass as String] as? String == kSecClassGenericPassword as String,
              query[kSecAttrSynchronizable as String] as? Bool == false else { return nil }
        return Key(group: query[kSecAttrAccessGroup as String] as? String, service: query[kSecAttrService as String] as? String,
                   account: query[kSecAttrAccount as String] as? String,
                   dataProtection: query[kSecUseDataProtectionKeychain as String] as? Bool == true)
    }

    func seed(_ key: Key, _ data: Data) { lock.withLock { records[key] = data } }

    func copy(_ query: [String: Any]) -> (OSStatus, Any?) {
        lock.withLock {
            guard let key = Self.key(query), query[kSecReturnData as String] as? Bool == true else { return (errSecParam, nil) }
            guard let data = records[key] else { return (errSecItemNotFound, nil) }
            return (errSecSuccess, data)
        }
    }

    func add(_ item: [String: Any]) -> OSStatus {
        lock.withLock {
            guard let key = Self.key(item), let data = item[kSecValueData as String] as? Data,
                  item[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
            else { return errSecParam }
            if failing { return errSecInteractionNotAllowed }
            guard records[key] == nil else { return errSecDuplicateItem }
            records[key] = data
            return errSecSuccess
        }
    }

    func update(_ query: [String: Any], values: [String: Any]) -> OSStatus {
        lock.withLock {
            guard let key = Self.key(query), values.count == 1, let data = values[kSecValueData as String] as? Data else {
                return errSecParam
            }
            if failing { return errSecInteractionNotAllowed }
            guard records[key] != nil else { return errSecItemNotFound }
            records[key] = data
            return errSecSuccess
        }
    }

    func delete(_ query: [String: Any]) -> OSStatus {
        lock.withLock {
            guard let key = Self.key(query) else { return errSecParam }
            return records.removeValue(forKey: key) == nil ? errSecItemNotFound : errSecSuccess
        }
    }
}

final class FakeExecutor: LeaseExecutor, @unchecked Sendable {
    let gate: LeaseGate
    private let lock = NSLock()
    private var failure: Failure?
    private var endCount = 0
    private var dispatches = 0

    init(gate: LeaseGate, failure: Failure? = nil) {
        self.gate = gate
        self.failure = failure
    }

    var ended: Bool { lock.withLock { endCount > 0 } }
    // How many operations passed the gate and would have sent input.
    var dispatched: Int { lock.withLock { dispatches } }

    func perform(_ request: Request, body: Data) throws -> WindowOutcome {
        try gate.check()
        if let failure = lock.withLock({ failure }) { throw failure }
        lock.withLock { dispatches += 1 }
        return WindowOutcome(frame: try Wire.reply(request.id, result: ["dispatched": true]), succeeded: true)
    }

    func end() { lock.withLock { endCount += 1 } }
}

final class AccessFixture: @unchecked Sendable {
    let items: MemoryKeychainItems
    private let lock = NSLock()
    private var time: TimeInterval = 10_000
    private var queuedAnswers: [OwnerAnswer] = []
    private var askedReasons: [String] = []
    private var whileAsking: (@Sendable () -> Void)?
    private var missingGrants: [String] = []
    private var openedGuides = 0
    private var bundles: [UInt32: String] = [:]
    private var panes: [UInt32: BlockedApps.SettingsPane] = [:]
    private var pageAddresses: [UInt32: [String]] = [:]
    private var made: [FakeExecutor] = []
    private var received: [UInt64: [[String: Any]]] = [:]
    private(set) var broker: AccessBroker!

    private final class Permissions: PermissionSource, @unchecked Sendable {
        weak var fixture: AccessFixture?
        func snapshot(maxAge: TimeInterval) -> PermissionSnapshot { PermissionSnapshot(missing: fixture?.missing ?? []) }
        func openGuide(_ locale: HelperLocale) -> Bool {
            fixture?.lock.withLock { fixture?.openedGuides += 1 }
            return true
        }
    }

    init(items: MemoryKeychainItems = MemoryKeychainItems(), settings: HelperSettings? = nil) {
        self.items = items
        let store = SettingsStore(accessGroup: SettingsStore.accessGroup, items: items)
        if let settings { try? store.write(settings) }
        let permissions = Permissions()
        broker = AccessBroker(AccessBroker.Environment(
            store: store,
            authenticate: { [unowned self] reason in
                let during = lock.withLock { () -> (@Sendable () -> Void)? in
                    askedReasons.append(reason)
                    defer { whileAsking = nil }
                    return whileAsking
                }
                during?()
                return lock.withLock { queuedAnswers.isEmpty ? .declined : queuedAnswers.removeFirst() }
            },
            permissions: permissions,
            makeExecutor: { [unowned self] gate in
                let executor = FakeExecutor(gate: gate)
                lock.withLock { made.append(executor) }
                return executor
            },
            blockedTarget: { [unowned self] request, origins in
                guard request.method == "bind", let window = request.params?.window else { return false }
                let (bundle, pane, addresses) = lock.withLock { (bundles[window], panes[window], pageAddresses[window]) }
                return BlockedApps.blocked(bundleID: bundle, settingsPane: { pane ?? .unknown },
                                           addresses: { addresses ?? [] }, origins: origins)
            },
            clock: { [unowned self] in lock.withLock { time } },
            version: HelperVersion(version: "1.0.0", build: 42),
            preferredLanguages: ["en"]))
        permissions.fixture = self
    }

    var now: TimeInterval { lock.withLock { time } }
    func advance(_ seconds: TimeInterval) { lock.withLock { time += seconds } }
    func answer(_ answers: OwnerAnswer...) { lock.withLock { queuedAnswers += answers } }
    // Runs once while the next question is open, before it is answered.
    func duringNextQuestion(_ body: @escaping @Sendable () -> Void) { lock.withLock { whileAsking = body } }
    var reasons: [String] { lock.withLock { askedReasons } }
    var missing: [String] {
        get { lock.withLock { missingGrants } }
        set { lock.withLock { missingGrants = newValue } }
    }
    var guides: Int { lock.withLock { openedGuides } }
    var executors: [FakeExecutor] { lock.withLock { made } }
    var settings: HelperSettings { SettingsStore(accessGroup: SettingsStore.accessGroup, items: items).read() }

    func window(_ id: UInt32, bundle: String, pane: BlockedApps.SettingsPane? = nil, addresses: [String] = []) {
        lock.withLock {
            bundles[id] = bundle
            panes[id] = pane
            pageAddresses[id] = addresses
        }
    }

    func connect(romeApp: Bool, executable: String = "/opt/tools/bin/agent-script",
                 live: @escaping @Sendable () -> Bool = { true }) -> UInt64 {
        let box = OSAllocatedUnfairLock<UInt64>(initialState: 0)
        let id = broker.connect(romeApp: romeApp, executable: executable, live: live) { [weak self] frame in
            guard let self, let message = try? JSONSerialization.jsonObject(with: frame.dropFirst(8)) as? [String: Any] else { return }
            let connection = box.withLock { $0 }
            lock.withLock { self.received[connection, default: []].append(message) }
        }
        box.withLock { $0 = id }
        return id
    }

    func events(_ id: UInt64) -> [[String: Any]] {
        lock.withLock {
            defer { received[id] = [] }
            return received[id] ?? []
        }
    }

    static func request(_ method: String, _ params: [String: Any]? = nil) throws -> Request {
        var message: [String: Any] = ["v": 2, "id": "r", "method": method]
        message["params"] = params
        return try Request.parse(JSONSerialization.data(withJSONObject: message))
    }

    func lease(chat: String = "chat-1", message: String = "message-1", mark: String? = nil,
               origin: String? = nil) -> [String: Any] {
        var lease: [String: Any] = ["chat": chat, "turn": "turn-1", "message": message, "mark": mark ?? broker.stopMark]
        lease["origin"] = origin
        return lease
    }

    func call(_ id: UInt64, _ method: String = "windows", chat: String = "chat-1", message: String = "message-1",
              mark: String? = nil, origin: String? = nil, _ extra: [String: Any] = [:]) throws -> LeaseTicket {
        var params = extra
        params["lease"] = lease(chat: chat, message: message, mark: mark, origin: origin)
        let request = try Self.request(method, params)
        return try broker.beginWindowCall(id, request, request.params!.lease!)
    }

    // Runs the operation the way the server's window worker does, and returns the refusal it reports.
    func run(_ ticket: LeaseTicket, _ method: String = "observe") -> Failure? {
        var error: Error?
        var succeeded = false
        do { succeeded = try ticket.executor.perform(try Self.request(method), body: Data()).succeeded }
        catch let failure { error = failure }
        return broker.finishWindowCall(ticket, method: method, succeeded: succeeded, error: error)
    }

    func hello(_ id: UInt64, protocol version: Int = 2, ask: Bool? = nil) throws -> [String: Any] {
        var params: [String: Any] = ["protocol": version, "caller": ["kind": "cli", "version": "0.2.0"]]
        params["ask"] = ask
        return try broker.hello(id, Self.request("hello", params).params)
    }
}

extension SelfTest {
    func refusal(_ body: () throws -> Void) -> Failure? {
        do { try body() } catch let failure as Failure { return failure } catch { return Failure("unexpected") }
        return nil
    }

    func refuses(_ code: String, _ message: String, _ body: () throws -> Void) throws {
        let failure = refusal(body)
        try expect(failure?.code == code, "\(message): expected \(code), received \(failure?.code ?? "success")")
    }

    func wireFixtures() throws {
        let url = try require(Bundle.main.url(forResource: "wire-protocol", withExtension: "json"), "wire fixture")
        let fixture = try require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any], "wire fixture JSON")
        func object(_ value: Any?, _ name: String) throws -> [String: Any] { try require(value as? [String: Any], name) }
        func same(_ actual: [String: Any], _ expected: Any?) -> Bool {
            guard let expected = expected as? [String: Any] else { return false }
            return NSDictionary(dictionary: actual).isEqual(to: expected)
        }
        try expect(fixture["protocol"] as? Int == helperProtocol, "the fixture names the helper protocol")
        let limits = try object(fixture["frameLimits"], "frame limits")
        try expect(limits["metadata"] as? Int == Wire.metadataLimit && limits["binary"] as? Int == Wire.imageLimit,
                   "frame limits match the fixture")
        let lease = try object(fixture["lease"], "lease fixture")
        for case let entry as [String: Any] in try require(fixture["requests"] as? [Any], "request fixtures") {
            let message = try object(entry["message"], "request message")
            let request = try Request.parse(JSONSerialization.data(withJSONObject: message))
            try expect(request.method == entry["method"] as? String && request.id == message["id"] as? String,
                       "the helper parses the \(request.method) request")
            let params = entry["params"] as? [String: Any]
            if let claim = params?["lease"] as? [String: Any] {
                try expect(request.params?.lease == LeaseClaim(chat: claim["chat"] as! String, turn: claim["turn"] as! String,
                                                               message: claim["message"] as! String, mark: claim["mark"] as! String) &&
                           NSDictionary(dictionary: claim).isEqual(to: lease), "the \(request.method) request carries the lease")
            }
            if let on = params?["on"] as? Bool { try expect(request.params?.on == on, "\(request.method) carries on") }
            if request.method == "hello" {
                try expect(request.params?.protocolVersion == helperProtocol && request.params?.caller?.kind == "cli" &&
                           request.params?.locale == params?["locale"] as? String && request.params?.ask == params?["ask"] as? Bool,
                           "hello carries the protocol, caller, locale and ask")
            }
            if request.method == "act" {
                try expect(request.params?.binding != nil && request.params?.action == "click" && request.params?.x == 40,
                           "act carries the binding and the action fields")
            }
        }
        for case let entry as [String: Any] in try require(fixture["replies"] as? [Any], "reply fixtures") {
            let (decoded, binary) = try decode(Wire.reply(entry["id"] as? String, result: try object(entry["result"], "result")))
            try expect(same(decoded, entry["message"]) && binary.isEmpty, "the \(entry["method"] ?? "") reply matches the fixture")
        }
        func details(_ extra: [String: Any]?) -> [String: FailureDetail] {
            (extra ?? [:]).compactMapValues { value -> FailureDetail? in
                if let strings = value as? [String] { return .strings(strings) }
                if let text = value as? String { return .string(text) }
                if let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() { return .bool(number.boolValue) }
                if let number = value as? Int { return .int(number) }
                return nil
            }
        }
        for case let entry as [String: Any] in try require(fixture["failures"] as? [Any], "failure fixtures") {
            let code = try require(entry["code"] as? String, "failure code")
            let failure = Failure(code, details: details(entry["extra"] as? [String: Any]))
            let (decoded, _) = try decode(Wire.failure(entry["id"] as? String, failure))
            try expect(same(decoded, entry["message"]), "the \(code) failure matches the fixture")
        }
        for case let entry as [String: Any] in try require(fixture["events"] as? [Any], "event fixtures") {
            var message = try object(entry["message"], "event message")
            let name = try require(message["event"] as? String, "event name")
            message.removeValue(forKey: "v")
            message.removeValue(forKey: "event")
            let (decoded, _) = try decode(Wire.event(name, message))
            try expect(same(decoded, entry["message"]), "the \(name) event matches the fixture")
        }
        for case let entry as [String: Any] in try require(fixture["versionMismatch"] as? [Any], "version fixtures") {
            let body = try JSONSerialization.data(withJSONObject: try object(entry["request"], "old request"))
            do {
                _ = try Request.parse(body)
                throw Failure("self-test: a request on another protocol was accepted")
            } catch let rejection as Request.Rejection {
                let (decoded, _) = try decode(Wire.failure(rejection.id, rejection.failure))
                try expect(same(decoded, entry["reply"]), "a request on another protocol gets upgrade_required naming what to update")
            }
        }
        let timing = try object(fixture["limits"], "limit fixtures")
        let defaults = AccessBroker.Limits()
        try expect(timing["idleMs"] as? Double == defaults.idle * 1000 && timing["capMs"] as? Double == defaults.cap * 1000 &&
                   timing["allowAnyCallerAskIntervalMs"] as? Double == defaults.askInterval * 1000, "lease limits match the fixture")

        // Each refusal applies only once every earlier one is cleared, in the fixture's order.
        let order = try require(fixture["refusalOrder"] as? [String], "refusal order")
        let access = AccessFixture()
        let caller = access.connect(romeApp: false)
        let other = access.connect(romeApp: true)
        access.missing = ["screen_recording"]
        access.window(7, bundle: "com.apple.Terminal")
        access.window(8, bundle: "com.example.notes")
        let stale = access.broker.stopMark
        access.broker.stop()
        var seen: [String] = []
        func record(_ chat: String = "chat-1", message: String = "message-1", mark: String? = nil, window: UInt32 = 7) {
            let failure = refusal { _ = try access.call(caller, "bind", chat: chat, message: message, mark: mark, ["window": window]) }
            seen.append(failure?.code ?? "lease")
        }
        record(mark: stale)
        access.answer(.confirmed)
        _ = try access.broker.allowAnyCaller(other, on: true)
        record(mark: stale)
        record(mark: "never-issued")
        record()
        access.missing = []
        record()
        // The cap belongs to the chat, so another connection can use it up.
        _ = try access.call(other, chat: "chat-3", message: "message-3")
        access.advance(AccessBroker.Limits().cap)
        access.broker.tick()
        record("chat-3", message: "message-3", window: 8)
        _ = try access.call(other, chat: "chat-2")
        try refuses("capped", "a capped chat is refused before busy") {
            _ = try access.call(caller, "bind", chat: "chat-3", message: "message-3", ["window": 8])
        }
        record(window: 8)
        try expect(seen == order, "refusals follow the fixture's order, received \(seen)")

        let reasons = try require(fixture["leaseEndReasons"] as? [String], "lease end reasons")
        try expect(Set(reasons) == Set(try leaseEndReasons()), "every lease end reason in the fixture is produced by the helper")
    }

    // Ends one lease for every reason and returns the reasons the holder was told.
    private func leaseEndReasons() throws -> [String] {
        let access = AccessFixture(settings: HelperSettings(allowAnyCaller: true))
        let rome = access.connect(romeApp: true)
        var reasons: [String] = []
        func end(_ caller: UInt64, chat: String, _ trigger: () throws -> Void) throws {
            let ticket = try access.call(caller, chat: chat, message: chat + "-message")
            try trigger()
            reasons.append(ticket.gate.endReason ?? "none")
        }
        try end(rome, chat: "idle") { access.advance(AccessBroker.Limits().idle); access.broker.tick() }
        try end(rome, chat: "release") { _ = try access.broker.release(rome, LeaseClaim(chat: "release", turn: "", message: "", mark: access.broker.stopMark)) }
        try end(rome, chat: "stop") { access.broker.stop() }
        try end(rome, chat: "permission") { access.missing = ["accessibility"]; access.broker.checkPermissions(); access.missing = [] }
        try end(rome, chat: "sleep") { access.broker.sleep() }
        let gone = access.connect(romeApp: true)
        try end(gone, chat: "gone") { access.broker.disconnect(gone) }
        let script = access.connect(romeApp: false)
        try end(script, chat: "revoke") { _ = try access.broker.allowAnyCaller(rome, on: false) }
        return reasons
    }

    func blockedApps() throws {
        let origins: Set<BlockedOrigin> = [try require(BlockedOrigin("https://rome.example.org"), "origin")]
        for bundle in BlockedApps.bundles.sorted() + ["com.rome.desktop.helper.renderer"] {
            try expect(BlockedApps.blocked(bundleID: bundle, settingsPane: { .other }, addresses: { [] }, origins: []),
                       "\(bundle) is blocked")
        }
        try expect(!BlockedApps.blocked(bundleID: "com.apple.TextEdit", settingsPane: { .privacy }, addresses: { ["romeos.cc"] },
                                        origins: origins), "an ordinary app is open")
        let settings = BlockedApps.systemSettings
        try expect(BlockedApps.blocked(bundleID: settings, settingsPane: { .privacy }, addresses: { [] }, origins: []) &&
                   BlockedApps.blocked(bundleID: settings, settingsPane: { .unknown }, addresses: { [] }, origins: []) &&
                   !BlockedApps.blocked(bundleID: settings, settingsPane: { .other }, addresses: { [] }, origins: []),
                   "System Settings is blocked on Privacy & Security and when its pane cannot be read")
        for bundle in BlockedApps.bundles.sorted() + ["com.rome.desktop.helper.renderer"] {
            try expect(BlockedApps.hiddenFromList(bundleID: bundle, title: { nil }), "the windows list leaves out \(bundle)")
        }
        try expect(BlockedApps.hiddenFromList(bundleID: settings, title: { "Privacy & Security" }) &&
                   !BlockedApps.hiddenFromList(bundleID: settings, title: { "Wi-Fi" }) &&
                   !BlockedApps.hiddenFromList(bundleID: settings, title: { nil }),
                   "the windows list leaves out System Settings only when its title names Privacy & Security")
        var walked = false
        try expect(!BlockedApps.hiddenFromList(bundleID: "com.google.Chrome", title: { walked = true; return "romeos.cc" }) && !walked,
                   "the windows list does not read a browser window to hide it")
        try expect(BlockedApps.privacyPaneNames.isSuperset(of: ["Privacy & Security", "隐私与安全性", "隱私權與安全性",
                                                               "プライバシーとセキュリティ"]), "the pane name covers the helper's locales")
        for address in ["https://romeos.cc/chat/1", "romeos.cc", "https://app.romeos.cc", "APP.ROMEOS.CC./x",
                        "https://rome.example.org/settings", "rome.example.org:443/chat"] {
            try expect(BlockedApps.blocked(bundleID: "com.google.Chrome", settingsPane: { .other }, addresses: { [address] },
                                           origins: origins), "a browser page at \(address) is blocked")
        }
        for address in ["https://example.com", "https://notromeos.cc", "https://rome.example.org:8443/", "romeos.cc.example.com",
                        "search romeos", ""] {
            try expect(!BlockedApps.blocked(bundleID: "com.apple.Safari", settingsPane: { .other }, addresses: { [address] },
                                            origins: origins), "a browser page at \(address) stays open")
        }
        try expect(!BlockedApps.blocked(bundleID: "com.apple.Safari", settingsPane: { .other }, addresses: { [] }, origins: origins),
                   "a browser that hides its address stays open")
        for invalid in ["http://rome.example.org", "https://user@rome.example.org", "https://rome.example.org/path",
                        "https://rome.example.org?x=1", "rome.example.org", ""] {
            try expect(BlockedOrigin(invalid) == nil, "\(invalid) is not an instance origin")
        }
        try expect(BlockedOrigin("https://Rome.Example.org:443/") == BlockedOrigin("https://rome.example.org"),
                   "origins compare by host and port")
        do {
            let lease: [String: Any] = ["chat": "c", "turn": "t", "message": "m", "mark": "k", "origin": "http://insecure.example"]
            _ = try AccessFixture.request("windows", ["lease": lease])
            throw Failure("self-test: an http origin was accepted")
        } catch is Request.Rejection {
            assertions += 1
        }
    }

    func settingsStore() throws {
        let items = MemoryKeychainItems()
        let store = SettingsStore(accessGroup: SettingsStore.accessGroup, items: items)
        try expect(store.read() == HelperSettings(), "a missing item reads as Allow any caller off")
        try store.write(HelperSettings(allowAnyCaller: true))
        try expect(store.read() == HelperSettings(allowAnyCaller: true), "the helper reads back its own item")
        try store.write(HelperSettings(allowAnyCaller: false, declined: true))
        try expect(store.read() == HelperSettings(declined: true), "an update replaces the item")
        try expect(SettingsStore.accessGroup == "\(helperTeam).com.rome.computer-use", "the access group names Rome's team")

        let on = try JSONEncoder().encode(HelperSettings(allowAnyCaller: true))
        let service = SettingsStore.service, account = SettingsStore.account
        for (key, place) in [
            (MemoryKeychainItems.Key(group: "OTHERTEAM1.com.rome.computer-use", service: service, account: account,
                                     dataProtection: true), "another access group"),
            (MemoryKeychainItems.Key(group: nil, service: service, account: account, dataProtection: true), "no access group"),
            (MemoryKeychainItems.Key(group: SettingsStore.accessGroup, service: service, account: account,
                                     dataProtection: false), "the login keychain"),
        ] {
            let outside = MemoryKeychainItems()
            outside.seed(key, on)
            try expect(SettingsStore(accessGroup: SettingsStore.accessGroup, items: outside).read() == HelperSettings(),
                       "an item re-created in \(place) is not read as on")
            let access = AccessFixture(items: outside)
            try expect(access.broker.status == BrokerStatus(), "the helper starts with Allow any caller off despite \(place)")
            let script = access.connect(romeApp: false)
            try refuses("not_admitted", "a caller is not admitted by an item in \(place)") { _ = try access.broker.state(script) }
        }
        let corrupt = MemoryKeychainItems()
        corrupt.seed(MemoryKeychainItems.Key(group: SettingsStore.accessGroup, service: service, account: account, dataProtection: true),
                     Data(#"{"allowAnyCaller":true}"#.utf8))
        try expect(SettingsStore(accessGroup: SettingsStore.accessGroup, items: corrupt).read() == HelperSettings(),
                   "an unreadable item reads as Allow any caller off")
        items.failWrites = true
        try rejects("key_store_unavailable") { try store.write(HelperSettings(allowAnyCaller: true)) }

        // Turning Allow any caller off lasts past a restart even when the keychain refuses the update: the item goes.
        let access = AccessFixture(settings: HelperSettings(allowAnyCaller: true))
        let rome = access.connect(romeApp: true)
        access.items.failWrites = true
        _ = try access.broker.allowAnyCaller(rome, on: false)
        try expect(!access.broker.status.allowAnyCaller, "a failed write still turns Allow any caller off")
        try expect(!SettingsStore(accessGroup: SettingsStore.accessGroup, items: access.items).read().allowAnyCaller,
                   "the stored item no longer reads as on after a failed revoke")
        let revoked = AccessFixture(settings: HelperSettings(allowAnyCaller: true))
        revoked.items.failWrites = true
        revoked.broker.revokeAnyCaller()
        try expect(!SettingsStore(accessGroup: SettingsStore.accessGroup, items: revoked.items).read().allowAnyCaller,
                   "a menu-bar revoke that cannot be saved does not come back after a restart")
        access.answer(.confirmed)
        try rejects("key_store_unavailable") { _ = try access.broker.allowAnyCaller(rome, on: true) }
        try expect(!access.broker.status.allowAnyCaller, "a failed write never turns Allow any caller on")
    }

    func admission() throws {
        let access = AccessFixture()
        access.missing = ["accessibility", "screen_recording"]
        let script = access.connect(romeApp: false)
        for (name, call) in [
            ("state", { _ = try access.broker.state(script) }),
            ("open_permission_guide", { _ = try access.broker.openGuide(script) }),
            ("windows", { _ = try access.call(script) }),
            ("release", { _ = try access.broker.release(script, LeaseClaim(chat: "c", turn: "t", message: "m", mark: "")) }),
            ("unbind", { _ = try access.broker.heldLease(script, LeaseClaim(chat: "c", turn: "t", message: "m", mark: "")) }),
        ] as [(String, () throws -> Void)] {
            let failure = refusal(call)
            try expect(failure?.code == "not_admitted" && failure?.details.isEmpty == true,
                       "an unadmitted caller gets only not_admitted for \(name)")
        }
        try expect(access.guides == 0 && access.reasons.isEmpty, "an unadmitted caller opens no guide and raises no question")
        try expect(NSDictionary(dictionary: try access.broker.allowAnyCaller(script, on: false)).isEqual(to: ["allowAnyCaller": false]),
                   "anyone can revoke Allow any caller and learns nothing else")

        let rome = access.connect(romeApp: true)
        let hello = try access.hello(rome)
        try expect(hello["admitted"] as? Bool == true && hello["via"] as? String == "rome_app" && hello["protocol"] as? Int == 2 &&
                   hello["helperVersion"] as? String == "1.0.0" && hello["helperBuild"] as? Int == 42 &&
                   hello["stopMark"] as? String == access.broker.stopMark && access.reasons.isEmpty,
                   "the Rome app is admitted without a question")
        let mark = access.broker.stopMark
        try expect(mark.utf8.count == 22 && mark.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" },
                   "a stop mark is 16 random bytes in base64url without padding")
        let state = try access.broker.state(rome)
        try expect(state["allowAnyCaller"] as? Bool == false && state["lease"] as? String == "idle" &&
                   NSDictionary(dictionary: state["permissions"] as? [String: Any] ?? [:])
                    .isEqual(to: ["accessibility": false, "screenRecording": false]), "the Rome app reads the state")
        try refuses("upgrade_required", "hello on another protocol") { _ = try access.hello(rome, protocol: 1) }
        try refuses("invalid_request", "hello without a caller") { _ = try access.broker.hello(rome, AccessFixture.request("hello", ["protocol": 2]).params) }

        let open = AccessFixture(settings: HelperSettings(allowAnyCaller: true))
        let admitted = open.connect(romeApp: false)
        try expect(try open.hello(admitted)["via"] as? String == "any_caller" && open.reasons.isEmpty,
                   "any caller is admitted while Allow any caller is on")
        try expect(try open.call(admitted).gate.endReason == nil, "a caller admitted through Allow any caller starts a lease")
    }

    func allowAnyCaller() throws {
        let passive = AccessFixture()
        passive.answer(.confirmed)
        let watcher = passive.connect(romeApp: false)
        try refuses("not_admitted", "a hello that must not ask") { _ = try passive.hello(watcher, ask: false) }
        try refuses("not_admitted", "a second hello that must not ask") { _ = try passive.hello(passive.connect(romeApp: false), ask: false) }
        try expect(passive.reasons.isEmpty && passive.settings == HelperSettings(), "a hello that must not ask raises no question")
        let reported = NSLock()
        nonisolated(unsafe) var shown: [BrokerStatus] = []
        passive.broker.onStatus = { status in reported.withLock { shown.append(status) } }
        try expect(try passive.hello(watcher)["via"] as? String == "any_caller" && passive.reasons.count == 1,
                   "the same connection's asking hello still asks")
        try expect(reported.withLock { shown.last?.allowAnyCaller == true },
                   "a hello that confirms Allow any caller updates the menu bar")
        try expect(try passive.hello(passive.connect(romeApp: true), ask: false)["via"] as? String == "rome_app",
                   "a hello that must not ask still admits an admitted caller")

        // A revoke while a question is open wins over a confirmation that arrives after it.
        for revokeFromApp in [false, true] {
            let racing = AccessFixture()
            let rome = racing.connect(romeApp: true)
            let asker = racing.connect(romeApp: false)
            racing.answer(.confirmed)
            racing.duringNextQuestion { [unowned racing] in
                if revokeFromApp { _ = try? racing.broker.allowAnyCaller(rome, on: false) }
                else { racing.broker.revokeAnyCaller() }
            }
            try refuses("not_admitted", "a confirmation that arrives after a revoke") { _ = try racing.hello(asker) }
            try expect(racing.settings.allowAnyCaller == false && racing.settings.declined &&
                       !racing.broker.status.allowAnyCaller, "Allow any caller stays off after a revoke during the question")
            racing.answer(.confirmed)
            racing.duringNextQuestion { [unowned racing] in racing.broker.revokeAnyCaller() }
            try expect(try racing.broker.allowAnyCaller(rome, on: true)["allowAnyCaller"] as? Bool == false &&
                       racing.settings.allowAnyCaller == false, "an explicit request answered after a revoke stays off")
        }

        let access = AccessFixture()
        let script = access.connect(romeApp: false, executable: "/opt/tools/bin/agent-script")
        try refuses("not_admitted", "a cancelled question refuses the caller") { _ = try access.hello(script) }
        try expect(access.reasons.count == 1 && access.reasons[0].contains("/opt/tools/bin/agent-script") &&
                   access.reasons[0].contains("every program you run"), "the question names the program and its reach")
        try expect(access.settings == HelperSettings(declined: true), "a cancelled authentication leaves Allow any caller off")
        try refuses("not_admitted", "the same connection asks once") { _ = try access.hello(script) }
        let next = access.connect(romeApp: false)
        try refuses("not_admitted", "the next connection is refused") { _ = try access.hello(next) }
        try expect(access.reasons.count == 1, "a cancelled authentication makes no second request for the next connection")

        try refuses("rate_limited", "an explicit request soon after the question") { _ = try access.broker.allowAnyCaller(next, on: true) }
        let limited = refusal { _ = try access.broker.allowAnyCaller(next, on: true) }
        try expect(limited?.details["retryAfterMs"] == .int(600_000) && access.reasons.count == 1,
                   "a second question within 10 minutes is refused without asking")
        access.advance(9 * 60)
        try expect(refusal { _ = try access.broker.allowAnyCaller(script, on: true) }?.details["retryAfterMs"] == .int(60_000),
                   "the limit counts for the whole helper, not per program")
        access.advance(60)
        access.answer(.declined)
        try refuses("not_admitted", "an explicit request asks again after 10 minutes") { _ = try access.broker.allowAnyCaller(next, on: true) }
        try expect(access.reasons.count == 2, "the explicit request asked")
        access.advance(5 * 60)
        try refuses("rate_limited", "a second explicit request within 10 minutes") { _ = try access.broker.allowAnyCaller(next, on: true) }
        try expect(access.reasons.count == 2, "the rate-limited request did not ask")

        let rome = access.connect(romeApp: true)
        access.answer(.declined, .declined)
        _ = try access.broker.allowAnyCaller(rome, on: true)
        _ = try access.broker.allowAnyCaller(rome, on: true)
        try expect(access.reasons.count == 4, "the Rome app's settings page has no limit")
        access.answer(.confirmed)
        let state = try access.broker.allowAnyCaller(rome, on: true)
        try expect(state["allowAnyCaller"] as? Bool == true && access.settings == HelperSettings(allowAnyCaller: true),
                   "a confirmation turns Allow any caller on and clears the decline")
        try expect(try access.hello(next)["via"] as? String == "any_caller", "a refused caller is admitted once it is on")
        try expect(AccessFixture(items: access.items).broker.status.allowAnyCaller, "Allow any caller survives a helper restart")

        let fresh = AccessFixture()
        let first = fresh.connect(romeApp: false)
        fresh.answer(.unanswered)
        try refuses("not_admitted", "an unanswered question refuses the caller") { _ = try fresh.hello(first) }
        try expect(!fresh.settings.declined, "an unanswered question is not a decline")
        fresh.answer(.confirmed)
        try refuses("not_admitted", "a hello within 10 minutes of an unanswered question") { _ = try fresh.hello(fresh.connect(romeApp: false)) }
        try expect(fresh.reasons.count == 1, "the hello limit counts for the whole helper")
        fresh.advance(10 * 60)
        try expect(try fresh.hello(fresh.connect(romeApp: false))["via"] as? String == "any_caller" && fresh.reasons.count == 2,
                   "the first hello of a new connection asks and is admitted on confirmation")

        // Revoking demotes connections admitted through Allow any caller.
        let ticket = try fresh.call(first)
        let romeApp = fresh.connect(romeApp: true)
        _ = try fresh.broker.allowAnyCaller(romeApp, on: false)
        try expect(ticket.gate.endReason == "not_admitted" && fresh.executors.last?.ended == true,
                   "revoking ends the lease of a caller admitted through it")
        try refuses("not_admitted", "the demoted caller's next call") { _ = try fresh.call(first) }
        try refuses("not_admitted", "a demoted caller's hello does not ask after a revoke") { _ = try fresh.hello(fresh.connect(romeApp: false)) }
        try expect(fresh.reasons.count == 2, "revoking does not raise a question")
    }

    func leases() throws {
        let access = AccessFixture()
        let first = access.connect(romeApp: true)
        let second = access.connect(romeApp: true)
        let ticket = try access.call(first)
        try expect(access.broker.status.leaseActive && access.run(ticket) == nil, "the first window call starts a lease")
        try expect(try access.broker.state(second)["lease"] as? String == "active", "the state shows the active lease")
        for (caller, chat) in [(second, "chat-1"), (first, "chat-2"), (second, "chat-2")] {
            let failure = refusal { _ = try access.call(caller, chat: chat) }
            try expect(failure?.code == "busy" && failure?.details.isEmpty == true,
                       "another connection or chat gets busy and nothing about the holder")
        }
        try expect(try access.call(first).gate === ticket.gate, "the holder keeps its lease across calls")
        try expect(try access.broker.release(second, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: access.broker.stopMark))["released"] as? Bool == false,
                   "another connection cannot release the holder's lease")
        try refuses("binding_not_found", "unbind from another connection") {
            _ = try access.broker.heldLease(second, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: access.broker.stopMark))
        }
        try expect(try access.broker.release(first, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: access.broker.stopMark))["released"] as? Bool == true &&
                   ticket.gate.endReason == "released" && access.executors[0].ended, "the holder releases its lease")
        try expect(access.run(ticket)?.code == "lease_ended", "an operation of a released lease does not run")
        try refuses("binding_not_found", "unbind never starts a lease") {
            _ = try access.broker.heldLease(second, LeaseClaim(chat: "chat-2", turn: "", message: "", mark: access.broker.stopMark))
        }
        try expect(!access.broker.status.leaseActive, "unbind left the slot free")
        let next = try access.call(second, chat: "chat-2")
        try expect(next.gate !== ticket.gate, "a second chat gets the slot once the lease ends")
    }

    func stopMarks() throws {
        let access = AccessFixture()
        let rome = access.connect(romeApp: true)
        let other = access.connect(romeApp: true)
        let script = access.connect(romeApp: false)
        let before = access.broker.stopMark
        let ticket = try access.call(rome)
        access.broker.stop()
        let after = access.broker.stopMark
        try expect(after != before && ticket.gate.endReason == "stopped", "Stop sets a new mark and ends the lease")
        let events = access.events(rome)
        try expect(events.contains { $0["event"] as? String == "lease_ended" && $0["chat"] as? String == "chat-1" && $0["reason"] as? String == "stopped" } &&
                   events.contains { $0["event"] as? String == "stop_mark" && $0["mark"] as? String == after },
                   "the holder hears that its lease ended and the new mark")
        try expect(access.events(other).map { $0["event"] as? String } == ["stop_mark"] && access.events(script).isEmpty,
                   "every admitted connection hears the new mark, and an unadmitted one hears nothing")
        // A stale mark is reported before the notice of the ended lease, whichever method the holder calls.
        try refuses("stopped", "the holder's next call with the mark from before the Stop") { _ = try access.call(rome, mark: before) }
        try refuses("stopped", "the holder's unbind with the mark from before the Stop") {
            _ = try access.broker.heldLease(rome, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: before))
        }
        try expect(try access.call(rome, mark: after).gate !== ticket.gate, "the stale mark replaced the notice of the Stop")
        _ = try access.broker.release(rome, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: after))
        let lateStop = AccessFixture()
        let holder = lateStop.connect(romeApp: true)
        let early = lateStop.broker.stopMark
        _ = try lateStop.call(holder)
        lateStop.broker.stop()
        try refuses("stopped", "an unbind with the old mark after Stop") {
            _ = try lateStop.broker.heldLease(holder, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: early))
        }
        // The chat takes the lease again after the person's next message. A late release from before the Stop ends nothing.
        let renewed = try lateStop.call(holder, message: "message-2")
        for (mark, code) in [(early, "stopped"), ("", "restarted"), ("never-issued", "restarted")] {
            try refuses(code, "a release carrying \(mark.isEmpty ? "no" : "a stale") mark") {
                _ = try lateStop.broker.release(holder, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: mark))
            }
        }
        try expect(renewed.gate.endReason == nil && lateStop.broker.status.leaseActive, "a stale release leaves the new lease running")
        try expect(try lateStop.broker.release(holder, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: lateStop.broker.stopMark))["released"] as? Bool == true &&
                   renewed.gate.endReason == "released", "a release with the current mark ends the lease")
        // A connection demoted while the mark changed hears the current mark when it is admitted again.
        let readmit = AccessFixture(settings: HelperSettings(allowAnyCaller: true))
        let romeCaller = readmit.connect(romeApp: true)
        let cli = readmit.connect(romeApp: false)
        _ = try readmit.broker.allowAnyCaller(romeCaller, on: false)
        readmit.broker.stop()
        let missed = readmit.broker.stopMark
        try expect(!readmit.events(cli).contains { $0["mark"] as? String == missed }, "a demoted connection does not hear the mark")
        readmit.answer(.confirmed)
        _ = try readmit.broker.allowAnyCaller(romeCaller, on: true)
        try expect(readmit.events(cli).contains { $0["event"] as? String == "stop_mark" && $0["mark"] as? String == missed },
                   "a readmitted connection hears the mark it missed")
        try refuses("stopped", "a call carrying the previous mark") { _ = try access.call(rome, mark: before) }
        try refuses("stopped", "another chat whose message came before the Stop") { _ = try access.call(other, chat: "chat-2", mark: before) }
        try expect(try access.call(rome, mark: after).gate !== ticket.gate, "a call carrying the current mark gets a lease")

        let restarted = AccessFixture(items: access.items)
        let caller = restarted.connect(romeApp: true)
        try expect(restarted.broker.stopMark != after && restarted.broker.stopMark != before, "a helper start sets a new mark")
        for mark in [after, before, ""] {
            try refuses("restarted", "a mark the restarted helper never issued") { _ = try restarted.call(caller, mark: mark) }
        }
        try expect(try restarted.hello(caller)["stopMark"] as? String == restarted.broker.stopMark, "hello carries the current mark")
        _ = try restarted.call(caller)
    }

    func leaseLimits() throws {
        let hour: TimeInterval = 3600, minute: TimeInterval = 60
        let access = AccessFixture()
        let rome = access.connect(romeApp: true)
        var ticket = try access.call(rome)
        for _ in 0..<3 {
            access.advance(20 * minute)
            try expect(access.run(try access.call(rome), "observe") == nil, "observing keeps the lease")
        }
        _ = try access.broker.release(rome, LeaseClaim(chat: "chat-1", turn: "", message: "", mark: access.broker.stopMark))
        ticket = try access.call(rome)
        for _ in 0..<8 {
            access.advance(20 * minute)
            access.broker.tick()
            try expect(access.run(try access.call(rome), "act") == nil, "acting keeps the lease within the cap")
        }
        access.advance(4 * hour - access.now + 10_000)
        access.broker.tick()
        try expect(ticket.gate.endReason == "session_expired", "releasing and taking the lease again does not restart the cap")
        try refuses("lease_ended", "the expired lease is reported once") { _ = try access.call(rome) }
        try refuses("capped", "the same message cannot start a lease after the cap") { _ = try access.call(rome) }
        let steered = try access.call(rome, message: "message-2")
        try expect(steered.gate.endReason == nil, "a newer guardian message starts a lease and restarts the cap")

        // A newer message taken in while the lease is held restarts that lease's cap, so the older cap ends nothing.
        let steering = AccessFixture()
        let holder = steering.connect(romeApp: true)
        let first = try steering.call(holder)
        steering.advance(minute)
        try expect(steering.run(try steering.call(holder, message: "message-2"), "observe") == nil, "the holder brings a newer message")
        for _ in 0..<11 {
            steering.advance(20 * minute)
            steering.broker.tick()
            try expect(steering.run(try steering.call(holder, message: "message-2"), "observe") == nil, "observing keeps the lease")
        }
        steering.advance(20 * minute)
        steering.broker.tick()
        try expect(first.gate.endReason == "session_expired", "the cap counts from the newer message, not from a fresh lease after it")
        try refuses("lease_ended", "the expired lease is reported once") { _ = try steering.call(holder, message: "message-2") }
        try refuses("capped", "the newer message cannot start another four hours") { _ = try steering.call(holder, message: "message-2") }

        let idle = AccessFixture()
        let caller = idle.connect(romeApp: true)
        let lease = try idle.call(caller)
        idle.advance(20 * minute)
        try expect(idle.run(try idle.call(caller, "observe")) == nil, "the holder observes")
        for wait in [10.0, 10.0] {
            idle.advance(wait * minute)
            _ = idle.run(try idle.call(caller, "windows"), "windows")
        }
        idle.broker.tick()
        try expect(lease.gate.endReason == nil, "a successful observe counts as activity")
        idle.advance(9 * minute)
        _ = idle.run(try idle.call(caller, "windows"), "windows")
        idle.advance(1 * minute)
        idle.broker.tick()
        try expect(lease.gate.endReason == "session_expired", "30 minutes without observe or act end the lease, even while polling")
        try refuses("lease_ended", "the idle end is reported once") { _ = try idle.call(caller) }
        try expect(try idle.call(caller).gate !== lease.gate, "the same turn can start a lease again after the idle limit")

        let failed = AccessFixture()
        let failing = failed.connect(romeApp: true)
        let held = try failed.call(failing)
        failed.advance(29 * minute)
        _ = failed.broker.finishWindowCall(held, method: "act", error: Failure("window_unavailable"))
        failed.advance(2 * minute)
        failed.broker.tick()
        try expect(held.gate.endReason == "session_expired", "a failed action is not activity")

        // The fresh process of an execution handoff answers a failure as a frame, not an error.
        let forwarded = AccessFixture()
        let forwarding = forwarded.connect(romeApp: true)
        let kept = try forwarded.call(forwarding)
        forwarded.advance(29 * minute)
        try expect(forwarded.broker.finishWindowCall(kept, method: "act", succeeded: false, error: nil) == nil,
                   "a forwarded failure frame is sent unchanged")
        forwarded.advance(2 * minute)
        forwarded.broker.tick()
        try expect(kept.gate.endReason == "session_expired", "a failure forwarded from an execution handoff is not activity")
    }

    func leaseEnds() throws {
        let access = AccessFixture()
        let rome = access.connect(romeApp: true)
        func check(_ reason: String, chat: String, _ trigger: () throws -> Void) throws {
            let ticket = try access.call(rome, chat: chat)
            try trigger()
            try expect(ticket.gate.endReason == reason && access.executors.last?.ended == true, "the lease ends with \(reason)")
            try expect(access.events(rome).contains { $0["event"] as? String == "lease_ended" && $0["reason"] as? String == reason },
                       "the holder hears the \(reason) end")
        }
        try check("sleep", chat: "b") { access.broker.sleep() }
        let failure = refusal { _ = try access.call(rome, chat: "b") }
        try expect(failure?.code == "lease_ended" && failure?.reason == "sleep", "the next call fails once with the reason")
        try expect(access.run(try access.call(rome, chat: "b")) == nil, "the same turn starts a lease again after sleep")
        _ = try access.broker.release(rome, LeaseClaim(chat: "b", turn: "", message: "", mark: access.broker.stopMark))
        try check("permission_lost", chat: "c") {
            access.missing = ["screen_recording"]
            access.broker.checkPermissions()
        }
        access.missing = []
        let lost = try access.call(rome, chat: "d")
        let reported = access.broker.finishWindowCall(lost, method: "act", error: Failure("accessibility_permission_required"))
        try expect(reported?.code == "lease_ended" && reported?.reason == "permission_lost" && lost.gate.endReason == "permission_lost",
                   "an operation that finds a permission missing ends the lease and reports it")
        try expect(try access.call(rome, chat: "d").gate !== lost.gate, "that end was reported once, with the operation")
        _ = try access.broker.release(rome, LeaseClaim(chat: "d", turn: "", message: "", mark: access.broker.stopMark))
        let gone = access.connect(romeApp: true)
        let dropped = try access.call(gone, chat: "e")
        access.broker.disconnect(gone)
        try expect(dropped.gate.endReason == "disconnected" && !access.broker.status.leaseActive, "a disconnect ends the lease")

        // The connection closes while an act waits on the window worker, before the reader thread disconnects it.
        let open = OSAllocatedUnfairLock(initialState: true)
        let closing = access.connect(romeApp: true, live: { open.withLock { $0 } })
        let queued = try access.call(closing, "act", chat: "f")
        open.withLock { $0 = false }
        let refused = access.run(queued, "act")
        try expect(refused?.code == "lease_ended" && refused?.reason == "disconnected" &&
                   access.executors.last?.dispatched == 0 && access.executors.last?.ended == true &&
                   !access.broker.status.leaseActive, "a queued act after the connection closed sends no input")
        try expect(access.events(closing).isEmpty, "a closed connection is not told its lease ended")
        open.withLock { $0 = true }
        let watched = try access.call(closing, chat: "g")
        open.withLock { $0 = false }
        access.broker.tick()
        try expect(watched.gate.endReason == "disconnected" && !access.broker.status.leaseActive,
                   "the watchdog ends the lease of a closed connection while no operation runs")
    }

    func permissionGate() throws {
        let access = AccessFixture()
        let rome = access.connect(romeApp: true)
        access.missing = ["screen_recording"]
        let first = refusal { _ = try access.call(rome) }
        try expect(first?.code == "needs_system_permission" && first?.details["missing"] == .strings(["screen_recording"]) &&
                   first?.details["guideOpened"] == .bool(true) && access.guides == 1,
                   "a missing permission opens the guide for a call that would start a lease")
        let retry = refusal { _ = try access.call(rome) }
        try expect(retry?.details["guideOpened"] == .bool(true) && access.guides == 1, "the guide opens once per lease attempt")
        _ = refusal { _ = try access.call(rome, message: "message-2") }
        try expect(access.guides == 2, "a new guardian message is a new lease attempt")
        access.missing = []
        let holder = try access.call(rome, chat: "holder")
        access.missing = ["accessibility"]
        let busy = refusal { _ = try access.call(rome, chat: "other") }
        try expect(busy?.details["guideOpened"] == .bool(false) && access.guides == 2,
                   "a call that would get busy does not open the guide")
        let lost = refusal { _ = try access.call(rome, chat: "holder") }
        try expect(lost?.code == "lease_ended" && lost?.reason == "permission_lost" && holder.gate.endReason == "permission_lost",
                   "the holder's call ends its lease when a permission is missing")
        access.missing = ["accessibility", "screen_recording"]
        try expect(try access.broker.openGuide(rome)["opened"] as? Bool == true && access.guides == 3,
                   "an admitted caller can open the guide")
    }

    func blockedRefusals() throws {
        let access = AccessFixture()
        let rome = access.connect(romeApp: true)
        var window: UInt32 = 100
        for bundle in BlockedApps.bundles.sorted() + ["com.rome.desktop.helper"] {
            window += 1
            access.window(window, bundle: bundle)
            try refuses("blocked_app", "binding a window of \(bundle)") { _ = try access.call(rome, "bind", ["window": window]) }
        }
        access.window(1, bundle: BlockedApps.systemSettings, pane: .privacy)
        access.window(2, bundle: BlockedApps.systemSettings, pane: .other)
        access.window(3, bundle: "com.google.Chrome", addresses: ["https://app.romeos.cc/chat/1"])
        access.window(4, bundle: "com.google.Chrome", addresses: ["https://example.com"])
        access.window(5, bundle: "com.apple.Safari", addresses: ["https://rome.example.org/"])
        try refuses("blocked_app", "System Settings on Privacy & Security") { _ = try access.call(rome, "bind", ["window": 1]) }
        try refuses("blocked_app", "a browser on Rome Cloud") { _ = try access.call(rome, "bind", ["window": 3]) }
        try expect(!access.broker.status.leaseActive, "a blocked window never starts a lease")
        let open = try access.call(rome, "bind", ["window": 4])
        try expect(access.run(open, "bind") == nil, "another site in the same browser is open")
        _ = try access.call(rome, "bind", ["window": 5])
        _ = try access.call(rome, "bind", origin: "https://rome.example.org", ["window": 2])
        try refuses("blocked_app", "a page on an instance origin a lease named") { _ = try access.call(rome, "bind", ["window": 5]) }
        try refuses("blocked_app", "a blocked app is reported before busy") {
            _ = try access.call(access.connect(romeApp: true), "bind", chat: "other", ["window": 3])
        }

        let executor = FakeExecutor(gate: LeaseGate(), failure: Failure("blocked_app"))
        let ticket = LeaseTicket(holder: Holder(connection: rome, chat: "chat-1"), gate: executor.gate, executor: executor)
        try expect(access.run(ticket)?.code == "blocked_app" && executor.gate.endReason == nil,
                   "a window that turns blocked during a lease is refused without ending the lease")
    }

    // A real socket server with injected peers.
    func transport() throws {
        var template = Array("/private/tmp/rome-native.XXXXXX".utf8CString)
        let root = try template.withUnsafeMutableBufferPointer { buffer in
            guard let base = buffer.baseAddress, let temporary = mkdtemp(base) else { throw Failure("self-test: mkdtemp") }
            return String(cString: temporary)
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        let home = try require(canonicalPath(root), "canonical home")
        try expect(chmod(home, 0o755) == 0 && symlink(home, home + "/alias") == 0, "make an alias")
        try rejects("unsafe_state_directory") { _ = try StateDirectory(home) }
        try rejects("unsafe_state_directory") { _ = try StateDirectory(home + "/alias") }

        let (state, lock) = try RuntimeDirectory.prepare(home: home)
        defer { close(lock) }
        var info = stat()
        try expect(lstat(home + "/.rome-computer-use/run", &info) == 0 && info.st_mode & 0o7777 == 0o700 && info.st_uid == getuid(),
                   "the run directory is private to the user")
        try rejects("helper_running") { _ = try RuntimeDirectory.prepare(home: home) }
        let linked = home + "/linked"
        try expect(mkdir(linked, 0o700) == 0 && mkdir(linked + "/target", 0o700) == 0 &&
                   mkdir(linked + "/.rome-computer-use", 0o700) == 0 &&
                   symlink(linked + "/target", linked + "/.rome-computer-use/run") == 0, "make a symlinked run directory")
        try rejects("unsafe_state_directory") { _ = try RuntimeDirectory.prepare(home: linked) }
        let shared = home + "/shared"
        try expect(mkdir(shared, 0o700) == 0 && mkdir(shared + "/.rome-computer-use", 0o777) == 0 &&
                   chmod(shared + "/.rome-computer-use", 0o777) == 0, "make a writable base")
        try rejects("unsafe_state_directory") { _ = try RuntimeDirectory.prepare(home: shared) }

        let listener = try Listener(state: state)
        try expect(lstat(state.path + "/helper.sock", &info) == 0 && info.st_mode & 0o7777 == 0o600, "the socket is private")
        let access = AccessFixture()
        // The test connects one peer at a time. Each connection takes the next plan.
        let plans = OSAllocatedUnfairLock<[(uidShift: uid_t, romeApp: Bool)]>(initialState: [])
        let current = OSAllocatedUnfairLock<Bool>(initialState: false)
        let worker = DispatchQueue(label: "self-test.window")
        let server = HelperServer(listener: listener, broker: access.broker, worker: worker,
            credentials: { fd in
                guard let credentials = Peer.credentials(fd) else { return nil }
                let plan = plans.withLock { $0.isEmpty ? (uidShift: 0, romeApp: false) : $0.removeFirst() }
                current.withLock { $0 = plan.romeApp }
                return Peer.Credentials(uid: credentials.uid + plan.uidShift, gid: credentials.gid, pid: credentials.pid,
                                        token: credentials.token)
            }, admit: { fd in
                let romeApp = current.withLock { $0 }
                return (try? Peer.read(fd, signed: false)).map { ($0, romeApp) }
            })
        let finished = DispatchSemaphore(value: 0)
        Thread {
            server.run()
            finished.signal()
        }.start()

        func connect(uidShift: uid_t = 0, romeApp: Bool = false) throws -> Int32 {
            plans.withLock { $0.append((uidShift, romeApp)) }
            let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
            var timeout = timeval(tv_sec: 3, tv_usec: 0)
            var noSignal: Int32 = 1
            guard fd >= 0, try socketAddress(state.path + "/helper.sock", { Darwin.connect(fd, $0, $1) }) == 0,
                  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout))) == 0,
                  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal))) == 0
            else { throw Failure("self-test: connect") }
            return fd
        }
        func send(_ fd: Int32, _ message: [String: Any]) throws { try sendBytes(fd, Wire.frame(message)) }
        func receive(_ fd: Int32) throws -> [String: Any] {
            let header = try readBytes(fd, count: 8)
            let (length, binary) = try Wire.lengths(header, request: false)
            return try decode(header + readBytes(fd, count: length + binary)).0
        }
        func closed(_ fd: Int32) -> Bool {
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            return poll(&event, 1, 3_000) > 0 && recv(fd, &byte, 1, MSG_DONTWAIT) == 0
        }
        func code(_ reply: [String: Any]) -> String? { (reply["error"] as? [String: Any])?["code"] as? String }
        let hello: [String: Any] = ["v": 2, "id": "h", "method": "hello",
                                    "params": ["protocol": 2, "caller": ["kind": "cli", "version": "0.2.0"]]]

        let stranger = try connect(uidShift: 1)
        defer { close(stranger) }
        try send(stranger, hello)
        try expect(closed(stranger) && access.reasons.isEmpty, "a peer of another user is closed without a reply")

        let script = try connect()
        defer { close(script) }
        try send(script, hello)
        let refused = try receive(script)
        try expect(refused["v"] as? Int == 2 && refused["id"] as? String == "h" && code(refused) == "not_admitted" &&
                   access.reasons.count == 1, "a program that is not the Rome app is refused while Allow any caller is off")
        for method in ["state", "windows", "frobnicate", "open_permission_guide"] {
            try send(script, ["v": 2, "id": method, "method": method])
            let reply = try receive(script)
            try expect(code(reply) == "not_admitted" && (reply["error"] as? [String: Any])?.count == 1,
                       "an unadmitted \(method) learns nothing")
        }
        try send(script, ["v": 1, "id": "old", "method": "hello", "params": [:]])
        let old = try receive(script)
        try expect(old["id"] as? String == "old" && code(old) == "upgrade_required" &&
                   (old["error"] as? [String: Any])?["update"] as? String == "caller" && closed(script),
                   "an old caller gets upgrade_required and the connection closes")

        let rome = try connect(romeApp: true)
        defer { close(rome) }
        try send(rome, hello)
        try expect(try receive(rome)["result"].flatMap { ($0 as? [String: Any])?["via"] as? String } == "rome_app",
                   "the Rome app is admitted")
        try send(rome, ["v": 2, "id": "w", "method": "windows", "params": ["lease": access.lease()]])
        try expect((try receive(rome)["result"] as? [String: Any])?["dispatched"] as? Bool == true,
                   "a window call runs on the worker and answers on the connection")
        try send(rome, ["v": 2, "id": "u", "method": "frobnicate"])
        try expect(code(try receive(rome)) == "method_unavailable", "an admitted caller learns an unknown method")
        access.broker.stop()
        let first = try receive(rome), second = try receive(rome)
        let events = Set([first, second].compactMap { $0["event"] as? String })
        try expect(events == ["lease_ended", "stop_mark"], "events reach the connection without a request")

        // An act waits on the busy window worker while its caller goes away.
        let leaving = try connect(romeApp: true)
        try send(leaving, hello)
        _ = try receive(leaving)
        let hold = DispatchSemaphore(value: 0)
        worker.async { hold.wait() }
        try send(leaving, ["v": 2, "id": "q", "method": "act", "params": ["lease": access.lease(chat: "queued")]])
        let deadline = DispatchTime.now() + .seconds(3)
        while !access.broker.status.leaseActive, DispatchTime.now() < deadline { usleep(5_000) }
        let queued = try require(access.executors.last, "the queued act starts a lease")
        close(leaving)
        hold.signal()
        worker.sync {}
        try expect(queued.dispatched == 0 && queued.gate.endReason == "disconnected" && !access.broker.status.leaseActive,
                   "a queued act after the caller disconnected sends no input")

        access.answer(.confirmed)
        try send(rome, ["v": 2, "id": "a", "method": "allow_any_caller", "params": ["on": true]])
        try expect((try receive(rome)["result"] as? [String: Any])?["allowAnyCaller"] as? Bool == true,
                   "the Rome app turns Allow any caller on")
        let admitted = try connect()
        defer { close(admitted) }
        try send(admitted, hello)
        try expect((try receive(admitted)["result"] as? [String: Any])?["via"] as? String == "any_caller",
                   "a program is admitted after the person confirms Allow any caller")
        try sendBytes(admitted, Data([0, 4, 0, 1, 0, 0, 0, 0]))
        try expect(code(try receive(admitted)) == "frame_limit" && closed(admitted), "an oversized frame closes the connection")
        let future = try connect(romeApp: true)
        defer { close(future) }
        try send(future, ["v": 3, "id": "new", "method": "hello"])
        try expect((try receive(future)["error"] as? [String: Any])?["update"] as? String == "helper" && closed(future),
                   "a newer caller is told to update the helper")

        try execPeer(executable: ProcessIdentity.read(getpid()).executable, state: state)

        listener.removeSocket()
        try expect(finished.wait(timeout: .now() + .seconds(3)) == .success, "the server stops when its socket is removed")
    }

    // A peer that execs another program keeps the socket but not its identity.
    private func execPeer(executable: String, state: StateDirectory) throws {
        try expect(mkdir(state.path + "-exec", 0o700) == 0, "create the exec fixture directory")
        let side = try Listener(state: StateDirectory(state.path + "-exec"))
        defer { side.removeSocket() }
        let command = Pipe(), ready = Pipe()
        let child = Process()
        child.executableURL = URL(fileURLWithPath: executable)
        child.arguments = ["--self-test-exec-peer", side.state.path + "/helper.sock"]
        child.standardInput = command
        child.standardOutput = ready
        try child.run()
        defer {
            if child.isRunning { kill(child.processIdentifier, SIGKILL) }
            child.waitUntilExit()
        }
        func marker(_ expected: UInt8) throws {
            let fd = ready.fileHandleForReading.fileDescriptor
            var event = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            try expect(poll(&event, 1, 3_000) > 0 && (try readBytes(fd, count: 1)) == Data([expected]), "exec fixture reaches phase \(expected)")
        }
        try marker(1)
        let fd = try require(side.next(waiting: 3_000), "accept the exec fixture")
        let peer = try Peer.read(fd, signed: false)
        let connection = try Connection(fd: fd, listener: side, peer: peer)
        try connection.verify()
        try command.fileHandleForWriting.write(contentsOf: Data([1]))
        try marker(2)
        try rejects("process_identity_changed") { try connection.verify() }
        child.waitUntilExit()
        try expect(child.terminationStatus == 0, "the inherited socket observes the server closing it")
    }

    // The Node client in the build script's test talks to this server over a real socket.
    static func serveFixture(path: String, fixture: String) throws -> Never {
        let items = MemoryKeychainItems()
        let store = SettingsStore(accessGroup: SettingsStore.accessGroup, items: items)
        switch fixture {
        case "any-caller": try store.write(HelperSettings(allowAnyCaller: true))
        case "closed": break
        default: throw Failure("invalid_request")
        }
        let broker = AccessBroker(AccessBroker.Environment(
            store: store, authenticate: { _ in .declined }, permissions: HelperPermissions(checks: .headless),
            makeExecutor: { FakeExecutor(gate: $0, failure: Failure("desktop_disabled")) }, blockedTarget: { _, _ in false }))
        let listener = try Listener(state: StateDirectory(path))
        let worker = DispatchQueue(label: "rome.computer-use.window")
        let running = serve(listener: listener, broker: broker, worker: worker) { fd in
            (try? Peer.read(fd, signed: false)).map { ($0, false) }
        }
        withExtendedLifetime(running) { dispatchMain() }
    }

    func terminationPolicy() throws {
        let loginWindow = "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow"
        let privacyExtension = "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex/Contents/MacOS/SecurityPrivacyExtension"
        let systemSettings = "/System/Applications/System Settings.app/Contents/MacOS/System Settings"
        let quits = OSAllocatedUnfairLock(initialState: 0)
        let replies = OSAllocatedUnfairLock(initialState: [Bool]())
        func reply(_ event: NSAppleEventDescriptor?, sender: String? = nil, screenRecording: Bool = true) -> NSApplication.TerminateReply {
            TerminationPolicy.reply(for: event, senderPID: { _ in sender == nil ? nil : 4242 },
                                    executablePath: { $0 == 4242 ? sender : nil }, checkScreenRecording: { screenRecording },
                                    schedule: { $0() }, replyTerminate: { answer in replies.withLock { $0.append(answer) } },
                                    onQuit: { quits.withLock { $0 += 1 } })
        }
        func outcome() -> (quits: Int, replies: [Bool]) {
            defer { quits.withLock { $0 = 0 }; replies.withLock { $0 = [] } }
            return (quits.withLock { $0 }, replies.withLock { $0 })
        }
        for reason in [nil, OSType(kAELogOut), OSType(kAEReallyLogOut), OSType(kAERestart), OSType(kAEShutDown)] as [OSType?] {
            let quit = NSAppleEventDescriptor(eventClass: AEEventClass(kCoreEventClass), eventID: AEEventID(kAEQuitApplication),
                                              targetDescriptor: nil, returnID: AEReturnID(kAutoGenerateReturnID),
                                              transactionID: AETransactionID(kAnyTransactionID))
            if let reason { quit.setAttribute(NSAppleEventDescriptor(enumCode: reason), forKeyword: AEKeyword(kAEQuitReason)) }
            for sender in [nil, "/usr/bin/osascript", loginWindow] as [String?] {
                try expect(reply(quit, sender: sender) == .terminateLater && outcome() == (1, []),
                           "a quit from \(sender ?? "an unknown sender") ends the helper")
            }
            for sender in [privacyExtension, systemSettings] {
                try expect(reply(quit, sender: sender) == .terminateLater && outcome() == (0, [false]),
                           "Quit & Reopen from \(sender) is cancelled while a fresh probe confirms Screen Recording")
                try expect(reply(quit, sender: sender, screenRecording: false) == .terminateLater && outcome() == (1, []),
                           "Quit & Reopen from \(sender) ends the helper when Screen Recording is missing")
            }
        }
        try expect(reply(nil) == .terminateLater && outcome() == (1, []), "a quit without an event ends the helper")
    }

    func handoff() throws {
        var template = Array("/private/tmp/rome-handoff.XXXXXX".utf8CString)
        let root = try template.withUnsafeMutableBufferPointer { buffer in
            guard let base = buffer.baseAddress, let temporary = mkdtemp(base) else { throw Failure("self-test: mkdtemp") }
            return String(cString: temporary)
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        let path = try require(canonicalPath(root), "canonical handoff root") + "/execution"
        try expect(mkdir(path, 0o700) == 0, "create a private handoff directory")
        let listener = try Listener(state: StateDirectory(path))
        var pair: [Int32] = [-1, -1]
        try expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0, "connect the execution fixture")
        let client = pair[1]
        defer { close(client) }
        let peer = try Peer.read(pair[0], signed: false)
        try rejects("peer_rejected") { try peer.requireSameHelper() }
        let channel = try Connection(fd: pair[0], listener: listener, peer: peer)
        func greet(trusted: Bool, recording: Bool) throws {
            try sendBytes(client, ExecutionHandoff.greeting)
            try ExecutionHandoff.acceptGreeting(on: channel) {
                try ExecutionHandoff.checkAccess(DesktopAccess(), trusted: trusted, recording: recording, console: true)
            }
        }
        try rejects("accessibility_permission_required") { try greet(trusted: false, recording: true) }
        try rejects("screen_recording_permission_required") { try greet(trusted: true, recording: false) }
        try greet(trusted: true, recording: true)
        try expect(try readBytes(client, count: 1) == Data([1]), "the fresh process acknowledges both grants")

        let execution = ExecutionHandoff(channel: channel, listener: listener)
        let gate = LeaseGate()
        let origins: Set<BlockedOrigin> = [try require(BlockedOrigin("https://rome.example.org:8443"), "origin")]
        let request = try Wire.frame(["v": 2, "id": "test", "method": "windows"])
        let response = try Wire.reply("test", result: ["windows": []])
        try sendBytes(client, Data([ExecutionHandoff.Status.succeeded.rawValue]) + Data(count: 4) + response)
        let forwarded = try execution.execute(Data(request.dropFirst(8)), origins: origins, gate: gate)
        let header = try readBytes(client, count: 8)
        let (length, _) = try Wire.lengths(header, request: true)
        let sent = try JSONSerialization.jsonObject(with: readBytes(client, count: length)) as? [String: Any]
        try expect(forwarded.frame == response && forwarded.succeeded && sent?["method"] as? String == "windows" &&
                   sent?["blockedOrigins"] as? [String] == ["https://rome.example.org:8443"],
                   "the private socket forwards the request with the blocked origins and returns the framed reply")
        let blocked = try Wire.failure("test", "blocked_app")
        try sendBytes(client, Data([ExecutionHandoff.Status.failed.rawValue]) + Data(count: 4) + blocked)
        let refused = try execution.execute(Data(request.dropFirst(8)), origins: [], gate: gate)
        try expect(refused.frame == blocked && !refused.succeeded, "a failure the fresh process answered is forwarded as a failure")
        _ = try readBytes(client, count: Wire.lengths(readBytes(client, count: 8), request: true).0)
        try sendBytes(client, Data([ExecutionHandoff.Status.permissionMissing.rawValue]) + Data(count: 4) +
                      Wire.failure("test", "accessibility_permission_required"))
        try rejects("accessibility_permission_required") { _ = try execution.execute(Data(request.dropFirst(8)), origins: [], gate: gate) }
        let (second, _) = try Wire.lengths(readBytes(client, count: 8), request: true)
        _ = try readBytes(client, count: second)
        gate.end("stopped")
        try rejects("lease_ended") { _ = try execution.execute(Data(request.dropFirst(8)), origins: [], gate: gate) }

        // Ending the lease closes the private socket at once, and the fresh process releases a pressed button.
        let childPeer = try Peer.read(client, signed: false)
        let childChannel = try Connection(fd: dup(client), peer: childPeer, intact: { true })
        let finished = DispatchGroup()
        finished.enter()
        let watchdog = ExecutionHandoff.watchParent(childChannel, until: finished)
        defer { watchdog.cancel(); finished.leave() }
        let dragRequest = try Wire.frame(["v": 2, "id": "drag", "method": "act",
                                          "params": ["action": "drag", "x": 1, "y": 1, "toX": 2, "toY": 2]])
        let drag = try require(WindowInput(action: "drag", args: Request.parse(Data(dragRequest.dropFirst(8))).params!), "drag fixture")
        let target = WindowRow(id: 1, pid: getpid(), bounds: CGRect(x: 0, y: 0, width: 10, height: 10))
        var phases: [String] = []
        try rejects("connection_closed") {
            try drag.execute(window: target, locate: { $0 }, lookupKey: { _, _ in nil }, send: { _, events in
                try childChannel.verify()
                if events.first?.type == .leftMouseDown {
                    phases.append("down")
                    execution.stop()
                    let deadline = DispatchTime.now() + .seconds(1)
                    while (try? childChannel.checkLive()) != nil, DispatchTime.now() < deadline { usleep(10_000) }
                }
            }, release: { if $0.type == .leftMouseUp { phases.append("up") } })
        }
        try expect(phases == ["down", "up"], "a closed handoff releases the drag before the process exits")
    }
}
#endif
