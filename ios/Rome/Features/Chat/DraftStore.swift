import Foundation
import SwiftUI

/// What the guardian left in a chat's composer.
struct Draft: Equatable, Sendable {
    var text: String
    var photos: [ComposerImage]
    /// A reply that did not get through: the message it was for. Nil for
    /// anything typed with no reply picked.
    var reply: ReplyTarget? = nil
    /// Comments on selected text that were waiting for the send.
    var comments: [CommentDraft] = []

    /// Nothing worth keeping: no text, photo or comment.
    var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && photos.isEmpty && comments.isEmpty }
}

/// A message the guardian has in a chat's transcript, to tell whether an
/// unsent slot in fact got through. The server stores a message under the
/// `inputId` it was sent with, so the ids match.
struct SentMessage: Sendable {
    let id: String
    let text: String
    let date: Date
}

/// One draft per chat of one instance, kept on this phone only.
///
/// Each chat has a live slot, saved a moment after each edit, and a slot per
/// message being sent, removed once the server takes it. A send that fails,
/// or is cut off when the app is killed, comes back into the composer the
/// next time the chat opens: unsent slots always merge into the live one,
/// oldest first, and from then on the live slot is the only draft. Photos and
/// files are kept beside the text, in Application Support, not backed up.
///
/// All disk work runs on one serial queue, in the order it was asked for, so
/// a late save can never bring back a draft that was sent or discarded. Disk
/// work for an account that has since ended does nothing, so nothing comes
/// back after the sign-out wipe either.
@MainActor
final class DraftStore {
    let root: URL
    let instance: String
    let account: AccountStamp
    /// Sends of this session still going or failed: their bubble is on
    /// screen, so they are not handed back as a draft too.
    private var unsettled: Set<String> = []
    /// The latest composer of each chat not yet written.
    private var pending: [String: Draft] = [:]
    private var debounce: [String: Task<Void, Never>] = [:]
    private let disk: DraftDisk

    nonisolated static let saveDelay: Duration = .milliseconds(300)

    nonisolated static var defaultRoot: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appending(path: "Drafts", directoryHint: .isDirectory)
    }

    init(root: URL = DraftStore.defaultRoot, instance: String, account: AccountStamp = .unchecked) {
        self.root = root
        self.instance = instance
        self.account = account
        disk = DraftDisk(account: account)
    }

    // MARK: Reading

    /// The chat's draft. Unsent slots merge into it, oldest first, except
    /// ones whose message is already in `transcript`; photos past four stay
    /// in a kept slot for later. Photos decode off the main actor.
    func load(chat: String, transcript: [SentMessage] = []) async -> Draft? {
        if let draft = pending[chat] { return draft }
        let folder = folder(chat)
        let others = Self.isBlank(chat) ? blankFolders(except: chat) : []
        let skip = unsettled
        let root = root
        return await disk.value(nil) {
            Self.restore(into: folder, adopting: others, skip: skip, transcript: transcript, root: root)
        }
    }

    // MARK: Writing

    /// Keeps the composer as it is, with the message it replies to;
    /// written a moment later, and an empty one clears the live slot. Only
    /// the newest content of a chat is written.
    func save(chat: String, text: String, photos: [ComposerImage], reply: ReplyTarget? = nil, comments: [CommentDraft] = []) {
        pending[chat] = Draft(text: text, photos: photos, reply: reply, comments: comments)
        debounce[chat]?.cancel()
        debounce[chat] = Task { [weak self] in
            try? await Task.sleep(for: Self.saveDelay)
            guard !Task.isCancelled else { return }
            self?.commit(chat)
        }
    }

    /// Writes every pending save now, and waits for the disk.
    func flush() async {
        for chat in Array(pending.keys) { commit(chat) }
        await disk.value(()) {}
    }

    /// A message is going out: kept until `delivered`. `fromComposer`: it
    /// came out of the composer just now, so the live slot is gone at once,
    /// with no debounce in between that a kill could cut off.
    func sending(chat: String, inputId: String, text: String, photos: [ComposerImage], fromComposer: Bool = false, reply: ReplyTarget? = nil, comments: [CommentDraft] = []) {
        unsettled.insert(inputId)
        let folder = folder(chat)
        let slot = folder.appending(path: "sending-\(Self.safe(inputId))", directoryHint: .isDirectory)
        let live = folder.appending(path: "live", directoryHint: .isDirectory)
        if fromComposer {
            debounce[chat]?.cancel()
            debounce[chat] = nil
            pending[chat] = nil
        }
        let root = root
        disk.run {
            if fromComposer { try? FileManager.default.removeItem(at: live) }
            // With the reply it was for, so a relaunch takes it back there.
            Self.write(slot, text: text, photos: photos, root: root, reply: reply, comments: comments)
        }
    }

    /// A blank chat's start failed: its message goes back into the chat's
    /// live slot, never deleted. If the guardian has left the chat, the next
    /// blank chat takes it in.
    func takeBack(chat: String, inputId: String) {
        unsettled.remove(inputId)
        let folder = folder(chat)
        let slot = folder.appending(path: "sending-\(Self.safe(inputId))", directoryHint: .isDirectory)
        let root = root
        disk.run {
            guard let message = Self.read(slot) else { return }
            let live = folder.appending(path: "live", directoryHint: .isDirectory)
            let draft = Self.merged([Self.read(live), message].compactMap { $0 })
            Self.write(live, text: draft.text, photos: ComposerImage.fitting(draft.photos).taken, root: root, comments: draft.comments)
            FileManager.default.createFile(atPath: folder.appending(path: Self.adoptMarker).path(percentEncoded: false), contents: nil)
            try? FileManager.default.removeItem(at: slot)
        }
    }

    /// The server took the message, or the composer took it back.
    func delivered(chat: String, inputId: String) {
        unsettled.remove(inputId)
        let folder = folder(chat)
        let slot = folder.appending(path: "sending-\(Self.safe(inputId))", directoryHint: .isDirectory)
        disk.run {
            try? FileManager.default.removeItem(at: slot)
            Self.removeIfEmpty(folder)
        }
    }

    /// A chat's drafts go by another id: what was kept under `from` moves to
    /// `to`, unless `to` holds drafts of its own.
    func move(chat from: String, to: String) {
        guard from != to else { return }
        if let draft = pending.removeValue(forKey: from), pending[to] == nil { pending[to] = draft }
        debounce[from]?.cancel()
        debounce[from] = nil
        let source = folder(from), target = folder(to)
        disk.run {
            let manager = FileManager.default
            guard manager.fileExists(atPath: source.path(percentEncoded: false)),
                  !manager.fileExists(atPath: target.path(percentEncoded: false))
            else { return }
            try? manager.moveItem(at: source, to: target)
        }
    }

    // MARK: Resends

    /// The chat's resends: a stored message the instance did not take, by
    /// its id, and the `inputId` of the new copy sent in its place.
    func resends(chat: String) async -> [String: String] {
        let file = folder(chat).appending(path: Self.resendsFile)
        return await disk.value([:]) {
            guard let data = try? Data(contentsOf: file) else { return [:] }
            return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
        }
    }

    /// Adds a resend pair, merged into what the file holds, never replacing
    /// it: pairs a cold launch has not read yet stay.
    func recordResend(chat: String, original: String, copy: String) {
        updateResends(chat: chat) { $0[original] = copy }
    }

    /// Forgets the pairs whose copy is `copy`.
    func forgetResend(chat: String, copy: String) {
        updateResends(chat: chat) { pairs in pairs = pairs.filter { $0.value != copy } }
    }

    /// Reads, changes and writes the chat's pairs in one step on the disk
    /// queue, after any read or write asked for before it.
    private func updateResends(chat: String, _ change: @escaping @Sendable (inout [String: String]) -> Void) {
        let folder = folder(chat)
        let file = folder.appending(path: Self.resendsFile)
        let root = root
        disk.run {
            var pairs = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
            change(&pairs)
            if pairs.isEmpty {
                try? FileManager.default.removeItem(at: file)
                Self.removeIfEmpty(folder)
                return
            }
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            Self.excludeFromBackup(root)
            try? JSONEncoder().encode(pairs).write(to: file, options: .atomic)
        }
    }

    nonisolated private static let resendsFile = "resends.json"

    /// Drops everything the chat holds: a blank chat left without sending.
    func discard(chat: String) {
        debounce[chat]?.cancel()
        debounce[chat] = nil
        pending[chat] = nil
        let folder = folder(chat)
        disk.run { try? FileManager.default.removeItem(at: folder) }
    }

    /// At start: blank topic chats lose their live drafts. A blank chat's
    /// first message, cut off while the chat was being made, stays for the
    /// next blank chat to take back.
    func discardBlankChats() {
        let folders = blankFolders(except: nil)
        disk.run {
            for folder in folders where !Self.adoptable(folder) {
                try? FileManager.default.removeItem(at: folder.appending(path: "live", directoryHint: .isDirectory))
                Self.removeIfEmpty(folder)
            }
        }
    }

    /// The draft key of a blank topic chat, before it exists on the server.
    nonisolated static let blankPrefix = "new-"
    nonisolated static func blankChat(_ key: UUID) -> String { blankPrefix + key.uuidString }
    nonisolated static func isBlank(_ chat: String) -> Bool { chat.hasPrefix(blankPrefix) }

    /// The draft instance of demo data and of a Rome on this Mac: never
    /// swept by Rome Cloud's list.
    nonisolated static let demoInstance = "demo"
    nonisolated static func localInstance(_ host: String) -> String { "local-" + host }

    /// Sign-out: every instance's drafts.
    nonisolated static func removeAll(root: URL = defaultRoot) {
        try? FileManager.default.removeItem(at: root)
    }

    /// Drafts of instances the account no longer has. Demo and local drafts stay.
    nonisolated static func removeInstances(keeping hosts: Set<String>, root: URL = defaultRoot) {
        let kept = Set(hosts.map(safe)).union([safe(demoInstance)])
        let localPrefix = safe(localInstance(""))
        for dir in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        where !kept.contains(dir.lastPathComponent) && !dir.lastPathComponent.hasPrefix(localPrefix) {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    // MARK: Plumbing

    private func commit(_ chat: String) {
        debounce[chat]?.cancel()
        debounce[chat] = nil
        guard let draft = pending.removeValue(forKey: chat) else { return }
        let folder = folder(chat)
        let live = folder.appending(path: "live", directoryHint: .isDirectory)
        let root = root
        disk.run {
            if draft.isEmpty {
                try? FileManager.default.removeItem(at: live)
                Self.removeIfEmpty(folder)
            } else {
                Self.write(live, text: draft.text, photos: draft.photos, root: root, reply: draft.reply, comments: draft.comments)
            }
        }
    }

    private func folder(_ chat: String) -> URL {
        instanceFolder.appending(path: Self.safe(chat), directoryHint: .isDirectory)
    }

    private var instanceFolder: URL {
        root.appending(path: Self.safe(instance), directoryHint: .isDirectory)
    }

    private func blankFolders(except chat: String?) -> [URL] {
        let own = chat.map(Self.safe)
        let prefix = Self.safe(Self.blankPrefix)
        return ((try? FileManager.default.contentsOfDirectory(at: instanceFolder, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.lastPathComponent.hasPrefix(prefix) && $0.lastPathComponent != own }
    }

    private struct Manifest: Codable {
        var text: String
        var photos: [UUID]
        /// The names of the `photos` that are other files, by id. Absent
        /// when there are none, and in drafts from before them.
        var files: [String: String]?
        /// Absent for a message that replies to none.
        var reply: ReplyTarget?
        /// Absent for a draft with no comments, and in drafts from before them.
        var comments: [CommentDraft]?
    }

    /// A blank chat's folder holding a failed start's message for the next one.
    nonisolated private static let adoptMarker = "adopt"

    nonisolated private static func adoptable(_ folder: URL) -> Bool {
        FileManager.default.fileExists(atPath: folder.appending(path: adoptMarker).path(percentEncoded: false))
    }

    /// Texts joined by a blank line, photos and comments in order.
    nonisolated private static func merged(_ drafts: [Draft]) -> Draft {
        let texts = drafts.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return Draft(text: texts.joined(separator: "\n\n"), photos: drafts.flatMap(\.photos), comments: drafts.flatMap(\.comments))
    }

    /// The reply a merged draft goes back to: only when everything in it
    /// replied to that one message.
    nonisolated static func reply(of drafts: [Draft]) -> ReplyTarget? {
        let parts = drafts.filter { !$0.isEmpty }
        guard let first = parts.first?.reply, parts.allSatisfy({ $0.reply == first }) else { return nil }
        return first
    }

    /// The live draft with every unsent slot merged in, oldest first.
    nonisolated private static func restore(into folder: URL, adopting others: [URL], skip: Set<String>, transcript: [SentMessage], root: URL) -> Draft? {
        let live = folder.appending(path: "live", directoryHint: .isDirectory)
        let own = read(live)
        // Another blank chat's failed start, left for this one.
        let adopted = others.filter(adoptable).map { $0.appending(path: "live", directoryHint: .isDirectory) }
        let slots = (([folder] + others)
            .flatMap { (try? FileManager.default.contentsOfDirectory(at: $0, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] }
            .filter { $0.lastPathComponent.hasPrefix("sending-") }
            .filter { !skip.contains(String($0.lastPathComponent.dropFirst(8))) } + adopted)
            .sorted { modified($0) < modified($1) }
        // Comments past the most a message takes go to a slot of their own
        // even with nothing to merge, so the composer never drops them.
        guard !slots.isEmpty || !CommentDraft.fitting(own?.comments ?? []).rest.isEmpty else { return own }
        var drafts = own.map { [$0] } ?? []
        for slot in slots {
            defer { try? FileManager.default.removeItem(at: slot) }
            guard let draft = read(slot), !gotThrough(slot, transcript: transcript) else { continue }
            drafts.append(draft)
        }
        for other in others {
            if adoptable(other) { try? FileManager.default.removeItem(at: other.appending(path: adoptMarker)) }
            removeIfEmpty(other)
        }
        let all = merged(drafts)
        guard !all.isEmpty else {
            try? FileManager.default.removeItem(at: live)
            removeIfEmpty(folder)
            return nil
        }
        let photos = ComposerImage.fitting(all.photos)
        let comments = CommentDraft.fitting(all.comments)
        let draft = Draft(text: all.text, photos: photos.taken, reply: reply(of: drafts), comments: comments.taken)
        write(live, text: draft.text, photos: draft.photos, root: root, reply: draft.reply, comments: draft.comments)
        // Photos past four, and comments past the most a message takes, wait
        // in their own slot for the next draft.
        if !photos.rest.isEmpty || !comments.rest.isEmpty {
            let kept = folder.appending(path: "sending-kept-\(UUID().uuidString)", directoryHint: .isDirectory)
            write(kept, text: "", photos: photos.rest, root: root, comments: comments.rest)
        }
        return draft
    }

    /// The server has the message already (the reply to the POST got lost):
    /// it stores the message under the slot's `inputId`.
    nonisolated private static func gotThrough(_ slot: URL, transcript: [SentMessage]) -> Bool {
        guard slot.lastPathComponent.hasPrefix("sending-") else { return false }
        let id = String(slot.lastPathComponent.dropFirst(8))
        return transcript.contains { $0.id == id }
    }

    nonisolated private static func write(_ slot: URL, text: String, photos: [ComposerImage], root: URL, reply: ReplyTarget? = nil, comments: [CommentDraft] = []) {
        let manager = FileManager.default
        do {
            try manager.createDirectory(at: slot, withIntermediateDirectories: true)
            excludeFromBackup(root)
            let wanted = Set(photos.map(fileName))
            for file in try manager.contentsOfDirectory(atPath: slot.path(percentEncoded: false)) where file != "draft.json" && !wanted.contains(file) {
                try? manager.removeItem(at: slot.appending(path: file))
            }
            // Only new photos are written; typing rewrites the small manifest.
            for photo in photos {
                let kept = slot.appending(path: fileName(photo))
                guard !manager.fileExists(atPath: kept.path(percentEncoded: false)) else { continue }
                if let file = photo.file { try manager.copyItem(at: file.url, to: kept) } else { try photo.data.write(to: kept, options: .atomic) }
            }
            let names = Dictionary(photos.compactMap { photo in photo.file.map { (photo.id.uuidString, $0.name) } }) { first, _ in first }
            let manifest = Manifest(text: text, photos: photos.map(\.id), files: names.isEmpty ? nil : names, reply: reply, comments: comments.isEmpty ? nil : comments)
            try JSONEncoder().encode(manifest).write(to: slot.appending(path: "draft.json"), options: .atomic)
        } catch {
            // A draft that cannot be written is lost, as it was before drafts.
        }
    }

    /// A photo is kept under its id and its type, any other file under its id
    /// alone: its name is in the manifest.
    nonisolated private static func fileName(_ photo: ComposerImage) -> String {
        photo.file == nil ? "\(photo.id.uuidString).\(photo.fileExtension)" : photo.id.uuidString
    }

    nonisolated private static func excludeFromBackup(_ url: URL) {
        var url = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    nonisolated private static func removeIfEmpty(_ dir: URL) {
        if let items = try? FileManager.default.contentsOfDirectory(atPath: dir.path(percentEncoded: false)), items.isEmpty {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    nonisolated private static func read(_ slot: URL) -> Draft? {
        guard let data = try? Data(contentsOf: slot.appending(path: "draft.json")),
              let manifest = try? JSONDecoder().decode(Manifest.self, from: data)
        else { return nil }
        let files = (try? FileManager.default.contentsOfDirectory(atPath: slot.path(percentEncoded: false))) ?? []
        let photos = manifest.photos.compactMap { id -> ComposerImage? in
            if let name = manifest.files?[id.uuidString] {
                return (try? AttachedFile(slot.appending(path: id.uuidString), name: name)).map { ComposerImage(id: id, file: $0) }
            }
            // A draft kept before photos had their own type holds `<id>.jpg`.
            guard let name = files.first(where: { ($0 as NSString).deletingPathExtension == id.uuidString }),
                  let data = try? Data(contentsOf: slot.appending(path: name))
            else { return nil }
            return ComposerImage(id: id, data: data, fileExtension: (name as NSString).pathExtension)
        }
        return Draft(text: manifest.text, photos: photos, reply: manifest.reply, comments: manifest.comments ?? [])
    }

    nonisolated private static func modified(_ url: URL) -> Date {
        (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
    }

    /// A folder name from a host or an id: letters, digits, - and _ stay;
    /// everything else, the dots of "." and ".." included, is percent-encoded.
    nonisolated static func safe(_ name: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        let encoded = name.addingPercentEncoding(withAllowedCharacters: allowed) ?? "_"
        return encoded.isEmpty ? "_" : encoded
    }
}

/// One serial queue for every draft file of a store, and only while its
/// account is signed in.
private final class DraftDisk: @unchecked Sendable {
    private let queue = DispatchQueue(label: "cc.romeos.drafts", qos: .utility)
    private let account: AccountStamp

    init(account: AccountStamp) {
        self.account = account
    }

    func run(_ work: @escaping @Sendable () -> Void) {
        let account = account
        queue.async { account.ifCurrent(work) }
    }

    /// `fallback` once the account has ended.
    func value<T: Sendable>(_ fallback: T, _ work: @escaping @Sendable () -> T) async -> T {
        let account = account
        return await withCheckedContinuation { continuation in
            queue.async {
                var result = fallback
                account.ifCurrent { result = work() }
                continuation.resume(returning: result)
            }
        }
    }
}

/// A chat's drafts, for its transcript store's sends.
struct ChatDrafts {
    let store: DraftStore
    let chat: String
}

extension TranscriptStore {
    /// The guardian's messages, for telling a lost send from one that got through.
    var sentMessages: [SentMessage] {
        messages.filter(\.isUser).map { message in
            let text = message.parts.compactMap(\.textContent).joined(separator: "\n")
            return SentMessage(id: message.id, text: UploadLines.split(text).text, date: message.date)
        }
    }
}

/// Restores a chat's draft into its composer when the chat opens, and saves
/// the composer as it changes.
private struct ComposerDraft: ViewModifier {
    let store: DraftStore
    let chat: String
    @Binding var text: String
    let attachments: ComposerAttachments
    /// The chat's transcript; the restore waits for it to load. Nil for a
    /// blank chat, which has none.
    let transcript: TranscriptStore?
    /// A restored draft was a reply: the reply bar comes back.
    let onReply: ((ReplyTarget) -> Void)?
    /// A prompt to put in the composer, unsent, then cleared. It waits for the
    /// restore, so it never takes the place of a draft still loading.
    let prefill: Binding<String?>
    /// The prompt went in: the composer takes focus.
    let onPrefill: () -> Void
    /// What another app shared, to put after the draft, unsent, then cleared.
    let share: Binding<IncomingShare?>
    /// Comments to add as chips, then cleared, as `prefill` is: Ask Rome on
    /// text selected in an app hands them to the app's app main chat.
    let commentPrefill: Binding<[CommentDraft]?>
    /// Saving waits until the restore ran, so it never writes over the draft
    /// with an empty composer.
    @State private var restored = false

    private var ready: Bool { transcript?.loaded ?? true }

    func body(content: Content) -> some View {
        content
            .task(id: "\(chat)|\(ready)") {
                guard ready, !restored else { return }
                if text.isEmpty && attachments.images.isEmpty,
                   let draft = await store.load(chat: chat, transcript: transcript?.sentMessages ?? []) {
                    // The chat changed or closed while it loaded: this draft is not its.
                    guard !Task.isCancelled else { return }
                    // Typed into while it loaded: what was typed wins.
                    if text.isEmpty && attachments.images.isEmpty {
                        text = draft.text
                        attachments.restore(draft.photos)
                        if let reply = draft.reply { onReply?(reply) }
                        if !draft.comments.isEmpty, transcript?.comments.isEmpty == true { transcript?.setComments(draft.comments) }
                    }
                }
                restored = true
                applyPrefill()
                applyShare()
                applyCommentPrefill()
            }
            .onChange(of: chat) { restored = false }
            .onChange(of: restored, initial: true) { attachments.draftSettled = restored }
            .onChange(of: prefill.wrappedValue) { applyPrefill() }
            .onChange(of: share.wrappedValue) { applyShare() }
            .onChange(of: commentPrefill.wrappedValue) { applyCommentPrefill() }
            .onChange(of: text) { save() }
            .onChange(of: attachments.images.map(\.id)) { save() }
            // Picking or dropping a reply changes what the draft is for.
            .onChange(of: transcript?.quote) { save() }
            .onChange(of: transcript?.comments) { save() }
            .onDisappear {
                save()
                Task { await store.flush() }
            }
    }

    private func applyPrefill() {
        guard restored, let prompt = prefill.wrappedValue else { return }
        prefill.wrappedValue = nil
        text = ComposerPrefill.merged(draft: text, prompt: DeviceLink.plain(prompt))
        onPrefill()
    }

    private func applyShare() {
        guard restored, let shared = share.wrappedValue else { return }
        share.wrappedValue = nil
        if !shared.text.isEmpty { text = ComposerPrefill.merged(draft: text, prompt: DeviceLink.plain(shared.text)) }
        Task { await attachments.add(shared) }
    }

    /// Needs the chat's transcript, which holds the chips: without one, the
    /// comments wait.
    private func applyCommentPrefill() {
        guard restored, let transcript, let comments = commentPrefill.wrappedValue, !comments.isEmpty else { return }
        commentPrefill.wrappedValue = nil
        for comment in comments { transcript.saveComment(comment) }
    }

    private func save() {
        guard restored else { return }
        store.save(chat: chat, text: text, photos: attachments.images, reply: transcript?.quote, comments: transcript?.comments ?? [])
    }
}

extension View {
    /// Keeps the composer's text and photos as the chat's draft, and puts a
    /// `prefill` prompt or a `share` after it and `commentPrefill` comments beside it.
    func composerDraft(_ store: DraftStore, chat: String, text: Binding<String>, attachments: ComposerAttachments, transcript: TranscriptStore?, onReply: ((ReplyTarget) -> Void)? = nil, prefill: Binding<String?> = .constant(nil), commentPrefill: Binding<[CommentDraft]?> = .constant(nil), share: Binding<IncomingShare?> = .constant(nil), onPrefill: @escaping () -> Void = {}) -> some View {
        modifier(ComposerDraft(store: store, chat: chat, text: text, attachments: attachments, transcript: transcript, onReply: onReply, prefill: prefill, onPrefill: onPrefill, share: share, commentPrefill: commentPrefill))
    }
}
