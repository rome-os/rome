import Foundation
import os

let personalDataLog = Logger(subsystem: "cc.romeos.mobile", category: "PersonalData")

// Runs one source's syncs: one at a time, triggers that arrive meanwhile
// merged into one follow-up, a throttle on the foreground and on each type
// HealthKit names, batches with caps, and a backoff after a failure. A sync
// reads nothing while the phone is locked (Health is encrypted then) or
// while sync is off, and stops all retries once the session is over, until
// the guardian signs in again.

/// What the engine says while it works, for the Health page's status line.
struct SyncActivity: Equatable, Sendable {
    var running = false
    /// The month the backfill is reading.
    var historyMonth: Date?
}

/// The settings the engine reads at the start of every sync.
struct SyncSwitches: Equatable, Sendable {
    var enabled: Bool
}

actor SyncEngine {
    static let maxItems = 1000
    static let maxBytes = 512 * 1024
    static let foregroundThrottle: TimeInterval = 15 * 60
    /// How often an observer may read one type's changes.
    static let typeThrottle: TimeInterval = 15 * 60
    /// How long HealthKit's first callback of a wake waits for the others.
    static let observerGather: TimeInterval = 3
    /// How long a background wake may send before it stops cleanly.
    static let backgroundBudget: TimeInterval = 25

    private let source: any PersonalDataSource
    private let target: @Sendable () async -> PersonalDataTarget?
    private let log: SyncLogging
    private let origin: @Sendable () async -> PersonalDataEnvelope.Origin?
    /// The device connection that reads the same data live, named on every batch.
    private let connectionId: @Sendable () async -> String?
    private let switches: @Sendable () async -> SyncSwitches
    private let protectedData: @Sendable () async -> Bool
    private let now: @Sendable () -> Date
    private let random: @Sendable () -> Double
    private let pause: @Sendable (TimeInterval) async throws -> Void
    private let onActivity: @Sendable (SyncActivity) async -> Void
    private let onLogged: @Sendable (SyncLogEntry) async -> Void
    private let gather: TimeInterval

    private var running = false
    private var pending: Set<SyncTrigger> = []
    private var pendingScope = SyncScope.empty
    /// Callers waiting for the follow-up run, by id: a background caller
    /// stops waiting when its budget runs out.
    private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    /// Callers waiting for the engine to go idle (`quiesce`).
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []
    /// Goes up on every Off, Delete and sign-out: a run started under
    /// an older generation stops before its next read or batch, and keeps
    /// nothing it read.
    private var generation = 0
    /// When the last run that read every type began, for the foreground throttle.
    private var lastRunAt: Date?
    /// When the last run that read every type in full began.
    private var lastFullReadAt: Date?
    /// When a run that named it last read each type.
    private var lastRead: [String: Date] = [:]
    /// Types an observer named that no run has read since, each with the
    /// count of namings when it was last named. Kept as they arrive, so a
    /// merge into a run that does not go loses none, and one named again
    /// while a run reads it stays owed.
    private var owed: [String: Int] = [:]
    private var namings = 0
    /// Reads the owed types once their throttle is over.
    private var catchUpTask: Task<Void, Never>?
    private var failures = 0
    private var retryAt: Date?
    private var retryTask: Task<Void, Never>?
    /// The session is over: only the guardian can fix it, so nothing retries.
    private(set) var signedOut = false

    init(
        source: any PersonalDataSource,
        target: @escaping @Sendable () async -> PersonalDataTarget?,
        log: SyncLogging,
        origin: @escaping @Sendable () async -> PersonalDataEnvelope.Origin?,
        connectionId: @escaping @Sendable () async -> String? = { nil },
        switches: @escaping @Sendable () async -> SyncSwitches,
        protectedData: @escaping @Sendable () async -> Bool,
        now: @escaping @Sendable () -> Date = { Date() },
        random: @escaping @Sendable () -> Double = { Double.random(in: 0..<1) },
        pause: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
        onActivity: @escaping @Sendable (SyncActivity) async -> Void = { _ in },
        onLogged: @escaping @Sendable (SyncLogEntry) async -> Void = { _ in },
        gather: TimeInterval = 0
    ) {
        self.source = source
        self.target = target
        self.log = log
        self.origin = origin
        self.connectionId = connectionId
        self.switches = switches
        self.protectedData = protectedData
        self.now = now
        self.random = random
        self.pause = pause
        self.onActivity = onActivity
        self.onLogged = onLogged
        self.gather = gather
    }

    /// 30 s, doubling to 6 h, scattered by 0.75 to 1.25.
    static func backoff(attempt: Int, random: Double) -> TimeInterval {
        min(6 * 3600, 30 * pow(2, Double(min(attempt, 10)))) * (0.75 + random * 0.5)
    }

    /// Asks for a sync and returns when one that covers it has run. A sync
    /// asked for while one runs joins the next run, which serves every
    /// trigger that waited. `scope`: the types whose changes it reads.
    /// `budget`: seconds a background wake may take.
    func sync(_ trigger: SyncTrigger, scope: SyncScope = .all, budget: TimeInterval? = nil) async {
        // One deadline for the whole wake, follow-up runs included.
        let deadline = budget.map { now().addingTimeInterval($0) }
        if case .types(let named) = scope {
            for type in named {
                namings += 1
                owed[type] = namings
            }
        }
        if running {
            pending.insert(trigger)
            pendingScope = pendingScope.union(scope)
        } else {
            running = true
            // The engine owns the run, so a caller with a deadline stops
            // waiting at it (HealthKit's completion is never held past the
            // wake), while the run itself stops at its next step.
            Task { await self.drive(trigger, scope: scope, deadline: deadline) }
        }
        await waitForFollowUp(until: deadline)
    }

    /// Runs syncs until no trigger waits, then lets every waiter go.
    private func drive(_ trigger: SyncTrigger, scope: SyncScope, deadline: Date?) async {
        var triggers: Set<SyncTrigger> = [trigger]
        var scope = scope
        if trigger == .observer, gather > 0 {
            // HealthKit calls each type's observer on its own, moments apart:
            // the first waits for the rest, so one run reads them all.
            let before = generation
            try? await pause(gather)
            // Off, Delete or sign-out meanwhile: what came before it does
            // not run, and what came after does.
            if generation != before {
                triggers = []
                scope = .empty
            }
            triggers.formUnion(pending)
            scope = scope.union(pendingScope)
            pending = []
            pendingScope = .empty
        }
        while !triggers.isEmpty {
            // A follow-up the guardian is waiting on is not held to a background budget.
            let limit = triggers.isSubset(of: [.observer, .retry]) ? deadline : nil
            await run(Self.lead(triggers), served: triggers, scope: scope, deadline: limit)
            triggers = pending
            scope = pendingScope
            pending = []
            pendingScope = .empty
        }
        running = false
        let held = waiters
        waiters = [:]
        for waiter in held.values { waiter.resume() }
        let idle = idleWaiters
        idleWaiters = []
        for waiter in idle { waiter.resume() }
    }

    /// Waits for the run that serves this caller; a caller with a deadline
    /// stops waiting there, so a background wake never outlasts its time.
    private func waitForFollowUp(until deadline: Date?) async {
        let id = UUID()
        if let deadline {
            let delay = max(0, deadline.timeIntervalSince(now()))
            let pause = pause
            Task { [weak self] in
                try? await pause(delay)
                await self?.release(id)
            }
        }
        await withCheckedContinuation { waiters[id] = $0 }
    }

    private func release(_ id: UUID) {
        waiters.removeValue(forKey: id)?.resume()
    }

    /// Stops what runs and waits until nothing does: Off, Delete and sign-out
    /// call it first, so no batch reaches the Rome after they act
    /// and no late confirmation brings old progress back.
    func quiesce() async {
        generation += 1
        pending = []
        pendingScope = .empty
        owed = [:]
        catchUpTask?.cancel()
        catchUpTask = nil
        cancelRetries()
        guard running else { return }
        await withCheckedContinuation { idleWaiters.append($0) }
    }

    /// The trigger a merged run is named after: what the guardian asked for wins.
    private static func lead(_ triggers: Set<SyncTrigger>) -> SyncTrigger {
        for trigger in [SyncTrigger.manual, .backfill, .foreground, .retry, .observer] where triggers.contains(trigger) { return trigger }
        return .observer
    }

    /// The guardian signed in again: the next sync may try.
    func signedIn() {
        signedOut = false
        retryAt = nil
        failures = 0
    }

    /// Sync was turned off or reset: no retry waits.
    func cancelRetries() {
        retryTask?.cancel()
        retryTask = nil
        retryAt = nil
        failures = 0
    }

    // MARK: One run

    /// Why a run stops before it has read everything.
    private struct Stop: Error {}

    /// Throws `Stop` when the run may not read or send any more: sync was
    /// turned off, the generation moved on, or time is up.
    private func checkGoing(_ generation: Int, deadline: Date?) async throws {
        let state = await switches()
        guard state.enabled, generation == self.generation else { throw Stop() }
        if let deadline, now() >= deadline { throw Stop() }
    }

    private func run(_ trigger: SyncTrigger, served: Set<SyncTrigger>, scope: SyncScope, deadline: Date?) async {
        var scope = scope
        // What was named by now is what this run can cover.
        let seen = namings
        let state = await switches()
        guard state.enabled else { return }
        let myGeneration = generation
        let started = now()
        let asked = served.contains(.manual) || served.contains(.backfill)
        // A retry owes the whole failed run: a foreground it joined does not throttle it.
        if trigger == .foreground, !asked, !served.contains(.retry), let lastRunAt, started.timeIntervalSince(lastRunAt) < Self.foregroundThrottle {
            // The foreground waits its turn; the types an observer named do not.
            guard !owed.isEmpty else { return }
            scope = .empty
        }
        if !asked, let retryAt, started < retryAt { return }
        // Only the guardian can end these: a background wake does not try.
        if signedOut, !served.contains(.manual), !served.contains(.foreground) { return }
        var entry = SyncLogEntry(seq: 0, time: started, trigger: trigger, outcome: .ok)
        guard await protectedData() else {
            entry.outcome = .skipped
            entry.errorCode = "locked"
            await finish(entry)
            return
        }
        guard let target = await target(), let origin = await origin() else {
            // No Rome open yet, as when HealthKit's observers fire at launch:
            // the next sync finds one. Sign-out turns sync off, so this is
            // never an ended session. Only Sync now says so.
            if served.contains(.manual) {
                entry.outcome = .skipped
                entry.errorCode = "no_instance"
                await finish(entry)
            }
            return
        }
        if case .types = scope {
            let due = Set(owed.keys).filter { type in readAt(type).map { started.timeIntervalSince($0) >= Self.typeThrottle } ?? true }
            scheduleCatchUp(after: started)
            guard !due.isEmpty else { return }
            scope = .types(due)
        } else {
            // Counted only once a Rome was there to sync with.
            lastRunAt = started
        }
        await onActivity(SyncActivity(running: true, historyMonth: await source.historyCursor()))
        do {
            try await source.beginRun(trigger: trigger, scope: scope, instanceId: target.instanceId, now: started)
            var index = 0
            while true {
                try await checkGoing(myGeneration, deadline: deadline)
                guard let chunk = try await source.nextChunk() else { break }
                if chunk.kind == .backfill { entry.history = true }
                await onActivity(SyncActivity(running: true, historyMonth: chunk.historyMonth))
                let sent = try await send(chunk, origin: origin, trigger: trigger, backend: target.backend, index: &index, entry: &entry, generation: myGeneration, deadline: deadline)
                // Off or Delete meanwhile: the chunk is not kept, so
                // a reset that follows is never undone by it.
                try await checkGoing(myGeneration, deadline: nil)
                await source.confirm(chunk, unsupported: sent.unsupported, committed: sent.committed)
                for (type, count) in chunk.counts { entry.types[type] = Self.merged(entry.types[type], count) }
                if !sent.unsupported.isEmpty { entry.outcome = .partial }
            }
            if entry.rejected > 0, entry.outcome == .ok { entry.outcome = .partial }
            if case .types(let read) = scope {
                for type in read {
                    lastRead[type] = started
                    if let named = owed[type], named <= seen { owed[type] = nil }
                }
            } else {
                lastFullReadAt = started
                owed = owed.filter { $0.value > seen }
            }
            if owed.isEmpty {
                catchUpTask?.cancel()
                catchUpTask = nil
            }
            failures = 0
            retryAt = nil
            signedOut = false
        } catch is Stop {
            entry.outcome = .interrupted
        } catch let failure as PersonalDataFailure {
            fail(&entry, failure, trigger: trigger)
        } catch let failure as SourceReadFailure {
            entry.outcome = .error
            entry.errorCode = failure.code
        } catch HealthReadError.locked {
            entry.outcome = .skipped
            entry.errorCode = "locked"
        } catch is CancellationError {
            entry.outcome = .interrupted
        } catch HealthReadError.unavailable {
            entry.outcome = .error
            entry.errorCode = "health_unavailable"
        } catch {
            // Never a value: HealthKit's errors name a type or a reason.
            personalDataLog.error("sync failed reading Health: \(String(describing: error), privacy: .public)")
            entry.outcome = .error
            entry.errorCode = "health_failed"
        }
        entry.durationMs = Int(now().timeIntervalSince(started) * 1000)
        await onActivity(SyncActivity())
        await finish(entry)
    }

    private func finish(_ entry: SyncLogEntry) async {
        let written = await log.append(entry)
        await onLogged(written)
    }

    private func fail(_ entry: inout SyncLogEntry, _ failure: PersonalDataFailure, trigger: SyncTrigger) {
        entry.outcome = .error
        switch failure {
        case .signedOut, .noInstance:
            entry.errorCode = "signed_out"
            signedOut = true
            cancelRetries()
        case .rateLimited(let after):
            entry.errorCode = "rate_limited"
            scheduleRetry(after: after)
        case .retryable(let code):
            entry.errorCode = code == "network" ? "network" : "server"
            scheduleRetry(after: nil)
        case .refused(let status, let code):
            // The same batch would be refused again: logged, not retried, and
            // the anchors stay, so the data is sent again with the next sync.
            entry.errorCode = code ?? "http_\(status)"
        }
    }

    /// Refusals that hold a type's progress back.
    static let heldBack: Set<String> = ["unknown_type", "type_cap"]

    private func scheduleRetry(after seconds: TimeInterval?) {
        let delay = seconds ?? Self.backoff(attempt: failures, random: random())
        failures += 1
        retryAt = now().addingTimeInterval(delay)
        retryTask?.cancel()
        let pause = pause
        retryTask = Task { [weak self] in
            do { try await pause(delay) } catch { return }
            await self?.retry()
        }
    }

    private func retry() async {
        retryTask = nil
        retryAt = nil
        await sync(.retry)
    }

    /// An owed type still inside its throttle is read once the throttle is
    /// over, even when HealthKit names it no more.
    private func scheduleCatchUp(after started: Date) {
        let ends = owed.keys.compactMap { readAt($0)?.addingTimeInterval(Self.typeThrottle) }.filter { $0 > started }
        guard let first = ends.min() else { return }
        catchUpTask?.cancel()
        let pause = pause
        let delay = first.timeIntervalSince(started)
        catchUpTask = Task { [weak self] in
            do { try await pause(delay) } catch { return }
            await self?.catchUp()
        }
    }

    /// When a run last read the type's changes, alone or with every type.
    private func readAt(_ type: String) -> Date? {
        [lastRead[type], lastFullReadAt].compactMap { $0 }.max()
    }

    private func catchUp() async {
        catchUpTask = nil
        await sync(.observer, scope: .empty)
    }

    // MARK: Sending

    /// Sends a chunk in batches, one after the other. The type marks go with
    /// the last batch, so the Rome counts a type as synced only once it has
    /// all of it, and so do a snapshot's windows: a type with an item refused
    /// in any batch commits none, and the Rome keeps its last snapshot.
    /// Returns the types the Rome does not know, and those whose snapshot it committed.
    private func send(
        _ chunk: SyncChunk, origin: PersonalDataEnvelope.Origin, trigger: SyncTrigger, backend: any PersonalDataBackend,
        index: inout Int, entry: inout SyncLogEntry, generation: Int, deadline: Date?
    ) async throws -> (unsupported: Set<String>, committed: Set<String>) {
        let batches = Self.batches(chunk)
        var unsupported = Set<String>()
        var committed = Set<String>()
        // Types an earlier batch had an item refused for. The Rome withholds
        // a type's mark only for refusals in the same request, so the last
        // batch leaves out these marks itself: a type is synced only once
        // the Rome has all of it.
        var incomplete = Set<String>()
        let connectionId = await connectionId()
        for (number, batch) in batches.enumerated() {
            // Before every request: a long chunk stops as soon as sync is
            // off or deleted, or the wake's time is up.
            try await checkGoing(generation, deadline: deadline)
            let last = number == batches.count - 1
            let envelope = PersonalDataEnvelope(
                source: source.id, origin: origin, connectionId: connectionId,
                batch: .init(id: UUID().uuidString.lowercased(), trigger: trigger.rawValue, index: index, last: last),
                types: last ? chunk.marks.filter { !incomplete.contains($0.type) } : [],
                snapshot: chunk.snapshot.map { Self.envelope($0, committing: last ? incomplete : nil) },
                upserts: batch.upserts, deletes: batch.deletes.map { .init(key: $0) }
            )
            index += 1
            let reply = try await backend.ingest(envelope)
            entry.batches += 1
            entry.inserted += reply.inserted ?? 0
            entry.updated += reply.updated ?? 0
            entry.unchanged += reply.unchanged ?? 0
            entry.deleted += reply.deleted ?? 0
            committed.formUnion(reply.committed ?? [])
            for rejected in reply.rejected ?? [] {
                entry.rejected += 1
                // A type the Rome does not know, or one it holds the most of
                // (`type_cap`), keeps its anchor and its mark: the phone never
                // says the Rome has readings it refused. It is left out until
                // Sync now tries it again.
                guard let index = rejected.index, index < batch.upserts.count else { continue }
                incomplete.insert(batch.upserts[index].type)
                if let code = rejected.code, Self.heldBack.contains(code) {
                    unsupported.insert(batch.upserts[index].type)
                }
            }
        }
        return (unsupported, committed)
    }

    /// A snapshot as a batch carries it: the windows only on the last batch
    /// (`committing` the types left out), the id alone on the others.
    static func envelope(_ snapshot: SyncChunk.Snapshot, committing incomplete: Set<String>?) -> PersonalDataEnvelope.Snapshot {
        var wire = PersonalDataEnvelope.Snapshot(id: snapshot.id, readAt: WireTime.precise(snapshot.readAt))
        if let incomplete {
            wire.windows = snapshot.windows.keys.sorted().filter { !incomplete.contains($0) }.compactMap { type in
                snapshot.windows[type].map { .init(type: type, start: WireTime.string($0.start), end: WireTime.string($0.end)) }
            }
        }
        return wire
    }

    /// At most `maxItems` items and about `maxBytes` of JSON per request. A
    /// chunk with nothing to send but its marks is one empty batch.
    static func batches(_ chunk: SyncChunk) -> [(upserts: [PersonalDataPoint], deletes: [String])] {
        var batches: [(upserts: [PersonalDataPoint], deletes: [String])] = []
        var upserts: [PersonalDataPoint] = []
        var deletes: [String] = []
        var bytes = 0
        func flush() {
            batches.append((upserts, deletes))
            upserts = []
            deletes = []
            bytes = 0
        }
        for point in chunk.upserts {
            let size = (try? PersonalDataClient.encoder.encode(point).count) ?? 300
            if upserts.count + deletes.count >= maxItems || bytes + size > maxBytes { flush() }
            upserts.append(point)
            bytes += size + 1
        }
        for key in chunk.deletes {
            let size = key.utf8.count + 10
            if upserts.count + deletes.count >= maxItems || bytes + size > maxBytes { flush() }
            deletes.append(key)
            bytes += size
        }
        if !upserts.isEmpty || !deletes.isEmpty || batches.isEmpty && !chunk.marks.isEmpty { flush() }
        return batches
    }

    private static func merged(_ old: SyncTypeCount?, _ new: SyncTypeCount) -> SyncTypeCount {
        guard let old else { return new }
        return SyncTypeCount(
            items: old.items + new.items,
            start: [old.start, new.start].compactMap { $0 }.min(),
            end: [old.end, new.end].compactMap { $0 }.max()
        )
    }
}
