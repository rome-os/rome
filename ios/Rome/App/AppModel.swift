import Foundation
import SwiftUI
import Observation
import os
import UserNotifications

/// Holds the current instance session token for requests, safe to read from any thread.
final class TokenBox: Sendable {
    private let state = OSAllocatedUnfairLock<String?>(initialState: nil)
    private let name = OSAllocatedUnfairLock<String>(initialState: InstanceSession.guardianCookie)

    var token: String? {
        get { state.withLock { $0 } }
        set { state.withLock { $0 = newValue } }
    }

    /// The cookie the token goes in: `rome_session`, or `rome_visitor` for a visitor.
    var cookieName: String {
        get { name.withLock { $0 } }
        set { name.withLock { $0 = newValue } }
    }

    func use(_ session: InstanceSession) {
        cookieName = session.cookie
        token = session.token
    }
}

/// Reaches the model from Health sync's threads without keeping it alive.
private final class TargetBox: @unchecked Sendable {
    @MainActor weak var model: AppModel?

    func resolve(_ instanceId: String) async -> PersonalDataTarget? {
        await MainActor.run { model?.personalDataTarget(instanceId) }
    }
}

/// Settings opened at some pages from outside the sheet.
struct SettingsRequest: Equatable {
    let serial: Int
    let routes: [SettingsRoute]
}

/// The role, name and picture an instance's session had last time, kept on
/// this phone per instance so a cached launch shows them before `/auth/me`.
struct KeptIdentity: Codable, Equatable, Sendable {
    var guardian: Bool
    var name: String
    var avatarURL: URL?

    private static let prefix = "keptIdentity."

    static func load(_ instanceID: String, defaults: UserDefaults = .standard) -> KeptIdentity? {
        defaults.data(forKey: prefix + instanceID).flatMap { try? JSONDecoder().decode(KeptIdentity.self, from: $0) }
    }

    static func save(_ identity: KeptIdentity?, for instanceID: String, defaults: UserDefaults = .standard) {
        guard let identity else { return }
        defaults.set(try? JSONEncoder().encode(identity), forKey: prefix + instanceID)
    }

    static func removeAll(defaults: UserDefaults = .standard) {
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
            defaults.removeObject(forKey: key)
        }
    }
}

/// Decides when coming back to the foreground means the screens may be behind.
/// A trip to the background always does; a moment inactive (a system alert,
/// Notification Center pulled over the app) does once it lasts a second.
struct ForegroundGate {
    static let shortest: TimeInterval = 1
    private var leftAt: Date?
    private var wentBackground = false

    mutating func resignedActive(at date: Date) {
        if leftAt == nil { leftAt = date }
    }

    mutating func enteredBackground(at date: Date) {
        if leftAt == nil { leftAt = date }
        wentBackground = true
    }

    /// In the background since it last came back.
    var isInBackground: Bool { wentBackground }

    /// True when the screens should refetch.
    mutating func becameActive(at date: Date) -> Bool {
        defer {
            leftAt = nil
            wentBackground = false
        }
        guard let leftAt else { return false }
        return wentBackground || date.timeIntervalSince(leftAt) >= Self.shortest
    }
}

/// Everything that belongs to one opened instance.
@MainActor
@Observable
final class Workspace {
    enum ConciergeState: Equatable { case loading, ready, off, failed }

    let backend: RomeBackend
    /// The instance's name in Rome Cloud; a cached launch corrects it.
    private(set) var instanceName: String
    let host: String

    /// Rome Cloud renamed the instance since it was kept.
    func renamed(_ name: String) { instanceName = name }
    private(set) var accountLabel: String
    /// The Rome Cloud picture of who is signed in, when they have one.
    private(set) var avatarURL: URL?
    let taskChats: TaskChatsStore
    private(set) var concierge: TranscriptStore
    /// The topic chats, for the drawer.
    let topics: TopicChatsStore
    /// The archived topic chats, for the drawer's Archived group.
    let archivedTopics: ArchivedTopicsStore
    /// Every share link of the signed-in person, for Settings' Shared links.
    let sharedLinks: SharedLinksStore
    /// The Rome's accounts and services, as Settings → Connections lists them.
    let services: ServiceConnectionsStore
    /// An app's menu: its upgrades, pins and writes (`AppActionsStore`).
    let appActions: AppActionsStore
    /// The opened topic chats' transcripts, the newest `keptStores` of them
    /// kept while the instance is open, so coming back to a chat does not
    /// load it from the top again.
    @ObservationIgnored private var topicStores: [String: TranscriptStore] = [:]
    /// Goes up per topic chat when it must show its newest rows: a tapped push.
    private(set) var topicLatest: [String: Int] = [:]
    private(set) var conciergeState: ConciergeState = .loading
    private(set) var unreadAtOpen = 0
    /// This person's main chat on the server: the guardian's is `concierge`, a
    /// visitor's its own id. The app names the main chat `conciergeChatID` in
    /// its screens; everything sent to the server uses this id.
    private(set) var mainChatServerID: String?
    /// The Concierge's own name; nil until read, or when none is set.
    private(set) var agentName: String? {
        didSet { if agentName != oldValue { transcripts.keep(agentName ?? "", as: .agentName) } }
    }
    @ObservationIgnored private var nameWatch: UUID?
    /// The actions of each window's shell. Their closures hold the shell,
    /// and the shell holds this workspace: `stop()` empties them all, so a
    /// closed workspace is freed however its shells left the screen.
    @ObservationIgnored private var shells: [ObjectIdentifier: ShellActions] = [:]

    func register(_ actions: ShellActions) { shells[ObjectIdentifier(actions)] = actions }

    func unregister(_ actions: ShellActions) { shells[ObjectIdentifier(actions)] = nil }

    /// A cached non-guardian and an anonymous reply both count as visitors.
    /// Only the instance can confirm that a visitor is a member.
    enum Role: Equatable { case unknown, guardian, member, visitor }
    private(set) var role: Role = .unknown
    /// Apps shows for the guardian only, once that is known.
    var isGuardian: Bool { role == .guardian }
    var isVisitor: Bool { role == .member || role == .visitor }
    var canManageAITools: Bool { isGuardian || role == .member }

    /// Reads who this session is from `/auth/me`. A read that fails keeps
    /// what is shown: the role kept from last time stays until one answers.
    func readRole() async {
        do {
            if let identity = try await backend.me() {
                role = identity.isGuardian ? .guardian : .member
                accountLabel = identity.name
                avatarURL = identity.avatarURL
            } else {
                role = .visitor
            }
        } catch {}
    }

    /// Who this session was last time on this instance, shown at once on a
    /// cached launch until `/auth/me` answers.
    func restore(_ kept: KeptIdentity) {
        role = kept.guardian ? .guardian : .visitor
        accountLabel = kept.name
        avatarURL = kept.avatarURL
    }

    /// What `restore` takes back next launch; nil while the role is unknown.
    var kept: KeptIdentity? {
        role == .unknown ? nil : KeptIdentity(guardian: role == .guardian, name: accountLabel, avatarURL: avatarURL)
    }
    /// The instance's id in Rome Cloud, for the widget's copy of its apps.
    var instanceID: String?
    /// Prompts for chats' composers, unsent, by the chat's draft key (the
    /// main Chat's is `conciergeChatID`); a chat takes its own once its draft
    /// is restored, and clears it.
    var composerPrefills: [String: String] = [:]
    /// What another app shared, for the composer of the chat picked for it, by
    /// the same keys; the chat takes it once its draft is restored.
    var composerShares: [String: IncomingShare] = [:]
    /// Comments for chats' composers, by chat id, as Ask Rome in an app hands
    /// them to the app's app main chat; a chat takes its own once its draft
    /// is restored, and clears them.
    var commentPrefills: [String: [CommentDraft]] = [:]
    /// Goes up when Chat must show its newest rows: a tapped push.
    private(set) var latestRequest = 0

    func showLatest() {
        latestRequest += 1
        concierge.resync()
    }

    /// What the guardian left in each chat's composer, on this phone.
    let drafts: DraftStore
    /// The newest messages of the main Chat and topic chats, on this phone.
    let transcripts: TranscriptCache
    /// Voice input in this instance's message fields.
    let voiceInput: VoiceInputService
    /// The one voice conversation, held here rather than by a message field,
    /// so it goes on while the guardian opens another chat, Settings or the
    /// drawer. It ends with the instance (`stop`).
    let voiceConversation: VoiceConversationController
    /// The guardian's AI accounts and default model.
    let aiModel: AIModelStore
    /// What a chat's model menu offers.
    let modelOptions: ModelOptionsStore
    /// The devices `@` offers in a message field.
    let chatDevices: ChatDevicesStore
    /// The voice and speed a voice conversation speaks with, as Settings'
    /// Voice row and page show them.
    let conversationVoice: ConversationVoiceModel
    /// The release the instance runs, kept on this phone, for the features
    /// that check it.
    let release: InstanceRelease
    /// Where the picked folders and the release are kept: the app's own
    /// defaults, or a test's, which no other test's sign-out wipes.
    private let defaults: UserDefaults

    init(backend: RomeBackend, instanceName: String, host: String, accountLabel: String, drafts: DraftStore? = nil, defaults: UserDefaults = .standard) {
        self.backend = backend
        self.defaults = defaults
        self.instanceName = instanceName
        self.host = host
        self.accountLabel = accountLabel
        // Kept on this phone only while the connection's account is signed in.
        self.drafts = drafts ?? DraftStore(instance: host, account: backend.account)
        voiceInput = VoiceInputService(backend: backend, instance: self.drafts.instance)
        voiceConversation = VoiceConversationController()
        aiModel = AIModelStore(backend: backend)
        modelOptions = ModelOptionsStore(backend: backend)
        chatDevices = ChatDevicesStore(backend: backend)
        conversationVoice = ConversationVoiceModel(backend: backend)
        release = InstanceRelease(backend: backend, host: host, defaults: defaults)
        // Beside the drafts: a test's drafts in a temporary folder bring their transcripts along.
        transcripts = TranscriptCache(root: self.drafts.root.deletingLastPathComponent().appending(path: "Transcripts", directoryHint: .isDirectory), instance: self.drafts.instance, account: backend.account)
        taskChats = TaskChatsStore(backend: backend)
        // The main chat's id from last time, else the guardian's until the
        // server names this person's. Its kept rows show before any fetch.
        let mainId = transcripts.mainChat() ?? conciergeChatID
        let main = TranscriptStore(sessionId: mainId, kind: .concierge, backend: backend)
        main.drafts = ChatDrafts(store: self.drafts, chat: mainId)
        main.cache = transcripts
        main.showCached()
        // Kept rows show the chat at once, the composer under them; they
        // land a moment later, as a first fetch's do.
        if transcripts.keeps(chat: mainId) { conciergeState = .ready }
        concierge = main
        // One chat list for the task cards and the drawer.
        topics = TopicChatsStore(backend: backend, fold: TopicChatsFold(host: host), list: taskChats.list, cache: transcripts)
        archivedTopics = ArchivedTopicsStore(backend: backend, cache: transcripts)
        sharedLinks = SharedLinksStore(backend: backend)
        services = ServiceConnectionsStore(backend: backend)
        appActions = AppActionsStore(backend: backend)
        taskChats.list.isMain = { [weak self] id in self?.isMainChat(id) ?? (id == conciergeChatID) }
        // After a write from an app's menu, every screen shows the list as it now is.
        appActions.reloadApps = { [weak self] in
            guard let self, let apps = try? await self.backend.apps() else { return nil }
            await self.shelve(AppLinks.mine(apps))
            return apps
        }
        keptRead = Task { [weak self] in await self?.showKept() }
    }

    /// The read of the lists kept on this phone, from the launch.
    @ObservationIgnored private var keptRead: Task<Void, Never>?

    /// Shows the lists and the Agent's name this phone kept last time.
    private func showKept() async {
        await topics.showKept()
        await archivedTopics.showKept(besides: Set(topics.chats.map(\.id)))
        if let apps = await transcripts.kept(.apps, as: [InstalledApp].self), appsCache == nil { appsCache = apps }
        if let name = await transcripts.kept(.agentName, as: String.self), agentName == nil, !name.isEmpty { agentName = name }
    }

    /// `stop()` ran: a start still waiting for the kept lists goes no further.
    @ObservationIgnored private var ended = false

    /// Waits until the lists kept on this phone show.
    func keptShown() async { await keptRead?.value }

    /// A chat's share sheet is up: it covers the chat.
    var sharingCoversChat: Bool {
        ([concierge] + Array(topicStores.values) + Array(taskStores.values)).contains { $0.share.coversChat }
    }

    /// A file linked in a chat is open over it, in Quick Look or the share sheet.
    var linkedFileShown = false

    /// Something a chat opened covers it: its share sheet or a linked file.
    /// Replies behind it are not read, and its pushes show.
    /// A topic chat's Settings sheet is up over it.
    var chatSettingsShown = false
    var sheetCoversChat: Bool { sharingCoversChat || linkedFileShown || chatSettingsShown }

    func topicStore(_ chatId: String) -> TranscriptStore {
        Self.used(chatId, in: &recentTopics)
        if let store = topicStores[chatId] { return store }
        let store = TranscriptStore(sessionId: chatId, kind: .concierge, backend: backend)
        store.drafts = ChatDrafts(store: drafts, chat: chatId)
        store.cache = transcripts
        store.showCached()
        topicStores[chatId] = store
        trimStoresSoon()
        return store
    }

    /// How many topic chats, and how many task chats, keep their transcript
    /// in memory once the guardian has left them.
    static let keptStores = 8
    /// The topic and task chats by when they were last opened, newest last.
    @ObservationIgnored private var recentTopics: [String] = []
    @ObservationIgnored private var recentTasks: [String] = []

    private static func used(_ chatId: String, in recent: inout [String]) {
        guard recent.last != chatId else { return }
        recent.removeAll { $0 == chatId }
        recent.append(chatId)
    }

    /// After the view update that made a store: closing one changes state
    /// that views read.
    private func trimStoresSoon() {
        Task { @MainActor [weak self] in self?.trimStores() }
    }

    /// Past `keptStores`, the chats opened longest ago let go of their
    /// transcripts, oldest first, except one that would lose something
    /// (`TranscriptStore.mayBeDropped`).
    func trimStores() {
        // The chat a voice conversation talks in keeps showing its words.
        let talking = voiceConversation.active ? voiceConversation.chatId : nil
        Self.trim(&topicStores, recent: &recentTopics, keeping: talking)
        Self.trim(&taskStores, recent: &recentTasks, keeping: talking)
    }

    private static func trim(_ stores: inout [String: TranscriptStore], recent: inout [String], keeping: String?) {
        var excess = stores.count - keptStores
        for chatId in recent where excess > 0 {
            guard chatId != keeping, let store = stores[chatId], store.mayBeDropped else { continue }
            stores[chatId] = nil
            store.close()
            excess -= 1
        }
        recent.removeAll { stores[$0] == nil }
    }

    /// Starts a topic chat, then sends it its first message, in that order.
    /// Nothing exists on the server before this. Returns the new chat's id, or
    /// nil when the chat could not be started.
    /// Each opened task chat's transcript, kept like the topic chats': a
    /// failed send keeps its bubble and Retry when the guardian comes back.
    @ObservationIgnored private var taskStores: [String: TranscriptStore] = [:]

    /// A message of the guardian's is still on its way, in any chat.
    var isSending: Bool {
        ([concierge] + Array(topicStores.values) + Array(taskStores.values))
            .contains { store in store.pending.contains { $0.state == .sending } }
    }

    func taskStore(_ chatId: String) -> TranscriptStore {
        Self.used(chatId, in: &recentTasks)
        if let store = taskStores[chatId] { return store }
        let store = TranscriptStore(sessionId: chatId, kind: .task, backend: backend)
        store.drafts = ChatDrafts(store: drafts, chat: chatId)
        taskStores[chatId] = store
        trimStoresSoon()
        return store
    }

    /// Why the last topic chat start failed, for the first bubble to say.
    private(set) var startFailure: SendFailure?

    /// The working folders a new topic chat's blank page picked, kept on
    /// this phone until its first message starts the chat with them, as the
    /// web keeps its new topic draft.
    var newTopicFolders: [WorkingFolder] {
        get { access(keyPath: \.newTopicFolders); return NewTopicFolders(host: host, defaults: defaults).load() }
        set { withMutation(keyPath: \.newTopicFolders) { NewTopicFolders(host: host, defaults: defaults).save(newValue) } }
    }

    /// The app a new topic chat's blank page picked (Choose app), which its
    /// first message starts it as an app chat with; nil for a plain topic
    /// chat. Kept while the app runs, as the web keeps it on its draft page.
    var newTopicApp: InstalledApp?

    /// Starts a topic chat, then sends it its first message, in that order.
    /// Until the chat exists, the message is kept under the blank chat's
    /// draft key: a failed start or a kill does not lose it.
    func startTopicChat(firstMessage text: String, images: [ComposerImage] = [], blankKey: String? = nil, fromComposer: Bool = false) async -> String? {
        let startId = "start-\(UUID().uuidString)"
        if let blankKey { drafts.sending(chat: blankKey, inputId: startId, text: text, photos: images, fromComposer: fromComposer) }
        guard let store = await startEmptyTopicChat() else {
            // Back into the blank chat's draft: its composer shows it, or,
            // if the guardian has left, the next blank chat does.
            if let blankKey { drafts.takeBack(chat: blankKey, inputId: startId) }
            return nil
        }
        // The send keeps it under the new chat first, then the blank slot goes.
        store.send(text, images: images)
        if let blankKey {
            drafts.delivered(chat: blankKey, inputId: startId)
            drafts.discard(chat: blankKey)
        }
        return store.sessionId
    }

    /// Starts a topic chat with nothing in it yet, in the blank page's
    /// working folders: for a first message, or a voice conversation whose
    /// first turn is spoken. nil when it could not, with `startFailure` set.
    func startEmptyTopicChat() async -> TranscriptStore? {
        startFailure = nil
        let folders = newTopicFolders
        let appId = newTopicApp?.id
        let chat: ConciergeChat
        do {
            chat = try await backend.startTopicChat(workingFolders: folders, appId: appId)
        } catch {
            startFailure = SendFailure(error)
            return nil
        }
        // The chat holds them now; the next blank page starts with none.
        if !folders.isEmpty { newTopicFolders = [] }
        newTopicApp = nil
        topics.add(chat)
        let store = topicStore(chat.id)
        store.beginEmpty()
        store.start()
        return store
    }

    /// The person's app main chat with `appId`, when the list of topic chats
    /// already holds it: it opens with no request.
    func listedAppMainChat(_ appId: String) -> String? {
        topics.chats.first { $0.appMain == true && $0.appId == appId }?.id
    }

    /// Opens the person's app main chat with `appId`, made on the server at
    /// its first open, and lists it; answers its id, or nil when the server
    /// could not.
    func openAppMainChat(_ appId: String) async -> String? {
        guard let chat = try? await backend.openAppMainChat(appId: appId) else { return nil }
        topics.add(chat)
        return chat.id
    }

    /// App `appId` as the apps list last had it. One it does not hold, such
    /// as an app that ships with Rome, which Apps leaves out, goes by `name`
    /// and the icon path the instance gives every app with one.
    func installedApp(_ appId: String, name: String? = nil) -> InstalledApp {
        if let app = apps.first(where: { $0.id == appId }) { return app }
        let segment = appId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? appId
        return InstalledApp(id: appId, displayName: name, iconUrl: "/api/apps/\(segment)/icon")
    }

    /// The app a Concierge chat goes by, its icon and name in place of the
    /// Agent's: an app chat's app, its main chat or a topic with it, and a
    /// blank topic chat's (`chatId` nil) the app its page picked. Nil for
    /// any other chat, the main Chat included.
    func chatApp(_ chatId: String?) -> InstalledApp? {
        guard let chatId else { return newTopicApp }
        guard let chat = topicChat(chatId), let appId = chat.appId else { return nil }
        return installedApp(appId, name: chat.appMain == true ? chat.name : nil)
    }

    /// The app a tap on a chat's avatar opens: an app chat's, once the chat
    /// exists and while the app has a page, as Apps opens it. One the apps
    /// list does not hold, such as an app that ships with Rome, is opened at
    /// `/full/apps/<id>`. Nil for a blank topic chat, a chat with no app and
    /// a stopped app: the tap opens the Agent page then.
    func headerApp(_ chatId: String?) -> InstalledApp? {
        guard let chatId, let app = chatApp(chatId) else { return nil }
        if apps.contains(where: { $0.id == app.id }) && app.fullHref == nil { return nil }
        return app
    }

    /// A Concierge chat's settings, as the server has them.
    func chatSettings(_ chatId: String) async throws -> ChatSettings {
        try await backend.chatSettings(chatId: chatId)
    }

    /// Saves a Concierge chat's changed settings; a nil field stays. Throws
    /// the server's refusal: 409 when the folders or the notes changed
    /// meanwhile.
    func saveChatSettings(_ chatId: String, _ update: ChatSettingsUpdate) async throws -> ChatSettings {
        let saved = try await backend.updateChatSettings(chatId: chatId, update)
        if update.name != nil {
            topics.rename(chatId, to: saved.name)
            archivedTopics.rename(chatId, to: saved.name)
        }
        return saved
    }

    /// Renames a topic chat. Returns whether the server took it.
    func renameTopic(_ chatId: String, to name: String) async -> Bool {
        (try? await saveChatSettings(chatId, ChatSettingsUpdate(name: name))) != nil
    }

    /// Pins or unpins a topic chat atop the drawer's list. Returns whether the
    /// server took it.
    @discardableResult
    func pinTopic(_ chatId: String, pinned: Bool) async -> Bool {
        guard (try? await backend.pinChat(chatId, pinned: pinned)) != nil else { return false }
        // The row slides to its new place, and the others make room.
        withAnimation(.snappy) { topics.setPinned(chatId, pinned) }
        return true
    }

    /// Archives a topic chat and drops it from the drawer. Returns whether the
    /// server took it. `stoppingWork` ends its follows and open tasks instead
    /// of moving them to the main Chat.
    @discardableResult
    func archiveTopic(_ chatId: String, stoppingWork: Bool = false) async -> Bool {
        let chat = topics.chat(chatId)
        guard (try? await backend.archiveChat(chatId, stoppingWork: stoppingWork)) != nil else { return false }
        dropTopic(chatId)
        archivedTopics.add(chat ?? ConciergeChat(id: chatId, name: "", main: false))
        return true
    }

    /// Restores an archived topic chat: it is back in the drawer, pinned
    /// again if it was. Returns whether the server took it.
    /// `movingFollowsBack` moves the follows its archive moved to the main
    /// Chat back to it.
    @discardableResult
    func restoreTopic(_ chatId: String, movingFollowsBack: Bool = false) async -> Bool {
        guard (try? await backend.unarchiveChat(chatId, movingFollowsBack: movingFollowsBack)) != nil else { return false }
        // Listed in the drawer now, under its name; the refetch brings its pin and place.
        if let chat = archivedTopics.chat(chatId) { topics.add(chat) } else { topics.refresh() }
        archivedTopics.remove(chatId)
        // Its tasks read as its own again.
        taskChats.resync()
        return true
    }

    /// A topic chat by id, from the drawer's list or the archived one.
    func topicChat(_ chatId: String) -> ConciergeChat? {
        topics.chat(chatId) ?? archivedTopics.chat(chatId)
    }

    /// Where a search hit opens.
    enum SearchHitTarget: Equatable {
        case main
        case topic(String)
        case taskChat(String, title: String)
    }

    /// Where a search hit opens. The hit's own archive state wins over the
    /// drawer's list, which may be older: an archived topic chat opens read
    /// only, and leaves the drawer if it was still listed there.
    func openSearchHit(_ session: ChatSession) -> SearchHitTarget {
        if isMainChat(session.id) { return .main }
        if archivedTopics.note(session) {
            topics.remove(session.id)
            return .topic(session.id)
        }
        if topics.chat(session.id) != nil { return .topic(session.id) }
        // A topic chat started while the drawer was closed is not listed yet.
        if Self.chatLinkTarget(session) == .topic(session.id) {
            topics.refresh()
            return .topic(session.id)
        }
        return .taskChat(session.id, title: session.name)
    }

    /// Where a link to chat `id` opens: the main Chat, a topic chat or a task
    /// chat, from the lists already read, else from the chat list read again
    /// (a topic chat just started is in neither yet), else from the chat's own
    /// read, which also finds another person's Concierge chat and an archived
    /// one that no list holds. Nil for a chat the app does not open, such as
    /// another agent's, or one it cannot find.
    func chatLinkTarget(_ id: String) async -> SearchHitTarget? {
        if isMainChat(id) { return .main }
        if topics.chat(id) != nil || archivedTopics.contains(id) { return .topic(id) }
        if let known = taskChats.chats[id], let target = Self.chatLinkTarget(known) { return target }
        await taskChats.refresh()
        var found = taskChats.chats[id]
        if found == nil { found = try? await backend.chatSession(id) }
        guard let session = found, let target = Self.chatLinkTarget(session) else { return nil }
        if case .topic = target {
            if archivedTopics.note(session) { topics.remove(id) } else { topics.refresh() }
        }
        return target
    }

    /// What kind of chat `session` is, for a link to it: a task chat, a
    /// Concierge topic chat, or nil for any other agent's chat.
    nonisolated static func chatLinkTarget(_ session: ChatSession) -> SearchHitTarget? {
        switch session.chatKind {
        case "task": return .taskChat(session.id, title: session.name)
        case "topic", "main": return .topic(session.id)
        default: return nil
        }
    }

    /// Whether topic chat `chatId` is archived: it opens read only. Until the
    /// archived list is read, only its kept copy says so, and a chat the
    /// active list holds is not.
    func isArchivedTopic(_ chatId: String?) -> Bool {
        guard let chatId, archivedTopics.contains(chatId) else { return false }
        return archivedTopics.read || topics.chat(chatId) == nil
    }

    /// Deletes a topic chat and drops it from the drawer. Returns whether the
    /// server took it. `stoppingWork` ends its follows and open tasks instead
    /// of moving them to the main Chat.
    @discardableResult
    func deleteTopic(_ chatId: String, stoppingWork: Bool = false) async -> Bool {
        guard (try? await backend.deleteChat(chatId, stoppingWork: stoppingWork)) != nil else { return false }
        dropTopic(chatId)
        transcripts.remove(chat: chatId)
        // Its open tasks now belong to the main Chat, or have stopped.
        taskChats.resync()
        return true
    }

    /// The follows and open tasks that archiving or deleting topic chat
    /// `chatId` would move, or nil when they cannot be read within `wait`, as
    /// on a slow network. They then move, as before.
    func topicWork(_ chatId: String, wait: Duration = .seconds(3)) async -> ConciergeChatWork? {
        let backend = backend
        return await withTaskGroup(of: ConciergeChatWork?.self) { group in
            group.addTask { try? await backend.chatWork(chatId: chatId) }
            group.addTask {
                try? await Task.sleep(for: wait)
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }

    private func dropTopic(_ chatId: String) {
        // A voice conversation in an archived or deleted chat has nowhere to send its turns.
        if voiceConversation.active, voiceConversation.chatId == chatId { voiceConversation.end() }
        topics.remove(chatId)
        archivedTopics.remove(chatId)
        // Read again: the lists kept for the next launch leave the chat too,
        // and an answer already on its way may still name it.
        topics.refresh()
        archivedTopics.refresh()
        topicStores.removeValue(forKey: chatId)?.close()
    }

    /// Archives a task chat and drops it from the task list and the cards.
    /// Returns whether the server took it.
    @discardableResult
    func archiveTaskChat(_ chatId: String) async -> Bool {
        guard (try? await backend.archiveChat(chatId)) != nil else { return false }
        dropTaskChat(chatId)
        return true
    }

    /// Deletes a task chat and drops it from the task list and the cards.
    /// Returns whether the server took it.
    @discardableResult
    func deleteTaskChat(_ chatId: String) async -> Bool {
        guard (try? await backend.deleteChat(chatId)) != nil else { return false }
        dropTaskChat(chatId)
        return true
    }

    private func dropTaskChat(_ chatId: String) {
        taskChats.forget(chat: chatId)
        taskStores.removeValue(forKey: chatId)?.close()
    }

    /// A tapped push for a topic chat: its newest rows, fetched again.
    func showLatest(inTopic chatId: String) {
        topicLatest[chatId, default: 0] += 1
        topicStore(chatId).resync()
    }

    func start() async {
        drafts.discardBlankChats()
        // Before anything is asked: an answer always lands over a kept list.
        await keptShown()
        guard !ended else { return }
        transcripts.trim()
        watchInstance()
        taskChats.start()
        topics.start()
        archivedTopics.refresh()
        Task {
            if role == .unknown { await readRole() }
            // The widget shows this instance's apps, even before Apps opens.
            if isGuardian, let apps = try? await backend.apps() { await shelve(AppLinks.mine(apps)) }
        }
        await openConcierge()
        await pruneTranscripts()
    }

    /// Drops the kept messages of topic chats that are in neither list: they
    /// were deleted elsewhere. Only once the instance answered both lists and
    /// named the main chat.
    func pruneTranscripts() async {
        await topics.settled()
        await archivedTopics.settled()
        guard !ended, topics.read, archivedTopics.read, let mainChatServerID else { return }
        let listed = (topics.chats + archivedTopics.chats).map(\.id)
        transcripts.prune(keeping: Set(listed).union(topicStores.keys).union([mainChatServerID, concierge.sessionId]))
    }

    /// Reads the instance's settings (the Concierge's name, the AI usage
    /// setting) and its release now and after each reconnect: an instance
    /// that restarted, an updated one too, is back. A newer instance also
    /// announces a rename.
    private func watchInstance() {
        guard nameWatch == nil else { return }
        nameWatch = backend.events.subscribe(LiveTopic.chatStatus) { [weak self] event in
            guard let self else { return }
            switch event {
            case .agentName(let name): self.agentName = name
            case .reconnected:
                if !self.canManageAITools { Task { await self.readRole() } }
                Task { await self.readSettings() }
                // The instance may have restarted on another release.
                self.release.expire()
                Task { try? await self.release.refresh() }
                // An updated one may list its models now.
                Task { await self.modelOptions.refresh() }
            default: break
            }
        }
        Task { await readSettings() }
        Task { try? await release.refresh() }
    }

    /// The Concierge's name and the AI usage setting, in one read. A read
    /// that fails keeps what is shown.
    private func readSettings() async {
        guard let settings = await backend.instanceSettings() else { return }
        agentName = settings.agentName
        aiModel.showsUsage = settings.showsAIToolUsage
    }

    #if DEBUG
    /// Snapshot runs only: another name in the header.
    func debugSetAgentName(_ name: String?) { agentName = name }
    #endif

    /// The main chat's name in its header: the Concierge's own, else "Chat".
    /// The Agent's name on screen: the header's name tag and its bubbles.
    var agentDisplayName: String { AgentName.shown(agentName) }

    /// Kept rows from last time stay on screen while this runs, and when the
    /// instance cannot be reached: the store fetches again when it is back.
    func openConcierge() async {
        // Kept rows still being read count: they show the chat offline too.
        await concierge.cachedShown()
        if !concierge.loaded { conciergeState = .loading }
        do {
            let info = try await backend.conciergeSession()
            unreadAtOpen = info.unread
            mainChatServerID = info.id
            useMainChat(info.id)
            transcripts.setMainChat(info.id)
            conciergeState = .ready
            concierge.start()
        } catch APIError.conciergeOff {
            conciergeState = .off
        } catch {
            if concierge.loaded {
                conciergeState = .ready
                concierge.start()
            } else {
                conciergeState = .failed
            }
        }
    }

    /// A visitor's main chat is not `concierge`: its transcript, sends, live
    /// topic and drafts go by its own id. What this phone kept as `concierge`
    /// before moves with it, so no draft is lost. Nothing has loaded yet: the
    /// store starts once the id is known.
    private func useMainChat(_ id: String) {
        guard !id.isEmpty, id != concierge.sessionId else { return }
        concierge.close()
        drafts.move(chat: concierge.sessionId, to: id)
        let store = TranscriptStore(sessionId: id, kind: .concierge, backend: backend)
        store.drafts = ChatDrafts(store: drafts, chat: id)
        store.cache = transcripts
        store.showCached()
        concierge = store
    }

    /// The chat came back in front, or the app did: its store tries a failed
    /// load again, visibly, or asks once whether its turn still runs.
    func chatShown(chat: String) {
        if isMainChat(chat) { concierge.chatShown() } else { topicStores[chat]?.chatShown() }
    }

    /// The app went to the background: each Concierge chat opens again when
    /// it comes back in front, so what arrived meanwhile gets its unread line.
    func leftForBackground() {
        concierge.leftForBackground()
        for store in topicStores.values { store.leftForBackground() }
    }

    /// The id this person's main chat goes by, here and on the server.
    func isMainChat(_ id: String) -> Bool {
        id == conciergeChatID || id == mainChatServerID || id == concierge.sessionId
    }

    /// The server id of Concierge chat `id`, for its task list; nil for a
    /// blank topic chat, which has none yet.
    func serverChatId(_ id: String) -> String? {
        if id.isEmpty { return nil }
        return isMainChat(id) ? (mainChatServerID ?? conciergeChatID) : id
    }

    /// Each Concierge chat's task list once opened, kept so the Agent page
    /// shows it at once the next time and reads it again behind.
    @ObservationIgnored private var taskLists: [String: TaskListStore] = [:]

    /// The task list of Concierge chat `id`; nil for a blank topic chat.
    func taskList(forChat id: String) -> TaskListStore? {
        guard let chatId = serverChatId(id) else { return nil }
        if let held = taskLists[chatId] { return held }
        let store = TaskListStore(chatId: chatId, backend: backend)
        taskLists[chatId] = store
        return store
    }

    /// Each Concierge chat's task links once read, kept so a chip shows at once
    /// the next time and reads again behind.
    @ObservationIgnored private var taskLinkStores: [String: TaskLinkStore] = [:]

    /// The task links of Concierge chat `id`; nil for a blank topic chat.
    func taskLinks(forChat id: String) -> TaskLinkStore? {
        guard let chatId = serverChatId(id) else { return nil }
        if let held = taskLinkStores[chatId] { return held }
        let store = TaskLinkStore(chatId: chatId, backend: backend)
        taskLinkStores[chatId] = store
        return store
    }

    /// Each chat's outputs once listed, kept so the Outputs tab shows them at
    /// once the next time and reads them again behind.
    @ObservationIgnored private var outputLists: [String: ChatOutputsStore] = [:]

    /// The outputs of Concierge chat `id`; nil for a blank topic chat.
    func outputs(forChat id: String) -> ChatOutputsStore? {
        guard let chatId = serverChatId(id) else { return nil }
        if let held = outputLists[chatId] { return held }
        let store = ChatOutputsStore(chatId: chatId, backend: backend)
        outputLists[chatId] = store
        return store
    }

    /// The transcript of Concierge chat `id`: the main chat's or a topic chat's.
    func transcript(forChat id: String) -> TranscriptStore {
        isMainChat(id) ? concierge : topicStore(id)
    }

    func enableConcierge() async {
        conciergeState = .loading
        do {
            try await backend.setConciergeEnabled(true)
            await openConcierge()
        } catch {
            conciergeState = .off
        }
    }

    /// The guardian's apps as last read, on this launch or an earlier one:
    /// Apps shows it at once when opened, and links in chat text look apps up
    /// in it. Nil until the first read.
    private(set) var appsCache: [InstalledApp]?
    var apps: [InstalledApp] { appsCache ?? [] }

    /// Keeps the apps list; an unchanged list leaves it as it is, and a read
    /// that ends after its account did keeps nothing.
    func shelve(_ apps: [InstalledApp]) async {
        guard backend.account.isCurrent else { return }
        if appsCache != apps {
            appsCache = apps
            transcripts.keep(apps, as: .apps)
        }
        guard let instanceID else { return }
        WidgetShelf.shared.shelve(apps, instanceId: instanceID, backend: backend, account: backend.account, by: self)
    }

    func stop() {
        ended = true
        voiceConversation.end()
        if let nameWatch { backend.events.unsubscribe(nameWatch) }
        nameWatch = nil
        taskChats.stop()
        concierge.close()
        topics.stop()
        for store in topicStores.values { store.close() }
        for store in taskStores.values { store.close() }
        for store in taskLinkStores.values { store.stop() }
        for actions in shells.values { actions.reset() }
        shells = [:]
        backend.events.pause()
        transcripts.flush()
    }
}

@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case launching
        case signedOut
        case signOutFailed
        case signingIn
        case connecting(host: String)
        case stopped(instanceName: String)
        /// Rome Cloud is setting the instance up; it opens once it runs.
        case settingUp(instanceName: String)
        /// The instance's setup failed: Rome Cloud's dashboard tries it again.
        case setupFailed(instanceName: String)
        case noInstance
        case ready

        /// Signed in, with no instance to open: one stopped, being set up or
        /// whose setup failed, or none listed.
        var waitsOnAnInstance: Bool {
            switch self {
            case .stopped, .settingUp, .setupFailed, .noInstance: return true
            default: return false
            }
        }

        /// The page for `instance`, which does not run.
        static func waiting(on instance: CloudInstance) -> Phase {
            if instance.isSettingUp { return .settingUp(instanceName: instance.name) }
            if instance.setupFailed { return .setupFailed(instanceName: instance.name) }
            return .stopped(instanceName: instance.name)
        }

        /// Not on the sign-in screen: the phone may be a device. The sign-in
        /// screen and the browser sign-in are not, even with a credential kept.
        var isSignedIn: Bool {
            switch self {
            case .signedOut, .signOutFailed, .signingIn: return false
            default: return true
            }
        }

        /// Launching or opening an instance: the opening screen shows.
        var isOpening: Bool {
            switch self {
            case .launching, .connecting: return true
            default: return false
            }
        }
    }

    private enum Defaults {
        static let lastInstance = "lastInstanceID"
        /// The instance last opened, as Rome Cloud listed it: opened again
        /// when Rome Cloud cannot be reached at launch.
        static let lastInstanceRecord = "lastInstanceRecord"
    }

    private(set) var phase: Phase = .launching {
        // Every path to the sign-in screen disconnects the device, and every
        // path back connects it again. The game closes, so it never covers
        // the sign-in screen.
        didSet {
            if phase.isSignedIn != oldValue.isSignedIn { node.setSignedIn(phase.isSignedIn) }
            // Back on a Rome after the session ran out: Health sync goes on.
            if phase == .ready, oldValue != .ready {
                health.instanceOpened()
                calendarSync.instanceOpened()
                // A report the gate held back before the app was ready goes now.
                connections.reportIfUnsent()
            }
            if !phase.isSignedIn { stackGame = nil }
            // Signed out, however it came about: the widget offers to make an app.
            if phase == .signedOut, oldValue != .signedOut { WidgetShelf.shared.clear() }
        }
    }
    private(set) var workspace: Workspace? {
        // Pictures belong to the workspace that loaded them. Every way in (a
        // sign-in, a cached launch, a switch) names its instance here, which
        // the widget's copy of the apps is filed under.
        didSet {
            guard workspace !== oldValue else { return }
            // Pictures and opened files on disk stay only for the instance now open.
            images.reset(instance: workspace == nil ? nil : currentInstanceID, account: cloud.account.stamp())
            if let origin = workspace?.backend.origin {
                let instance = APIClient.originString(origin)
                Task.detached(priority: .utility) { OpenedFiles.shared.removeAll(except: instance) }
            }
            workspace?.instanceID = currentInstanceID
            workspace?.topics.noteOnScreen(visibleChat)
            // Only this workspace writes the widget's copy from now on.
            WidgetShelf.shared.hand(to: workspace, instanceId: currentInstanceID)
            // A widget link for the instance left behind is never followed.
            if widgetRequest?.instanceId != currentInstanceID { widgetRequest = nil }
        }
    }
    private(set) var instances: [CloudInstance] = []
    private(set) var currentInstanceID: String? {
        // Each Rome has its own Health sync: the one open now syncs.
        didSet {
            guard currentInstanceID != oldValue else { return }
            let open = currentInstanceID.flatMap { id in (instances.first { $0.id == id } ?? Self.rememberedInstance().flatMap { $0.id == id ? $0 : nil }).map(Self.healthInstance) }
            health.select(open)
            calendarSync.select(open)
        }
    }
    private(set) var signInError: String?
    /// The instance to sign in to once from a browser before the phone can,
    /// set with its error.
    private(set) var browserSignIn: URL?
    /// The game closes, so it never covers the banner that offers a sign-in.
    private(set) var sessionExpired = false {
        didSet { if sessionExpired { stackGame = nil } }
    }
    /// Said once when this account was taken off the open Rome's allow-list
    /// and another Rome opened in its place.
    var accessNotice: String?
    /// The stacking game, open over everything. It outlives the update page,
    /// but not a sign-out, an expired session or a tapped push.
    var stackGame: StackGameLaunch?
    /// Goes up when a tapped push asks the shell to show Chat.
    private(set) var chatRequest = ChatRequest(serial: 0, topicId: nil)
    /// A tapped push waiting for an instance to open.
    private var pendingPush: PushTarget?
    /// The instance whose stopped page shows, when a push led there.
    private var stoppedInstanceID: String?
    /// A widget link for the shell to follow on the open instance: an app,
    /// Apps or Chat. It waits here until the shell takes it, so a shell that
    /// mounts after the link was routed (a sign-in, a switch) still follows
    /// it; it belongs to one instance and is dropped anywhere else.
    private(set) var widgetRequest: WidgetRequest?
    /// A widget link waiting for an instance to open.
    private var pendingLink: WidgetLink?
    /// What another app shared, until the shell follows its link.
    private var share: IncomingShare?
    /// The instance a waiting push or widget link is for, if any.
    private var pendingInstanceID: String? { pendingPush?.instanceId ?? pendingLink?.instanceId }

    /// Opening `instanceId` failed: a push or link waiting for it is dropped,
    /// so it never pulls the guardian there after they open another.
    private func dropPending(for instanceId: String) {
        if pendingPush?.instanceId == instanceId { pendingPush = nil }
        if pendingLink?.instanceId == instanceId { pendingLink = nil }
    }

    let cloud: CloudAuth
    let push: PushCenter
    /// This iPhone as a rome-node device: what the instance's Agent may use live.
    let node: NodeHost
    /// Apple Health's Sync with Rome.
    let health: HealthSettings
    /// Calendar's Sync with Rome.
    let calendarSync: CalendarSync
    /// This phone's device connections, reported to the open Rome.
    let connections: DeviceConnections
    /// A connect card's link into the authorization, for the shell to hand its cards.
    @ObservationIgnored private(set) lazy var deviceConnectAction = DeviceConnectAction { @MainActor [weak self] url in
        // A device connection's link is this app's own authorization, not a page.
        // A visitor's Rome cannot reach this phone: the link stays a page.
        guard let self, self.workspace?.isVisitor != true, let id = DeviceConnectLink.capability(in: url, origin: self.webURL) else { return nil }
        return await self.connections.ask(id)
    }
    /// The workspace whose start has run on a good session: reports go only to it.
    @ObservationIgnored private weak var reportsTo: Workspace?
    /// Settings opened at these pages, as a tapped "sign in again" notice asks.
    private(set) var settingsRequest = SettingsRequest(serial: 0, routes: [])
    /// Light, dark or automatic, for the whole app; kept across sign-out.
    let appearance = AppearanceSetting()
    /// Keeps the open instance on its latest release.
    let update: InstanceUpdater
    static let updateCheckHold: Duration = .seconds(1)

    /// The open instance's Web dashboard.
    var webURL: URL? {
        instances.first { $0.id == currentInstanceID }.flatMap { URL(string: $0.origin) }
    }
    /// The open connection's session, captured only by that connection's
    /// client: work an instance leaves running never sends another
    /// instance's cookie, and its late 401 is told apart from the open one.
    private var tokenBox: TokenBox?
    private let languageSync = LanguageSync()
    private var foreground = ForegroundGate()
    /// Nothing over the whole app hides its pages: it is on screen, with no
    /// device connect sheet or stacking game over it. A line said once (the
    /// "updated" notice) waits while it is false.
    var pagesUncovered: Bool { !foreground.isInBackground && connections.request == nil && stackGame == nil }

    /// The pictures the open workspace loaded; `shared` in the app.
    private let images: StoredImageCache

    /// How an instance's connection is set up; tests answer it themselves.
    private let instanceConfiguration: () -> URLSessionConfiguration

    init(cloud: CloudAuth = CloudAuth(origin: CloudAuth.configuredOrigin), images: StoredImageCache = .shared, instanceConfiguration: @escaping () -> URLSessionConfiguration = { .default }, update: InstanceUpdater = InstanceUpdater()) {
        self.cloud = cloud
        self.update = update
        #if DEBUG
        instanceMinimums = update.minimums
        #endif
        self.images = images
        self.instanceConfiguration = instanceConfiguration
        push = PushCenter(registry: cloud, badge: .shared)
        let target = TargetBox()
        // The Rome the app opens is the one Health syncs to, from launch on:
        // HealthKit can wake the app before any screen shows.
        let health = HealthSettings(
            instance: Self.rememberedInstance().map(Self.healthInstance),
            target: { await target.resolve($0) }
        )
        self.health = health
        let calendarSync = CalendarSync(
            instance: Self.rememberedInstance().map(Self.healthInstance),
            target: { await target.resolve($0) }
        )
        self.calendarSync = calendarSync
        let device = DeviceKind.current
        node = NodeHost(credentials: cloud, registry: NodeCapabilityRegistry(capabilities: [
            HealthCapability(health: HealthActions(reader: health.reader, device: device), live: NodeFlag()),
            CalendarCapability(actions: CalendarActions(reader: calendarSync.reader, device: device), live: NodeFlag()),
            DeviceCapability(live: NodeFlag(), device: device),
        ]), device: device)
        connections = DeviceConnections(node: node)
        // The device answers nothing until the account agreed (`AIConsent`).
        node.setHeld(!AIConsent.shared.given)
        target.model = self
        node.onCredentialRejected = { [weak self] in self?.nodeCredentialRejected() }
        // A live Health answer leaves the app in front: the sync catches up,
        // at most every 15 minutes. Live results themselves are never stored.
        node.onAnswered = { [weak health, weak calendarSync] action in
            if action.hasPrefix("health.") { health?.foreground() }
            // A change made live reaches the Rome's store now, not at the next open.
            if CalendarActions.writes.contains(action) { calendarSync?.changedLive() }
        }
        connections.originId = { [weak health] in health?.originId() }
        // Rome Cloud's word on an instance an upgrade waits on: one it no
        // longer holds as upgrading, still on the old release, did not update.
        update.cloudStatus = { [weak self] id in
            guard let list = try? await self?.cloud.listInstances() else { return nil }
            return list.first { $0.id == id }?.status
        }
        connections.device = { [weak self] in
            guard let id = self?.cloud.deviceCredential?.deviceSessionId else { return nil }
            return (id.lowercased(), UIDevice.current.name)
        }
        // Only to a Rome the guardian owns: a visitor's Rome cannot reach this phone.
        connections.send = { [weak self] report in
            // Only once the workspace started on a good session: a cached
            // launch shows ready before an expired session is renewed.
            guard let self, self.phase == .ready, let workspace = self.workspace, workspace === self.reportsTo else { return false }
            // A visitor's Rome is never told; that is not a failure.
            if workspace.isVisitor { return true }
            do {
                try await workspace.backend.reportDeviceConnections(report)
                return true
            } catch {
                deviceConnectionsLog.error("report failed: \(error.localizedDescription, privacy: .public)")
                return false
            }
        }
    }

    // MARK: Launch

    func launch(skipSnapshot: Bool = false) async {
        #if DEBUG
        if SnapshotRunner.directory != nil, !skipSnapshot {
            await SnapshotRunner.run(model: self)
            return
        }
        #endif
        Task { await push.launch() }
        #if DEBUG
        if HealthSeed.requested { Task { await HealthSeed.run() } }
        if CalendarSeed.requested { Task { await CalendarSeed.run() } }
        let environment = ProcessInfo.processInfo.environment
        if environment["ROME_DEMO"] == "1" {
            openDemo()
            return
        }
        if environment["ROME_DEMO"] == "update" {
            openDemo(.updateRequired)
            return
        }
        if environment["ROME_DEMO"] == "update-offered" {
            openDemo(.updateOffered)
            return
        }
        if environment["ROME_DEMO"] == "visitor" {
            openDemo(.visitor)
            return
        }
        if environment["ROME_DEMO"] == "many-apps" {
            openDemo(.manyApps)
            return
        }
        if environment["ROME_DEMO"] == "older-topics" {
            openDemo(.olderTopics)
            return
        }
        if environment["ROME_DEMO"] == "long-chat" {
            openDemo(.longChat)
            return
        }
        if environment["ROME_DEMO"] == "voice" {
            openDemo(.voice)
            return
        }
        if let origin = environment["ROME_LOCAL_ORIGIN"],
           let user = environment["ROME_LOCAL_USER"],
           let password = environment["ROME_LOCAL_PASSWORD"] {
            await openLocal(origin: origin, user: user, password: password)
            // `-RomeConnect <capability>`: the authorization Connect runs, with no tap.
            if let index = ProcessInfo.processInfo.arguments.firstIndex(of: "-RomeConnect"), ProcessInfo.processInfo.arguments.count > index + 1 {
                await connect(ProcessInfo.processInfo.arguments[index + 1])
            }
            if let request = CalendarSeed.nodeAction {
                // Once the app has settled and its connections are on.
                try? await Task.sleep(for: .seconds(3))
                CalendarSeed.logReply(await node.debugRun(request.action, args: request.args))
            }
            return
        }
        #endif
        if cloud.hasCredential {
            // The instance opened last, with its kept session, opens at once
            // and catches up after. A tap that launched the app for another
            // instance opens that one first, as does a phone with nothing kept.
            if let instance = Self.rememberedInstance(), pendingInstanceID.map({ $0 == instance.id }) ?? true,
               let session = cloud.storedSession(for: instance) {
                await openCached(instance, session: session)
            } else {
                await openInstance(preferring: pendingInstanceID)
            }
        } else {
            phase = .signedOut
        }
    }

    /// A cached launch: the instance opened last opens with what this phone
    /// kept (its session, chats, the role from last time), with no loading
    /// screen. Its session, Rome Cloud's list, the role and the update
    /// check then catch up in the background; offline, nothing changes.
    private func openCached(_ instance: CloudInstance, session: InstanceSession) async {
        update.reset()
        stoppedInstanceID = nil
        instances = [instance]
        let account = cloud.account.stamp()
        let box = TokenBox()
        box.use(session)
        tokenBox = box
        currentInstanceID = instance.id
        Task { await push.upload() }
        let workspace = workspace(for: instance, box: box, account: account)
        if let kept = KeptIdentity.load(instance.id) { workspace.restore(kept) }
        // On screen at once, from what is kept. Nothing that needs the
        // session runs yet: `catchUp` starts it once the session is good.
        sessionExpired = false
        self.workspace = workspace
        syncLanguage()
        update.onFinished = { [weak self] background in Task { await self?.upgradeFinished(background: background) } }
        phase = .ready
        Task { await catchUp(instance, session: session, box: box, workspace: workspace) }
    }

    /// The work a cached launch holds back until its session is good: the
    /// role, the update check, a tapped push, and the workspace's own start
    /// (the main chat's session, the live socket, its watches, topics and
    /// tasks). Started on a renewed session, none of it meets an old token.
    private func bootstrap(_ workspace: Workspace, instanceID: String) async {
        guard self.workspace === workspace else { return }
        // Corrected once `/auth/me` answers; the update page covers Chat
        // when a check finds the instance below the minimum.
        Task {
            await workspace.readRole()
            if self.workspace === workspace { KeptIdentity.save(workspace.kept, for: instanceID) }
        }
        #if DEBUG
        // The demo goes by its own minimums, a real Rome by the app's.
        update.minimums = workspace.backend is DemoBackend ? demoMinimums : instanceMinimums
        #endif
        Task { await update.attach(backend: workspace.backend, instanceID: instanceID) }
        if pendingPush != nil {
            await routePendingPush()
            // The push was for another instance, now open in its place.
            guard self.workspace === workspace else { return }
        }
        if pendingLink != nil {
            await routePendingLink()
            // The link was for another instance, now open in its place.
            guard self.workspace === workspace else { return }
        }
        // On a good session, as the workspace's own start is: this Rome learns the phone's connections.
        reportsTo = workspace
        // Another Rome may be opening: it is told even what the last one was.
        connections.report(force: true)
        await workspace.start()
    }

    /// What a cached launch checks once it shows: a session past its time is
    /// renewed quietly, and Rome Cloud's list decides whether the instance
    /// is still there and running. Every step after an await checks that
    /// this workspace, on this account, is still the open one: a sign-out or
    /// a switch meanwhile is never undone here.
    private func catchUp(_ instance: CloudInstance, session: InstanceSession, box: TokenBox, workspace: Workspace) async {
        let account = cloud.account.stamp()
        func stillOpen() -> Bool { account.isCurrent && self.workspace === workspace && box === tokenBox }
        if !session.isFresh, case .failure(let error) = await renewSession(box: box, instance: instance, force: false) {
            guard stillOpen() else { return }
            switch error as? AuthError {
            case .network, nil:
                // Offline, or the instance did not answer: the workspace
                // starts anyway, and a 401 once it is back renews the
                // session and sends again. The list below decides.
                break
            case .cloudUnauthorized:
                leaveWorkspace()
                phase = .signedOut
                return
            case .instanceNotReady where update.backgroundUpgradePending(for: instance.id):
                // Restarting into the upgrade this phone started in the
                // background: the cached workspace stays, and the drawer's
                // row shows the upgrade. Its requests renew once it is back.
                break
            case .instanceNotReady:
                leaveWorkspace()
                await failedToConnect(to: instance, error: error)
                return
            default:
                // Refused here (allow-list, a moved or rebuilt instance): Rome
                // Cloud's record decides before anything is torn down.
                await recover(instance, error: error, workspace: workspace, box: box, account: account)
                return
            }
        }
        guard stillOpen() else { return }
        Task { await bootstrap(workspace, instanceID: instance.id) }
        do {
            let list = try await cloud.listInstances()
            guard stillOpen() else { return }
            take(list)
            await follow(list, instance: instance, workspace: workspace)
        } catch {
            guard stillOpen() else { return }
            if error as? AuthError == .cloudUnauthorized {
                leaveWorkspace()
                phase = .signedOut
            }
            // Offline: the cached workspace stays as it is.
        }
    }

    /// The instance refused the kept session's renewal. Rome Cloud's list
    /// says what happened: moved to a new origin opens it there; gone opens
    /// another; taken off the allow-list says so; still the same and
    /// running keeps the workspace, whose next 401 offers a sign-in.
    private func recover(_ instance: CloudInstance, error: Error, workspace: Workspace, box: TokenBox, account: AccountStamp) async {
        func stillOpen() -> Bool { account.isCurrent && self.workspace === workspace && box === tokenBox }
        let list: [CloudInstance]
        do {
            list = try await cloud.listInstances()
        } catch {
            guard stillOpen() else { return }
            if error as? AuthError == .cloudUnauthorized {
                leaveWorkspace()
                phase = .signedOut
            } else {
                // Rome Cloud cannot be reached either: keep what shows.
                Task { await bootstrap(workspace, instanceID: instance.id) }
            }
            return
        }
        guard stillOpen() else { return }
        take(list)
        if error as? AuthError == .accessRevoked {
            leaveWorkspace()
            await failedToConnect(to: instance, error: error)
            return
        }
        guard let current = list.first(where: { $0.id == instance.id }), current.origin == instance.origin, current.isVisitor == instance.isVisitor, current.isRunning else {
            // Down for this phone's background upgrade: `follow` keeps the
            // workspace, which starts here, so the upgrade's row and its
            // refresh run. Its requests renew once the instance is back.
            if let current = list.first(where: { $0.id == instance.id }), current.origin == instance.origin,
               current.isVisitor == instance.isVisitor, !current.isRunning, update.backgroundUpgradePending(for: current.id) {
                Task { await bootstrap(workspace, instanceID: instance.id) }
            }
            await follow(list, instance: instance, workspace: workspace)
            return
        }
        // Rome Cloud still lists it as it was: keep the workspace.
        Task { await bootstrap(workspace, instanceID: instance.id) }
    }

    /// Rome Cloud's record of the cached instance, followed: gone opens
    /// another, stopped shows its page, moved or with another role opens
    /// again, renamed shows the new name. The kept record is written again.
    private func follow(_ list: [CloudInstance], instance: CloudInstance, workspace: Workspace) async {
        guard let current = list.first(where: { $0.id == instance.id }) else {
            leaveWorkspace()
            await openInstance(preferring: nil)
            return
        }
        // Not running because of the upgrade this phone started in the
        // background: the cached workspace stays while it runs.
        if !current.isRunning, !update.backgroundUpgradePending(for: current.id) {
            leaveWorkspace()
            await failedToConnect(to: current, error: AuthError.instanceNotReady)
            return
        }
        // Mid-upgrade the record keeps its running status: a session is
        // asked for only of an instance recorded as running.
        if current.isRunning {
            UserDefaults.standard.set(try? JSONEncoder().encode(current), forKey: Defaults.lastInstanceRecord)
        }
        if current.origin != instance.origin || current.isVisitor != instance.isVisitor {
            leaveWorkspace()
            await connect(to: current)
        } else if current.name != instance.name {
            workspace.renamed(current.name)
        }
    }

    /// Closes the open workspace, keeping the account signed in.
    private func leaveWorkspace() {
        update.reset()
        workspace?.stop()
        workspace = nil
        tokenBox?.token = nil
        tokenBox = nil
        currentInstanceID = nil
        sessionExpired = false
    }

    // MARK: Cloud sign-in

    /// A browser sign-in from `entry`: the page to open, and the request
    /// its callback goes to `finishSignIn` with.
    func beginSignIn(with entry: CloudSignInEntry) -> (request: CloudSignInRequest, url: URL) {
        signInError = nil
        browserSignIn = nil
        phase = .signingIn
        let request = cloud.beginSignIn()
        return (request, entry.url(origin: cloud.origin, request: request))
    }

    func finishSignIn(_ request: CloudSignInRequest, callback: Result<URL, Error>) async {
        switch callback {
        case .failure:
            // The guardian closed the sheet: back to the button, no error.
            phase = .signedOut
        case .success(let url):
            do {
                try await cloud.completeSignIn(request, callback: url)
                await didSignIn()
            } catch {
                signInError = (error as? LocalizedError)?.errorDescription ?? String(localized: "Sign-in did not finish")
                phase = .signedOut
            }
        }
    }

    /// A new Rome Cloud credential is kept: open its account.
    private func didSignIn() async {
        // Possibly another account: the last one's workspace goes now,
        // before its data is wiped, so nothing of it writes again.
        leaveAccount()
        forgetAccountData()
        // After the wipe, so the device starts with this account's defaults.
        node.accountStarted()
        await openInstance(preferring: nil)
    }

    /// A new Apple Account's signup: Rome Cloud's page for it, opened in the
    /// browser, which ends in the browser sign-in `request`.
    struct AppleSignUp {
        let request: CloudSignInRequest
        let url: URL
    }

    /// Sign in with Apple gave its one-time code. A known account opens at
    /// once; a new one comes back as the signup to open in the browser, whose
    /// callback then goes to `finishSignIn`.
    func signInWithApple(code: String, givenName: String?, familyName: String?) async -> AppleSignUp? {
        signInError = nil
        browserSignIn = nil
        phase = .signingIn
        // Begun now: a new account's signup ends in this request's callback.
        let request = cloud.beginSignIn()
        do {
            switch try await cloud.signInWithApple(code: code, givenName: givenName, familyName: familyName, resuming: request) {
            case .signedIn:
                await didSignIn()
                return nil
            case .signUp(let ticket):
                return AppleSignUp(request: request, url: CloudAuth.appleSignUpURL(origin: cloud.origin, ticket: ticket))
            }
        } catch {
            signInError = (error as? LocalizedError)?.errorDescription ?? String(localized: "Sign-in did not finish")
            phase = .signedOut
            return nil
        }
    }

    /// Apple's sheet ended before Rome Cloud saw a code. Closing it is no error.
    func appleSignInFailed(canceled: Bool) {
        browserSignIn = nil
        signInError = canceled ? nil : String(localized: "Sign in with Apple did not finish")
        phase = .signedOut
    }

    /// Picks and opens an instance. The one this device opened last wins, then
    /// the only running one, then the first running one.
    /// `quietly`: the page waiting on an instance looks again. Only a change
    /// shows, and a list that cannot be read leaves the page as it is.
    func openInstance(preferring id: String?, quietly: Bool = false) async {
        let account = cloud.account.stamp()
        do {
            let list = try await cloud.listInstances()
            // Signed out or into another account meanwhile: that one decides.
            guard account.isCurrent else { return }
            // Left the page meanwhile: a quiet look changes nothing.
            if quietly, !phase.waitsOnAnInstance { return }
            take(list)
            // A tapped push or widget link for a stopped instance: its stopped page at once.
            if let wanted = pendingInstanceID, wanted == id,
               let target = list.first(where: { $0.id == wanted }), !target.isRunning {
                pendingPush = nil
                pendingLink = nil
                showStopped(target)
                return
            }
            let remembered = UserDefaults.standard.string(forKey: Defaults.lastInstance)
            // Down for the upgrade this phone started in the background: its
            // wait shows, and it opens once Rome Cloud reports it running.
            if let upgrading = list.first(where: { $0.id == (id ?? remembered) }), !upgrading.isRunning,
               update.backgroundUpgradePending(for: upgrading.id) {
                await failedToConnect(to: upgrading, error: AuthError.instanceNotReady)
                return
            }
            let running = list.filter(\.isRunning)
            let chosen = running.first { $0.id == id } ?? running.first { $0.id == remembered } ?? running.first
            guard let chosen else {
                if let stopped = list.first(where: { $0.id == (id ?? remembered) }) ?? list.first {
                    phase = .waiting(on: stopped)
                } else {
                    phase = .noInstance
                }
                return
            }
            await connect(to: chosen)
        } catch {
            guard account.isCurrent else { return }
            if quietly, error as? AuthError != .cloudUnauthorized { return }
            if error as? AuthError == .cloudUnauthorized {
                // A local Rome stays open: Rome Cloud signs out only its own.
                if !opensLocal { phase = .signedOut }
                return
            }
            guard workspace == nil else { return }
            // Offline: the last instance opens with its stored session, so its
            // kept chats show. Without one, sign-in says what went wrong.
            if error as? AuthError == .network, let last = Self.rememberedInstance() {
                instances = [last]
                await connect(to: last)
                return
            }
            signInError = (error as? LocalizedError)?.errorDescription
            phase = .signedOut
        }
    }

    private static func rememberedInstance() -> CloudInstance? {
        guard let data = UserDefaults.standard.data(forKey: Defaults.lastInstanceRecord),
              let instance = try? JSONDecoder().decode(CloudInstance.self, from: data),
              instance.id == UserDefaults.standard.string(forKey: Defaults.lastInstance)
        else { return nil }
        return instance
    }

    /// `keepUpdate`: reaching the instance an upgrade waits on, which keeps the
    /// update page up. Any other connect starts over, so a page left from the
    /// last instance never covers this one.
    private func connect(to instance: CloudInstance, keepUpdate: Bool = false) async {
        if !keepUpdate { update.reset() }
        stoppedInstanceID = nil
        phase = .connecting(host: instance.host)
        let account = cloud.account.stamp()
        do {
            let session = try await cloud.session(for: instance)
            guard account.isCurrent else { return }
            let box = TokenBox()
            box.use(session)
            tokenBox = box
            UserDefaults.standard.set(instance.id, forKey: Defaults.lastInstance)
            UserDefaults.standard.set(try? JSONEncoder().encode(instance), forKey: Defaults.lastInstanceRecord)
            currentInstanceID = instance.id
            // Signed in to Rome Cloud: this launch's token, if it has one yet.
            Task { await push.upload() }
            await open(workspace(for: instance, box: box, account: account))
        } catch {
            // An older account's attempt changes nothing for the one signed in now.
            guard account.isCurrent else { return }
            await failedToConnect(to: instance, error: error)
        }
    }

    /// The workspace of `instance`, its requests sending `box`'s session.
    private func workspace(for instance: CloudInstance, box: TokenBox, account: AccountStamp) -> Workspace {
        let client = APIClient(origin: URL(string: instance.origin)!, token: { box.token }, cookieName: { box.cookieName }, configuration: instanceConfiguration(), onUnauthorized: { [weak self] in
            Task { @MainActor in self?.handleUnauthorized(box: box, instance: instance) }
        }, renew: { [weak self] in
            await self?.renewAfterUnauthorized(box: box, instance: instance) ?? false
        }, deviceId: cloud.deviceCredential?.deviceSessionId.lowercased())
        return Workspace(
            backend: LiveBackend(client: client, account: account),
            instanceName: instance.name,
            host: instance.host,
            accountLabel: instance.name
        )
    }

    private func failedToConnect(to instance: CloudInstance, error: Error) async {
        switch error as? AuthError {
        case .instanceNotReady:
            phase = .stopped(instanceName: instance.name)
            // Mid-upgrade the instance is down for a while: keep the update page
            // waiting and open it again once Rome Cloud reports it running.
            _ = update.waitWithoutInstance(instanceID: instance.id) { [weak self] in
                await self?.reconnectWhenRunning(instance.id)
            }
        case .cloudUnauthorized:
            dropPending(for: instance.id)
            phase = .signedOut
        case .accessRevoked:
            await lostAccess(to: instance)
        default:
            dropPending(for: instance.id)
            signInError = (error as? LocalizedError)?.errorDescription
            browserSignIn = error as? AuthError == .notOwner ? URL(string: instance.origin) : nil
            phase = .signedOut
        }
    }

    /// Taken off a Rome's allow-list: it leaves the list, and another running
    /// Rome opens with the reason said once; with none, the reason stays.
    private func lostAccess(to instance: CloudInstance) async {
        let reason = AuthError.accessRevoked.errorDescription
        instances.removeAll { $0.id == instance.id }
        if UserDefaults.standard.string(forKey: Defaults.lastInstance) == instance.id {
            UserDefaults.standard.removeObject(forKey: Defaults.lastInstance)
        }
        currentInstanceID = nil
        if let next = instances.first(where: \.isRunning) {
            accessNotice = reason
            await connect(to: next)
        } else {
            signInError = reason
            phase = .noInstance
        }
    }

    private func reconnectWhenRunning(_ id: String) async {
        guard let list = try? await cloud.listInstances() else { return }
        take(list)
        if let instance = list.first(where: { $0.id == id }), instance.isRunning {
            await connect(to: instance, keepUpdate: true)
        }
    }

    func switchInstance(to instance: CloudInstance) async {
        guard instance.id != currentInstanceID else { return }
        update.reset()
        workspace?.stop()
        workspace = nil
        await connect(to: instance)
    }

    func refreshInstances() async {
        if let list = try? await cloud.listInstances() { take(list) }
    }

    /// Rome Cloud's list of the account's instances. Drafts of an instance
    /// that is gone go with it.
    private func take(_ list: [CloudInstance]) {
        // Rome Cloud's list never holds a local Rome (DEBUG): while one is
        // open it stays in the list, and its kept chats stay on the phone.
        let local = opensLocal ? instances.filter { $0.id == Self.localInstanceID } : []
        instances = list + local
        DraftStore.removeInstances(keeping: Set(instances.map(\.host)))
        TranscriptCache.removeInstances(keeping: Set(instances.map(\.host)))
    }

    /// The id a local Rome opens under (DEBUG, `ROME_LOCAL_*`).
    static let localInstanceID = "local"

    /// A local Rome is open: nothing of Rome Cloud signs it out or replaces
    /// it. Cloud features stay off or fail quietly. Never true in Release.
    var opensLocal: Bool {
        #if DEBUG
        currentInstanceID == Self.localInstanceID
        #else
        false
        #endif
    }

    /// The page waiting on an instance looks at Rome Cloud's list again,
    /// with no opening screen: one that runs now opens.
    func checkQuietly() async {
        guard phase.waitsOnAnInstance else { return }
        await openInstance(preferring: stoppedInstanceID, quietly: true)
    }

    func retry() async {
        signInError = nil
        browserSignIn = nil
        // The stopped page a push led to tries that instance first; still
        // stopped, the one this phone opened last opens instead. The page's
        // instance is kept until one opens (`connect`), so a retry that
        // leaves the page up still tries it next time.
        await openInstance(preferring: stoppedInstanceID)
    }

    /// A tapped push for an instance that is not running: the open one closes
    /// and that instance's stopped page shows. The one opened last stays
    /// remembered, so a relaunch still opens it.
    private func showStopped(_ instance: CloudInstance) {
        update.reset()
        workspace?.stop()
        workspace = nil
        currentInstanceID = nil
        stoppedInstanceID = instance.id
        phase = .stopped(instanceName: instance.name)
    }

    /// The instance open now, as Rome Cloud lists it.
    var currentInstance: CloudInstance? { instances.first { $0.id == currentInstanceID } }

    private var signingOut = false

    func signOut() async {
        guard !signingOut else { return }
        signingOut = true
        let device = connections.device?()
        let token = push.takeTokenForSignOut()
        node.accountEnded()
        await cloud.signOut(pushToken: token) { cleared in
            // The final report still needs the open workspace and its instance session.
            await connections.reportNone(for: device)
            leaveAccount()
            pendingPush = nil
            pendingLink = nil
            share = nil
            widgetRequest = nil
            WidgetShelf.shared.clear()
            AppBadge.shared.clear()
            forgetAccountData()
            browserSignIn = nil
            signingOut = false
            signInError = nil
            phase = cleared ? .signedOut : .signOutFailed
        }
    }

    /// Rome Cloud's account page closed. An account deleted there is over
    /// here too: the phone signs out as from Settings.
    func accountPageClosed(hadCredential: Bool) async {
        if await accountEnded(hadCredential: hadCredential) { await signOut() }
    }

    /// Whether the account the page opened with is over. `hadCredential`:
    /// the page opened with a Cloud credential. Without one (demo data, a
    /// local Rome) there is no account to check. A credential gone since
    /// then was refused meanwhile, by another call's 401: over as well.
    func accountEnded(hadCredential: Bool) async -> Bool {
        guard hadCredential else { return false }
        if cloud.hasCredential, await cloud.accountExists() != false { return false }
        return true
    }

    /// The account that was signed in is over: its workspace stops at once
    /// and its connection sends no cookie. Work it began finds its account
    /// ended (`CloudAuth.account`) and keeps nothing.
    private func leaveAccount() {
        update.reset()
        workspace?.stop()
        workspace = nil
        tokenBox?.token = nil
        tokenBox = nil
        instances = []
        currentInstanceID = nil
        stoppedInstanceID = nil
        sessionExpired = false
    }

    /// What this phone keeps for the signed-in account: drafts, kept chats,
    /// pictures, opened files, recent apps, what apps' pages keep,
    /// update prompts already answered, the folded topic chats,
    /// the language last seen,
    /// voice input's notices, the last instance, and this phone's device
    /// switches and activity log. Gone on
    /// sign-out, and before a new Cloud sign-in, which may be another
    /// account's. The account has ended first, so no late write follows.
    private func forgetAccountData() {
        DraftStore.removeAll()
        TranscriptCache.removeAll()
        ImageDiskCache.shared.removeAll()
        ImageDiskCache.thumbnails.removeAll()
        OpenedFiles.shared.removeAll()
        LanguageSync.removeAll()
        RecentApps.removeAll()
        UpdateBannerStore.removeAll()
        TopicChatsFold.removeAll()
        NewTopicFolders.removeAll()
        InstanceRelease.removeAll()
        // The account picture, fetched through the shared session.
        URLCache.shared.removeAllCachedResponses()
        // What the instances' pages and apps keep on the disk.
        AppWebStore.removeAll()
        UserDefaults.standard.removeObject(forKey: Defaults.lastInstance)
        UserDefaults.standard.removeObject(forKey: Defaults.lastInstanceRecord)
        KeptIdentity.removeAll()
        VoiceInputMarks.removeAll()
        // The AI data consent was this account's: the next one agrees again.
        AIConsent.shared.forget()
        node.setHeld(true)
        // The device's switches and its Recent activity.
        node.forgetAccount()
        connections.forgetAccount()
        // Health sync's switch, anchors, history and origin; the Rome keeps what it has.
        health.forgetAccount()
        calendarSync.forgetAccount()
    }

    // MARK: Session expiry

    /// Rome Cloud no longer knows this phone's device session (revoked in
    /// Settings → Devices, or the sign-in expired): signed out, as a 401 from
    /// Rome Cloud does, and no device connects until the next sign-in.
    private func nodeCredentialRejected() {
        node.accountEnded()
        // A local Rome (DEBUG) is no Cloud workspace: it stays open, and only
        // the device connection, which rides the Cloud credential, stops.
        guard !opensLocal else { return }
        leaveAccount()
        pendingPush = nil
        browserSignIn = nil
        phase = .signedOut
    }

    /// A 401 from a connection that is no longer the open one changes nothing.
    private func handleUnauthorized(box: TokenBox, instance: CloudInstance) {
        guard box === tokenBox else { return }
        Task { _ = await renewAfterUnauthorized(box: box, instance: instance) }
    }

    /// A request got a 401: the session is renewed (once, for every request
    /// that asks meanwhile), and the request may go again. Failing, the
    /// session-expired banner offers a sign-in.
    private func renewAfterUnauthorized(box: TokenBox, instance: CloudInstance) async -> Bool {
        guard box === tokenBox else { return false }
        switch await renewSession(box: box, instance: instance, force: true) {
        case .success:
            return box === tokenBox
        case .failure:
            // Mid-upgrade the instance restarts and Rome Cloud reports it as
            // not ready: that is no expired session, and the requests go
            // again once it is back.
            if box === tokenBox, !update.isUnderway { sessionExpired = true }
            return false
        }
    }

    /// The renewal under way, by connection: a cached launch's and every 401's share it.
    private var renewal: (box: TokenBox, task: Task<Result<InstanceSession, Error>, Never>)?

    /// Renews `box`'s session, or joins the renewal already under way.
    /// `force`: a new session even when the kept one looks fresh (a 401 said
    /// it is not). A visitor's session runs the visitor sign-in again.
    private func renewSession(box: TokenBox, instance: CloudInstance, force: Bool) async -> Result<InstanceSession, Error> {
        if let renewal, renewal.box === box { return await renewal.task.value }
        let cloud = self.cloud
        // The new session goes into the box inside the shared task, before
        // it completes: every request waiting on it sends the new token.
        let task = Task { @MainActor [weak self] () -> Result<InstanceSession, Error> in
            do {
                let session = try await cloud.session(for: instance, forceRefresh: force)
                if let self, box === self.tokenBox {
                    box.use(session)
                    self.sessionExpired = false
                }
                return .success(session)
            } catch {
                return .failure(error)
            }
        }
        renewal = (box, task)
        let result = await task.value
        if renewal?.box === box { renewal = nil }
        return result
    }

    // MARK: Personal data

    /// Where Health sync sends: the Rome open now, else the one opened last,
    /// with this phone's guardian session. A visitor has no personal data to send.
    static func healthInstance(_ instance: CloudInstance) -> HealthInstance {
        HealthInstance(id: instance.id, name: instance.name, isVisitor: instance.isVisitor)
    }

    /// Where `instanceId`'s Health sync sends: that Rome, with this phone's
    /// guardian session, and only while it is the one open (or, before any
    /// opens, the one the app opens next). Any other Rome gets nothing.
    fileprivate func personalDataTarget(_ instanceId: String) -> PersonalDataTarget? {
        #if DEBUG
        // A local Rome signed in with ROME_LOCAL_*: its own session, no Rome Cloud.
        if instanceId == "local", currentInstanceID == "local", let box = tokenBox, let origin = currentInstance.flatMap({ URL(string: $0.origin) }) {
            return PersonalDataTarget(instanceId: "local", backend: PersonalDataClient(client: APIClient(origin: origin, token: { box.token })))
        }
        #endif
        guard cloud.hasCredential else { return nil }
        // Nothing personal leaves the phone before the guardian agrees to
        // send it to the AI companies; the sync waits and runs after Agree.
        guard AIConsent.shared.given else { return nil }
        guard let instance = currentInstanceID == nil ? Self.rememberedInstance() : currentInstance, instance.id == instanceId, !instance.isVisitor,
              let origin = URL(string: instance.origin), let session = cloud.storedSession(for: instance),
              session.cookie == InstanceSession.guardianCookie
        else { return nil }
        let box = TokenBox()
        box.use(session)
        let cloud = cloud
        let renewal = RenewalNote()
        let client = APIClient(origin: origin, token: { box.token }, cookieName: { box.cookieName }, configuration: instanceConfiguration(), renew: {
            // A background wake can renew a session past its time, as long
            // as Rome Cloud still knows this phone. Cloud or the network
            // being down is not the end of the sign-in.
            do {
                let renewed = try await cloud.session(for: instance, forceRefresh: true)
                box.use(renewed)
                renewal.note(transient: false)
                return true
            } catch {
                let ended: [AuthError] = [.cloudUnauthorized, .accessDenied, .accessRevoked, .notOwner, .sessionRejected]
                renewal.note(transient: !((error as? AuthError).map(ended.contains) ?? false))
                return false
            }
        })
        return PersonalDataTarget(instanceId: instance.id, backend: PersonalDataClient(client: client, renewal: renewal))
    }

    /// One authorization, from Settings or a card: iOS's permission where
    /// one is needed, then Live access on, and for Health its Sync for the
    /// open Rome, then the report.
    func connect(_ id: String) async {
        guard let capability = node.registry.capability(id: id) else { return }
        // The Rome this connect was for: Sync turns on only there, never on
        // one opened while the report was out.
        let instance = currentInstanceID
        if capability.needsPermission { await capability.requestPermission() }
        // The report first, so the card's check finds the connection at once;
        // Sync's upload then runs on its own, behind it.
        await connections.connect(id)
        guard currentInstanceID == instance else { return }
        if let sync = sourceSync(capability.syncSource), sync.canSync, !sync.isEnabled {
            sync.setEnabled(true)
        }
    }

    /// The Sync with Rome of a personal-data source, by its id.
    func sourceSync(_ source: String?) -> (any SourceSyncing)? {
        switch source {
        case HealthSettings.sourceId?: return health
        case CalendarSync.sourceId?: return calendarSync
        default: return nil
        }
    }

    /// Settings, at Apple Health's Sync history.
    func openHealthHistory() {
        settingsRequest = SettingsRequest(serial: settingsRequest.serial + 1, routes: [.connections, .connection(HealthCapability.id), .syncHistory(HealthSettings.sourceId)])
    }

    /// Settings, at the AI Tools page.
    func openAIModel() {
        settingsRequest = SettingsRequest(serial: settingsRequest.serial + 1, routes: [.aiModel])
    }

    /// The pages to open, once: the shell takes them when it shows.
    func takeSettingsRequest() -> [SettingsRoute]? {
        guard settingsRequest.serial > settingsTaken else { return nil }
        settingsTaken = settingsRequest.serial
        return settingsRequest.routes
    }

    @ObservationIgnored private var settingsTaken = 0

    func reauthenticate() async {
        sessionExpired = false
        #if DEBUG
        // A local Rome signs in again with its own test guardian, never with Rome Cloud.
        if opensLocal, let login = localLogin {
            workspace?.stop()
            workspace = nil
            await openLocal(origin: login.origin, user: login.user, password: login.password)
            return
        }
        #endif
        workspace?.stop()
        workspace = nil
        await openInstance(preferring: currentInstanceID)
    }

    /// Opens a workspace behind the loading screen: the role and the update
    /// check are asked first. A cached launch goes through `openCached`.
    private func open(_ workspace: Workspace) async {
        // A banner from the workspace this one replaces does not carry over.
        sessionExpired = false
        #if DEBUG
        // The demo goes by its own minimums, a real Rome by the app's.
        update.minimums = workspace.backend is DemoBackend ? demoMinimums : instanceMinimums
        #endif
        self.workspace = workspace
        syncLanguage()
        // Its own task: the poll that reports the finish is cancelled when the
        // reopened workspace attaches, and would cancel the reopen with it.
        update.onFinished = { [weak self] background in Task { await self?.upgradeFinished(background: background) } }
        let instanceID = currentInstanceID
        // The role first, so the screens know a visitor from the start. Both
        // get the same update flow: the instance lets a visitor on its
        // allow-list check and start an upgrade, as the dashboard does.
        await workspace.readRole()
        // Signed out, or another workspace opened, while it read.
        guard self.workspace === workspace else { return }
        if let instanceID { KeptIdentity.save(workspace.kept, for: instanceID) }
        if let id = currentInstanceID {
            Task { await update.attach(backend: workspace.backend, instanceID: id) }
            // Hold the loading state briefly for the check, so a Rome below the
            // app's minimum goes straight to the update page instead of showing
            // Chat first; one that is only behind gets the drawer's row. A slow check
            // does not hold the app: the page covers Chat when the answer comes.
            await update.waitForFirstAnswer(upTo: Self.updateCheckHold)
            guard self.workspace === workspace else { return }
        }
        phase = .ready
        if pendingPush != nil {
            await routePendingPush()
            // The push was for another instance, now open in its place.
            guard self.workspace === workspace else { return }
        }
        if pendingLink != nil {
            await routePendingLink()
            // The link was for another instance, now open in its place.
            guard self.workspace === workspace else { return }
        }
        // On a good session, as the workspace's own start is: this Rome learns the phone's connections.
        reportsTo = workspace
        // Another Rome may be opening: it is told even what the last one was.
        connections.report(force: true)
        await workspace.start()
    }

    // MARK: Foreground

    func appWillResignActive() {
        foreground.resignedActive(at: .now)
    }

    func appDidEnterBackground() {
        foreground.enteredBackground(at: .now)
        // Calendar has no background delivery: iOS wakes the app to refresh it.
        if calendarSync.isEnabled { CalendarSync.scheduleRefresh() }
        // Replies under way go out, then the device disconnects.
        node.setActive(false)
        // Drafts are written before the app may be killed.
        if let drafts = workspace?.drafts { Task { await drafts.flush() } }
        workspace?.transcripts.flush()
        workspace?.leftForBackground()
        images.leftForBackground()
        sayGoodbye()
    }

    /// Closes the live socket as the app leaves, so the server stops counting
    /// this phone as watching and the reply is pushed. A message still
    /// sending keeps it open until it is through, for at most a few seconds.
    private func sayGoodbye() {
        guard let workspace else { return }
        guard workspace.isSending else {
            workspace.backend.events.pause()
            return
        }
        let hold = BackgroundHold("send-before-goodbye")
        Task { [weak self] in
            for _ in 0..<40 where workspace.isSending {
                try? await Task.sleep(for: .milliseconds(250))
            }
            // Back in front meanwhile: the socket stays.
            if self?.foreground.isInBackground == true { workspace.backend.events.pause() }
            hold.end()
        }
    }

    /// The chat in front of the guardian, by its store's id; nil when a sheet,
    /// the drawer or another page covers it. A push for it shows no banner,
    /// and opening it clears its delivered notifications.
    @ObservationIgnored private var screenChat = ScreenChat()

    /// A view puts its chat in front, for pushes.
    func show(_ chat: String?, by owner: UUID) {
        screenChat.show(chat, by: owner)
        visibleChat = screenChat.chat
    }

    /// A view leaves; a newer view's chat stays.
    func hide(by owner: UUID) {
        screenChat.hide(by: owner)
        visibleChat = screenChat.chat
    }

    private(set) var visibleChat: String? {
        didSet {
            guard visibleChat != oldValue else { return }
            workspace?.backend.events.watch(PushPresentation.serverChat(visibleChat, mainServerID: workspace?.mainChatServerID))
            workspace?.topics.noteOnScreen(visibleChat)
            if let visibleChat {
                clearDelivered(for: visibleChat)
                // Back in front: its turn may have ended unheard.
                workspace?.chatShown(chat: visibleChat)
            }
        }
    }

    /// Holds the watch again, as the server names the chat now: the main
    /// chat's own id arrives after Chat first shows.
    func rewatch() {
        workspace?.backend.events.watch(PushPresentation.serverChat(visibleChat, mainServerID: workspace?.mainChatServerID))
    }

    /// Whether a push that arrives while the app is open shows its banner.
    func presentsInForeground(_ userInfo: [AnyHashable: Any]) -> Bool {
        PushPresentation.shows(PushTarget(userInfo: userInfo), visibleChat: visibleChat, instanceID: currentInstanceID, mainServerID: workspace?.mainChatServerID)
    }

    private func clearDelivered(for chat: String) {
        let instance = currentInstanceID
        let main = workspace?.mainChatServerID
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let ids = delivered
                .filter { PushPresentation.belongs($0.request.content.userInfo, to: chat, instanceID: instance, mainServerID: main) }
                .map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    /// The guardian agreed to send their data to the AI companies
    /// (`AIConsentScreen`): the device and the syncs it held start.
    func aiConsentGiven() {
        AIConsent.shared.give()
        node.setHeld(false)
        health.instanceOpened()
        calendarSync.instanceOpened()
    }

    /// Back in front: what the screens show may be behind, whether or not the
    /// app was suspended, so they refetch and the socket starts over.
    func appDidBecomeActive() {
        appearance.apply()
        node.setActive(true)
        health.foreground()
        calendarSync.foreground()
        // iOS Settings may have changed a permission meanwhile.
        node.permissionsChanged()
        connections.report()
        // Back in front on a chat counts as opening it: its delivered pushes go.
        if let visibleChat {
            clearDelivered(for: visibleChat)
            workspace?.chatShown(chat: visibleChat)
        }
        syncLanguage()
        // Notifications turned on in the Settings app register this phone.
        Task { await push.launch() }
        if foreground.becameActive(at: .now) {
            workspace?.backend.events.resume()
        }
    }

    /// The app's language as iOS resolved it, sent to the instance when the
    /// guardian changed it since last time.
    private func syncLanguage() {
        guard let workspace else { return }
        let backend = workspace.backend
        let current = LanguageSync.code(Bundle.main.preferredLocalizations.first)
        Task {
            await languageSync.check(host: workspace.host, current: current, account: backend.account, isGuardian: { await backend.isGuardian() }) { code in
                try await backend.setGuardianLanguage(code)
            }
        }
    }

    // MARK: Pushes

    /// A tapped push: its instance, then its Concierge. It waits while no
    /// instance is open, through a cold launch or a sign-in.
    func openFromPush(_ target: PushTarget) async {
        // The tapped chat shows, not the game over it.
        stackGame = nil
        pendingPush = target
        // The stopped page waits on this instance's upgrade: the wait reopens
        // it, and the push routes then. Opening it now would end the wait.
        if workspace == nil, update.waitingInstanceID == target.instanceId { return }
        // A stopped page has no instance open to route from: open the push's
        // instance, or show its own stopped page.
        if workspace == nil, phase.waitsOnAnInstance {
            signInError = nil
            await openInstance(preferring: target.instanceId)
            return
        }
        await routePendingPush()
    }

    private func routePendingPush() async {
        guard let target = pendingPush, phase == .ready, workspace != nil else { return }
        pendingPush = nil
        if target.instanceId != currentInstanceID, !instances.contains(where: { $0.id == target.instanceId }) {
            await refreshInstances()
        }
        switch PushRoute.decide(target, currentInstanceID: currentInstanceID, instances: instances) {
        case .switchTo(let instance):
            // The same path as the instances page. The push waits again, so
            // the opened instance shows its chat.
            pendingPush = target
            await switchInstance(to: instance)
        case .showStopped(let instance):
            showStopped(instance)
        case .openConcierge:
            let topic = await topicChat(for: target)
            chatRequest = ChatRequest(serial: chatRequest.serial + 1, topicId: topic)
            // The push is news the chat may not hold yet: the socket can still
            // be reconnecting, or never paused if the tap came over the open app.
            if let topic { workspace?.showLatest(inTopic: topic) } else { workspace?.showLatest() }
        }
    }

    // MARK: Widget links

    /// A tap on the widget waits while no instance is open, as a push does.
    /// So does a share: `inbox` holds what it brought.
    func openFromWidget(_ link: WidgetLink, inbox: ShareInbox? = .shared) async {
        if link == .share {
            // Any app can open the link: with nothing shared it does nothing.
            guard let share = inbox.flatMap(IncomingShare.init(from:)) else { return }
            self.share = share
        }
        // The tapped app shows, not the game over it.
        stackGame = nil
        pendingLink = link
        // As a push does: the stopped page waits on this instance's upgrade,
        // and a page with no instance open opens the link's (or any).
        if workspace == nil, let id = link.instanceId, update.waitingInstanceID == id { return }
        if workspace == nil, phase.waitsOnAnInstance {
            signInError = nil
            await openInstance(preferring: link.instanceId)
            return
        }
        await routePendingLink()
    }

    private func routePendingLink() async {
        guard let link = pendingLink, phase == .ready, workspace != nil else { return }
        pendingLink = nil
        if case .app(let instanceId, _) = link {
            if instanceId != currentInstanceID, !instances.contains(where: { $0.id == instanceId }) {
                await refreshInstances()
            }
            switch PushRoute.decide(instanceId: instanceId, currentInstanceID: currentInstanceID, instances: instances) {
            case .switchTo(let instance):
                // As a push does: the link waits again for that instance.
                pendingLink = link
                await switchInstance(to: instance)
                return
            case .showStopped(let instance):
                showStopped(instance)
                return
            case .openConcierge:
                // An instance this account no longer lists: its apps are not
                // here, so the open instance's Apps page shows.
                if instanceId != currentInstanceID {
                    request(.apps)
                    return
                }
            }
        }
        request(link)
    }

    private func request(_ link: WidgetLink) {
        widgetRequest = WidgetRequest(serial: (widgetRequest?.serial ?? 0) + 1, instanceId: currentInstanceID, link: link)
    }

    /// The shell of `instanceId` takes the waiting widget link, once. One
    /// made for another instance stays for that instance's shell; a new
    /// workspace drops it (`workspace`).
    func takeWidgetLink(for instanceId: String?) -> WidgetLink? {
        guard let request = widgetRequest, request.instanceId == instanceId else { return nil }
        widgetRequest = nil
        return request.link
    }

    /// The shell takes what was shared, once.
    func takeShare() -> IncomingShare? {
        defer { share = nil }
        return share
    }

    /// The topic chat a push names, when this account has it; otherwise the
    /// main chat (nil). A chat started since the list was read is fetched.
    private func topicChat(for target: PushTarget) async -> String? {
        // The main chat, a visitor's (`concierge-v-…`) too, is no topic: nothing to fetch.
        guard let workspace, let chatId = target.chatId, !workspace.isMainChat(chatId) else { return nil }
        var topics = workspace.topics.chats
        if !topics.contains(where: { $0.id == chatId }), let all = try? await workspace.backend.conciergeChats() {
            topics = TopicChatsStore.topics(in: all)
        }
        return PushRoute.topicChat(for: target, topics: topics)
    }

    /// The instance restarted on its new release. An upgrade from the page
    /// opens it fresh behind the page; one in the background refreshes what
    /// shows, in place.
    private func upgradeFinished(background: Bool) async {
        if background {
            await refreshAfterUpgrade()
        } else {
            await reopenAfterUpgrade()
        }
    }

    /// The guardian may be mid-chat: the screens and the navigation stay,
    /// and every store reads again from the new process. The live socket
    /// starts over, the role and the running release are read again, and a
    /// report the restart refused goes again.
    private func refreshAfterUpgrade() async {
        guard let workspace else { return }
        // A 401 from a restarting instance is not an expired session.
        sessionExpired = false
        workspace.backend.events.resume()
        if workspace.conciergeState != .ready { await workspace.openConcierge() }
        await workspace.readRole()
        guard self.workspace === workspace else { return }
        if let id = currentInstanceID { KeptIdentity.save(workspace.kept, for: id) }
        connections.reportIfUnsent()
        try? await workspace.release.refresh()
        await update.check()
    }

    /// The instance restarted on its new release: open it fresh, so the chat,
    /// the tasks and the live socket all come from the new process.
    private func reopenAfterUpgrade() async {
        guard let old = workspace else { return }
        old.stop()
        old.backend.events.resume()
        // A 401 from a restarting instance is not an expired session.
        sessionExpired = false
        await open(Workspace(backend: old.backend, instanceName: old.instanceName, host: old.host, accountLabel: old.accountLabel))
    }

    // MARK: Debug paths

    #if DEBUG
    /// A screen change requested by the snapshot runner.
    var debugCommand: DebugCommand?
    /// Text size the snapshot runner forces, to check large Dynamic Type.
    var dynamicTypeOverride: DynamicTypeSize?
    /// The part of a long page (Apple Health, Settings) the snapshot runner scrolls to: "end", or the top.
    var debugHealthScroll: String?

    func debugSetPhase(_ phase: Phase) {
        workspace?.stop()
        workspace = nil
        self.phase = phase
    }

    /// The minimums the demo opens with; snapshot runs pass others.
    var demoMinimums = UpdateGate.Minimums.demo
    /// The minimums a real Rome opens with: the updater's own, as it came.
    @ObservationIgnored private let instanceMinimums: UpdateGate.Minimums

    func openDemo(_ variant: DemoBackend.Variant = .full) {
        update.reset()
        workspace?.stop()
        let backend = DemoBackend(variant: variant)
        instances = DemoBackend.instances
        // A visitor opens the shared Rome; everyone else their own.
        let current = variant == .visitor ? DemoBackend.instances[1] : DemoBackend.instances[0]
        currentInstanceID = current.id
        let name = variant == .visitor ? current.name : String(localized: "My Rome")
        Task {
            await open(Workspace(backend: backend, instanceName: name, host: current.host, accountLabel: "lin@example.com", drafts: DraftStore(instance: DraftStore.demoInstance)))
        }
    }

    /// The local Rome's login, kept so a 401 or Sign in runs it again.
    private var localLogin: (origin: String, user: String, password: String)?

    /// Signs in to a local Rome as its test guardian: the session token; nil
    /// when the Rome did not answer, `.some(nil)` when it refused.
    nonisolated private static func localSession(_ url: URL, user: String, password: String) async -> String?? {
        var request = URLRequest(url: url.appending(path: "api/auth/login"))
        DevAccess.stamp(&request)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(["userId": user, "password": password])
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        guard let reply = try? await URLSession(configuration: configuration).data(for: request) else { return nil }
        guard let http = reply.1 as? HTTPURLResponse,
              let cookie = http.value(forHTTPHeaderField: "Set-Cookie"),
              let value = cookie.components(separatedBy: ";").first?.components(separatedBy: "rome_session=").last
        else { return .some(nil) }
        return .some(value)
    }

    /// Tests: a local Rome open on `workspace`, as `ROME_LOCAL_*` opens one.
    func debugOpenLocal(_ workspace: Workspace) {
        let local = CloudInstance(id: Self.localInstanceID, name: "Local Rome", slug: "local", origin: "http://local.test:3000", status: "running")
        instances = [local]
        currentInstanceID = local.id
        tokenBox = TokenBox()
        self.workspace = workspace
        phase = .ready
    }

    /// Signs in to a Rome running on this Mac with a local test guardian.
    private func openLocal(origin: String, user: String, password: String) async {
        guard let url = URL(string: origin) else { return }
        localLogin = (origin, user, password)
        phase = .connecting(host: url.host() ?? origin)
        let reply = await Self.localSession(url, user: user, password: password)
        let drafts = DraftStore(instance: DraftStore.localInstance(url.host() ?? origin))
        let box = TokenBox()
        if case .some(.some(let token)) = reply {
            box.token = token
        } else if reply == nil, TranscriptCache(instance: drafts.instance).mainChat() != nil {
            // Unreachable, as the cloud path is offline: open on the kept chats.
            box.token = nil
        } else {
            signInError = String(localized: "Could not reach the local Rome")
            phase = .signedOut
            return
        }
        let local = CloudInstance(id: Self.localInstanceID, name: String(localized: "Local Rome"), slug: "local", origin: origin, status: "running")
        instances = [local]
        currentInstanceID = local.id
        tokenBox = box
        // A 401 from the local Rome signs in again with the same test
        // guardian, and the request goes again: never Rome Cloud's sign-in.
        let client = APIClient(origin: url, token: { box.token }, renew: {
            guard case .some(.some(let token)) = await Self.localSession(url, user: user, password: password) else { return false }
            box.token = token
            return true
        })
        await open(Workspace(backend: LiveBackend(client: client), instanceName: String(localized: "Local Rome"), host: url.host() ?? origin, accountLabel: user, drafts: drafts))
    }
    #endif
}
