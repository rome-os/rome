import Foundation
import Testing
@testable import Rome

/// A backend that serves one chat from memory, paged the way the server pages.
@MainActor
final class FakeBackend: RomeBackend {
    let displayOrigin = "test"
    let bus = LocalEventBus()
    var events: LiveEventSource { bus }

    var stored: [ChatMessage] = []
    var turns: [ActiveTurn] = []
    var interrupted: [String] = []
    /// Whether an interrupt ends the turn on the server.
    var interruptEndsTurn = true

    /// Runs while an older page is in flight, after the page was read.
    var duringOlderFetch: (() async -> Void)?
    /// How many times the newest page and the chat list were fetched.
    var newestFetches = 0
    var sessionFetches = 0
    /// Runs while the newest page is in flight.
    var duringNewestFetch: (() async -> Void)?
    /// Reads of the newest page on their way now, and the most at once.
    var newestInFlight = 0
    var newestMostInFlight = 0
    /// How many times the active turns were read.
    var turnReads = 0

    /// Set, every message read fails with it.
    var messagesError: APIError?

    /// The voice conversation's voice and speed, as saved; a set error fails the save.
    var speaking = VoiceSpeaking.standard
    var speakingSaveError: APIError?
    var savedSpeaking: [VoiceSpeaking] = []
    /// A sample's WAV; nil fails it.
    var sample: Data?
    var sampleAsks: [(VoiceSpeaking, String)] = []

    /// Runs while a read of the voice and speed is on its way, after it read them.
    var duringSpeakingRead: (() async -> Void)?

    func voiceSpeaking() async throws -> VoiceSpeaking {
        let read = speaking
        if let duringSpeakingRead { await duringSpeakingRead() }
        return read
    }

    func saveVoiceSpeaking(_ speaking: VoiceSpeaking) async throws -> VoiceSpeaking {
        if let speakingSaveError { throw speakingSaveError }
        savedSpeaking.append(speaking)
        self.speaking = speaking
        return speaking
    }

    func voiceSample(_ speaking: VoiceSpeaking, language: String) async throws -> Data {
        sampleAsks.append((speaking, language))
        guard let sample else { throw APIError.server(status: 502, message: "The voice could not be played") }
        return sample
    }

    /// The routines `GET /routines` answers; nil fails the read.
    var routineList: [RoutineRef]?
    /// What `POST /routines` answers, and the bodies it was sent.
    var createReply: Result<RoutineRef, APIError> = .failure(.notFound)
    var created: [JSONValue] = []

    func routines() async throws -> [RoutineRef] {
        guard let routineList else { throw APIError.notFound }
        return routineList
    }

    func createRoutine(_ body: JSONValue) async throws -> RoutineRef {
        created.append(body)
        return try createReply.get()
    }

    /// Set, the page each read answers, by the cursor it passes (nil for the
    /// newest), as the server hands them out; a page missing fails.
    var servedPages: [String?: MessagePage] = [:]

    var threadPages: [String: ThreadPage] = [:]
    var threadReads: [(anchor: String, before: String?, after: String?, limit: Int)] = []
    var threadError: APIError?
    var duringThreadFetch: (() async -> Void)?

    func threadPage(sessionId: String, anchor: String, before: String?, after: String?, limit: Int) async throws -> ThreadPage {
        threadReads.append((anchor, before, after, limit))
        if let threadError { throw threadError }
        let page = threadPages[before.map { "before:\($0)" } ?? after.map { "after:\($0)" } ?? "open"]
        if let duringThreadFetch { await duringThreadFetch() }
        guard let page else { throw APIError.notFound }
        return page
    }

    func messages(sessionId: String, before: String?, limit: Int) async throws -> MessagePage {
        pageLimits.append(limit)
        if before == nil {
            newestInFlight += 1
            newestMostInFlight = max(newestMostInFlight, newestInFlight)
        }
        defer { if before == nil { newestInFlight -= 1 } }
        if let messagesError { throw messagesError }
        if !servedPages.isEmpty {
            guard let page = servedPages[before] else { throw APIError.notFound }
            return page
        }
        let end = before.flatMap { cursor in stored.firstIndex { $0.id == cursor } } ?? stored.count
        let start = max(0, end - limit)
        let page = MessagePage(messages: Array(stored[start..<end]), nextCursor: start > 0 ? stored[start].id : nil)
        if before != nil, let hook = duringOlderFetch {
            duringOlderFetch = nil
            await hook()
        }
        if before == nil {
            newestFetches += 1
            if let hook = duringNewestFetch {
                duringNewestFetch = nil
                await hook()
            }
        }
        return page
    }

    /// The messages the pill's reads reached down to, in order.
    var throughReads: [String] = []
    /// How many reads that reach down to a message fail before one works.
    var throughFailures = 0
    /// Runs inside a read that reaches down to a message.
    var duringThroughFetch: (() async -> Void)?
    func messages(sessionId: String, through: String, limit: Int) async throws -> MessagePage {
        throughReads.append(through)
        if throughFailures > 0 {
            throughFailures -= 1
            throw APIError.notFound
        }
        let page: MessagePage
        if servedPages.isEmpty, messagesError == nil, let index = stored.firstIndex(where: { $0.id == through }) {
            // As the server does: five messages of context above the target.
            let start = min(max(0, index - 5), max(0, stored.count - limit))
            page = MessagePage(messages: Array(stored[start...]), nextCursor: start > 0 ? stored[start].id : nil)
        } else {
            page = try await messages(sessionId: sessionId, before: nil, limit: limit)
        }
        // The hook runs after the page was read, as a change on the server would.
        if let hook = duringThroughFetch {
            duringThroughFetch = nil
            await hook()
        }
        return page
    }

    /// Set, the active turns cannot be read.
    var activeTurnsError: APIError?

    func activeTurns(sessionId: String) async throws -> [ActiveTurn] {
        turnReads += 1
        if let activeTurnsError { throw activeTurnsError }
        return turns
    }

    func interrupt(turnId: String) async throws {
        interrupted.append(turnId)
        if interruptEndsTurn { turns.removeAll { $0.turnId == turnId } }
    }

    /// The person's main chat, as `/concierge/session` names it; nil fails.
    var mainChat: ConciergeSessionInfo?
    func conciergeSession() async throws -> ConciergeSessionInfo {
        guard let mainChat else { throw APIError.network }
        return mainChat
    }

    /// Topic chats and the calls that start and write to them, in order.
    var topicChats: [ConciergeChat] = []
    var calls: [String] = []
    var startFails = false

    /// Runs inside the chat-list fetch, before it answers.
    var duringChatsFetch: (() async -> Void)?

    /// How many times the Concierge's list was fetched.
    var conciergeChatsFetches = 0

    /// The main chat's unread replies in the Concierge's list.
    var mainUnread = 0

    func conciergeChats() async throws -> [ConciergeChat] {
        conciergeChatsFetches += 1
        // Each chat's times, from its row of the chat list, in the
        // instance's order.
        let topics = topicChats.map { chat in
            var chat = chat
            let row = sessionRows.first { $0.id == chat.id }
            chat.activityAt = row?.activityAt
            chat.pinnedAt = row?.pinnedAt
            return chat
        }
        let answer = [ConciergeChat(id: conciergeChatID, name: "", main: true, unread: mainUnread)] + DemoBackend.listedAsInstance(topics)
        await duringChatsFetch?()
        return answer
    }

    func startTopicChat() async throws -> ConciergeChat {
        calls.append("start")
        if startFails { throw APIError.network }
        let chat = ConciergeChat(id: "topic-\(topicChats.count + 1)", name: "", main: false, unread: 0)
        topicChats.append(chat)
        return chat
    }

    func startTopicChat(workingFolders: [WorkingFolder]) async throws -> ConciergeChat {
        guard !workingFolders.isEmpty else { return try await startTopicChat() }
        calls.append("start in \(workingFolders.map(\.id).joined(separator: ","))")
        if startFails { throw APIError.network }
        let chat = ConciergeChat(id: "topic-\(topicChats.count + 1)", name: "", main: false, unread: 0)
        topicChats.append(chat)
        return chat
    }

    func startTopicChat(workingFolders: [WorkingFolder], appId: String?) async throws -> ConciergeChat {
        guard let appId else { return try await startTopicChat(workingFolders: workingFolders) }
        calls.append("start with \(appId)")
        if startFails { throw APIError.network }
        let chat = ConciergeChat(id: "topic-\(topicChats.count + 1)", name: "", main: false, unread: 0, appId: appId)
        topicChats.append(chat)
        return chat
    }

    /// An app's main chat: the one there is, else a new one named after the app.
    func openAppMainChat(appId: String) async throws -> ConciergeChat {
        calls.append("open app main \(appId)")
        if let chat = topicChats.first(where: { $0.appMain == true && $0.appId == appId }) { return chat }
        let chat = ConciergeChat(id: "app-main-\(appId)", name: appId, main: false, unread: 0, appId: appId, appMain: true)
        topicChats.append(chat)
        return chat
    }

    /// Each topic chat's settings, as the server has them.
    var chatSettingsById: [String: ChatSettings] = [:]
    /// The next settings save answers this, as a refusal.
    var settingsError: APIError?

    func chatSettings(chatId: String) async throws -> ChatSettings {
        calls.append("settings \(chatId)")
        guard let settings = chatSettingsById[chatId] else { throw APIError.notFound }
        return settings
    }

    func updateChatSettings(chatId: String, _ update: ChatSettingsUpdate) async throws -> ChatSettings {
        calls.append("save \(chatId) name=\(update.name ?? "-") folders=\(update.workingFolders.map { $0.map(\.id).joined(separator: ",") } ?? "-") expected=\(update.expectedWorkingFolders.map { $0.map(\.id).joined(separator: ",") } ?? "-") notes=\(update.notes ?? "-") expectedNotes=\(update.expectedNotes ?? "-") remove=\(update.removeDecisions?.joined(separator: ",") ?? "-")")
        if let settingsError { self.settingsError = nil; throw settingsError }
        var settings = chatSettingsById[chatId] ?? ChatSettings(name: "", workingFolders: [])
        if let name = update.name { settings.name = name }
        if let folders = update.workingFolders { settings.workingFolders = folders }
        if let notes = update.notes { settings.notes = notes }
        if let removed = update.removeDecisions { settings.decisions = settings.decisions?.filter { !removed.contains($0.id) } }
        chatSettingsById[chatId] = settings
        return settings
    }

    func archiveChat(_ id: String) async throws {
        calls.append("archive \(id)")
        topicChats.removeAll { $0.id == id }
    }

    var pinFails = false
    /// Pins as the server does: on the chat list's row.
    func pinChat(_ id: String, pinned: Bool) async throws {
        calls.append(pinned ? "pin \(id)" : "unpin \(id)")
        if pinFails { throw APIError.network }
        if let index = sessionRows.firstIndex(where: { $0.id == id }) {
            sessionRows[index].pinnedAt = pinned ? RomeDate.string(.now) : nil
        }
    }

    func deleteChat(_ id: String) async throws {
        calls.append("delete \(id)")
        topicChats.removeAll { $0.id == id }
    }

    /// What a topic chat's delete would move; nil, the read fails, as on an
    /// older instance. `chatWorkDelay` holds the answer back.
    var chatWorkAnswer: ConciergeChatWork?
    var chatWorkDelay: Duration?

    func archiveChat(_ id: String, stoppingWork: Bool) async throws {
        calls.append(stoppingWork ? "archive \(id) stopping work" : "archive \(id)")
        if let chat = topicChats.first(where: { $0.id == id }) {
            archivedRows.insert(ChatSession(id: id, name: chat.name, agentName: ChatSession.conciergeAgent, archivedAt: RomeDate.string(.now), activityAt: RomeDate.string(.now)), at: 0)
        }
        topicChats.removeAll { $0.id == id }
    }

    func deleteChat(_ id: String, stoppingWork: Bool) async throws {
        calls.append(stoppingWork ? "delete \(id) stopping work" : "delete \(id)")
        topicChats.removeAll { $0.id == id }
        archivedRows.removeAll { $0.id == id }
    }

    /// Every archived chat, task chats included, which `archivedTopicChats`
    /// leaves out as `GET /concierge/chats?status=archived` does.
    /// `archivedFetches` counts the reads.
    var archivedRows: [ChatSession] = []
    var archivedFetches = 0
    var unarchiveFails = false

    /// Runs inside the archived list's fetch, after the list is read and
    /// before it answers: a change made here lands while the read is under way.
    var duringArchivedFetch: (() async -> Void)?

    /// The archived rows as an instance lists them: the latest archived first.
    func archivedTopicChats() async throws -> [ConciergeChat] {
        archivedFetches += 1
        let rows = archivedRows.filter(\.isArchivedTopicChat)
        let times = rows.map { $0.archivedAt.flatMap(RomeDate.parse) ?? .distantPast }
        let order = rows.indices.sorted { a, b in times[a] != times[b] ? times[a] > times[b] : a < b }
        let chats = order.map { ConciergeChat(id: rows[$0].id, name: rows[$0].name, main: false, archived: true) }
        await duringArchivedFetch?()
        return chats
    }

    func unarchiveChat(_ id: String, movingFollowsBack: Bool) async throws {
        calls.append(movingFollowsBack ? "restore \(id) moving follows back" : "restore \(id)")
        if unarchiveFails { throw APIError.network }
        guard let row = archivedRows.first(where: { $0.id == id }) else { throw APIError.notFound }
        archivedRows.removeAll { $0.id == id }
        topicChats.append(ConciergeChat(id: id, name: row.name, main: false, unread: 0))
    }

    func chatWork(chatId: String) async throws -> ConciergeChatWork {
        calls.append("work \(chatId)")
        if let chatWorkDelay { try await Task.sleep(for: chatWorkDelay) }
        guard let chatWorkAnswer else { throw APIError.notFound }
        return chatWorkAnswer
    }

    /// Share links: what each create asked for, the answer it gets, the
    /// chat's links, and the revokes, in order.
    var shareRequests: [(sessionId: String, turnIds: [String], agentName: String?)] = []
    var shareAnswer: Result<ChatShareLink, APIError> = .success(ChatShareLink(id: "s1", url: "/share/tok1", title: "Trip"))
    var shareLinks: [ChatShareLink] = []
    var revoked: [String] = []
    var revokeError: APIError?

    /// Runs inside a share, after the instance took it.
    var duringShare: (() async -> Void)?

    func shareChat(sessionId: String, turnIds: [String], agentName: String?) async throws -> ChatShareLink {
        shareRequests.append((sessionId, turnIds, agentName))
        await duringShare?()
        return try shareAnswer.get()
    }

    /// How many times every link was listed.
    var sharesListed = 0
    func allShares() async throws -> [ChatShareLink] {
        sharesListed += 1
        if let sharesError { throw sharesError }
        return shareLinks
    }
    var sharesError: APIError?

    /// Runs inside a revoke, before it answers.
    var duringRevoke: (() async -> Void)?

    func revokeShare(id: String) async throws {
        revoked.append(id)
        await duringRevoke?()
        if let revokeError { throw revokeError }
        shareLinks.removeAll { $0.id == id }
    }

    /// The team as the instance holds it; a set error fails the read.
    var teamMembers = TeamMembers(cloudEmailAccess: [])
    var teamError: APIError?
    /// Every email a removal asked for, in order.
    var removedMembers: [String] = []
    /// Set, every removal fails with it.
    var removeMemberError: APIError?
    /// Runs inside a removal, before it answers.
    var duringRemoveMember: (() async -> Void)?

    func team() async throws -> TeamMembers {
        if let teamError { throw teamError }
        return teamMembers
    }

    func removeMember(email: String) async throws {
        removedMembers.append(email)
        await duringRemoveMember?()
        if let removeMemberError { throw removeMemberError }
        teamMembers.cloudEmailAccess.removeAll { $0 == email }
    }

    /// The files of the last send.
    var sentFiles: [OutgoingFile] = []

    func asset(path: String) async throws -> Data { throw APIError.notFound }
    /// Files under `/api`, by path; any other path is not found.
    var apiFiles: [String: Data] = [:]
    /// The `/api` files asked for, in order.
    var apiFileRequests: [String] = []
    /// Runs inside a file request, before it answers.
    var duringApiFile: (() async -> Void)?
    func apiFile(path: String, query: String?) async throws -> Data {
        apiFileRequests.append(path)
        await duringApiFile?()
        guard let data = apiFiles[path] else { throw APIError.notFound }
        return data
    }
    var origin: URL? = nil

    /// What `GET /chat/sessions/:id/outputs` answers, in turn; the last stays.
    var outputReplies: [ChatOutputsResponse] = []
    /// How many times a chat's outputs were read.
    var outputReads = 0
    /// Runs once inside the next outputs read, after it took its answer.
    var duringOutputRead: (() async -> Void)?
    /// Set, every outputs read fails with it.
    var outputsError: APIError?
    func chatOutputs(chatId: String) async throws -> ChatOutputsResponse {
        outputReads += 1
        if let outputsError { throw outputsError }
        let reply = outputReplies.count > 1 ? outputReplies.removeFirst() : (outputReplies.first ?? ChatOutputsResponse(outputs: []))
        if let during = duringOutputRead {
            duringOutputRead = nil
            await during()
        }
        return reply
    }

    /// What each output share answers; runs `duringShareOutput` first.
    var shareOutputAnswer: Result<OutputShareResult, APIError> = .success(OutputShareResult(id: "tok", url: "/share/tok"))
    var duringShareOutput: (() async -> Void)?
    func shareOutput(chatId: String, outputId: String, update: Bool) async throws -> OutputShareResult {
        await duringShareOutput?()
        return try shareOutputAnswer.get()
    }

    /// The task list each read answers, by chat; a missing one fails.
    var taskLists: [String: TaskListResponse] = [:]
    var taskListReads = 0
    /// What a Stop from the task list fails with; nil lets it through.
    var stopListedError: APIError?
    var stoppedFromList: [String] = []
    /// Set, every task list read throws it (a cancellation, say).
    var taskListError: Error?
    /// Runs inside each task list read, before it answers.
    var duringTaskListRead: (() async -> Void)?
    func taskList(chatId: String) async throws -> TaskListResponse {
        taskListReads += 1
        await duringTaskListRead?()
        if let taskListError { throw taskListError }
        guard let list = taskLists[chatId] else { throw APIError.notFound }
        return list
    }
    /// The task chats task link reads find, and the ids each read asked for.
    var linkedTasks: [TaskLinkInfo] = []
    var taskLinkReads: [[String]] = []
    func taskLinks(chatId: String, ids: [String]) async throws -> TaskLinksResponse {
        taskLinkReads.append(ids)
        return TaskLinksResponse(tasks: linkedTasks.filter { ids.contains($0.id) })
    }
    /// The Ended pages after the first, by cursor; a missing one fails.
    var endedPages: [String: TaskListResponse] = [:]
    var endedReads: [String] = []
    func endedTasks(chatId: String, endedBefore: String) async throws -> TaskListResponse {
        endedReads.append(endedBefore)
        guard let page = endedPages[endedBefore] else { throw APIError.notFound }
        return page
    }
    func stopListedTask(chatId: String, taskId: String) async throws {
        stoppedFromList.append(taskId)
        if let stopListedError { throw stopListedError }
    }
    /// Every other task list action, as "<action> <row>"; each fails with
    /// `listActionError` when it is set.
    var listActions: [String] = []
    var listActionError: APIError?
    private func listAction(_ text: String) throws {
        listActions.append(text)
        if let listActionError { throw listActionError }
    }
    func markListedTaskDone(chatId: String, taskId: String) async throws { try listAction("done \(taskId)") }
    func cancelListedCheck(chatId: String, checkId: String) async throws { try listAction("cancel \(checkId)") }
    func unfollowListed(chatId: String, source: String, target: String) async throws { try listAction("unfollow \(source):\(target)") }
    func setListedRoutineEnabled(chatId: String, routineId: String, enabled: Bool) async throws { try listAction("\(enabled ? "resume" : "pause") \(routineId)") }
    func deleteListedRoutine(chatId: String, routineId: String) async throws { try listAction("delete \(routineId)") }
    func setListedBriefEnabled(chatId: String, enabled: Bool) async throws { try listAction("\(enabled ? "resume" : "pause") brief") }

    /// Off, every send fails, as it always did here.
    var sendSucceeds = false

    /// The reply each send named, in order.
    var sentReplies: [ReplyTarget?] = []
    /// The comments each send carried, in order.
    var sentComments: [[CommentDraft]] = []

    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?, comments: [CommentDraft]) async throws -> CreatedTurn {
        sentComments.append(comments)
        return try await send(sessionId: sessionId, text: text, files: files, inputId: inputId, priority: priority, reply: reply)
    }

    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority, reply: ReplyTarget?) async throws -> CreatedTurn {
        sentReplies.append(reply)
        return try await send(sessionId: sessionId, text: text, files: files, inputId: inputId, priority: priority)
    }

    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority) async throws -> CreatedTurn {
        sentFiles = files
        sentInputIds.append(inputId)
        calls.append(files.isEmpty ? "send \(sessionId) \(text)" : "send \(sessionId) \(text) [\(files.count) files]")
        if sendSucceeds { return CreatedTurn(turnId: sendTurnId, inputId: inputId, disposition: "started") }
        throw sendError
    }
    /// The input id of each send, in order.
    var sentInputIds: [String] = []
    /// What a send fails with when `sendSucceeds` is off.
    var sendError: APIError = .network
    /// The turn a successful send starts; nil is a send that started none.
    var sendTurnId: String? = "turn"
    var answeredSessions: [String] = []
    var answeredWidgets: [String] = []
    /// What an answer fails with; nil lets it through.
    var answerError: APIError? = .network
    var pending: [PendingApproval] = []
    /// The page size of each fetch, in order.
    var pageLimits: [Int] = []

    func pendingApprovals() async throws -> [PendingApproval] { pending }

    func answerWidget(widgetId: String, name: String, context: JSONValue) async throws -> WidgetEventReply {
        answeredWidgets.append(widgetId)
        if let answerError { throw answerError }
        return WidgetEventReply(answered: true)
    }
    /// The chats marked read, in order.
    var reads: [String] = []
    func markRead(sessionId: String) async { reads.append(sessionId) }
    /// What the chat had unread, as `GET /chat/sessions/:id` gives it, and
    /// how many reads had gone out each time it was asked for.
    var unreadValue: UnreadAtOpen?
    var readsBeforeMark: [Int] = []
    func unreadAtOpen(sessionId: String) async -> UnreadAtOpen? {
        readsBeforeMark.append(reads.count)
        return unreadValue
    }
    /// The chats the list holds.
    var sessionRows: [ChatSession] = []
    /// Runs inside the chat list's fetch, after the rows it answers were read.
    var duringSessionsFetch: (() async -> Void)?
    func sessions() async throws -> [ChatSession] {
        sessionFetches += 1
        let rows = sessionRows
        await duringSessionsFetch?()
        return rows
    }
    /// What `GET /approvals/:id` answers, by id; an approval not here fails the read.
    var approvalAnswers: [String: ApprovalRecord] = [:]
    /// How long that read takes to answer.
    var approvalDelay: Duration?
    /// Every approval read, by id, in order.
    var approvalReads: [String] = []
    func approval(id: String) async throws -> ApprovalRecord {
        approvalReads.append(id)
        let answer = approvalAnswers[id]
        if let approvalDelay { try? await Task.sleep(for: approvalDelay) }
        guard let answer else { throw APIError.network }
        return answer
    }
    var grants: [VaultGrant] = []
    var grantFailure: VaultFailure?
    var beforeGrantReply: (() throws -> Void)?
    func grantVault(_ request: VaultGrant, pin: String) async throws {
        grants.append(request)
        try beforeGrantReply?()
        if let grantFailure { throw grantFailure }
    }
    /// What a decision on an approval fails with; nil lets it through.
    var resolveError: APIError? = .network
    var resolved: [String] = []
    func resolveApproval(id: String, approve: Bool) async throws {
        if let resolveError { throw resolveError }
        resolved.append(id)
    }
    func toolCalls(traceMessageId: String) async throws -> [ToolCall] { [] }
    /// What the AI status reads answer; nil fails them.
    var aiStatus: AIToolsStatus?
    var aiReads = 0
    var deviceCode = DeviceLoginCode(userCode: "ABCD-1234", verificationUrl: "https://auth.example/device")
    var deviceLoginCancels = 0
    var answeredCards: [(sessionId: String, toolUseId: String, output: JSONValue)] = []
    /// Set, a card's answer fails.
    var answerFails = false
    func aiTools() async throws -> AIToolsStatus {
        aiReads += 1
        guard let aiStatus else { throw APIError.network }
        return aiStatus
    }
    func refreshAITools(_ provider: DefaultModelProvider) async throws -> AIToolsStatus { try await aiTools() }
    func startChatGPTDeviceLogin() async throws -> DeviceLoginCode { deviceCode }
    func cancelChatGPTDeviceLogin() async { deviceLoginCancels += 1 }
    func answerInteraction(sessionId: String, toolUseId: String, output: JSONValue) async throws {
        if answerFails { throw APIError.network }
        answeredCards.append((sessionId, toolUseId, output))
    }
    /// The provider failure buttons sent, as (message id, switch body or nil for continue).
    var failureCalls: [(messageId: String, change: JSONValue?)] = []
    /// Set, a failure card's button fails with it.
    var failureError: APIError?
    /// Set, a switch answers that the option went stale and a fresh card was written.
    var switchRefreshes = false
    func switchProviderFailure(messageId: String, change: JSONValue) async throws -> Bool {
        if let failureError { throw failureError }
        failureCalls.append((messageId, change))
        return switchRefreshes
    }
    /// What the chat reads answer, and the Back to default calls made.
    var chatSessionRead: ChatSession?
    var sessionReads = 0
    var followDefaultCalls: [String] = []
    /// Set, the chat read waits here until the test lets it go.
    var sessionReadGate: (() async -> Void)?
    /// Set, a chat's own read answers its row in `sessionRows` with the
    /// list's state, as a newer instance does.
    var answersRows = false
    /// How many times a chat's own row was read so.
    var rowReads = 0
    /// Runs inside a chat's own row read, after the row it answers was read.
    var duringRowRead: (() async -> Void)?
    func chatSession(_ id: String) async throws -> ChatSession {
        if answersRows {
            rowReads += 1
            guard var row = sessionRows.first(where: { $0.id == id }) else { throw APIError.notFound }
            row.running = row.running ?? false
            row.lastTurnFailed = row.lastTurnFailed ?? false
            row.awaitingGuardian = row.awaitingGuardian ?? false
            await duringRowRead?()
            return row
        }
        sessionReads += 1
        await sessionReadGate?()
        guard let chatSessionRead else { throw APIError.notFound }
        return chatSessionRead
    }
    /// Set, Back to default fails.
    var followDefaultFails = false
    func followDefault(sessionId: String) async throws -> ChatSession {
        followDefaultCalls.append(sessionId)
        if followDefaultFails { throw APIError.network }
        return ChatSession(id: sessionId, name: "", followsDefault: true)
    }
    /// The logouts and default changes sent, with their moveExisting.
    var logOutCalls: [(account: AIAccount, moveExisting: Bool)] = []
    var defaultCalls: [(provider: DefaultModelProvider, moveExisting: Bool)] = []
    func logOut(_ account: AIAccount, moveExisting: Bool) async throws { logOutCalls.append((account, moveExisting)) }
    func setDefaultProvider(_ provider: DefaultModelProvider, moveExisting: Bool) async throws { defaultCalls.append((provider, moveExisting)) }
    func continueProviderFailure(messageId: String) async throws {
        if let failureError { throw failureError }
        failureCalls.append((messageId, nil))
    }
    func setConciergeEnabled(_ enabled: Bool) async throws {}
    func search(_ query: String) async throws -> [SearchHit] { [] }
    var identity: Result<AccountIdentity?, Error> = .success(nil)
    func me() async throws -> AccountIdentity? { try identity.get() }
    func sendFeedback(_ text: String) async throws {}

    // MARK: Connect cards

    /// The connector list each read answers, in turn; the last one repeats. Nil fails the read.
    var connectorReads: [[ConnectorState]?] = []
    var connectorReadCount = 0
    /// Replies per API path, in turn; the last one repeats.
    var replies: [String: [ConnectReply]] = [:]
    var connectCalls: [(method: String, path: String, body: JSONValue?)] = []
    var notified: [(chatId: String, service: String)] = []
    /// Runs after a call takes its reply and before it answers, so a test
    /// can hold one call while another overtakes it.
    var beforeConnectReply: ((Int) async -> Void)?

    func connectors() async throws -> [ConnectorState] {
        guard !connectorReads.isEmpty else { return [] }
        let index = min(connectorReadCount, connectorReads.count - 1)
        connectorReadCount += 1
        guard let list = connectorReads[index] else { throw APIError.network }
        return list
    }

    func connectCall(method: String, apiPath: String, body: JSONValue?) async throws -> ConnectReply {
        connectCalls.append((method, apiPath, body))
        guard var queue = replies[apiPath], !queue.isEmpty else { return ConnectReply(ok: false, body: .object([:])) }
        let reply = queue.count > 1 ? queue.removeFirst() : queue[0]
        replies[apiPath] = queue
        await beforeConnectReply?(connectCalls.count)
        return reply
    }

    func notifyServiceConnected(chatId: String, service: String) async {
        notified.append((chatId, service))
    }

    /// An app's call, recorded and answered as `connectCall` is, at `/api/apps/<appId>/<path>`.
    func appCall(appId: String, method: String, path: String, body: JSONValue?) async throws -> ConnectReply {
        try await connectCall(method: method, apiPath: "/api/apps/\(appId)/\(path)", body: body)
    }

    /// Each OAuth start asked, and the page it answers; nil fails it.
    var oauthStarts: [(provider: String, reconnect: Bool, chatId: String?)] = []
    var oauthRedirect: String? = "https://romeos.cc/connections/github/authorize?state=s"
    func startOAuth(provider: String, reconnect: Bool, chatId: String?) async throws -> String {
        oauthStarts.append((provider, reconnect, chatId))
        guard let oauthRedirect else { throw APIError.server(status: 503, message: nil) }
        return oauthRedirect
    }

    var check: Result<UpgradeCheck, Error> = .success(UpgradeCheck(current: .init(version: "1.0.0"), latest: .init(version: "1.0.0"), upgradeAvailable: false))
    var startResults: [Result<UpgradeStarted, Error>] = []
    var started: [String] = []
    var buildVersion: String?
    /// How long the upgrade check takes to answer.
    var checkDelay: Duration?

    func upgradeCheck() async throws -> UpgradeCheck {
        if let checkDelay { try? await Task.sleep(for: checkDelay) }
        return try check.get()
    }

    func startUpgrade(target: String) async throws -> UpgradeStarted {
        started.append(target)
        return try (startResults.isEmpty ? .success(UpgradeStarted(status: "started", target: target)) : startResults.removeFirst()).get()
    }

    /// What `GET /settings` answers; nil fails the read.
    var instanceSettingsAnswer: InstanceSettings? = InstanceSettings()
    /// How many times `/settings` was read.
    var settingsReads = 0

    func instanceSettings() async -> InstanceSettings? {
        settingsReads += 1
        return instanceSettingsAnswer
    }

    /// How many times `/build-info` was read.
    var buildInfoReads = 0
    /// How long `/build-info` takes to answer.
    var buildInfoDelay: Duration?

    func buildInfo() async throws -> BuildInfo {
        buildInfoReads += 1
        // Answers what the instance ran when the read went out.
        let version = buildVersion
        if let buildInfoDelay { try? await Task.sleep(for: buildInfoDelay) }
        guard let version else { throw APIError.network }
        return BuildInfo(version: version)
    }

    // MARK: Apps' menu

    /// What `GET /apps` answers.
    var appList: [InstalledApp] = []
    /// What `GET /apps/updates` answers, and how many times it was read.
    var upgradeList: [AppUpgrade] = []
    var upgradeReads = 0
    /// The sidebar's pins as stored; every save, in order.
    var storedPins: [JSONValue]?
    var savedPins: [[JSONValue]] = []
    /// Each pin of one app, as "pin <id>" or "unpin <id>", and the pinned
    /// apps it keeps. Set `pinsOneApp` false to be a server that predates them.
    var pinWrites: [String] = []
    var pinnedIds: [String] = []
    var pinsOneApp = true
    /// Each app write, as "upgrade <id>", "enable <id>", "disable <id>",
    /// "uninstall <id>" or "erase <id>".
    var appWrites: [String] = []
    /// Set, every app write fails with it, after it was recorded.
    var appWriteError: APIError?

    func apps() async throws -> [InstalledApp] { appList }

    func appUpgrades() async throws -> [AppUpgrade] {
        upgradeReads += 1
        return upgradeList
    }

    func upgradeApp(id: String, source: JSONValue) async throws {
        appWrites.append("upgrade \(id)")
        if let appWriteError { throw appWriteError }
        if let upgrade = upgradeList.first(where: { $0.appId == id }), let index = appList.firstIndex(where: { $0.id == id }) {
            appList[index].version = upgrade.availableVersion
        }
    }

    func setAppEnabled(id: String, enabled: Bool) async throws {
        appWrites.append("\(enabled ? "enable" : "disable") \(id)")
        if let appWriteError { throw appWriteError }
        if let index = appList.firstIndex(where: { $0.id == id }) { appList[index].isEnabled = enabled }
    }

    func uninstallApp(id: String, purge: Bool) async throws {
        appWrites.append("\(purge ? "erase" : "uninstall") \(id)")
        if let appWriteError { throw appWriteError }
        appList.removeAll { $0.id == id }
    }

    func sidebarPins() async throws -> [JSONValue]? { storedPins }

    func saveSidebarPins(_ pins: [JSONValue]) async throws {
        savedPins.append(pins)
        storedPins = pins
    }

    func appPins() async throws -> [String] {
        // An older server answers GET /api/sidebar with the dashboard's page.
        guard pinsOneApp else { throw APIError.decoding }
        return pinnedIds
    }

    func setAppPinned(id: String, pinned: Bool) async throws -> [String] {
        guard pinsOneApp else { throw APIError.notFound }
        pinWrites.append("\(pinned ? "pin" : "unpin") \(id)")
        pinnedIds.removeAll { $0 == id }
        if pinned { pinnedIds.append(id) }
        return pinnedIds
    }
}

private func chatMessage(_ index: Int, role: String = "assistant") -> ChatMessage {
    let content = String(data: try! JSONSerialization.data(withJSONObject: [["type": "text", "content": "message \(index)"]]), encoding: .utf8)!
    return ChatMessage(id: "m\(index)", sessionId: "task", role: role, content: content, createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + Double(index))))
}

@MainActor
@Suite struct TranscriptStoreTests {
    /// 50 messages; the first one is the guardian's brief.
    private func backendWithLongChat() -> FakeBackend {
        let backend = FakeBackend()
        backend.stored = (0..<50).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        return backend
    }

    @Test func anOlderPageGoesInAtOnce() async {
        let backend = backendWithLongChat()
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        #expect(store.messages.count == 40)
        #expect(store.hasOlder)

        await store.loadOlder()
        #expect(store.messages.count == 50)
        #expect(!store.hasOlder)
    }

    @Test func reloadKeepsThePagesAlreadyLoaded() async {
        let backend = backendWithLongChat()
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        await store.loadOlder()

        backend.stored.append(chatMessage(50))
        await store.reload()
        #expect(store.messages.count == 51)
        #expect(!store.hasOlder)
    }

    @Test func briefIsUnknownUntilTheOldestPageIsHeld() async {
        let backend = backendWithLongChat()
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        #expect(store.brief == nil)

        await store.loadOlder()
        #expect(store.brief?.id == "m0")
    }

    @Test func theUnreadLineIsReadBeforeTheChatIsMarkedReadAndOutlivesIt() async {
        let backend = FakeBackend()
        backend.stored = (0..<4).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 2, firstId: "m2")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        store.markRead()
        await store.reload()
        for _ in 0..<100 where store.unreadFrom == nil || backend.reads.isEmpty {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(backend.readsBeforeMark == [0])
        #expect(backend.reads == ["task"])
        #expect(store.unreadFrom == "m2")
        let ids = store.rows.map(\.id)
        #expect(ids.firstIndex(of: "unread-divider").map { ids[$0 + 1] } == "m2:0")

        // Read now, and still marked while the chat stays open; closed, it goes.
        store.markRead()
        #expect(store.unreadFrom == "m2")
        store.endOpen()
        #expect(store.unreadFrom == nil)
        #expect(!store.rows.contains(.unreadDivider))
    }

    @Test func aMessageThatArrivesLiveWhileTheChatOpensIsNeverUnread() async {
        let backend = FakeBackend()
        backend.stored = [chatMessage(0, role: "user"), chatMessage(1)]
        backend.unreadValue = UnreadAtOpen(count: 0, firstId: nil)
        backend.duringNewestFetch = {
            backend.bus.emit(LiveTopic.chat("task"), .messageInsert(chatMessage(5)))
        }
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        store.markRead()
        store.start()
        for _ in 0..<100 where backend.reads.isEmpty || !store.loaded {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.messages.map(\.id).contains("m5"))
        #expect(store.unreadFrom == nil)
        store.stop()
    }

    @Test func theLineComesWithAFirstUnreadReplyThatArrivesLive() async {
        let backend = FakeBackend()
        backend.stored = [chatMessage(0, role: "user"), chatMessage(1)]
        // The server counted a reply that the newest page did not hold yet.
        backend.unreadValue = UnreadAtOpen(count: 1, firstId: "m5")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        store.markRead()
        store.start()
        for _ in 0..<100 where backend.reads.isEmpty || !store.loaded {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.unread == nil)

        backend.bus.emit(LiveTopic.chat("task"), .messageInsert(chatMessage(5)))
        for _ in 0..<100 where store.unreadFrom == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.unreadFrom == "m5")
        store.stop()
    }

    @Test func thePillReadsDownToTheLineThenGoesToIt() async {
        let backend = FakeBackend()
        backend.stored = (0..<60).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 54, firstId: "m6")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        await store.reload()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        // The first unread reply is on an older page.
        #expect(store.unread == UnreadSummary(firstId: nil, count: 54))
        #expect(!store.rows.contains(.unreadDivider))
        #expect(store.unreadPill.phase == .shown)

        let jumps = store.jumps
        let arrivals = store.arrivals
        await store.revealUnread()
        #expect(backend.throughReads == ["m6"])
        // Older history is not news.
        #expect(store.arrivals == arrivals)
        #expect(store.unread == UnreadSummary(firstId: "m6", count: 54))
        #expect(store.rows.contains(.unreadDivider))
        #expect(store.jumps == jumps + 1)
        #expect(store.jumpTarget == TranscriptRow.unreadDivider.id)
    }

    @Test func thePillsReadKeepsALiveChangeToAHeldRow() async {
        let backend = FakeBackend()
        backend.stored = (0..<60).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 54, firstId: "m6")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        store.start()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        // A held row changes live while the read is out; the read has the old copy.
        let content = String(data: try! JSONSerialization.data(withJSONObject: [["type": "text", "content": "edited"]]), encoding: .utf8)!
        let edited = ChatMessage(id: "m30", sessionId: "task", role: "assistant", content: content, createdAt: chatMessage(30).createdAt)
        backend.duringThroughFetch = {
            backend.bus.emit(LiveTopic.chat("task"), .messageInsert(edited, rewritten: true))
            for _ in 0..<100 where store.messages.first(where: { $0.id == "m30" })?.content != content {
                try? await Task.sleep(for: .milliseconds(10))
            }
        }
        await store.revealUnread()
        #expect(store.unreadFrom == "m6")
        #expect(store.messages.first { $0.id == "m30" }?.content == content)
        store.stop()
    }

    @Test func thePillReadsAgainWhenAReloadStartsTheHistoryOver() async {
        let backend = FakeBackend()
        backend.stored = (0..<60).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 54, firstId: "m6")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        await store.reload()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        store.unreadPill.tapped()
        // While the read is out, the chat moves on past anything held.
        backend.duringThroughFetch = {
            backend.stored += (60..<110).map { chatMessage($0) }
            await store.reload()
        }
        let jumps = store.jumps
        await store.revealUnread()
        // The first answer predates the reload; the second one is used.
        #expect(backend.throughReads == ["m6", "m6"])
        #expect(store.unreadFrom == "m6")
        #expect(store.jumps == jumps + 1)
        #expect(store.messages.first?.id == "m1")
        #expect(store.messages.last?.id == "m109")
        await store.loadOlder()
        #expect(store.messages.map(\.id) == backend.stored.map(\.id))
    }

    @Test func thePillStillJumpsWhenAnOlderPageComesInDuringItsRead() async {
        let backend = FakeBackend()
        backend.stored = (0..<60).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 54, firstId: "m6")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        await store.reload()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        // The list pages older history in on its own while the read is out.
        backend.duringThroughFetch = { await store.loadOlder() }
        let jumps = store.jumps
        await store.revealUnread()
        #expect(store.unreadFrom == "m6")
        #expect(store.jumps == jumps + 1)
        #expect(store.messages.map(\.id) == backend.stored.map(\.id))
    }

    @Test func thePillTriesAFailedReadOnceMore() async {
        let backend = FakeBackend()
        backend.stored = (0..<60).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 54, firstId: "m6")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        await store.reload()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        backend.throughFailures = 1
        let jumps = store.jumps
        await store.revealUnread()
        #expect(backend.throughReads == ["m6", "m6"])
        #expect(store.unreadFrom == "m6")
        #expect(store.jumps == jumps + 1)
    }

    @Test func thePillFindsAReplyNewerThanTheNewestPage() async {
        let backend = backendWithLongChat()
        // The server counted a reply after the newest page was read.
        backend.unreadValue = UnreadAtOpen(count: 1, firstId: "m50")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        await store.reload()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.unread == UnreadSummary(firstId: nil, count: 1))

        backend.stored.append(chatMessage(50))
        let olderReads = backend.pageLimits.count
        let arrivals = store.arrivals
        await store.revealUnread()
        #expect(store.unreadFrom == "m50")
        // It came with the read, not live: it still counts as arrived.
        #expect(store.arrivals == arrivals + 1)
        #expect(store.jumpTarget == TranscriptRow.unreadDivider.id)
        // No older page was read looking for it.
        #expect(backend.pageLimits.count == olderReads)
        // The held older rows keep their place in the paging.
        await store.loadOlder()
        #expect(store.messages.map(\.id) == backend.stored.map(\.id))
    }

    @Test func comingBackFromTheBackgroundOpensTheChatAgain() async {
        let backend = FakeBackend()
        backend.stored = [chatMessage(0, role: "user"), chatMessage(1)]
        backend.unreadValue = UnreadAtOpen(count: 0, firstId: nil)
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        store.markRead()
        store.start()
        for _ in 0..<100 where backend.reads.isEmpty || !store.loaded {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.unreadFrom == nil)

        // A reply comes while the app is away; back in front, the read waits
        // for what is unread, and the catch-up read brings the reply.
        store.leftForBackground()
        backend.stored.append(chatMessage(2))
        backend.unreadValue = UnreadAtOpen(count: 1, firstId: "m2")
        store.chatShown()
        store.markRead()
        await store.reload()
        for _ in 0..<100 where store.unreadFrom == nil || backend.reads.count < 2 {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(backend.readsBeforeMark == [0, 1])
        #expect(store.unreadFrom == "m2")
        store.stop()
    }

    @Test func backFromTheBackgroundTheLineWaitsForTheCatchUpRead() async {
        let backend = backendWithLongChat()
        backend.unreadValue = UnreadAtOpen(count: 0, firstId: nil)
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        store.markRead()
        await store.reload()
        for _ in 0..<100 where backend.reads.isEmpty {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.hasOlder)

        // Back in front, what is unread comes before the catch-up read: the
        // new reply is missing from the rows but not on an older page.
        store.leftForBackground()
        backend.stored.append(chatMessage(50))
        backend.unreadValue = UnreadAtOpen(count: 1, firstId: "m50")
        store.chatShown()
        store.markRead()
        for _ in 0..<100 where backend.reads.count < 2 {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.unread == nil)
        #expect(store.unreadPill.phase != .shown)

        await store.reload()
        #expect(store.unread == UnreadSummary(firstId: "m50", count: 1))
    }

    @Test func thePillsReadIsDroppedWhenTheChatReopens() async {
        let backend = FakeBackend()
        backend.stored = (0..<200).map { chatMessage($0, role: $0 == 0 ? "user" : "assistant") }
        backend.unreadValue = UnreadAtOpen(count: 100, firstId: "m6")
        let store = TranscriptStore(sessionId: "task", kind: .concierge, backend: backend)
        store.beginOpen()
        await store.reload()
        for _ in 0..<100 where store.unread == nil {
            try? await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.unread != nil && store.unreadFrom == nil)
        // Closed and opened again while the read is out: its answer is dropped.
        backend.duringThroughFetch = {
            store.endOpen()
            store.beginOpen()
        }
        let jumps = store.jumps
        let held = store.messages.map(\.id)
        await store.revealUnread()
        #expect(store.jumps == jumps)
        #expect(store.messages.map(\.id) == held)
        #expect(store.notice == nil)
    }

    @Test func aTaskChatHasNoUnreadLine() async {
        let backend = FakeBackend()
        backend.stored = [chatMessage(0, role: "user"), chatMessage(1)]
        backend.unreadValue = UnreadAtOpen(count: 1, firstId: "m1")
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        store.beginOpen()
        await store.reload()
        #expect(backend.readsBeforeMark.isEmpty)
        #expect(store.unreadFrom == nil)
    }

    @Test func stopEndsRunningWithoutALiveEvent() async throws {
        let backend = FakeBackend()
        backend.stored = [chatMessage(0, role: "user")]
        backend.turns = [ActiveTurn(turnId: "t1", status: "running", quiet: false)]
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        #expect(store.running)

        // No socket event arrives here: only the active turns can tell it ended.
        store.stopTurn()
        for _ in 0..<40 where store.running {
            try await Task.sleep(for: .milliseconds(100))
        }
        #expect(backend.interrupted == ["t1"])
        #expect(!store.running)
        #expect(!store.stopping)
        #expect(store.stopped)

        backend.turns = [ActiveTurn(turnId: "t2", status: "running", quiet: false)]
        await store.reload()
        #expect(store.running)
        #expect(!store.stopped)
    }

    @Test func rowsWrittenInTheSameSecondKeepTheServersOrder() async {
        func row(_ id: String, turn: String, second: Double, role: String = "assistant") -> ChatMessage {
            ChatMessage(id: id, sessionId: "task", turnId: turn, role: role, content: "[]", createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + second)))
        }
        let backend = FakeBackend()
        // Server order: by when each was said, whichever turn it is in: the
        // turn's late reply after the next turn's prompt, two rows in the same
        // second in the order written.
        backend.stored = [
            row("u1", turn: "t1", second: 0, role: "user"),
            row("a1", turn: "t1", second: 20),
            row("u2", turn: "t2", second: 30, role: "user"),
            row("a3", turn: "t1", second: 50),
            row("a2", turn: "t1", second: 50),
        ]
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        let expected = ["u1", "a1", "u2", "a3", "a2"]
        #expect(store.messages.map(\.id) == expected)

        await store.reload()
        await store.reload()
        #expect(store.messages.map(\.id) == expected)
    }

    @Test func rowsWithoutATurnTieByArrivalNotByID() async {
        func row(_ id: String) -> ChatMessage {
            ChatMessage(id: id, sessionId: "task", turnId: nil, role: "assistant", content: "[]", createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000)))
        }
        let backend = FakeBackend()
        // Same second, no turn: the server sent "z-recap" first.
        backend.stored = [row("z-recap"), row("a-card")]
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        #expect(store.messages.map(\.id) == ["z-recap", "a-card"])
        await store.reload()
        #expect(store.messages.map(\.id) == ["z-recap", "a-card"])
    }

    @Test func demoSettlesProviderFailureAsARewrite() async throws {
        let backend = DemoBackend()
        let session = "topic-provider"
        let page = try await backend.messages(sessionId: session, before: nil, limit: 50)
        let card = try #require(page.messages.first { $0.content.contains("provider_failure") })
        var rewrite: Bool?
        let token = backend.events.subscribe(LiveTopic.chat(session)) { event in
            if case .messageInsert(let message, let rewritten) = event, message.id == card.id {
                #expect(message.content.contains("resolved"))
                rewrite = rewritten
            }
        }
        defer { backend.events.unsubscribe(token) }
        try await backend.continueProviderFailure(messageId: card.id)
        for _ in 0..<100 where rewrite == nil { try await Task.sleep(for: .milliseconds(50)) }
        #expect(rewrite == true)
    }

    @Test func sharedLiveMessages() async throws {
        struct Fixture: Decodable {
            struct Step: Decodable {
                let id: String
                let rewritten: Bool?
                let ids: [String]
                let arrivals: Int
            }
            let initial: [String]
            let steps: [Step]
        }
        let file = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tests/fixtures/chat-messages.json")
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file))
        let backend = FakeBackend()
        backend.stored = fixture.initial.map {
            ChatMessage(id: $0, sessionId: "task", role: "assistant", content: "[]", createdAt: "2026-12-17T10:00:00Z",
                        reaction: "👍", status: "working")
        }
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        store.start()
        defer { store.stop() }
        for _ in 0..<100 where !store.loaded { try await Task.sleep(for: .milliseconds(10)) }
        try #require(store.loaded)
        for (i, step) in fixture.steps.enumerated() {
            let flag = step.rewritten.map { ",\"rewritten\":\($0)" } ?? ""
            let frame = """
            {"type":"event","topic":"chat.session:task","event":"message_insert","data":{"id":"\(step.id)","sessionId":"task","role":"assistant","content":"edit \(i)","createdAt":"2026-12-17T10:00:00Z"\(flag)}}
            """
            guard case .event(let topic, let event)? = LiveEventsSocket.frame(frame) else {
                Issue.record("Failed to decode step \(i)")
                return
            }
            backend.bus.emit(topic, event)
            #expect(store.messages.map(\.id) == step.ids)
            #expect(store.arrivals == step.arrivals)
            if step.ids.contains(step.id) {
                #expect(store.messages.first { $0.id == step.id }?.content == "edit \(i)")
            }
        }
        #expect(store.messages.first?.reaction == "👍")
        #expect(store.messages.first?.status == "working")
    }

    @Test func pagesMergeByPositionNotByTime() async {
        // Times that run against the server's order decide nothing.
        func row(_ id: String, second: Double, role: String = "assistant") -> ChatMessage {
            ChatMessage(id: id, sessionId: "task", turnId: nil, role: role, content: "[]", createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + second)))
        }
        let backend = FakeBackend()
        backend.servedPages[nil] = MessagePage(messages: [row("m3", second: 30), row("m4", second: 20)], nextCursor: "older")
        backend.servedPages["older"] = MessagePage(messages: [row("m1", second: 50), row("m2", second: 10)], nextCursor: nil)
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        store.start()
        for _ in 0..<100 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.messages.map(\.id) == ["m3", "m4"])

        // An older page goes above.
        await store.loadOlder()
        #expect(store.messages.map(\.id) == ["m1", "m2", "m3", "m4"])

        // A live message goes last, and the same id is replaced where it stands.
        backend.bus.emit(LiveTopic.chat("task"), .messageInsert(row("live", second: 1)))
        backend.bus.emit(LiveTopic.chat("task"), .messageInsert(row("m2", second: 99)))
        #expect(store.messages.map(\.id) == ["m1", "m2", "m3", "m4", "live"])

        // A refetched newest page replaces from its first message onward; the
        // older pages stay, and so does a live message the page does not carry.
        backend.servedPages[nil] = MessagePage(messages: [row("m3", second: 30), row("m4", second: 20), row("m5", second: 5)], nextCursor: "older")
        await store.reload()
        #expect(store.messages.map(\.id) == ["m1", "m2", "m3", "m4", "m5", "live"])
    }

    /// The refresh after a send reads the newest page: when it shares no message
    /// with the history held and older messages remain, the history starts over
    /// from it, as a reload's does, and the paging follows its cursor.
    @Test func theRefreshAfterASendThatSharesNothingStartsTheHistoryOver() async {
        func row(_ id: String, second: Double) -> ChatMessage {
            ChatMessage(id: id, sessionId: "task", turnId: nil, role: "assistant", content: "[]", createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + second)))
        }
        let backend = FakeBackend()
        backend.servedPages[nil] = MessagePage(messages: [row("m3", second: 3), row("m4", second: 4)], nextCursor: "older")
        backend.servedPages["older"] = MessagePage(messages: [row("m1", second: 1), row("m2", second: 2)], nextCursor: nil)
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        await store.loadOlder()
        #expect(store.messages.map(\.id) == ["m1", "m2", "m3", "m4"])
        #expect(!store.hasOlder)

        // The chat moved on far enough that the newest page shares nothing.
        backend.servedPages[nil] = MessagePage(messages: [row("m10", second: 10), row("m11", second: 11)], nextCursor: "c2")
        backend.servedPages["c2"] = MessagePage(messages: [row("m8", second: 8), row("m9", second: 9)], nextCursor: nil)
        #expect(await store.refreshLatest())
        #expect(store.messages.map(\.id) == ["m10", "m11"])
        #expect(store.hasOlder)

        await store.loadOlder()
        #expect(store.messages.map(\.id) == ["m8", "m9", "m10", "m11"])
        #expect(!store.hasOlder)

        // A page that shares a message does not start over.
        backend.servedPages[nil] = MessagePage(messages: [row("m9", second: 9), row("m10", second: 10), row("m11", second: 11), row("m12", second: 12)], nextCursor: "c2")
        #expect(await store.refreshLatest())
        #expect(store.messages.map(\.id) == ["m8", "m9", "m10", "m11", "m12"])
        #expect(!store.hasOlder)
    }

    @Test func aTraceOfATurnOnBothPagesTakesTheOlderPagesPlace() async {
        func row(_ id: String, role: String = "assistant", second: Double) -> ChatMessage {
            ChatMessage(id: id, sessionId: "task", turnId: nil, role: role, content: "[]", createdAt: RomeDate.string(Date(timeIntervalSince1970: 1_800_000_000 + second)))
        }
        let backend = FakeBackend()
        backend.servedPages[nil] = MessagePage(messages: [row("answer-a", second: 3), row("trace-a", role: "trace", second: 2), row("answer-b", second: 4)], nextCursor: "older")
        backend.servedPages["older"] = MessagePage(messages: [row("owner-a", role: "user", second: 0), row("owner-b", role: "user", second: 1), row("trace-a", role: "trace", second: 2)], nextCursor: nil)
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        await store.loadOlder()
        #expect(store.messages.map(\.id) == ["owner-a", "owner-b", "trace-a", "answer-a", "answer-b"])
        // The newest page again: placed by its first message, the trace no longer ahead of it.
        await store.reload()
        #expect(store.messages.map(\.id) == ["owner-a", "owner-b", "answer-a", "trace-a", "answer-b"])
    }

    @Test func jumpingToACardInvalidatesTheOlderPage() async {
        let backend = backendWithLongChat()
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()
        backend.duringOlderFetch = {
            backend.servedPages[nil] = MessagePage(messages: Array(backend.stored.dropFirst(5)), nextCursor: "m5")
            await store.revealCard("m5")
            backend.servedPages.removeAll()
        }
        await store.loadOlder()
        #expect(store.messages.first?.id == "m5")
        await store.loadOlder()
        #expect(store.messages == backend.stored)
    }

    @Test func olderPageFromBeforeAGapIsDropped() async {
        let backend = backendWithLongChat()
        let store = TranscriptStore(sessionId: "task", kind: .task, backend: backend)
        await store.reload()

        // While the older page is in flight, the chat moves on far enough that
        // the newest page shares nothing with what is held.
        backend.duringOlderFetch = {
            backend.stored = (100..<150).map { chatMessage($0) }
            await store.reload()
        }
        await store.loadOlder()

        #expect(store.messages.allSatisfy { Int($0.id.dropFirst())! >= 100 })
        #expect(store.hasOlder)
        await store.loadOlder()
        #expect(store.messages.map(\.id) == backend.stored.map(\.id))
        #expect(!store.hasOlder)
    }
}

/// A first message never sends the chat back to a loading state.
@MainActor
@Suite struct FirstSendTests {
    private func hasBubble(_ store: TranscriptStore, _ text: String) -> Bool {
        store.rows.contains { if case .userText(_, let body, _, _) = $0 { return body == text } else { return false } }
    }

    @Test func anEmptyChatStaysLoadedThroughItsFirstSend() async {
        let backend = FakeBackend()
        backend.sendSucceeds = true
        let store = TranscriptStore(sessionId: conciergeChatID, kind: .concierge, backend: backend)
        await store.reload()
        #expect(store.loaded && store.rows.isEmpty)
        var loadedDuringFetch: Bool?
        backend.duringNewestFetch = { loadedDuringFetch = store.loaded }
        store.send("Plan my week")
        #expect(store.loaded && hasBubble(store, "Plan my week"))
        await store.reload()
        #expect(loadedDuringFetch == true)
        #expect(store.loaded && hasBubble(store, "Plan my week"))
    }

    /// A blank topic chat hands its message to the new chat's store, shown at once.
    @Test func aNewTopicChatShowsItsFirstMessageWithoutLoading() async {
        let backend = FakeBackend()
        let workspace = Workspace(backend: backend, instanceName: "T", host: "t", accountLabel: "t", drafts: DraftStore(root: FileManager.default.temporaryDirectory.appending(path: "first-send-\(UUID().uuidString)/Drafts"), instance: "t"))
        var loadedDuringFetch: Bool?
        backend.duringNewestFetch = { loadedDuringFetch = workspace.topicStore("topic-1").loaded }
        let id = await workspace.startTopicChat(firstMessage: "Trip ideas")
        #expect(id == "topic-1")
        let store = workspace.topicStore("topic-1")
        #expect(store.loaded)
        #expect(hasBubble(store, "Trip ideas"))
        for _ in 0..<20 where loadedDuringFetch == nil { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(loadedDuringFetch == true)
        #expect(store.loaded && hasBubble(store, "Trip ideas"))
    }
}
