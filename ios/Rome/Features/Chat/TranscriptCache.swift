import Foundation

/// The newest messages of the main Chat and each topic chat, kept on this
/// phone, per instance, so a chat shows its last page at once on the next
/// launch, offline too. Task chats are not kept. Beside them, the lists the
/// instance answered last: the topic chats, the archived ones, the apps and
/// the Agent's name.
///
/// One JSON file per chat in Application Support, not backed up, readable
/// after the first unlock. A copy older than `maxAge`, or written in another
/// format, is thrown away, and so are the copies saved longest ago past
/// `maxChats` and the copy of a chat that is gone. Writes wait a moment and run on one serial queue
/// shared by every instance, so a wipe always lands after the writes before it.
/// A write for an account that has since ended is dropped there, so a late
/// reload never brings a chat back after the wipe. So is a write of a cache
/// made before its instance was removed.
@MainActor
final class TranscriptCache {
    let root: URL
    let instance: String
    let account: AccountStamp
    private var pending: [String: [ChatMessage]] = [:]
    private var debounce: [String: Task<Void, Never>] = [:]
    /// Chats deleted here: a read still on its way never brings one back.
    private var removed: Set<String> = []

    nonisolated static let format = 1
    nonisolated static let keep = 50
    nonisolated static let maxAge: TimeInterval = 30 * 24 * 3600
    nonisolated static let maxChats = 100
    nonisolated static let saveDelay: Duration = .milliseconds(800)
    nonisolated private static let queue = DispatchQueue(label: "cc.romeos.transcripts", qos: .utility)
    /// How often each instance's folder was removed (`removeInstances`), for
    /// every folder a cache was made for. Read and written on `queue` alone.
    nonisolated(unsafe) private static var removals: [String: Int] = [:]
    /// The folder's count when this cache was made: its writes stop once it moves.
    private let removalsAtStart: Int

    nonisolated static var defaultRoot: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appending(path: "Transcripts", directoryHint: .isDirectory)
    }

    init(root: URL = TranscriptCache.defaultRoot, instance: String, account: AccountStamp = .unchecked) {
        self.root = root
        self.instance = instance
        self.account = account
        let folder = Self.key(root.appending(path: DraftStore.safe(instance), directoryHint: .isDirectory))
        removalsAtStart = Self.queue.sync {
            let count = Self.removals[folder] ?? 0
            Self.removals[folder] = count
            return count
        }
    }

    /// Writes `value` on the disk's queue, unless the account has ended or the
    /// instance was removed since this cache was made. Encoded there too, and
    /// before the account's lock is taken: fifty messages take a while.
    /// `trims`: a new file makes the folder drop what is past the limits.
    private func write<Value: Encodable & Sendable>(_ value: Value, to file: URL, trims: Bool = false) {
        let folder = folder, account = account, count = removalsAtStart
        Self.queue.async {
            guard Self.removals[Self.key(folder)] == count, let data = try? JSONEncoder().encode(value) else { return }
            account.ifCurrent {
                Self.prepare(folder)
                let isNew = trims && !FileManager.default.fileExists(atPath: file.path(percentEncoded: false))
                try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                if isNew { Self.trim(folder) }
            }
        }
    }

    /// Runs `work` on the disk's queue, under the same two conditions.
    private func onDisk(_ work: @escaping @Sendable () -> Void) {
        let folder = Self.key(folder), account = account, count = removalsAtStart
        Self.queue.async {
            guard Self.removals[folder] == count else { return }
            account.ifCurrent(work)
        }
    }

    struct Snapshot: Codable, Sendable {
        var format: Int
        var savedAt: Date
        var chatId: String
        var messages: [ChatMessage]
    }

    private struct MainChat: Codable, Sendable {
        var chatId: String
    }

    // MARK: Reading

    /// The chat's kept messages, oldest first; nil when there are none fit to
    /// show. Read and decoded on the disk's queue, never on the main actor.
    func messages(chat: String, now: Date = .now) async -> [ChatMessage]? {
        if let waiting = pending[chat] { return waiting }
        let file = file(chat)
        let snapshot = await withCheckedContinuation { continuation in
            Self.queue.async { continuation.resume(returning: Self.read(file, chat: chat, now: now)) }
        }
        // A save while it read is newer than the file.
        if let waiting = pending[chat] { return waiting }
        guard let snapshot, !snapshot.messages.isEmpty else { return nil }
        return snapshot.messages
    }

    /// Whether rows are kept for the chat, from the file's date alone, which
    /// each save rewrites: only a copy in an older format still turns out unfit.
    func keeps(chat: String, now: Date = .now) -> Bool {
        if pending[chat] != nil { return true }
        guard let saved = (try? file(chat).resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate else { return false }
        return now.timeIntervalSince(saved) < Self.maxAge
    }

    nonisolated private static func read(_ file: URL, chat: String, now: Date) -> Snapshot? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        guard let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data),
              snapshot.format == format, snapshot.chatId == chat,
              now.timeIntervalSince(snapshot.savedAt) < maxAge
        else {
            try? FileManager.default.removeItem(at: file)
            return nil
        }
        return snapshot
    }

    /// The id this person's main chat had last time: a visitor's is their own.
    func mainChat() -> String? {
        let file = folder.appending(path: "main.json")
        return Self.queue.sync {
            (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(MainChat.self, from: $0) }?.chatId
        }
    }

    // MARK: Writing

    /// Keeps the chat's newest `keep` messages; written a moment later.
    func save(chat: String, messages: [ChatMessage]) {
        guard account.isCurrent, !removed.contains(chat) else { return }
        pending[chat] = Array(messages.suffix(Self.keep))
        debounce[chat]?.cancel()
        debounce[chat] = Task { [weak self] in
            try? await Task.sleep(for: Self.saveDelay)
            guard !Task.isCancelled else { return }
            self?.commit(chat)
        }
    }

    func setMainChat(_ chatId: String) {
        guard !chatId.isEmpty else { return }
        write(MainChat(chatId: chatId), to: folder.appending(path: "main.json"))
    }

    /// Writes every waiting save now.
    func flush() {
        for chat in Array(pending.keys) { commit(chat) }
    }

    /// Waits for the disk; tests read after it.
    nonisolated static func settle() {
        queue.sync {}
    }

    private func commit(_ chat: String) {
        debounce[chat]?.cancel()
        debounce[chat] = nil
        guard let messages = pending.removeValue(forKey: chat), account.isCurrent else { return }
        write(Snapshot(format: Self.format, savedAt: .now, chatId: chat, messages: messages), to: file(chat), trims: true)
    }

    // MARK: Lists

    /// A list and the Agent's name, by the file each is kept in.
    enum KeptName: String, CaseIterable {
        case topics = "kept-topics", archivedTopics = "kept-archived", apps = "kept-apps", agentName = "kept-agent-name"
    }

    private struct KeptValue<Value: Codable & Sendable>: Codable, Sendable {
        var format: Int
        var value: Value
    }

    /// The value kept last, however old: each holds one answer of the
    /// instance, replaced by the next. Nil when there is none that decodes.
    func kept<Value: Codable & Sendable>(_ name: KeptName, as type: Value.Type) async -> Value? {
        let file = folder.appending(path: name.rawValue + ".json")
        return await withCheckedContinuation { continuation in
            Self.queue.async {
                let kept = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(KeptValue<Value>.self, from: $0) }
                continuation.resume(returning: kept?.format == Self.format ? kept?.value : nil)
            }
        }
    }

    func keep<Value: Codable & Sendable>(_ value: Value, as name: KeptName) {
        write(KeptValue(format: Self.format, value: value), to: folder.appending(path: name.rawValue + ".json"))
    }

    // MARK: Removing

    /// The chat was deleted: its copy goes, and none is written again.
    func remove(chat: String) {
        removed.insert(chat)
        pending[chat] = nil
        debounce.removeValue(forKey: chat)?.cancel()
        let file = file(chat)
        onDisk { try? FileManager.default.removeItem(at: file) }
    }

    /// Drops the copies of chats not in `chats`, such as one deleted on the
    /// web. A chat with a save waiting stays.
    func prune(keeping chats: Set<String>) {
        let folder = folder, kept = Set(chats.union(pending.keys).map { DraftStore.safe($0) + ".json" })
        onDisk {
            for file in Self.transcripts(in: folder) where !kept.contains(file.lastPathComponent) {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }

    /// The folder's chat copies, without the main chat's id and the lists.
    nonisolated private static func transcripts(in folder: URL) -> [URL] {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        let others = Set(KeptName.allCases.map { $0.rawValue + ".json" } + ["main.json"])
        return files.filter { !others.contains($0.lastPathComponent) }
    }

    /// Drops what is past the limits, for copies no new one ever makes room for.
    func trim() {
        let folder = folder
        onDisk { Self.trim(folder) }
    }

    /// Drops the copies past `maxAge`, then the ones saved longest ago past `maxChats`.
    nonisolated private static func trim(_ folder: URL, now: Date = .now) {
        let dated = transcripts(in: folder).map { file in
            (file: file, saved: (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast)
        }.sorted { $0.saved > $1.saved }
        for (index, copy) in dated.enumerated() where index >= maxChats || now.timeIntervalSince(copy.saved) >= maxAge {
            try? FileManager.default.removeItem(at: copy.file)
        }
    }

    /// Sign-out: every instance's chats.
    nonisolated static func removeAll(root: URL = defaultRoot) {
        queue.sync { try? FileManager.default.removeItem(at: root) }
    }

    /// Chats of instances the account no longer has. Demo and local ones stay.
    nonisolated static func removeInstances(keeping hosts: Set<String>, root: URL = defaultRoot) {
        let kept = Set(hosts.map(DraftStore.safe)).union([DraftStore.safe(DraftStore.demoInstance)])
        let localPrefix = DraftStore.safe(DraftStore.localInstance(""))
        let isGone = { (dir: URL) in !kept.contains(dir.lastPathComponent) && !dir.lastPathComponent.hasPrefix(localPrefix) }
        queue.sync {
            // Those not written yet too: a read under way may still write one.
            for (folder, count) in removals
            where key(URL(filePath: folder).deletingLastPathComponent()) == key(root) && isGone(URL(filePath: folder)) {
                removals[folder] = count + 1
            }
            for dir in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] where isGone(dir) {
                try? FileManager.default.removeItem(at: dir)
            }
        }
    }

    // MARK: Files

    private var folder: URL {
        root.appending(path: DraftStore.safe(instance), directoryHint: .isDirectory)
    }

    /// A folder's path without a trailing slash, however its URL was put together.
    nonisolated private static func key(_ folder: URL) -> String {
        folder.path
    }

    private func file(_ chat: String) -> URL {
        folder.appending(path: DraftStore.safe(chat) + ".json")
    }

    nonisolated private static func prepare(_ folder: URL) {
        guard !FileManager.default.fileExists(atPath: folder.path(percentEncoded: false)) else { return }
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for url in [folder, folder.deletingLastPathComponent()] {
            var url = url
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? url.setResourceValues(values)
        }
    }
}
