import Foundation

/// One search hit from `GET /chat/sessions/search`.
struct SearchHit: Codable, Identifiable, Hashable, Sendable {
    struct Snippet: Codable, Hashable, Sendable {
        var id: String
        var role: String
        var snippet: String
        var createdAt: String
    }

    var session: ChatSession
    var message: Snippet

    var id: String { message.id }
}

/// Everything the screens ask of a Rome instance. `LiveBackend` talks to a real
/// instance; `DemoBackend` serves built-in data for design review and previews.
@MainActor
protocol RomeBackend: AnyObject, Sendable {
    var displayOrigin: String { get }
    var events: LiveEventSource { get }
    /// The Rome Cloud account this connection belongs to: what it fetched is
    /// kept on this phone only while that account is signed in.
    var account: AccountStamp { get }

    func conciergeSession() async throws -> ConciergeSessionInfo
    /// The main chat first, then the topic chats, oldest first.
    func conciergeChats() async throws -> [ConciergeChat]
    /// Starts an untitled topic chat, which its first message names.
    func startTopicChat() async throws -> ConciergeChat
    /// Starts a topic chat with the working folders its blank page picked.
    /// A folder that fails its check starts no chat (400, with the reason).
    func startTopicChat(workingFolders: [WorkingFolder]) async throws -> ConciergeChat
    /// Starts a topic chat with those folders, an app chat with `appId`
    /// when given (the app must be running and have a page, else 400).
    func startTopicChat(workingFolders: [WorkingFolder], appId: String?) async throws -> ConciergeChat
    /// Opens the person's app main chat with `appId`: the one they have, or
    /// a new one the server makes now. Instances before app main chats
    /// answer 400.
    func openAppMainChat(appId: String) async throws -> ConciergeChat
    /// A Concierge chat's settings: its name, working folders and instructions.
    func chatSettings(chatId: String) async throws -> ChatSettings
    /// Changes a Concierge chat's settings: a nil field stays. When what was
    /// read changed meanwhile the server answers 409.
    func updateChatSettings(chatId: String, _ update: ChatSettingsUpdate) async throws -> ChatSettings
    /// The projects and computers a working folder can be picked from.
    func chatLocations() async throws -> ChatLocations
    /// One folder on a computer; nil `path` is the device's own start.
    /// Hidden entries come marked, for a search to find.
    func deviceFolder(deviceId: String, path: String?) async throws -> DeviceFolderListing
    /// Creates a Rome Cloud project, as the web's "Create project" does.
    func createProject(name: String) async throws -> ChatLocations.Project
    /// Creates one folder, `name` inside `parent`, on a computer. Returns its real path.
    func createDeviceFolder(deviceId: String, parent: String, name: String) async throws -> String
    /// Pins or unpins a topic chat, which keeps it atop the drawer's list.
    func pinChat(_ id: String, pinned: Bool) async throws
    /// Moves a pinned chat right under the pinned chat `after`, or on top when nil.
    func movePin(_ id: String, after: String?) async throws
    /// Archives a chat; a Concierge topic chat retires with it.
    func archiveChat(_ id: String) async throws
    /// Archives a topic chat. `stoppingWork` ends its follows and open tasks
    /// instead of moving them to the main chat.
    func archiveChat(_ id: String, stoppingWork: Bool) async throws
    /// The guardian's archived topic chats, from
    /// `GET /concierge/chats?status=archived`, in the instance's order: the
    /// latest archived first.
    func archivedTopicChats() async throws -> [ConciergeChat]
    /// Restores an archived topic chat. `movingFollowsBack` moves the follows
    /// its archive moved to the main chat back to it.
    func unarchiveChat(_ id: String, movingFollowsBack: Bool) async throws
    /// Deletes a chat for good; a Concierge topic chat retires with it.
    func deleteChat(_ id: String) async throws
    /// Deletes a topic chat for good. `stoppingWork` ends its follows and open
    /// tasks instead of moving them to the main chat.
    func deleteChat(_ id: String, stoppingWork: Bool) async throws
    /// The follows and open tasks that archiving or deleting topic chat `chatId` would move.
    func chatWork(chatId: String) async throws -> ConciergeChatWork
    func threadPage(sessionId: String, anchor: String, before: String?, after: String?, limit: Int) async throws -> ThreadPage
    func messages(sessionId: String, before: String?, limit: Int) async throws -> MessagePage
    /// The newest page, reaching down to `through` and two turns past it.
    func messages(sessionId: String, through: String, limit: Int) async throws -> MessagePage
    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority) async throws -> CreatedTurn
    /// A send that replies to a message (`replyToMessageId`).
    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?) async throws -> CreatedTurn
    /// Sends with the guardian's comments on text selected in the chat; a
    /// message of comments alone needs no text.
    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?, comments: [CommentDraft]) async throws -> CreatedTurn
    /// A file in the chats' project folder, by its `/projects/…` path without the slash.
    func asset(path: String) async throws -> Data
    /// The same file shrunk to `width` (one of `ImageThumbnailWidths.all`).
    /// nil is the original.
    func asset(path: String, width: Int?) async throws -> Data
    /// An instance URL a reply points at: the path after `/api`, and its query
    /// still percent-encoded, sent as written.
    func apiFile(path: String, query: String?) async throws -> Data
    /// A picture behind an instance URL, as `apiFile` asks for it, with its
    /// ETag. With `etag`, an unchanged picture comes back with no bytes.
    func picture(path: String, query: String?, etag: String?) async throws -> PictureResponse
    /// What the instance says of a file behind one of its URLs, from a HEAD request.
    func fileHead(path: String, query: String?) async throws -> FileHead
    /// The file behind an instance URL, in a temporary file the caller
    /// owns. Throws `APIError.tooLarge` past `limit` bytes.
    func downloadFile(path: String, query: String?, limit: Int) async throws -> URL
    /// A public file of the instance, such as a service's mark, by its path
    /// (`/service-icons/…`).
    func publicFile(path: String) async throws -> Data
    /// The instance's origin, when there is a real one.
    var origin: URL? { get }
    /// An event a widget fired, sent to core by the widget's id. Core decides
    /// what it means: its owner handles it, an app's widget by calling the app,
    /// and the question card by answering the agent.
    func answerWidget(widgetId: String, name: String, context: JSONValue) async throws -> WidgetEventReply
    func markRead(sessionId: String) async
    /// The chat's read mark, `lastSeenActivityAt`: an ISO time, or nil when
    /// the chat has none or it cannot be read.
    func readMark(sessionId: String) async -> String?
    func sessions() async throws -> [ChatSession]
    func activeTurns(sessionId: String) async throws -> [ActiveTurn]
    func interrupt(turnId: String) async throws
    /// `GET /chats/:chatId/tasks?grouping=panel`: the Concierge chat's task
    /// list in the one panel's groups, by the chat's server id.
    func taskList(chatId: String) async throws -> TaskListResponse
    /// The Ended group's next page alone, from `endedBefore` (its `nextCursor`).
    func endedTasks(chatId: String, endedBefore: String) async throws -> TaskListResponse
    /// `GET /chats/:chatId/task-links?ids=`: the task chats among `ids` of this
    /// Concierge chat's owner, from any of their Concierge chats, as a task
    /// link draws them.
    func taskLinks(chatId: String, ids: [String]) async throws -> TaskLinksResponse
    /// Stops a task from its chat's task list; a scheduled one loses its schedule.
    func stopListedTask(chatId: String, taskId: String) async throws
    /// Marks a one-off task of the list done.
    func markListedTaskDone(chatId: String, taskId: String) async throws
    /// Cancels a reminder of the list that no task has.
    func cancelListedCheck(chatId: String, checkId: String) async throws
    /// Unfollows a target whose alerts come to the chat.
    func unfollowListed(chatId: String, source: String, target: String) async throws
    /// Pauses (`enabled` false) or resumes a routine of the list.
    func setListedRoutineEnabled(chatId: String, routineId: String, enabled: Bool) async throws
    /// Deletes a routine of the list.
    func deleteListedRoutine(chatId: String, routineId: String) async throws
    /// Pauses (`enabled` false) or resumes the owner's daily briefs, from
    /// their main chat's list.
    func setListedBriefEnabled(chatId: String, enabled: Bool) async throws
    /// `GET /chat/sessions/:id/outputs`: the files chat `chatId`'s agent
    /// wrote or showed, a Concierge chat's task chats' included, newest first.
    func chatOutputs(chatId: String) async throws -> ChatOutputsResponse
    /// `POST /chat/sessions/:id/outputs/:outputId/share`: makes a link to the
    /// output's file, or with `update` gives the file's link a copy of the
    /// file as it is now, keeping its address. Sharing a file that already
    /// has a link without `update` answers that link as it is.
    /// docs/domains/chats.md#share-link
    func shareOutput(chatId: String, outputId: String, update: Bool) async throws -> OutputShareResult
    /// A file a chat links to (`/projects/download`, `/memory/download` or an
    /// asset) or an output's `contentUrl`, as large as an output may be, in a
    /// file on this phone under its own name. Kept for the next time it opens
    /// (`OpenedFiles`), which then asks only whether it changed.
    func linkedFile(_ file: LinkedFile) async throws -> URL
    /// What a linked project or memory path names, from `/<folder>/resolve`;
    /// `.file` for any other link.
    func linkedFileKind(_ file: LinkedFile) async throws -> LinkedFileKind
    func approval(id: String) async throws -> ApprovalRecord
    /// Every pending approval; the guardian's only (a visitor gets an error).
    func pendingApprovals() async throws -> [PendingApproval]
    func resolveApproval(id: String, approve: Bool) async throws
    func grantVault(_ request: VaultGrant, pin: String) async throws
    func toolCalls(traceMessageId: String) async throws -> [ToolCall]
    func aiTools() async throws -> AIToolsStatus
    /// `POST /ai-tools/refresh?provider=`: one account read again now, not
    /// the remembered report. A login watches it to see the account arrive.
    func refreshAITools(_ provider: DefaultModelProvider) async throws -> AIToolsStatus
    /// Starts a ChatGPT device-code login: the code and the page to enter it on.
    func startChatGPTDeviceLogin() async throws -> DeviceLoginCode
    /// Cancels a ChatGPT login still in progress.
    func cancelChatGPTDeviceLogin() async
    /// Logs Rome out of the account, on this instance only.
    /// `moveExisting`: whether the chats that follow the default move with it,
    /// when the logout moves it.
    func logOut(_ account: AIAccount, moveExisting: Bool) async throws
    /// Makes `provider` the default; `moveExisting` false leaves the chats
    /// that follow it where they run, pinned there.
    func setDefaultProvider(_ provider: DefaultModelProvider, moveExisting: Bool) async throws
    /// One chat as the server shows it, with whether it follows the default.
    func chatSession(_ id: String) async throws -> ChatSession
    /// The models a chat can be set to; not found on an older instance.
    func modelOptions() async throws -> ModelOptions
    /// The guardian's devices, read once they say whether they are online.
    func devices() async throws -> [ChatDevice]
    /// The devices as the server last read them, at once; empty before it did.
    func lastDevices() async throws -> [ChatDevice]
    /// This phone's id among them; nil without a Cloud sign-in.
    var thisDeviceId: String? { get }
    /// Sets the model a chat runs from its next turn: an option's id, or
    /// `ModelOptions.auto` to follow the default.
    func setModel(sessionId: String, _ selection: String) async throws -> ChatSession
    /// The account's Rome credits; nil when the instance has none.
    func romeCredits() async throws -> RomeCreditsResponse.Credits?
    /// The terminal socket that runs Claude's login (`claude-login`), opened;
    /// nil without one.
    func claudeLoginSocket() -> LoginSocket?
    /// Answers a card the agent waits on, as an `interaction_result` part:
    /// the turn goes on from `output`.
    func answerInteraction(sessionId: String, toolUseId: String, output: JSONValue) async throws
    /// A provider failure card's switch (`change` as the web sends it): the
    /// chat moves and the stopped turn runs again.
    /// True when the option no longer worked and the server wrote a fresh card.
    func switchProviderFailure(messageId: String, change: JSONValue) async throws -> Bool
    /// A provider failure card's Retry or Continue: the stopped turn runs again where it ran.
    func continueProviderFailure(messageId: String) async throws
    func setConciergeEnabled(_ enabled: Bool) async throws
    func search(_ query: String) async throws -> [SearchHit]
    /// The guardian's display name on this instance.
    func me() async throws -> AccountIdentity?
    /// What the app reads of `GET /settings`, in one read; nil when it
    /// cannot be read.
    func instanceSettings() async -> InstanceSettings?
    /// Whether this session is the instance's guardian, not a visitor.
    func isGuardian() async -> Bool
    /// The instance's apps, every origin; `AppLinks.mine` picks the guardian's.
    func apps() async throws -> [InstalledApp]
    /// `GET /apps/updates`: the apps with a newer release. Rome Cloud is
    /// asked once per app, so it is read sparingly (`AppActionsStore`).
    func appUpgrades() async throws -> [AppUpgrade]
    /// `POST /apps` with the upgrade's source: the app is installed again at
    /// the newer release.
    func upgradeApp(id: String, source: JSONValue) async throws
    /// `PATCH /apps/<id>`: turns the app on or off.
    func setAppEnabled(id: String, enabled: Bool) async throws
    /// `DELETE /apps/<id>`; `purge` erases its data too.
    func uninstallApp(id: String, purge: Bool) async throws
    /// The dashboard sidebar's pins, `sidebarPins` in `GET /settings`, as
    /// stored; nil when none were ever saved.
    func sidebarPins() async throws -> [JSONValue]?
    /// Saves the dashboard sidebar's pins, in full.
    func saveSidebarPins(_ pins: [JSONValue]) async throws
    /// The ids of the apps pinned to the dashboard sidebar, in order. An
    /// instance that predates it throws.
    func appPins() async throws -> [String]
    /// Pins the app to the dashboard sidebar, or unpins it, and keeps every
    /// other pin; answers the new list of pinned apps. An instance that
    /// predates it throws.
    func setAppPinned(id: String, pinned: Bool) async throws -> [String]
    /// The session cookie for a web view on the instance; nil without one.
    func webSessionCookie() -> HTTPCookie?
    /// The language the server writes in for the guardian: "en" or "zh-CN".
    func setGuardianLanguage(_ code: String) async throws
    /// Whether the instance offers voice input; nil when it cannot say.
    func voiceInputInfo() async throws -> VoiceInputInfo?
    /// The instance's dictation socket, signed in; nil without a real instance.
    func voiceInputSocket() -> URLRequest?
    /// Whether the instance offers a voice conversation; nil when it cannot say.
    func voiceConversationInfo() async throws -> VoiceConversationInfo?
    /// The instance's voice conversation socket, signed in; nil without a real instance.
    func voiceConversationSocket() -> URLRequest?
    /// `GET /api/voice-conversation/settings`: the voice a conversation speaks in, and how fast.
    func voiceSpeaking() async throws -> VoiceSpeaking
    /// `PUT /api/voice-conversation/settings`: answers what was saved.
    func saveVoiceSpeaking(_ speaking: VoiceSpeaking) async throws -> VoiceSpeaking
    /// `POST /api/voice-conversation/preview`: a sample sentence in that voice,
    /// at that speed, as a WAV file. `language` is "zh" or "en".
    func voiceSample(_ speaking: VoiceSpeaking, language: String) async throws -> Data
    func sendFeedback(_ text: String) async throws
    /// Feedback with more of the app's context in `client`, such as a
    /// reported reply's ids.
    func sendFeedback(_ text: String, context: [String: JSONValue]) async throws
    func upgradeCheck() async throws -> UpgradeCheck
    func startUpgrade(target: String) async throws -> UpgradeStarted
    func buildInfo() async throws -> BuildInfo
    /// A connect card's call on this Rome, with its session: `apiPath` is an
    /// `/api/…` path on the instance. Any status answers; only a dropped
    /// connection or a lost session throws.
    func connectCall(method: String, apiPath: String, body: JSONValue?) async throws -> ConnectReply
    /// A widget's read of its own app: `path` is relative to
    /// `/api/apps/<appId>/`. Any status answers; only a dropped connection or
    /// a lost session throws.
    func appCall(appId: String, method: String, path: String, body: JSONValue?) async throws -> ConnectReply
    /// `GET /api/concierge/connectors`: every service Chat can use, and its state.
    func connectors() async throws -> [ConnectorState]
    /// `POST /api/oauth/<provider>/start`: starts connecting `provider` with
    /// this app's session, and answers the page where the guardian gives access.
    /// `chatId` names the chat the connect card is in, where the Rome tells
    /// the Concierge once it is connected.
    func startOAuth(provider: String, reconnect: Bool, chatId: String?) async throws -> String
    /// `GET /api/routines`: the guardian's routines. A visitor gets an error.
    func routines() async throws -> [RoutineRef]
    /// `POST /api/routines`: makes a routine and turns it on, as a routine
    /// card's Turn it on does. A keyed routine that already exists answers
    /// 409, which throws.
    func createRoutine(_ body: JSONValue) async throws -> RoutineRef
    /// Tells Chat in `chatId` that `service` is connected, so it goes on.
    func notifyServiceConnected(chatId: String, service: String) async
    /// `PUT /api/device-connections`: this phone's connections, in full.
    func reportDeviceConnections(_ report: DeviceConnectionReport) async throws
    /// Makes a public link to these turns of the chat, showing the Agent as
    /// `agentName` (nil: the page says Rome). No title: the instance names
    /// the share after the first turn. `files` are the ids, from `shareFiles`,
    /// of the files the link carries copies of. A 422 means one of them can
    /// no longer go, and no link was made.
    func shareChat(sessionId: String, turnIds: [String], files: [String], agentName: String?) async throws -> ChatShareLink
    /// The files these turns' messages link to, those that cannot go with a
    /// link included. 404 from an instance whose links carry no files.
    func shareFiles(sessionId: String, turnIds: [String]) async throws -> [ChatShareFile]
    /// Every live share link of the signed-in person, across their chats,
    /// newest first, each with its chat's name: chat links and file links,
    /// without a kind this build does not know.
    func allShares() async throws -> [ChatShareLink]
    /// Revokes a share link: it stops opening.
    func revokeShare(id: String) async throws
    /// The team's members, as Settings › Team on the web lists them.
    func team() async throws -> TeamMembers
    /// Removes one member: they lose access at once, and every pending
    /// invite link ends too.
    func removeMember(email: String) async throws
}

@MainActor
final class LiveBackend: RomeBackend {
    let client: APIClient
    let events: LiveEventSource
    let account: AccountStamp
    /// Where opened files are kept; a test passes its own folder.
    let openedFiles: OpenedFiles

    var displayOrigin: String { client.origin.host() ?? client.origin.absoluteString }

    init(client: APIClient, account: AccountStamp = .unchecked, openedFiles: OpenedFiles = .shared) {
        self.client = client
        self.account = account
        self.openedFiles = openedFiles
        events = LiveEventsSocket(client: client)
    }

    func conciergeSession() async throws -> ConciergeSessionInfo {
        try await client.get("/concierge/session")
    }

    func conciergeChats() async throws -> [ConciergeChat] {
        // The chats on connections come among the topic chats, which this
        // build opens read only. An older instance lists none.
        let response: ConciergeChatsResponse = try await client.get("/concierge/chats", query: [URLQueryItem(name: "includeChannelChats", value: "1")])
        // The instance's own total is the icon's count; a read here comes off it.
        // A chat on a connection's count is its row's alone, never the icon's.
        AppBadge.shared.listed(response.chats.filter { $0.connection == nil }, total: response.unreadTotal)
        return response.chats
    }

    func startTopicChat() async throws -> ConciergeChat {
        try await client.post("/concierge/chats", json: .object([:]), as: ConciergeChat.self)
    }

    func startTopicChat(workingFolders: [WorkingFolder]) async throws -> ConciergeChat {
        guard !workingFolders.isEmpty else { return try await startTopicChat() }
        return try await client.post("/concierge/chats", json: .object(["workingFolders": .array(workingFolders.map(\.input))]), as: ConciergeChat.self)
    }

    func startTopicChat(workingFolders: [WorkingFolder], appId: String?) async throws -> ConciergeChat {
        guard let appId else { return try await startTopicChat(workingFolders: workingFolders) }
        var body: [String: JSONValue] = ["appId": .string(appId)]
        if !workingFolders.isEmpty { body["workingFolders"] = .array(workingFolders.map(\.input)) }
        return try await client.post("/concierge/chats", json: .object(body), as: ConciergeChat.self)
    }

    func openAppMainChat(appId: String) async throws -> ConciergeChat {
        try await client.post("/concierge/chats", json: .object(["appId": .string(appId), "main": .bool(true)]), as: ConciergeChat.self)
    }

    func chatSettings(chatId: String) async throws -> ChatSettings {
        try await client.get("/concierge/chats/\(escape(chatId))/settings")
    }

    func updateChatSettings(chatId: String, _ update: ChatSettingsUpdate) async throws -> ChatSettings {
        let data = try await client.patch("/concierge/chats/\(escape(chatId))/settings", json: update.body)
        do { return try JSONDecoder().decode(ChatSettings.self, from: data) } catch { throw APIError.decoding }
    }

    func chatLocations() async throws -> ChatLocations {
        try await client.get("/chat/locations")
    }

    func deviceFolder(deviceId: String, path: String?) async throws -> DeviceFolderListing {
        // Strictly encoded: a `+` in a folder name must not reach the server as a space.
        let query = (path.map { [URLQueryItem(name: "path", value: $0)] } ?? []) + [URLQueryItem(name: "includeHidden", value: "1")]
        let data = try await client.getData("/devices/\(escape(deviceId))/files", query: query)
        do { return try JSONDecoder().decode(DeviceFolderListing.self, from: data) } catch { throw APIError.decoding }
    }

    func createProject(name: String) async throws -> ChatLocations.Project {
        let data = try await client.post("/chat/projects", json: .object(["name": .string(name)]))
        do { return try JSONDecoder().decode(ChatLocations.Project.self, from: data) } catch { throw APIError.decoding }
    }

    func createDeviceFolder(deviceId: String, parent: String, name: String) async throws -> String {
        struct Created: Decodable { var path: String }
        let data = try await client.post("/devices/\(escape(deviceId))/folders", json: .object(["parent": .string(parent), "name": .string(name)]))
        do { return try JSONDecoder().decode(Created.self, from: data).path } catch { throw APIError.decoding }
    }

    func pinChat(_ id: String, pinned: Bool) async throws {
        try await client.patch("/chat/sessions/\(escape(id))/pin", json: .object(["pinned": .bool(pinned)]))
    }

    func movePin(_ id: String, after: String?) async throws {
        _ = try await client.post("/concierge/chats/\(escape(id))/move-pin", json: .object(["after": after.map(JSONValue.string) ?? .null]))
    }

    func archiveChat(_ id: String) async throws {
        try await client.patch("/chat/sessions/\(escape(id))/archive", json: .object(["archived": .bool(true)]))
    }

    func archiveChat(_ id: String, stoppingWork: Bool) async throws {
        // Without the option, the server moves them, as it always has.
        var body: [String: JSONValue] = ["archived": .bool(true)]
        if stoppingWork { body["followsAndTasks"] = .string("stop") }
        try await client.patch("/chat/sessions/\(escape(id))/archive", json: .object(body))
    }

    func archivedTopicChats() async throws -> [ConciergeChat] {
        let response: ConciergeChatsResponse = try await client.get("/concierge/chats", query: [URLQueryItem(name: "status", value: "archived")])
        // An instance before `status` answers with its active chats, none
        // marked archived: the Archived group is then empty.
        return response.chats.filter { $0.archived == true }
    }

    func unarchiveChat(_ id: String, movingFollowsBack: Bool) async throws {
        // Without the option, the follows stay in the main chat.
        var body: [String: JSONValue] = ["archived": .bool(false)]
        if movingFollowsBack { body["follows"] = .string("moveBack") }
        try await client.patch("/chat/sessions/\(escape(id))/archive", json: .object(body))
    }

    func deleteChat(_ id: String) async throws {
        try await client.delete("/chat/sessions/\(escape(id))")
    }

    func deleteChat(_ id: String, stoppingWork: Bool) async throws {
        // Without the option, the server moves them, as it always has.
        let query = stoppingWork ? [URLQueryItem(name: "followsAndTasks", value: "stop")] : []
        try await client.delete("/chat/sessions/\(escape(id))", query: query)
    }

    func chatWork(chatId: String) async throws -> ConciergeChatWork {
        // Optional, and bounded by the delete's wait: a 401 fails at once
        // instead of waiting on a session renewal that a cancel cannot end.
        try await client.get("/concierge/chats/\(escape(chatId))/follows-and-tasks", reportsUnauthorized: false)
    }


    func threadPage(sessionId: String, anchor: String, before: String?, after: String?, limit: Int) async throws -> ThreadPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        return try await client.get("/chat/sessions/\(escape(sessionId))/messages/\(escape(anchor))/thread", query: query)
    }

    func messages(sessionId: String, before: String?, limit: Int) async throws -> MessagePage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        return try await client.get("/chat/sessions/\(escape(sessionId))/messages", query: query)
    }

    func messages(sessionId: String, through: String, limit: Int) async throws -> MessagePage {
        let query = [URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "through", value: through)]
        return try await client.get("/chat/sessions/\(escape(sessionId))/messages", query: query)
    }

    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority) async throws -> CreatedTurn {
        try await send(sessionId: sessionId, text: text, files: files, inputId: inputId, priority: priority, reply: nil)
    }

    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?) async throws -> CreatedTurn {
        try await send(sessionId: sessionId, text: text, files: files, inputId: inputId, priority: priority, reply: reply, comments: [])
    }

    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?, comments: [CommentDraft]) async throws -> CreatedTurn {
        var body: [String: JSONValue] = ["text": .string(text), "inputId": .string(inputId), "priority": .string(priority.rawValue)]
        if let reply { body.merge(reply.body) { _, new in new } }
        if !comments.isEmpty { body["comments"] = .array(comments.map(\.request)) }
        let path = "/chat/sessions/\(escape(sessionId))/turns"
        guard !files.isEmpty else { return try await client.post(path, json: .object(body), as: CreatedTurn.self) }
        // Files go as a form, as the dashboard sends them; a field that is
        // not text goes as its JSON, which the form's reader parses.
        let fields = body.sorted { $0.key < $1.key }.map { key, value in
            (key, value.string ?? (try? String(data: JSONEncoder().encode(value), encoding: .utf8)) ?? "")
        }
        return try await client.post(path, fields: fields, files: files, as: CreatedTurn.self)
    }

    var origin: URL? { client.origin }

    func apiFile(path: String, query: String?) async throws -> Data {
        try await client.getFile(apiPath: path, percentEncodedQuery: query)
    }

    func picture(path: String, query: String?, etag: String?) async throws -> PictureResponse {
        try await client.getPicture(apiPath: path, percentEncodedQuery: query, etag: etag)
    }

    func fileHead(path: String, query: String?) async throws -> FileHead {
        try await client.fileHead(apiPath: path, percentEncodedQuery: query)
    }

    func downloadFile(path: String, query: String?, limit: Int) async throws -> URL {
        try await client.downloadFile(apiPath: path, percentEncodedQuery: query, limit: limit)
    }

    func publicFile(path: String) async throws -> Data {
        try await client.getPublicFile(path: path)
    }

    /// `projects/…` from the projects route, `memory/…` from memory's.
    func asset(path: String) async throws -> Data {
        try await asset(path: path, width: nil)
    }

    func asset(path: String, width: Int?) async throws -> Data {
        let route = path.hasPrefix("memory/") ? "/memory/asset" : "/projects/asset"
        var query = [URLQueryItem(name: "path", value: path)]
        if let width { query.append(URLQueryItem(name: "w", value: String(width))) }
        return try await client.getData(route, query: query, limit: APIClient.imageLimit)
    }

    func answerWidget(widgetId: String, name: String, context: JSONValue) async throws -> WidgetEventReply {
        let data = try await client.post(
            "/chat/widgets/\(escape(widgetId))/events",
            json: .object(["name": .string(name), "context": context])
        )
        return WidgetEventReply(json: (try? JSONDecoder().decode(JSONValue.self, from: data)) ?? .object([:]))
    }

    func markRead(sessionId: String) async {
        // This phone read the chat: the icon drops it before the instance's next push.
        AppBadge.shared.read(sessionId)
        _ = try? await client.post("/chat/sessions/\(escape(sessionId))/read")
    }

    func readMark(sessionId: String) async -> String? {
        let session: SessionReadMark? = try? await client.get("/chat/sessions/\(escape(sessionId))")
        return session?.lastSeenActivityAt
    }

    func sessions() async throws -> [ChatSession] {
        try await client.get("/chat/sessions")
    }

    func activeTurns(sessionId: String) async throws -> [ActiveTurn] {
        try await client.get("/chat/sessions/\(escape(sessionId))/turns")
    }

    func interrupt(turnId: String) async throws {
        try await client.post("/chat/turns/\(escape(turnId))/interrupt")
    }

    func taskList(chatId: String) async throws -> TaskListResponse {
        try await client.get("/chats/\(escape(chatId))/tasks", query: [Self.panelGrouping])
    }

    func endedTasks(chatId: String, endedBefore: String) async throws -> TaskListResponse {
        try await client.get("/chats/\(escape(chatId))/tasks", query: [Self.panelGrouping, URLQueryItem(name: "endedBefore", value: endedBefore)])
    }

    /// Asks the task list for the one panel's groups (Scheduled), not the
    /// older Tasks and Routines views.
    private static let panelGrouping = URLQueryItem(name: "grouping", value: "panel")

    func taskLinks(chatId: String, ids: [String]) async throws -> TaskLinksResponse {
        try await client.get("/chats/\(escape(chatId))/task-links", query: [URLQueryItem(name: "ids", value: ids.joined(separator: ","))])
    }

    func stopListedTask(chatId: String, taskId: String) async throws {
        try await client.post("/chats/\(escape(chatId))/tasks/\(escape(taskId))/stop")
    }

    func markListedTaskDone(chatId: String, taskId: String) async throws {
        try await client.post("/chats/\(escape(chatId))/tasks/\(escape(taskId))/done")
    }

    func cancelListedCheck(chatId: String, checkId: String) async throws {
        try await client.post("/chats/\(escape(chatId))/tasks/checks/\(escape(checkId))/cancel")
    }

    func unfollowListed(chatId: String, source: String, target: String) async throws {
        try await client.post("/chats/\(escape(chatId))/tasks/follows/unfollow", json: .object(["source": .string(source), "target": .string(target)]))
    }

    func setListedRoutineEnabled(chatId: String, routineId: String, enabled: Bool) async throws {
        try await client.post("/chats/\(escape(chatId))/tasks/routines/\(escape(routineId))/\(enabled ? "resume" : "pause")")
    }

    func deleteListedRoutine(chatId: String, routineId: String) async throws {
        try await client.delete("/chats/\(escape(chatId))/tasks/routines/\(escape(routineId))")
    }

    func setListedBriefEnabled(chatId: String, enabled: Bool) async throws {
        try await client.post("/chats/\(escape(chatId))/tasks/brief/\(enabled ? "resume" : "pause")")
    }

    func chatOutputs(chatId: String) async throws -> ChatOutputsResponse {
        try await client.get("/chat/sessions/\(escape(chatId))/outputs")
    }

    func shareOutput(chatId: String, outputId: String, update: Bool) async throws -> OutputShareResult {
        // Raw, as a 409 carries the link the file already has.
        let body = try JSONEncoder().encode(JSONValue.object(["update": .bool(update)]))
        let reply = try await client.raw("POST", "/chat/sessions/\(escape(chatId))/outputs/\(escape(outputId))/share", json: body)
        return try OutputShareResult.of(reply, update: update)
    }

    func linkedFile(_ file: LinkedFile) async throws -> URL {
        let files = openedFiles, instance = APIClient.originString(client.origin), key = file.id, account = account
        let kept = await Task.detached(priority: .userInitiated) { files.entry(instance: instance, key: key) }.value
        let answer: APIClient.Download
        do {
            answer = try await client.download(apiPath: file.readPath, percentEncodedQuery: file.query, limit: APIClient.outputLimit, ifNoneMatch: kept?.etag)
        } catch let error as APIError where error.isOutOfReach {
            // The instance cannot be reached: the copy kept opens as it is.
            // Since a sign-out, the copy may be the next account's.
            guard let kept, account.isCurrent else { throw error }
            return kept.url
        } catch APIError.notFound {
            await forget(file)
            throw APIError.notFound
        }
        switch answer {
        case .unchanged:
            // Only asked with a kept copy's ETag.
            guard let kept else { throw APIError.network }
            return kept.url
        case .file(let downloaded, let etag):
            return try await Task.detached(priority: .userInitiated) {
                try files.store(downloaded, etag: etag, name: file.name, instance: instance, key: key, account: account)
            }.value
        }
    }

    /// Drops the copy kept of a file the instance says is gone, so it does
    /// not open again without a network.
    private func forget(_ file: LinkedFile) async {
        let files = openedFiles, instance = APIClient.originString(client.origin), key = file.id, account = account
        await Task.detached(priority: .utility) {
            _ = account.ifCurrent { files.remove(instance: instance, key: key) }
        }.value
    }

    func linkedFileKind(_ file: LinkedFile) async throws -> LinkedFileKind {
        guard let logical = file.logicalPath, let folder = logical.split(separator: "/").first else { return .file }
        // Encoded strictly, as the download is: a `+` would reach the server as a space.
        let data = try await client.getData("/\(folder)/resolve", query: [URLQueryItem(name: "path", value: logical)])
        let answer = try JSONDecoder().decode(JSONValue.self, from: data)
        switch answer["type"]?.string {
        case "directory":
            await forget(file)
            return .folder
        case "missing":
            await forget(file)
            return .missing
        default: return .file
        }
    }

    func pendingApprovals() async throws -> [PendingApproval] {
        let rows: JSONValue = try await client.get("/approvals", query: [URLQueryItem(name: "status", value: "pending")], reportsUnauthorized: false)
        return (rows.array ?? []).compactMap(PendingApproval.init(json:))
    }

    func approval(id: String) async throws -> ApprovalRecord {
        try await client.get("/approvals/\(escape(id))")
    }

    func grantVault(_ request: VaultGrant, pin: String) async throws {
        let reply = try await client.raw("POST", "/vault/grants", json: request.body(pin: pin))
        guard reply.status == 200 else { throw VaultFailure(status: reply.status, data: reply.data) }
    }

    func resolveApproval(id: String, approve: Bool) async throws {
        try await client.post("/approvals/\(escape(id))/\(approve ? "approve" : "reject")")
    }

    func toolCalls(traceMessageId: String) async throws -> [ToolCall] {
        let content: TraceContent = try await client.get("/chat/messages/\(escape(traceMessageId))/content")
        return ToolCallExtractor.calls(in: content.trace?.segments ?? [])
    }

    func aiTools() async throws -> AIToolsStatus {
        try await client.get("/ai-tools/status")
    }

    func refreshAITools(_ provider: DefaultModelProvider) async throws -> AIToolsStatus {
        try await client.post("/ai-tools/refresh", query: [URLQueryItem(name: "provider", value: provider.wire)], as: AIToolsStatus.self)
    }

    func startChatGPTDeviceLogin() async throws -> DeviceLoginCode {
        try await client.post("/ai-tools/codex/device-login/start", as: DeviceLoginCode.self)
    }

    func cancelChatGPTDeviceLogin() async {
        _ = try? await client.post("/ai-tools/codex/device-login/cancel")
    }

    func logOut(_ account: AIAccount, moveExisting: Bool) async throws {
        _ = try await client.post("/ai-tools/\(account.routeSegment)/logout", json: .object(["moveExisting": .bool(moveExisting)]))
    }

    func setDefaultProvider(_ provider: DefaultModelProvider, moveExisting: Bool) async throws {
        try await client.put("/ai-tools/default", json: .object(["provider": .string(provider.wire), "moveExisting": .bool(moveExisting)]))
    }

    func chatSession(_ id: String) async throws -> ChatSession {
        try await client.get("/chat/sessions/\(escape(id))")
    }

    func modelOptions() async throws -> ModelOptions {
        try await client.get("/models")
    }

    var thisDeviceId: String? { client.deviceId }

    func devices() async throws -> [ChatDevice] {
        let response: ChatDevicesResponse = try await client.get("/devices")
        return response.devices
    }

    func lastDevices() async throws -> [ChatDevice] {
        let response: ChatDevicesResponse = try await client.get("/devices/last")
        return response.devices
    }

    func setModel(sessionId: String, _ selection: String) async throws -> ChatSession {
        let data = try await client.patch("/chat/sessions/\(escape(sessionId))/model", json: .object(["largeModelSelection": .string(selection)]))
        do { return try JSONDecoder().decode(ChatSession.self, from: data) } catch { throw APIError.decoding }
    }

    func romeCredits() async throws -> RomeCreditsResponse.Credits? {
        let response: RomeCreditsResponse = try await client.get("/ai-tools/rome-credits", reportsUnauthorized: false)
        return response.credits
    }

    func claudeLoginSocket() -> LoginSocket? {
        var request = client.socketRequest("/ws/terminal")
        guard let url = request.url, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        components.queryItems = [URLQueryItem(name: "preset", value: "claude-login")]
        request.url = components.url
        return WebLoginSocket(request: request)
    }

    func answerInteraction(sessionId: String, toolUseId: String, output: JSONValue) async throws {
        let part: JSONValue = .object(["type": .string("interaction_result"), "toolUseId": .string(toolUseId), "output": output])
        let body: JSONValue = .object(["inputId": .string(UUID().uuidString.lowercased()), "parts": .array([part])])
        _ = try await client.post("/chat/sessions/\(escape(sessionId))/turns", json: body)
    }

    func switchProviderFailure(messageId: String, change: JSONValue) async throws -> Bool {
        let answer: JSONValue = try await client.post("/ai-tools/provider-failures/\(escape(messageId))/switch", json: change, as: JSONValue.self)
        return answer["refreshed"]?.bool ?? false
    }

    func continueProviderFailure(messageId: String) async throws {
        _ = try await client.post("/ai-tools/provider-failures/\(escape(messageId))/continue")
    }

    func setConciergeEnabled(_ enabled: Bool) async throws {
        try await client.put("/settings", json: .object(["experimentalConcierge": .bool(enabled)]))
    }

    func search(_ query: String) async throws -> [SearchHit] {
        try await client.get("/chat/sessions/search", query: [URLQueryItem(name: "q", value: query)])
    }

    func instanceSettings() async -> InstanceSettings? {
        guard let settings: JSONValue = try? await client.get("/settings", reportsUnauthorized: false) else { return nil }
        return InstanceSettings(json: settings)
    }

    func me() async throws -> AccountIdentity? {
        let body: JSONValue = try await client.get("/auth/me")
        return AccountIdentity(json: body)
    }

    func connectCall(method: String, apiPath: String, body: JSONValue?) async throws -> ConnectReply {
        try await client.exchange(method: method, apiPath: apiPath, json: body)
    }

    func appCall(appId: String, method: String, path: String, body: JSONValue?) async throws -> ConnectReply {
        guard let apiPath = WidgetPaths.appAPIPath(appId: appId, path: path) else { throw APIError.notFound }
        return try await client.exchange(method: method, apiPath: apiPath, json: body)
    }

    func connectors() async throws -> [ConnectorState] {
        let body: JSONValue = try await client.get("/concierge/connectors")
        return (body["connectors"]?.array ?? []).compactMap(ConnectorState.init(json:))
    }

    func startOAuth(provider: String, reconnect: Bool, chatId: String?) async throws -> String {
        var query = reconnect ? [URLQueryItem(name: "reconnect", value: "1")] : []
        if let chatId { query.append(URLQueryItem(name: "chatId", value: chatId)) }
        let body: JSONValue = try await client.post("/oauth/\(escape(provider))/start", query: query, as: JSONValue.self)
        guard let redirect = body["redirectUrl"]?.string else { throw APIError.decoding }
        return redirect
    }

    func routines() async throws -> [RoutineRef] {
        // A visitor's 403 only leaves the card's status out; it is no lost session.
        try await client.get("/routines", reportsUnauthorized: false)
    }

    func createRoutine(_ body: JSONValue) async throws -> RoutineRef {
        try await client.post("/routines", json: body, as: RoutineRef.self)
    }

    func notifyServiceConnected(chatId: String, service: String) async {
        _ = try? await client.post("/concierge/chats/\(escape(chatId))/service-connected", json: .object(["service": .string(service)]))
    }

    func reportDeviceConnections(_ report: DeviceConnectionReport) async throws {
        let body = try JSONEncoder().encode(report)
        let reply = try await client.raw("PUT", "/device-connections", json: body)
        guard (200..<300).contains(reply.status) else { throw APIError.server(status: reply.status, message: reply.errorCode) }
    }

    func isGuardian() async -> Bool {
        let body: JSONValue? = try? await client.get("/auth/me")
        return body?["kind"]?.string == "guardian"
    }

    func setGuardianLanguage(_ code: String) async throws {
        try await client.put("/settings", json: .object(["guardianLanguage": .string(code)]))
    }

    func voiceInputInfo() async throws -> VoiceInputInfo? {
        try await client.get("/voice-input")
    }

    func voiceInputSocket() -> URLRequest? {
        client.socketRequest(VoiceInputWire.socketPath)
    }

    func voiceConversationInfo() async throws -> VoiceConversationInfo? {
        try await client.get("/voice-conversation")
    }

    func voiceConversationSocket() -> URLRequest? {
        client.socketRequest(VoiceConversationWire.socketPath)
    }

    func voiceSpeaking() async throws -> VoiceSpeaking {
        try await client.get("/voice-conversation/settings")
    }

    func saveVoiceSpeaking(_ speaking: VoiceSpeaking) async throws -> VoiceSpeaking {
        let data = try await client.put("/voice-conversation/settings", json: speaking.json)
        return (try? JSONDecoder().decode(VoiceSpeaking.self, from: data)) ?? speaking
    }

    func voiceSample(_ speaking: VoiceSpeaking, language: String) async throws -> Data {
        var body = speaking.json
        if case .object(var fields) = body {
            fields["language"] = .string(language)
            body = .object(fields)
        }
        return try await client.post("/voice-conversation/preview", json: body)
    }

    func apps() async throws -> [InstalledApp] {
        let list: AppList = try await client.get("/apps")
        return list.apps
    }

    func appUpgrades() async throws -> [AppUpgrade] {
        let list: AppUpgrades = try await client.get("/apps/updates")
        return list.upgradable
    }

    func upgradeApp(id: String, source: JSONValue) async throws {
        try await appWrite(method: "POST", apiPath: "/api/apps", body: .object(["source": source]))
    }

    func setAppEnabled(id: String, enabled: Bool) async throws {
        try await appWrite(method: "PATCH", apiPath: "/api/apps/\(escape(id))", body: .object(["enabled": .bool(enabled)]))
    }

    func uninstallApp(id: String, purge: Bool) async throws {
        try await appWrite(method: "DELETE", apiPath: "/api/apps/\(escape(id))", body: .object(["purge": .bool(purge)]))
    }

    /// An app's lifecycle write, as the web sends it. Through `exchange`,
    /// which keeps the path as built: a Store app's id is one encoded
    /// segment (`@alice%2Fmeals`), and a path would encode it twice. The
    /// server answers once the install or removal is done, which can take
    /// minutes, so the request waits as long. A refusal throws.
    private func appWrite(method: String, apiPath: String, body: JSONValue) async throws {
        let reply = try await client.exchange(method: method, apiPath: apiPath, json: body, timeout: 300)
        guard reply.ok else { throw APIError.server(status: 0, message: reply.body["error"]?.string) }
    }

    func sidebarPins() async throws -> [JSONValue]? {
        let settings: JSONValue = try await client.get("/settings")
        return settings["sidebarPins"]?.array
    }

    func saveSidebarPins(_ pins: [JSONValue]) async throws {
        try await client.put("/settings", json: .object(["sidebarPins": .array(pins)]))
    }

    func appPins() async throws -> [String] {
        let sidebar: SidebarPins = try await client.get("/sidebar")
        return sidebar.pins.filter { $0.type == "app" }.map(\.id)
    }

    func setAppPinned(id: String, pinned: Bool) async throws -> [String] {
        let reply = try await client.exchange(method: pinned ? "PUT" : "DELETE", apiPath: "/api/sidebar/pins/app/\(escape(id))", json: nil)
        guard reply.ok, let pins = reply.body["pins"]?.array else {
            throw APIError.server(status: 0, message: reply.body["error"]?.string)
        }
        return pins.compactMap { pin in pin["type"]?.string == "app" ? pin["id"]?.string : nil }
    }

    func webSessionCookie() -> HTTPCookie? { client.sessionCookie() }

    func sendFeedback(_ text: String) async throws {
        try await sendFeedback(text, context: [:])
    }

    func sendFeedback(_ text: String, context: [String: JSONValue]) async throws {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        // The app and version are always the app's own; context cannot replace them.
        let reporter = context.merging(["app": .string("ios"), "version": .string(version)]) { _, own in own }
        try await client.post("/feedback", json: .object([
            "body": .string(text),
            "client": .object(reporter),
        ]))
    }

    func upgradeCheck() async throws -> UpgradeCheck {
        try await client.get("/system/upgrade/check")
    }

    func startUpgrade(target: String) async throws -> UpgradeStarted {
        try await client.post("/system/upgrade", json: .object(["target": .string(target)]), as: UpgradeStarted.self)
    }

    /// Polled while the instance restarts after an upgrade; a 401 then is not
    /// an expired session.
    func buildInfo() async throws -> BuildInfo {
        try await client.get("/build-info", reportsUnauthorized: false)
    }

    func shareChat(sessionId: String, turnIds: [String], files: [String], agentName: String?) async throws -> ChatShareLink {
        try await client.post("/chat/sessions/\(escape(sessionId))/share", json: Self.shareBody(turnIds: turnIds, files: files, agentName: agentName), as: ChatShareLink.self)
    }

    func shareFiles(sessionId: String, turnIds: [String]) async throws -> [ChatShareFile] {
        let body: JSONValue = .object(["turnIds": .array(turnIds.map(JSONValue.string))])
        return try await client.post("/chat/sessions/\(escape(sessionId))/share/files", json: body, as: ChatShareFiles.self).files
    }

    /// `layout` is always empty: the app shares turns only, so a chat's
    /// saved tiles (a project's files) never ride along, as they would by
    /// default.
    static func shareBody(turnIds: [String], files: [String], agentName: String?) -> JSONValue {
        var body: [String: JSONValue] = ["turnIds": .array(turnIds.map(JSONValue.string)), "layout": .array([])]
        if !files.isEmpty { body["files"] = .array(files.map(JSONValue.string)) }
        if let agentName { body["agentName"] = .string(agentName) }
        return .object(body)
    }

    func allShares() async throws -> [ChatShareLink] {
        let links: [ChatShareLink] = try await client.get("/chat/shares")
        return links.filter(\.known)
    }

    func revokeShare(id: String) async throws {
        try await client.delete("/chat/shares/\(escape(id))")
    }

    func team() async throws -> TeamMembers {
        try await client.get("/dashboard-access")
    }

    /// One person, on the server, as the web's Team page removes them: a
    /// person who joined after the list loaded stays.
    func removeMember(email: String) async throws {
        try await client.delete("/team/members/\(escape(email))")
    }

    private func escape(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? value
    }
}

/// Reads tool calls out of a trace's segments, in order.
enum ToolCallExtractor {
    static func calls(in segments: [JSONValue]) -> [ToolCall] {
        var blocks: [JSONValue] = []
        for segment in segments {
            if segment["kind"]?.string == "run" {
                blocks.append(contentsOf: segment["blocks"]?.array ?? [])
            } else if let block = segment["block"] {
                blocks.append(block)
            }
        }
        return blocks.enumerated().compactMap { index, block in
            guard block["type"]?.string == "tool_use", let name = block["tool"]?.string else { return nil }
            let input = block["input"] ?? .null
            return ToolCall(
                id: block["id"]?.string ?? "\(index)",
                name: shortName(name),
                detail: describe(input),
                input: input
            )
        }
    }

    /// `mcp__app__web_fetch` → `web_fetch`.
    static func shortName(_ name: String) -> String {
        name.components(separatedBy: "__").last.flatMap { $0.isEmpty ? nil : $0 } ?? name
    }

    /// One line that says what a call worked on: its url, query, path or command.
    static func describe(_ input: JSONValue) -> String {
        let keys = ["description", "url", "query", "path", "file_path", "command", "pattern", "prompt", "text", "name"]
        for key in keys {
            if let value = input[key]?.string, !value.isEmpty {
                return value.replacingOccurrences(of: "\n", with: " ")
            }
        }
        if let first = input.object?.values.compactMap(\.string).first {
            return first.replacingOccurrences(of: "\n", with: " ")
        }
        return ""
    }
}

extension RomeBackend {
    func grantVault(_ request: VaultGrant, pin: String) async throws { throw VaultFailure.unavailable }

    /// Demo data and test doubles serve a picture as `apiFile` does, with no ETag.
    func picture(path: String, query: String?, etag: String?) async throws -> PictureResponse {
        PictureResponse(data: try await apiFile(path: path, query: query), etag: nil)
    }

    func fileHead(path: String, query: String?) async throws -> FileHead { FileHead() }

    func downloadFile(path: String, query: String?, limit: Int) async throws -> URL {
        let data = try await apiFile(path: path, query: query)
        if data.count > limit { throw APIError.tooLarge }
        let file = FileManager.default.temporaryDirectory.appending(path: "download-\(UUID().uuidString)")
        try data.write(to: file)
        return file
    }

    /// Demo data and test doubles send the text alone.
    func sendFeedback(_ text: String, context: [String: JSONValue]) async throws { try await sendFeedback(text) }

    func threadPage(sessionId: String, anchor: String, before: String?, after: String?, limit: Int) async throws -> ThreadPage {
        throw APIError.notFound
    }

    /// Demo data and test doubles move a chat's work along with it.
    func archiveChat(_ id: String, stoppingWork: Bool) async throws { try await archiveChat(id) }
    func deleteChat(_ id: String, stoppingWork: Bool) async throws { try await deleteChat(id) }
    func chatWork(chatId: String) async throws -> ConciergeChatWork { throw APIError.notFound }
    /// Test doubles start no OAuth.
    func startOAuth(provider: String, reconnect: Bool, chatId: String?) async throws -> String { throw APIError.notFound }
    /// Test doubles hold no linked files.
    func linkedFile(_ file: LinkedFile) async throws -> URL { throw APIError.notFound }
    func linkedFileKind(_ file: LinkedFile) async throws -> LinkedFileKind { .file }
    /// Test doubles archive nothing for good.
    func archivedTopicChats() async throws -> [ConciergeChat] { [] }
    func unarchiveChat(_ id: String, movingFollowsBack: Bool) async throws { throw APIError.notFound }
    /// Test doubles keep no pins.
    func pinChat(_ id: String, pinned: Bool) async throws { throw APIError.notFound }
    func movePin(_ id: String, after: String?) async throws { throw APIError.notFound }
    /// Demo data and test doubles hold every message in the newest page.
    func messages(sessionId: String, through: String, limit: Int) async throws -> MessagePage {
        try await messages(sessionId: sessionId, before: nil, limit: limit)
    }
    func taskList(chatId: String) async throws -> TaskListResponse { TaskListResponse(chatId: chatId, groups: []) }
    func endedTasks(chatId: String, endedBefore: String) async throws -> TaskListResponse { TaskListResponse(chatId: chatId, groups: []) }
    func taskLinks(chatId: String, ids: [String]) async throws -> TaskLinksResponse { TaskLinksResponse(tasks: []) }
    func stopListedTask(chatId: String, taskId: String) async throws { throw APIError.notFound }
    func markListedTaskDone(chatId: String, taskId: String) async throws { throw APIError.notFound }
    func cancelListedCheck(chatId: String, checkId: String) async throws { throw APIError.notFound }
    func unfollowListed(chatId: String, source: String, target: String) async throws { throw APIError.notFound }
    func setListedRoutineEnabled(chatId: String, routineId: String, enabled: Bool) async throws { throw APIError.notFound }
    func deleteListedRoutine(chatId: String, routineId: String) async throws { throw APIError.notFound }
    func setListedBriefEnabled(chatId: String, enabled: Bool) async throws { throw APIError.notFound }
    func chatOutputs(chatId: String) async throws -> ChatOutputsResponse { ChatOutputsResponse(outputs: []) }
    /// Test doubles share no files.
    func shareOutput(chatId: String, outputId: String, update: Bool) async throws -> OutputShareResult { throw APIError.notFound }
    /// Demo data and test doubles hold the file as it is.
    func asset(path: String, width: Int?) async throws -> Data { try await asset(path: path) }
    /// Demo data and test doubles belong to no account.
    var account: AccountStamp { .unchecked }

    func connectCall(method: String, apiPath: String, body: JSONValue?) async throws -> ConnectReply { throw APIError.notFound }
    func appCall(appId: String, method: String, path: String, body: JSONValue?) async throws -> ConnectReply { throw APIError.notFound }
    func connectors() async throws -> [ConnectorState] { [] }
    /// Demo data and test doubles serve no files.
    func publicFile(path: String) async throws -> Data { throw APIError.notFound }
    func instanceSettings() async -> InstanceSettings? { InstanceSettings() }
    func pendingApprovals() async throws -> [PendingApproval] { [] }
    func startTopicChat(workingFolders: [WorkingFolder]) async throws -> ConciergeChat { try await startTopicChat() }
    func startTopicChat(workingFolders: [WorkingFolder], appId: String?) async throws -> ConciergeChat { try await startTopicChat(workingFolders: workingFolders) }
    func openAppMainChat(appId: String) async throws -> ConciergeChat { throw APIError.notFound }
    func chatSettings(chatId: String) async throws -> ChatSettings { throw APIError.notFound }
    func updateChatSettings(chatId: String, _ update: ChatSettingsUpdate) async throws -> ChatSettings { throw APIError.notFound }
    func chatLocations() async throws -> ChatLocations { throw APIError.notFound }
    func deviceFolder(deviceId: String, path: String?) async throws -> DeviceFolderListing { throw APIError.notFound }
    func createProject(name: String) async throws -> ChatLocations.Project { throw APIError.notFound }
    func createDeviceFolder(deviceId: String, parent: String, name: String) async throws -> String { throw APIError.notFound }
    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?) async throws -> CreatedTurn {
        try await send(sessionId: sessionId, text: text, files: files, inputId: inputId, priority: priority)
    }
    /// Stand-ins take the comments with the reply's send.
    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?, comments: [CommentDraft]) async throws -> CreatedTurn {
        try await send(sessionId: sessionId, text: text, files: files, inputId: inputId, priority: priority, reply: reply)
    }
    func routines() async throws -> [RoutineRef] { throw APIError.notFound }
    func createRoutine(_ body: JSONValue) async throws -> RoutineRef { throw APIError.notFound }
    func notifyServiceConnected(chatId: String, service: String) async {}
    func reportDeviceConnections(_ report: DeviceConnectionReport) async throws {}
    /// Demo data and test doubles have no read mark: no unread line.
    func readMark(sessionId: String) async -> String? { nil }
    /// Stand-ins (demo, tests) are no guardian of a real instance.
    func isGuardian() async -> Bool { false }
    func setGuardianLanguage(_ code: String) async throws {}
    /// Stand-ins have no voice input.
    func voiceInputInfo() async throws -> VoiceInputInfo? { nil }
    func voiceInputSocket() -> URLRequest? { nil }
    func voiceConversationInfo() async throws -> VoiceConversationInfo? { nil }
    func voiceConversationSocket() -> URLRequest? { nil }
    func voiceSpeaking() async throws -> VoiceSpeaking { .standard }
    func saveVoiceSpeaking(_ speaking: VoiceSpeaking) async throws -> VoiceSpeaking { speaking }
    func voiceSample(_ speaking: VoiceSpeaking, language: String) async throws -> Data { throw APIError.notFound }
    func apps() async throws -> [InstalledApp] { [] }
    /// Stand-ins offer no upgrades and change no app.
    func appUpgrades() async throws -> [AppUpgrade] { [] }
    func upgradeApp(id: String, source: JSONValue) async throws { throw APIError.notFound }
    func setAppEnabled(id: String, enabled: Bool) async throws { throw APIError.notFound }
    func uninstallApp(id: String, purge: Bool) async throws { throw APIError.notFound }
    func sidebarPins() async throws -> [JSONValue]? { nil }
    func saveSidebarPins(_ pins: [JSONValue]) async throws { throw APIError.notFound }
    func appPins() async throws -> [String] { throw APIError.notFound }
    func setAppPinned(id: String, pinned: Bool) async throws -> [String] { throw APIError.notFound }
    func webSessionCookie() -> HTTPCookie? { nil }
    func refreshAITools(_ provider: DefaultModelProvider) async throws -> AIToolsStatus { try await aiTools() }
    func startChatGPTDeviceLogin() async throws -> DeviceLoginCode { throw APIError.notFound }
    func cancelChatGPTDeviceLogin() async {}
    func logOut(_ account: AIAccount, moveExisting: Bool) async throws { throw APIError.notFound }
    func setDefaultProvider(_ provider: DefaultModelProvider, moveExisting: Bool) async throws { throw APIError.notFound }
    func chatSession(_ id: String) async throws -> ChatSession { throw APIError.notFound }
    func modelOptions() async throws -> ModelOptions { throw APIError.notFound }
    func devices() async throws -> [ChatDevice] { throw APIError.notFound }
    func lastDevices() async throws -> [ChatDevice] { throw APIError.notFound }
    var thisDeviceId: String? { nil }
    func setModel(sessionId: String, _ selection: String) async throws -> ChatSession { throw APIError.notFound }
    func romeCredits() async throws -> RomeCreditsResponse.Credits? { nil }
    func claudeLoginSocket() -> LoginSocket? { nil }
    func answerInteraction(sessionId: String, toolUseId: String, output: JSONValue) async throws { throw APIError.notFound }
    func switchProviderFailure(messageId: String, change: JSONValue) async throws -> Bool { throw APIError.notFound }
    func continueProviderFailure(messageId: String) async throws { throw APIError.notFound }
    func shareChat(sessionId: String, turnIds: [String], files: [String], agentName: String?) async throws -> ChatShareLink { throw APIError.notFound }
    func shareFiles(sessionId: String, turnIds: [String]) async throws -> [ChatShareFile] { throw APIError.notFound }
    func allShares() async throws -> [ChatShareLink] { [] }
    func revokeShare(id: String) async throws {}
    func team() async throws -> TeamMembers { TeamMembers(cloudEmailAccess: []) }
    func removeMember(email: String) async throws {}
}

/// The Concierge's name as the dashboard shows it: trimmed, and nil when
/// blank, so the caller's fallback shows.
enum AgentName {
    static func display(_ configured: String?) -> String? {
        let name = configured?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? nil : name
    }

    /// What the Agent is called on screen: its own name, or Rome when none is
    /// set. Never "Chat" or "Concierge", which name the screen and the code.
    static let fallback = "Rome"

    static func shown(_ configured: String?) -> String {
        display(configured) ?? fallback
    }
}
