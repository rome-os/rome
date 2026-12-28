#if DEBUG
import SwiftUI
import UIKit

/// A screen change the snapshot runner asks the shell for.
enum DebugCommand: Equatable {
    case drawer(Bool)
    /// The Agent page on a tab, opened from the main Chat; nil closes it.
    case agent(AgentTab?)
    /// The Agent page on a tab, opened from a blank topic chat.
    case agentBlank(AgentTab)
    /// The Agent page on a tab, opened from topic chat `id`.
    case agentChat(String, AgentTab)
    /// Pages pushed inside the open Agent page.
    case agentRoute([Route])
    case route([Route])
    /// One of the drawer's pages as the root, with nothing pushed.
    case section(MainSection)
    /// The Settings sheet with these pages pushed in it; nil closes it.
    case settings([SettingsRoute]?)
    /// A Concierge chat's Settings sheet, drawn over the page; nil closes it.
    case chatSettings(String?)
    /// Puts sample photos in Chat's composer.
    case composerPhotos(Int)
    /// The photo viewer on a demo image, or closed.
    case photoViewer(Bool)
    /// The Apps page's "New app" sheet, or closed.
    case appIdeas(Bool)
    /// A page of the instance in its sheet; nil closes it.
    case page(URL?)
    /// An app in its sheet; nil closes it.
    case app(InstalledApp?)
    /// A card's connect sheet for a capability, in a stand-in frame; nil closes it.
    case connectSheet(String?)
    /// An AI account's login sheet at its code step, in a stand-in frame; nil closes it.
    case aiLoginSheet(AIAccount?)
    /// The working folder picker opened on these levels, in a stand-in frame; nil closes it.
    case folderPicker([FolderPickerRoute]?)
}

/// Health sync's demo: a few syncs of today and yesterday.
enum HealthDemo {
    static func history(now: Date) -> [SyncLogEntry] {
        func entry(_ seq: Int, minutesAgo: Double, _ trigger: SyncTrigger, _ types: [String: Int], history: Bool = false) -> SyncLogEntry {
            let time = now.addingTimeInterval(-minutesAgo * 60)
            var entry = SyncLogEntry(seq: seq, time: time, trigger: trigger, outcome: .ok, history: history)
            for (type, items) in types {
                entry.types[type] = SyncTypeCount(items: items, start: time.addingTimeInterval(-2 * 3600), end: time.addingTimeInterval(-5 * 60))
            }
            entry.inserted = types.values.reduce(0, +)
            return entry
        }
        return [
            entry(8, minutesAgo: 12, .observer, ["stepCount": 3, "heartRate": 4]),
            entry(7, minutesAgo: 75, .foreground, ["stepCount": 2, "activeEnergyBurned": 2, "heartRate": 2]),
            entry(6, minutesAgo: 60 * 9, .observer, ["sleep": 1, "restingHeartRate": 1]),
            entry(5, minutesAgo: 60 * 26, .observer, ["workouts": 1, "activeEnergyBurned": 2]),
            entry(4, minutesAgo: 60 * 27, .backfill, ["stepCount": 8_900, "heartRate": 8_700, "sleep": 183, "bodyMass": 40], history: true),
        ]
    }

    /// Syncs that keep running with nothing new since four days ago.
    static func stale(now: Date) -> [SyncLogEntry] {
        var old = SyncLogEntry(seq: 3, time: now.addingTimeInterval(-4 * 86_400), trigger: .observer, outcome: .ok)
        old.types["stepCount"] = SyncTypeCount(items: 4, start: old.time.addingTimeInterval(-3600), end: old.time)
        return [
            SyncLogEntry(seq: 5, time: now.addingTimeInterval(-20 * 60), trigger: .foreground, outcome: .ok),
            SyncLogEntry(seq: 4, time: now.addingTimeInterval(-86_400), trigger: .foreground, outcome: .ok),
            old,
        ]
    }

    /// Live reads an Agent made today.
    static func liveReads(now: Date) -> [NodeAuditEntry] {
        func entry(_ seq: Int, minutesAgo: Double, _ action: String, _ args: String, count: Int? = nil) -> NodeAuditEntry {
            NodeAuditEntry(
                seq: seq, time: now.addingTimeInterval(-minutesAgo * 60), from: "rome", action: action, args: args,
                outcome: .ok, errorCode: nil, count: count, windowStart: nil, windowEnd: nil, durationMs: 120
            )
        }
        return [
            entry(4, minutesAgo: 8, "health.stats", #"{"types":["stepCount","activeEnergyBurned"]}"#),
            entry(3, minutesAgo: 95, "health.stats", #"{"type":"sleep","start":"2026-11-13T18:00","end":"2026-11-14T12:00"}"#),
            entry(2, minutesAgo: 180, "health.samples", #"{"type":"heartRate","limit":50}"#, count: 50),
            entry(1, minutesAgo: 60 * 26, "health.stats", #"{"type":"restingHeartRate","interval":"day"}"#),
        ]
    }
}

/// Calendar's demo: syncs, and a read and a change an Agent made.
enum CalendarDemo {
    static func history(now: Date) -> [SyncLogEntry] {
        func entry(_ seq: Int, minutesAgo: Double, _ trigger: SyncTrigger, events: Int) -> SyncLogEntry {
            let time = now.addingTimeInterval(-minutesAgo * 60)
            var entry = SyncLogEntry(seq: seq, time: time, trigger: trigger, outcome: .ok)
            if events > 0 { entry.types["events"] = SyncTypeCount(items: events, start: time.addingTimeInterval(-7 * 86_400), end: time.addingTimeInterval(30 * 86_400)) }
            entry.inserted = events
            return entry
        }
        return [
            entry(4, minutesAgo: 6, .manual, events: 1),
            entry(3, minutesAgo: 40, .foreground, events: 3),
            entry(2, minutesAgo: 60 * 5, .observer, events: 1),
            entry(1, minutesAgo: 60 * 26, .manual, events: 48),
        ]
    }

    static func liveReads(now: Date) -> [NodeAuditEntry] {
        func entry(_ seq: Int, minutesAgo: Double, _ action: String, _ args: String, count: Int? = nil) -> NodeAuditEntry {
            NodeAuditEntry(
                seq: seq, time: now.addingTimeInterval(-minutesAgo * 60), from: "rome", action: action, args: args,
                outcome: .ok, errorCode: nil, count: count, windowStart: nil, windowEnd: nil, durationMs: 90
            )
        }
        return [
            entry(2, minutesAgo: 6, "calendar.create_event", #"{"title":"Lunch with Sam","start":"2026-11-20T12:30"}"#, count: 1),
            entry(1, minutesAgo: 8, "calendar.free_busy", #"{"start":"2026-11-18T12:00","end":"2026-11-18T18:00"}"#, count: 1),
        ]
    }
}

/// Debug builds only: with `ROME_SNAPSHOT_DIR` set, the app opens the demo data,
/// walks every screen in light and dark, and writes a PNG of each. It lets the
/// UI be reviewed where no simulator runs (Mac Catalyst).
@MainActor
enum SnapshotRunner {
    static var directory: URL? {
        ProcessInfo.processInfo.environment["ROME_SNAPSHOT_DIR"].map { URL(fileURLWithPath: $0) }
    }

    static var only: Set<String> {
        Set((ProcessInfo.processInfo.environment["ROME_SNAPSHOT_ONLY"] ?? "").split(separator: ",").map(String.init))
    }

    /// The step a pass started again after, past a step that hung; the
    /// steps up to it are skipped.
    private static var resumeAfter = ProcessInfo.processInfo.environment[SnapshotWatchdog.resumeKey]

    static func run(model: AppModel) async {
        guard let directory else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        await sizeWindow()
        if ProcessInfo.processInfo.environment["ROME_SNAPSHOT_LIVE"] == "1" {
            await runLive(model: model, directory: directory)
            return
        }
        let hung = directory.appending(path: SnapshotWatchdog.hungFile)
        if resumeAfter == nil { try? FileManager.default.removeItem(at: hung) }
        SnapshotWatchdog.shared.start(directory: directory)

        // Settings shows "Not set"; the Chat offer waits for its own screen.
        model.push.debugSet(permission: .notSet, dismissedAt: .now)
        // `ROME_SNAPSHOT_STYLE=light` (or `dark`) captures one style only.
        let style = ProcessInfo.processInfo.environment["ROME_SNAPSHOT_STYLE"]
        let styles: [(String, UIUserInterfaceStyle)] = [("light", .light), ("dark", .dark)].filter { style == nil || $0.0 == style }
        for (styleName, style) in styles {
            window?.overrideUserInterfaceStyle = style
            await capture("01-login", style: styleName, in: directory) { model.debugSetPhase(.signedOut) }
            await capture("02-login-connecting", style: styleName, in: directory) { model.debugSetPhase(.connecting(host: "me.romeos.cc")) }
            await capture("03-login-stopped", style: styleName, in: directory) { model.debugSetPhase(.stopped(instanceName: String(localized: "My Rome"))) }
            await capture("03d-login-setting-up", style: styleName, in: directory) { model.debugSetPhase(.settingUp(instanceName: String(localized: "My Rome"))) }
            await capture("03e-login-setup-failed", style: styleName, in: directory) { model.debugSetPhase(.setupFailed(instanceName: String(localized: "My Rome"))) }

            model.openDemo()
            try? await Task.sleep(for: .seconds(2))
            await capture("04-chat", style: styleName, in: directory) {}
            // The header: the mascot with its name tag, and the status in a
            // capsule of its own, in each state.
            if let workspace = model.workspace {
                let main = workspace.mainChatServerID ?? conciergeChatID
                await capture("57-header-idle", style: styleName, in: directory, wait: 0.8) { workspace.topics.setActivity(nil, for: main) }
                await capture("57b-header-working", style: styleName, in: directory, wait: 0.8) { workspace.topics.setActivity(.working, for: main) }
                await capture("57c-header-long-task", style: styleName, in: directory, wait: 0.8) {
                    workspace.topics.setActivity(.tasks(title: "整理本周所有会议纪要，并发给团队每个人确认", more: 2), for: main)
                }
                await capture("57d-header-long-name", style: styleName, in: directory, wait: 0.8) {
                    workspace.debugSetAgentName("米洛的超级长名字小管家助手")
                    workspace.topics.setActivity(.working, for: main)
                }
                workspace.debugSetAgentName("Milo")
                workspace.topics.setActivity(nil, for: main)
            }
            // Replies in order: two replies to one message grouped, a reply
            // to an earlier message with its quote, the guardian's own quote.
            await capture("04c-chat-replies", style: styleName, in: directory, wait: 1.5) {
                model.workspace?.concierge.jump(to: "c-site")
            }
            await capture("04h-chat-reply-chain", style: styleName, in: directory, wait: 3) {
                guard let chat = model.workspace?.concierge,
                      let row = chat.rows.last(where: { chat.info(for: $0).quote != nil }),
                      let from = row.ownMessageId,
                      let quote = chat.info(for: row).quote else { return }
                chat.cancelQuote()
                chat.jump(to: from)
                Task {
                    try? await Task.sleep(for: .milliseconds(800))
                    await chat.openThread(from: from, row: row.id, original: quote.messageId)
                }
            }
            model.workspace?.concierge.closeThread()
            // The settled login task: its question and approval folded, and the Concierge's answer quoting what the guardian asked.
            await capture("04d-chat-settled-cards", style: styleName, in: directory, wait: 2) {
                model.workspace?.concierge.jump(to: "c-login")
            }
            // An expired question folded to one line, above the price approval that waits.
            await capture("04e-chat-expired-ask", style: styleName, in: directory, wait: 2) {
                model.workspace?.concierge.jump(to: "c-research")
            }
            // Reply on an Agent message: quoted above the composer.
            await capture("04b-chat-quote", style: styleName, in: directory, wait: 1) {
                guard let chat = model.workspace?.concierge,
                      let said = chat.messages.last(where: { message in
                          !message.isUser && message.parts.contains { if case .text = $0 { true } else { false } }
                      })
                else { return }
                chat.reply(to: said.id)
            }
            model.workspace?.concierge.cancelQuote()
            // Select text on the newest Agent reply, then on the guardian's own
            // message: its text selectable in place, all of it selected.
            await capture("04f-chat-select-text", style: styleName, in: directory, wait: 1.5) {
                guard let chat = model.workspace?.concierge,
                      case .agentText(let id, let text, _, _, _)? = chat.rows.last(where: { if case .agentText = $0 { true } else { false } })
                else { return }
                chat.textSelection.begin(row: id, text: text)
            }
            await capture("04g-chat-select-own-text", style: styleName, in: directory, wait: 3) {
                guard let chat = model.workspace?.concierge,
                      case .userText(let id, let text, _, _)? = chat.rows.last(where: { if case .userText(_, let text, _, _) = $0 { !text.isEmpty } else { false } })
                else { return }
                // A row's id is its message's, then its part's place.
                chat.jump(to: String(id[..<(id.lastIndex(of: ":") ?? id.endIndex)]))
                Task {
                    // After the jump's tint has faded.
                    try? await Task.sleep(for: .seconds(2.2))
                    chat.textSelection.begin(row: id, text: text)
                }
            }
            model.workspace?.concierge.textSelection.end()
            // The header's status line in each state, then back to the name alone.
            let states: [(String, ConciergeActivity)] = [
                ("working", .working), ("tool", .tool(.searchingWeb)), ("tasks", .tasks(title: demoText("整理本周会议纪要", "Write up this week's meeting notes"), more: 1)),
                ("needs-you", .needsYou), ("tidying", .tool(.tidyingUp)), ("idle", .idle),
            ]
            for (name, state) in states {
                await capture("60-status-\(name)", style: styleName, in: directory, wait: 0.8) {
                    model.workspace?.topics.setActivity(state, for: conciergeChatID)
                }
            }
            model.workspace?.topics.setActivity(nil, for: conciergeChatID)
            await capture("30-composer-photos", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .composerPhotos(2) }
            model.debugCommand = .composerPhotos(0)
            try? await Task.sleep(for: .seconds(0.4))
            await capture("05-drawer", style: styleName, in: directory) { model.debugCommand = .drawer(true) }
            model.debugCommand = .drawer(false)
            // The chats on connections in their own group, opened.
            await capture("05b-drawer-channels-expanded", style: styleName, in: directory) {
                model.workspace?.topics.setChannelsExpanded(true)
                model.debugCommand = .drawer(true)
            }
            model.debugCommand = .drawer(false)
            model.workspace?.topics.setChannelsExpanded(false)
            // The topic chats folded: a count while replies wait unread, none once read.
            await capture("05c-drawer-folded-unread", style: styleName, in: directory) {
                model.workspace?.topics.setFolded(true)
                model.debugCommand = .drawer(true)
            }
            await capture("05d-drawer-folded", style: styleName, in: directory) {
                model.workspace?.topics.setFolded(true)
                for chat in model.workspace?.topics.chats ?? [] { model.workspace?.topics.markRead(chat.id) }
                model.debugCommand = .drawer(true)
            }
            model.debugCommand = .drawer(false)
            model.workspace?.topics.setFolded(false)
            model.workspace?.topics.refresh()
            try? await Task.sleep(for: .seconds(0.8))
            // A topic chat open under the drawer: its row takes the selected card.
            if only.isEmpty || only.contains("05e-drawer-topic-open") {
                model.debugCommand = .section(.topic("topic-trip"))
                try? await Task.sleep(for: .seconds(1))
                await capture("05e-drawer-topic-open", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                try? await Task.sleep(for: .seconds(0.4))
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.4))
            }
            // The main chat's unread replies on its Chat row, from a topic chat,
            // and none while the main chat is the open one. Closed, the drawer
            // button keeps a dot for them.
            if only.isEmpty || !only.isDisjoint(with: ["05e2-drawer-main-unread", "05e4-drawer-button-dot", "05e3-drawer-main-open"]),
               let demo = model.workspace?.backend as? DemoBackend {
                demo.mainUnread = 3
                model.debugCommand = .section(.topic("topic-trip"))
                try? await Task.sleep(for: .seconds(1))
                await capture("05e2-drawer-main-unread", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                try? await Task.sleep(for: .seconds(0.4))
                await capture("05e4-drawer-button-dot", style: styleName, in: directory, wait: 1) {}
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.4))
                await capture("05e3-drawer-main-open", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                demo.mainUnread = 0
                model.workspace?.topics.refresh()
                try? await Task.sleep(for: .seconds(0.4))
            }
            if only.isEmpty || !only.isDisjoint(with: ["05f-drawer-older-collapsed", "05g-drawer-older-expanded", "05g2-drawer-older-folded", "05h-drawer-older-open", "05h-drawer-archived", "05i-drawer-archived-open"]) {
                model.openDemo(.olderTopics)
                try? await Task.sleep(for: .seconds(2))
                model.workspace?.topics.setFolded(false)
                model.workspace?.topics.setArchivedExpanded(false)
                await capture("05f-drawer-older-collapsed", style: styleName, in: directory) {
                    model.workspace?.topics.setOlderExpanded(false)
                    model.debugCommand = .drawer(true)
                }
                await capture("05g-drawer-older-expanded", style: styleName, in: directory) {
                    model.workspace?.topics.setOlderExpanded(true)
                }
                // Topic chats folded: Older and Archived fold away with them.
                await capture("05g2-drawer-older-folded", style: styleName, in: directory) {
                    model.workspace?.topics.setFolded(true)
                }
                model.workspace?.topics.setFolded(false)
                model.workspace?.topics.setOlderExpanded(false)
                model.debugCommand = .drawer(false)
                // An older chat opened while Older is collapsed: Older opens,
                // and the chat keeps its place there, selected.
                model.debugCommand = .section(.topic("topic-meals"))
                try? await Task.sleep(for: .seconds(1))
                await capture("05h-drawer-older-open", style: styleName, in: directory) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                model.workspace?.topics.setOlderExpanded(false)
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.6))
                // Archived opened in place, under Older: the latest archived first.
                await capture("05h-drawer-archived", style: styleName, in: directory, wait: 1.5) {
                    model.workspace?.topics.setArchivedExpanded(true)
                    model.debugCommand = .drawer(true)
                }
                model.debugCommand = .drawer(false)
                model.workspace?.topics.setArchivedExpanded(false)
                // An archived chat opened while Archived is collapsed, as from
                // search: Archived opens, with the chat selected.
                model.debugCommand = .section(.topic("topic-archived-car"))
                try? await Task.sleep(for: .seconds(1))
                await capture("05i-drawer-archived-open", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                model.workspace?.topics.setArchivedExpanded(false)
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.4))
                model.openDemo()
                try? await Task.sleep(for: .seconds(1))
            }
            // Two topic chats pinned: atop the list, the latest pinned first, each with a pin.
            if only.isEmpty || only.contains("05f-drawer-pinned"), let workspace = model.workspace {
                await workspace.pinTopic("topic-books", pinned: true)
                await workspace.pinTopic("topic-home", pinned: true)
                await capture("05f-drawer-pinned", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                await workspace.pinTopic("topic-books", pinned: false)
                await workspace.pinTopic("topic-home", pinned: false)
                try? await Task.sleep(for: .seconds(0.4))
            }
            // More topic chats than the drawer's first page.
            if only.isEmpty || only.contains("05g-drawer-long") {
                model.openDemo(.longChat)
                try? await Task.sleep(for: .seconds(2))
                await capture("05g-drawer-long", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .drawer(true) }
                model.debugCommand = .drawer(false)
                model.openDemo()
                try? await Task.sleep(for: .seconds(2))
            }
            // A chat on a connection, read only with its platform's note.
            if only.isEmpty || only.contains("24c-topic-connection") {
                await capture("24c-topic-connection", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic(DemoBackend.discordChatID)) }
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.6))
            }
            // Its Settings, kept by another member: they name their owner,
            // and the team edits them.
            if only.isEmpty || only.contains("24d-topic-connection-settings") {
                model.debugCommand = .section(.topic(DemoBackend.discordChatID))
                try? await Task.sleep(for: .seconds(1.5))
                await capture("24d-topic-connection-settings", style: styleName, in: directory, wait: 2) { model.debugCommand = .chatSettings(DemoBackend.discordChatID) }
                model.debugCommand = .chatSettings(nil)
                try? await Task.sleep(for: .seconds(0.4))
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.8))
            }
            // An archived chat, read only with its Restore banner.
            if only.isEmpty || only.contains("24b-topic-archived") {
                await capture("24b-topic-archived", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-archived-car")) }
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.6))
            }
            await capture("06-tasks", style: styleName, in: directory, wait: 1.6) { model.debugCommand = .agent(.tasks) }
            await capture("06b-agent-task-chat", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .agentRoute([.taskChat(chatId: "chat-price", title: demoText("价格追踪：发提醒邮件", "Price tracker: email an alert"))])
            }
            model.debugCommand = .agentRoute([])
            try? await Task.sleep(for: .seconds(0.8))
            await capture("57-agent-outputs", style: styleName, in: directory, wait: 1.6) { model.debugCommand = .agent(.outputs) }
            model.debugCommand = .agent(nil)
            try? await Task.sleep(for: .seconds(0.8))
            await capture("57b-agent-outputs-empty", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .agentBlank(.outputs) }
            model.debugCommand = .agent(nil)
            try? await Task.sleep(for: .seconds(0.8))
            // An app chat's Agent page: the app's icon and name, as its header.
            if let workspace = model.workspace, let app = await workspace.openAppMainChat("habits") {
                await capture("57f-app-chat", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic(app)) }
                await capture("57g-app-agent-tasks", style: styleName, in: directory, wait: 1.6) { model.debugCommand = .agentChat(app, .tasks) }
                model.debugCommand = .agent(nil)
                try? await Task.sleep(for: .seconds(0.8))
                await capture("57h-app-agent-outputs", style: styleName, in: directory, wait: 1.6) { model.debugCommand = .agentChat(app, .outputs) }
                model.debugCommand = .agent(nil)
                model.debugCommand = .section(.chat)
                try? await Task.sleep(for: .seconds(0.8))
            }
            await capture("07-task-approval", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .route([.taskChat(chatId: "chat-price", title: demoText("价格追踪：发提醒邮件", "Price tracker: email an alert"))])
            }
            await capture("08-task-question", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .route([.taskChat(chatId: "chat-research", title: demoText("竞品定价调研", "Competitor pricing research"))])
            }
            await capture("09-task-running", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .route([.taskChat(chatId: "chat-site", title: demoText("官网首页双语文案", "Spanish homepage copy"))])
            }
            await capture("10-task-failed", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .route([.taskChat(chatId: "chat-notion", title: demoText("同步 Notion 数据库", "Sync Notion databases"))])
            }
            await capture("11-settings", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([]) }
            // Settings is longer than a screen: its end, with Sign out and Delete account.
            if only.isEmpty || only.contains("11k-settings-end") {
                model.debugHealthScroll = nil
                model.debugCommand = .settings([])
                try? await Task.sleep(for: .seconds(1.5))
                await capture("11k-settings-end", style: styleName, in: directory, wait: 1) { model.debugHealthScroll = "end" }
                model.debugHealthScroll = nil
            }
            // Where voice input and a voice conversation are offered: the Voice
            // group. Offered once Settings is open, as opening it asks the demo,
            // which offers neither.
            if only.isEmpty || only.contains("11j-settings-conversation-voice") {
                model.debugCommand = .settings([])
                try? await Task.sleep(for: .seconds(1.5))
                await capture("11j-settings-conversation-voice", style: styleName, in: directory, wait: 1.5) {
                    model.workspace?.voiceInput.debugOfferVoice()
                }
                model.workspace?.voiceInput.debugOfferVoice(false)
            }
            // The Voice page: the microphone, the voices with their samples, the speed.
            if only.isEmpty || only.contains("11l-settings-voice") {
                model.debugCommand = .settings([])
                try? await Task.sleep(for: .seconds(1.5))
                model.workspace?.voiceInput.debugOfferVoice()
                await capture("11l-settings-voice", style: styleName, in: directory, wait: 1.5) {
                    model.debugCommand = .settings([.voice])
                }
                model.workspace?.voiceInput.debugOfferVoice(false)
            }
            await capture("11m-settings-feedback", style: styleName, in: directory, wait: 1.5) {
                model.debugCommand = .settings([.feedback])
            }
            await capture("11n-settings-privacy", style: styleName, in: directory, wait: 4) {
                model.debugCommand = .settings([.legal(.privacy)])
            }
            await capture("11b-settings-shared-links", style: styleName, in: directory, wait: 1.5) {
                model.debugCommand = .settings([.sharedLinks])
            }
            await capture("11k-settings-team", style: styleName, in: directory, wait: 1.5) {
                model.debugCommand = .settings([.team])
            }
            await capture("11x-settings-ai-data", style: styleName, in: directory, wait: 1.5) {
                model.debugCommand = .settings([.aiData])
            }
            // The consent page before Chat, as after a first sign-in.
            if only.isEmpty || only.contains("11y-ai-consent") {
                model.debugCommand = .settings(nil)
                try? await Task.sleep(for: .seconds(0.8))
                await capture("11y-ai-consent", style: styleName, in: directory, wait: 1.5) {
                    AIConsent.shared.debugAsk = true
                }
                AIConsent.shared.debugAsk = false
                try? await Task.sleep(for: .seconds(0.8))
            }
            // The AI Tools row in each state, then its page and the two logins.
            for (name, preview) in [("11c-settings-ai-ready", DemoBackend.AIModelPreview.ready), ("11d-settings-ai-paused", .paused), ("11e-settings-ai-login", .needsLogin), ("11f-settings-ai-not-set-up", .notSetUp), ("11g-settings-ai-credits", .credits)] {
                await capture(name, style: styleName, in: directory, wait: 1.2) {
                    DemoBackend.aiModelPreview = preview
                    model.debugCommand = .settings(nil)
                    Task {
                        try? await Task.sleep(for: .seconds(0.4))
                        model.debugCommand = .settings([])
                    }
                }
            }
            DemoBackend.aiModelPreview = .ready
            await capture("11h-ai-model", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.aiModel]) }
            await capture("11i-ai-model-login", style: styleName, in: directory, wait: 1.5) {
                DemoBackend.aiModelPreview = .needsLogin
                model.debugCommand = .settings(nil)
                Task {
                    try? await Task.sleep(for: .seconds(0.4))
                    model.debugCommand = .settings([.aiModel])
                }
            }
            // The page with the default at its quota, with no default, and with
            // Rome credits as the default.
            for (name, preview) in [("11r-ai-model-paused", DemoBackend.AIModelPreview.paused), ("11l-ai-model-not-set-up", .notSetUp), ("11m-ai-model-credits", .credits)] {
                await capture(name, style: styleName, in: directory, wait: 1.5) {
                    DemoBackend.aiModelPreview = preview
                    model.debugCommand = .settings(nil)
                    Task {
                        try? await Task.sleep(for: .seconds(0.4))
                        model.debugCommand = .settings([.aiModel])
                    }
                }
            }
            // No account, credits left: Rome credits offer to be the default.
            await capture("11n-ai-model-credits-usable", style: styleName, in: directory, wait: 1.5) {
                DemoBackend.aiModelPreview = .creditsUsable
                model.debugCommand = .settings(nil)
                Task {
                    try? await Task.sleep(for: .seconds(0.4))
                    model.debugCommand = .settings([.aiModel])
                }
            }
            // The default's dialogs over the page: Set as default, a logout
            // that moves the default, and one that moves nothing.
            DemoBackend.aiModelPreview = .ready
            let dialogs: [(String, (AIModelStore) -> AIDefaultDialog)] = [
                ("11o-ai-dialog-set-default", { $0.setDefaultDialog(.anthropic) }),
                ("11p-ai-dialog-logout-default", { $0.logOutDialog(.chatgpt) }),
                ("11q-ai-dialog-logout-other", { $0.logOutDialog(.claude) }),
            ]
            for (name, make) in dialogs {
                await capture(name, style: styleName, in: directory, wait: 2) {
                    AIModelScreen.debugDialog = make
                    model.debugCommand = .settings(nil)
                    Task {
                        try? await Task.sleep(for: .seconds(0.4))
                        model.debugCommand = .settings([.aiModel])
                    }
                }
            }
            AIModelScreen.debugDialog = nil
            DemoBackend.aiModelPreview = .ready
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("11j-login-chatgpt", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .aiLoginSheet(.chatgpt) }
            await capture("11k-login-claude", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .aiLoginSheet(.claude) }
            model.debugCommand = .aiLoginSheet(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("27-settings-notifications-on", style: styleName, in: directory, wait: 1.2) {
                model.push.debugSet(permission: .on, dismissedAt: .now)
                model.debugCommand = .settings(nil)
                Task {
                    try? await Task.sleep(for: .seconds(0.4))
                    model.debugCommand = .settings([])
                }
            }
            await capture("28-settings-notifications-note", style: styleName, in: directory, wait: 1.2) {
                model.push.debugSet(permission: .off, dismissedAt: .now, needsSystemSettings: true)
            }
            model.push.debugSet(permission: .notSet, dismissedAt: .now)
            await capture("12-instances", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .settings([.instances]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // Connections: Health connected with Live access and Sync on, Device off.
            let health = HealthCapability.id
            model.health.showDemo(HealthDemo.history(now: .now))
            model.connections.showDemo(authorized: [health: true])
            model.node.showDemo(live: [health: true], recent: HealthDemo.liveReads(now: .now))
            await capture("13-connections", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // Accounts and services: one working, one to reconnect, a kind
            // with two accounts, and one waiting on a setting on its platform.
            for (name, key) in [("13k-service-working", "github"), ("13l-service-broken", "google"), ("13m-service-accounts", "telegram"), ("13n-service-needs-setup", "line"), ("13p-service-connect-on-the-web", "whatsapp"), ("13q-service-managed-on-the-web", "line"), ("13r-service-discord-servers", "discord_app"), ("13s-service-not-connected-on-the-web", "linkedin")] {
                await capture(name, style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .service(key)]) }
                model.debugCommand = .settings(nil)
                try? await Task.sleep(for: .seconds(0.6))
            }
            // The Health page is longer than a screen: its top and its end.
            model.debugHealthScroll = nil
            await capture("14-connection-health", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(health)]) }
            await capture("16-connection-health-end", style: styleName, in: directory, wait: 1) { model.debugHealthScroll = "end" }
            model.debugHealthScroll = nil
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("13d-live-reads", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(health), .liveReads(health)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("17-sync-history", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(health), .syncHistory(HealthSettings.sourceId)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // The expired session: the status line offers a sign-in.
            model.health.showDemo([SyncLogEntry(seq: 9, time: .now.addingTimeInterval(-3 * 3600), trigger: .observer, outcome: .error, errorCode: "signed_out")] + HealthDemo.history(now: .now))
            await capture("14b-health-sign-in", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(health)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // Syncs that bring nothing new for days: Health access may be off.
            model.health.showDemo(HealthDemo.stale(now: .now))
            await capture("14c-health-stale", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(health)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // Not connected yet: the authorization's one button.
            model.health.showDemo([], enabled: false)
            model.connections.showDemo(authorized: [:])
            model.node.showDemo(live: [:], recent: [])
            await capture("14d-health-not-connected", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(health)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("13c-connection-device", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(DeviceCapability.id)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // Device connected: its Live access on, with a read it answered.
            model.node.showDemo(live: [DeviceCapability.id: true], recent: [NodeAuditEntry(
                seq: 9, time: .now.addingTimeInterval(-600), from: "rome", action: "device.status", args: "{}",
                outcome: .ok, errorCode: nil, count: nil, windowStart: nil, windowEnd: nil, durationMs: 40
            )])
            await capture("13e-connection-device-on", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(DeviceCapability.id)]) }
            await capture("13f-connection-device-end", style: styleName, in: directory, wait: 1) { model.debugHealthScroll = "end" }
            model.debugHealthScroll = nil
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // Calendar: not connected, then connected with Sync on,
            // a read and a change it made, and its Sync history.
            let calendar = CalendarCapability.id
            model.calendarSync.showDemo([], enabled: false)
            await capture("13g-connection-calendar", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(calendar)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            model.calendarSync.showDemo(CalendarDemo.history(now: .now))
            model.connections.showDemo(authorized: [health: true, calendar: true])
            model.node.showDemo(live: [calendar: true], recent: CalendarDemo.liveReads(now: .now))
            await capture("13h-connection-calendar-on", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(calendar)]) }
            await capture("13i-connection-calendar-end", style: styleName, in: directory, wait: 1) { model.debugHealthScroll = "end" }
            model.debugHealthScroll = nil
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("13j-calendar-sync-history", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.connections, .connection(calendar), .syncHistory(CalendarSync.sourceId)]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            model.connections.showDemo(authorized: [health: true])
            model.node.showDemo(live: [:], recent: [])
            model.health.showDemo(HealthDemo.history(now: .now))
            // A second command in the same pass would hide this one from the shell.
            try? await Task.sleep(for: .seconds(0.6))
            // On Mac Catalyst a pushed task chat does not pop for these runs
            // (it does on a phone): open the demo afresh, with nothing pushed.
            model.openDemo()
            try? await Task.sleep(for: .seconds(2))
            await capture("14-search", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .section(.search) }
            await capture("24-topic-chat", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .section(.topic("topic-trip")) }
            // Connect cards in each state, and a question with defaults and descriptions.
            TranscriptStore.previewPhases = ["notion": .connecting, "linear": .failed(String(localized: "Connection did not start"))]
            await capture("43-connect-cards", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-mail")) }
            TranscriptStore.previewPhases = [:]
            // A device connection's card: connected, then one still to connect.
            await capture("43b-device-connect-cards", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-health")) }
            // The sheet a card opens, for one not yet connected.
            await capture("43c-connect-sheet-health", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .connectSheet(health) }
            await capture("43d-connect-sheet-device", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .connectSheet("device") }
            model.debugCommand = .connectSheet(nil)
            // The next command in the same pass would hide this one from the
            // shell, and the sheet would stay over every later screen.
            try? await Task.sleep(for: .seconds(0.6))
            await capture("44-question-defaults", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-mail-setup")) }
            // A reply's quote.
            await capture("50-topic-quote", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-trip")) }
            // Share mode on the last two turns, then the chat's links.
            await capture("61-share-select", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .section(.topic("topic-trip"))
                Task {
                    try? await Task.sleep(for: .seconds(1))
                    guard let share = model.workspace?.topicStore("topic-trip").share, let order = share.turns?.order else { return }
                    share.begin(turn: order.last)
                    if order.count > 1 { share.toggle(order[order.count - 2]) }
                }
            }
            // The picked turns as an image, in its preview; then a wide table's.
            await capture("61b-share-image", style: styleName, in: directory, wait: 4) { createShareImage("topic-trip", in: model, dark: style == .dark) }
            model.workspace?.topicStore("topic-trip").share.image = nil
            model.workspace?.topicStore("topic-trip").share.cancel()
            await capture("61c-share-image-table", style: styleName, in: directory, wait: 5) {
                model.debugCommand = .section(.topic("topic-table"))
                Task {
                    try? await Task.sleep(for: .seconds(1))
                    guard let share = model.workspace?.topicStore("topic-table").share else { return }
                    share.begin(turn: share.turns?.order.first)
                    createShareImage("topic-table", in: model, dark: style == .dark)
                }
            }
            model.workspace?.topicStore("topic-table").share.image = nil
            model.workspace?.topicStore("topic-table").share.cancel()
            // A task chat: its brief, a card, starts the first turn.
            await capture("64-share-task", style: styleName, in: directory, wait: 2.5) {
                model.debugCommand = .route([.taskChat(chatId: "chat-login", title: demoText("修复登录页样式", "Fix the sign-in page styles"))])
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    guard let share = model.workspace?.taskStore("chat-login").share, let order = share.turns?.order else { return }
                    share.begin(turn: order.first)
                }
            }
            model.workspace?.taskStore("chat-login").share.cancel()
            model.debugCommand = .route([])
            if let workspace = model.workspace {
                workspace.topicStore("topic-trip").share.cancel()
            }
            // A long chat, to scroll far from the bottom.
            await capture("53-topic-long-chat", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-books")) }
            // A long topic name: cut at the end inside the header's pill.
            await capture("52-topic-long-name", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-home")) }
            // Routine cards with their state, and the rows for cards only the web draws.
            await capture("48-routine-cards", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-routine")) }
            // Markdown tables: a narrow one, a wide one that scrolls inside its bubble, and pictures in cells.
            await capture("56-markdown-tables", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-table")) }
            await capture("59-markdown-lists", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-lists")) }
            await capture("58-error-states", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-errors")) }
            // The load-error bar: Retry, then its spinner while an attempt runs.
            if only.isEmpty || !only.isDisjoint(with: ["58b-load-failed", "58c-load-retrying"]),
               let demo = model.workspace?.backend as? DemoBackend, let store = model.workspace?.topicStore("topic-errors") {
                demo.unreadableChats.insert("topic-errors")
                // The bar shows on the second failure in a row.
                await store.reload()
                await store.reload()
                await capture("58b-load-failed", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .section(.topic("topic-errors")) }
                store.retryHold = .seconds(4)
                await capture("58c-load-retrying", style: styleName, in: directory, wait: 0.8) { store.retryLoad() }
                demo.unreadableChats.remove("topic-errors")
                try? await Task.sleep(for: .seconds(4))
                store.retryHold = .seconds(1)
            }
            await capture("57-widget-ui-card", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-meals")) }
            // Cards the Concierge composed itself, with no `bind`.
            await capture("57-agent-cards", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-cards")) }
            // An itinerary whose stops open in Maps.
            await capture("57-agent-itinerary", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-itinerary")) }
            // Task links in each status: running, needs you, done, failed, stopped, no response, later.
            await capture("65-task-links", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-task-links")) }
            await capture("66-reply-links", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-reply-links")) }
            // Chat's connect-AI card with no account logged in: Connect opens the AI Tools page.
            DemoBackend.aiModelPreview = .notSetUp
            await capture("66-ai-tools-card", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-ai")) }
            DemoBackend.aiModelPreview = .ready
            // The three provider failure cards, a settled one, and the outage notice.
            await capture("67-provider-failures", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-provider")) }
            // Share-location cards: shared, not shared, and one still open.
            await capture("57-location-cards", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-location")) }
            // Elements picked with Point and Chat, as chips, closed and then open.
            await capture("70-element-picks", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-picks")) }
            ElementPickCard.startsOpen = true
            model.debugCommand = .section(.chat)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("70b-element-picks-open", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-picks")) }
            ElementPickCard.startsOpen = false
            // The drawer over a topic chat: its row selected.
            await capture("05b-drawer-topic", style: styleName, in: directory) { model.debugCommand = .drawer(true) }
            // Folded over a topic chat: its row stays under the header.
            await capture("05e-drawer-folded-topic", style: styleName, in: directory) {
                model.workspace?.topics.setFolded(true)
                model.debugCommand = .drawer(true)
            }
            model.debugCommand = .drawer(false)
            model.workspace?.topics.setFolded(false)
            try? await Task.sleep(for: .seconds(0.8))
            await capture("25-topic-blank", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .section(.newTopic(UUID())) }
            // The working folder picker at each level: Rome Cloud and the
            // computers, Rome Cloud's projects, and a computer's home folder.
            let demoMac = ChatLocations.Device(id: "demo-mac", name: "MacBook Pro", platform: "macos")
            for (name, routes) in [("68-folder-picker", [FolderPickerRoute]()), ("68b-folder-picker-projects", [.rome]), ("68c-folder-picker-computer", [.device(demoMac, path: nil)])] {
                await capture(name, style: styleName, in: directory, wait: 1.5) { model.debugCommand = .folderPicker(routes) }
                model.debugCommand = .folderPicker(nil)
                try? await Task.sleep(for: .seconds(0.4))
            }
            await capture("29-topic-photo-long-reply", style: styleName, in: directory, wait: 2) { model.debugCommand = .section(.topic("topic-home")) }
            await capture("34-photo-viewer", style: styleName, in: directory, wait: 2) { model.debugCommand = .photoViewer(true) }
            model.debugCommand = .photoViewer(false)
            try? await Task.sleep(for: .seconds(0.4))
            await capture("15-task-answered", style: styleName, in: directory, wait: 2) {
                model.debugCommand = .route([.taskChat(chatId: "chat-login", title: demoText("修复登录页样式", "Fix the sign-in page styles"))])
            }
            model.debugCommand = .route([])
            try? await Task.sleep(for: .seconds(0.6))
            // No apps opened from this phone yet: one untitled group.
            UserDefaults.standard.removeObject(forKey: "recentApps.me.romeos.cc")
            await capture("37a-apps-no-recent", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .section(.apps) }
            model.debugCommand = .section(.chat)
            try? await Task.sleep(for: .seconds(0.4))
            for id in ["habits", "reading", "packing"] { RecentApps(host: "me.romeos.cc").record(id) }
            await capture("37-apps", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .section(.apps) }
            await capture("39-app-open", style: styleName, in: directory, wait: 2.5) {
                model.debugCommand = .app(InstalledApp(id: "habits", displayName: demoText("习惯打卡", "Habit tracker"), fullHref: "/full/apps/habits", origin: "local"))
            }
            model.debugCommand = .app(nil)
            try? await Task.sleep(for: .seconds(0.6))
            // A dashboard page a card opened, in the app's web view, as a sheet.
            await capture("49-dashboard-page", style: styleName, in: directory, wait: 2.5) {
                model.debugCommand = .page(URL(string: "https://me.romeos.cc/routines")!)
            }
            model.debugCommand = .page(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("37b-apps-new", style: styleName, in: directory, wait: 1.2) {
                model.debugCommand = .section(.apps)
                Task {
                    try? await Task.sleep(for: .seconds(0.6))
                    model.debugCommand = .appIdeas(true)
                }
            }
            model.debugCommand = .appIdeas(false)
            try? await Task.sleep(for: .seconds(0.4))
            await capture("40-apps-many", style: styleName, in: directory, wait: 2) {
                model.openDemo(.manyApps)
                model.debugCommand = nil
                Task {
                    try? await Task.sleep(for: .seconds(0.6))
                    model.debugCommand = .section(.apps)
                }
            }
            // Large text: names cut, nothing overlaps; three columns at accessibility sizes.
            for (name, size) in [("41-apps-many-ax3", DynamicTypeSize.accessibility3), ("42-apps-many-xxxl", .xxxLarge)] {
                model.dynamicTypeOverride = size
                await capture(name, style: styleName, in: directory, wait: 2) {
                    model.openDemo(.manyApps)
                    model.debugCommand = nil
                    Task {
                        try? await Task.sleep(for: .seconds(0.6))
                        model.debugCommand = .section(.apps)
                    }
                }
            }
            model.dynamicTypeOverride = nil
            // A dashboard admin of the shared Rome: the drawer footer, Settings and the instance list.
            model.openDemo(.visitor)
            try? await Task.sleep(for: .seconds(2))
            await capture("45-visitor-drawer", style: styleName, in: directory) { model.debugCommand = .drawer(true) }
            model.debugCommand = .drawer(false)
            try? await Task.sleep(for: .seconds(0.8))
            await capture("46-visitor-settings", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([]) }
            await capture("46b-member-ai-tools", style: styleName, in: directory, wait: 1.5) { model.debugCommand = .settings([.aiModel]) }
            await capture("47-visitor-instances", style: styleName, in: directory, wait: 1.2) { model.debugCommand = .settings([.instances]) }
            model.debugCommand = .settings(nil)
            try? await Task.sleep(for: .seconds(0.6))
            await capture("16-chat-empty", style: styleName, in: directory, wait: 2) { model.openDemo(.empty) }
            await capture("38-apps-empty", style: styleName, in: directory, wait: 2) {
                model.openDemo(.empty)
                model.debugCommand = nil
                Task {
                    try? await Task.sleep(for: .seconds(0.6))
                    model.debugCommand = .section(.apps)
                }
            }
            await capture("17-chat-off", style: styleName, in: directory, wait: 2) { model.openDemo(.conciergeOff) }
            await capture("18-tasks-empty", style: styleName, in: directory, wait: 1.6) {
                model.openDemo(.empty)
                Task {
                    try? await Task.sleep(for: .seconds(0.8))
                    model.debugCommand = .agent(.tasks)
                }
            }
            model.debugCommand = .agent(nil)
            try? await Task.sleep(for: .seconds(0.6))
            model.dynamicTypeOverride = .xxLarge
            await capture("19-chat-xxl", style: styleName, in: directory, wait: 2) { model.openDemo() }
            // Accessibility text: the sign-in and update pages scroll above their buttons.
            model.dynamicTypeOverride = .accessibility3
            await capture("35-login-ax3", style: styleName, in: directory, wait: 1) { model.debugSetPhase(.signedOut) }
            // Signed in with no Rome running: Sign out and Delete account stack.
            await capture("35b-login-stopped-ax3", style: styleName, in: directory, wait: 1) { model.debugSetPhase(.stopped(instanceName: String(localized: "My Rome"))) }
            await capture("36-update-ax3", style: styleName, in: directory, wait: 2) { model.openDemo(.updateRequired) }
            await capture("36b-update-background-ax3", style: styleName, in: directory, wait: 2) {
                model.demoMinimums = .init(blocking: DemoBackend.offeredFromVersion, background: DemoBackend.releasedVersion)
                model.openDemo(.updateOffered)
            }
            model.demoMinimums = .demo
            // The largest text before the accessibility sizes: the page's own
            // layout, which must keep clear of the button.
            model.dynamicTypeOverride = .xxxLarge
            await capture("37-update-required-xxxl", style: styleName, in: directory, wait: 2) { model.openDemo(.updateRequired) }
            await capture("37b-update-background-xxxl", style: styleName, in: directory, wait: 2) {
                model.demoMinimums = .init(blocking: DemoBackend.offeredFromVersion, background: DemoBackend.releasedVersion)
                model.openDemo(.updateOffered)
            }
            model.demoMinimums = .demo
            model.dynamicTypeOverride = nil
            await capture("20-update-required", style: styleName, in: directory, wait: 2) { model.openDemo(.updateRequired) }
            // Behind the background minimum only: the page asks once, then the
            // upgrade runs in the background.
            await capture("20b-update-background", style: styleName, in: directory, wait: 2) {
                model.demoMinimums = .init(blocking: DemoBackend.offeredFromVersion, background: DemoBackend.releasedVersion)
                model.openDemo(.updateOffered)
            }
            model.demoMinimums = .demo
            // Behind but new enough: Chat, and the drawer's line.
            await capture("48-update-pill", style: styleName, in: directory, wait: 4) { model.openDemo(.updateOffered) }
            await capture("49-update-drawer", style: styleName, in: directory) { model.debugCommand = .drawer(true) }
            model.debugCommand = .drawer(false)
            try? await Task.sleep(for: .seconds(0.8))
            // A background upgrade from the drawer: its row while it runs and
            // when it fails, then the line above the composer once it lands.
            let target = DemoBackend.releasedVersion
            let rows: [(String, InstanceUpdater.State, UpdateGate.Progress)] = [
                ("49b-update-drawer-starting", .starting(current: nil, latest: target), .downloading),
                ("49c-update-drawer-updating", .updating(target: target, since: .now), .downloading),
                ("49d-update-drawer-restarting", .updating(target: target, since: .now), .restarting),
                ("49e-update-drawer-failed", .failed(.rolledBack(target: target, from: DemoBackend.offeredFromVersion)), .downloading),
                ("49f-update-drawer-start-failed", .failed(.start(current: nil, latest: target, message: "")), .downloading),
            ]
            for (name, state, progress) in rows {
                await capture(name, style: styleName, in: directory, wait: 2.4) {
                    model.openDemo(.updateOffered)
                    Task {
                        try? await Task.sleep(for: .seconds(1.2))
                        model.update.debugShow(state, progress: progress, background: true)
                        model.debugCommand = .drawer(true)
                    }
                }
                model.debugCommand = .drawer(false)
                try? await Task.sleep(for: .seconds(0.6))
            }
            await capture("48b-update-done", style: styleName, in: directory, wait: 2.4) {
                model.openDemo(.updateOffered)
                Task {
                    try? await Task.sleep(for: .seconds(1.2))
                    model.update.debugShow(.upToDate)
                    model.update.debugShowUpdated(target)
                }
            }
            // Said once: the dark pass's Chat would show it again otherwise.
            model.update.clearUpdated()
            await capture("21-update-updating", style: styleName, in: directory, wait: 1) {
                model.update.debugShow(.updating(target: DemoBackend.releasedVersion, since: .now))
            }
            await capture("31-update-starting", style: styleName, in: directory, wait: 1) {
                model.update.debugShow(.starting(current: DemoBackend.tooOldVersion, latest: DemoBackend.releasedVersion))
            }
            await capture("32-update-restarting", style: styleName, in: directory, wait: 1) {
                model.update.debugShow(.updating(target: DemoBackend.releasedVersion, since: .now), progress: .restarting)
            }
            await capture("33-update-almost-done", style: styleName, in: directory, wait: 1) {
                model.update.debugShow(.updating(target: DemoBackend.releasedVersion, since: .now), progress: .almostDone)
            }
            // The stacking game over the upgrading page, its status in the
            // strip: before the first tap, part way up, then a lost game
            // above the best.
            await capture("56-stack-game-start", style: styleName, in: directory, wait: 1.5) {
                model.update.debugShow(.updating(target: DemoBackend.releasedVersion, since: .now))
                model.stackGame = StackGameLaunch(fromUpdate: true, sample: .start)
            }
            await capture("54-stack-game", style: styleName, in: directory, wait: 1.5) {
                if model.stackGame != nil {
                    model.stackGame = nil
                    Task {
                        try? await Task.sleep(for: .seconds(0.6))
                        model.stackGame = StackGameLaunch(fromUpdate: true, sample: .playing)
                    }
                    return
                }
                model.update.debugShow(.updating(target: DemoBackend.releasedVersion, since: .now))
                model.stackGame = StackGameLaunch(fromUpdate: true, sample: .playing)
            }
            await capture("55-stack-game-over", style: styleName, in: directory, wait: 1.5) {
                model.stackGame = nil
                Task {
                    try? await Task.sleep(for: .seconds(0.6))
                    model.stackGame = StackGameLaunch(sample: .over)
                }
            }
            if model.stackGame != nil {
                model.stackGame = nil
                try? await Task.sleep(for: .seconds(0.8))
            }
            await capture("22-update-failed", style: styleName, in: directory, wait: 1) {
                model.update.debugShow(.failed(.timedOut(target: DemoBackend.releasedVersion)))
            }
            model.update.reset()
            await capture("23-chat-push-offer", style: styleName, in: directory, wait: 2) {
                model.push.debugSet(permission: .notSet)
                model.openDemo()
            }
            model.push.debugSet(permission: .notSet, dismissedAt: .now)
            model.debugSetPhase(.signedOut)
            try? await Task.sleep(for: .seconds(0.6))
        }
        FileManager.default.createFile(atPath: directory.appending(path: "DONE").path, contents: Data())
        // A pass that went on past a hung step says so, and fails.
        if let steps = try? String(contentsOf: hung, encoding: .utf8) {
            FileHandle.standardError.write(Data("Snapshot steps that hung:\n\(steps)".utf8))
            exit(1)
        }
        exit(0)
    }

    /// Against a local Rome: send a real request, watch the Concierge start a
    /// task, and capture the chat, the task list and the task chat.
    private static func runLive(model: AppModel, directory: URL) async {
        let environment = ProcessInfo.processInfo.environment
        let prompt = environment["ROME_SNAPSHOT_PROMPT"].flatMap { $0.isEmpty ? nil : $0 } ?? "帮我开一个任务：写一首关于秋天的四行短诗，写好后告诉我。"
        window?.overrideUserInterfaceStyle = environment["ROME_SNAPSHOT_STYLE"] == "dark" ? .dark : .light
        await model.launch(skipSnapshot: true)
        try? await Task.sleep(for: .seconds(3))
        await capture("live-01-chat", style: "live", in: directory) {}
        if let workspace = model.workspace, prompt != "-" {
            _ = workspace.concierge.send(prompt)
            await capture("live-02-sent", style: "live", in: directory, wait: 1.0) {}
            await capture("live-03-typing", style: "live", in: directory, wait: 3) {}
            let taskChat = { workspace.taskChats.chats.values.first { $0.triggerKind == "concierge" } }
            for _ in 0..<60 where workspace.concierge.running || taskChat() == nil {
                try? await Task.sleep(for: .seconds(2))
            }
            try? await Task.sleep(for: .seconds(4))
            await capture("live-04-replied", style: "live", in: directory) {}
            await capture("live-05-tasks", style: "live", in: directory, wait: 2) { model.debugCommand = .agent(.tasks) }
            model.debugCommand = .agent(nil)
            try? await Task.sleep(for: .seconds(0.8))
            if let chat = taskChat() {
                await capture("live-06-task", style: "live", in: directory, wait: 3) {
                    model.debugCommand = .route([.taskChat(chatId: chat.id, title: chat.name)])
                }
                for _ in 0..<45 where workspace.taskChats.isRunning(chat: chat.id) {
                    try? await Task.sleep(for: .seconds(2))
                }
                await capture("live-07-task-done", style: "live", in: directory, wait: 3) {}
                model.debugCommand = .route([])
                try? await Task.sleep(for: .seconds(3))
                await capture("live-08-chat-after", style: "live", in: directory, wait: 2) {}
            }
        }
        FileManager.default.createFile(atPath: directory.appending(path: "DONE").path, contents: Data())
        exit(0)
    }

    private static var window: UIWindow? {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first { $0.isKeyWindow } ?? UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first
    }

    private static func sizeWindow() async {
        for _ in 0..<20 {
            if let scene = window?.windowScene {
                let size = CGSize(width: 393, height: 852)
                scene.sizeRestrictions?.minimumSize = size
                scene.sizeRestrictions?.maximumSize = size
                try? await Task.sleep(for: .seconds(1))
                return
            }
            try? await Task.sleep(for: .milliseconds(200))
        }
    }

    /// Draws a topic's picked turns, as Create image does.
    private static func createShareImage(_ topic: String, in model: AppModel, dark: Bool) {
        guard let workspace = model.workspace else { return }
        let backend = workspace.backend
        let loaders = ChatImage.Loaders(
            asset: { try await backend.asset(path: $0, width: $1) }, api: { try await backend.apiFile(path: $0, query: $1) },
            pictures: InstancePictures(backend: backend))
        Task { await workspace.topicStore(topic).share.createImage(loaders: loaders, look: .init(dark: dark)) }
    }

    private static func capture(
        _ name: String,
        style: String,
        in directory: URL,
        wait: Double = 1.2,
        _ setUp: () -> Void
    ) async {
        let step = "\(name)-\(style)"
        SnapshotWatchdog.shared.reached(step)
        if let after = resumeAfter {
            if step == after { resumeAfter = nil }
            return
        }
        guard only.isEmpty || only.contains(name) else { return }
        setUp()
        try? await Task.sleep(for: .seconds(wait))
        guard let window, let scene = window.windowScene else { return }
        let windows = scene.windows.filter { !$0.isHidden }.sorted { $0.windowLevel.rawValue < $1.windowLevel.rawValue }
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let image = renderer.image { _ in
            for item in windows {
                item.drawHierarchy(in: item.frame.offsetBy(dx: -window.frame.minX, dy: -window.frame.minY), afterScreenUpdates: true)
            }
            // A presented sheet is not always part of the window's own drawing.
            var presented = window.rootViewController?.presentedViewController
            while let controller = presented {
                if let container = controller.presentationController?.containerView {
                    container.drawHierarchy(in: container.convert(container.bounds, to: window), afterScreenUpdates: true)
                }
                presented = controller.presentedViewController
            }
        }
        try? image.pngData()?.write(to: directory.appending(path: "\(name)-\(style).png"))
    }
}

/// Watches a snapshot pass from off the main thread. A step can hang the
/// main thread itself, as a SwiftUI update that never settles does, and then
/// no await on the main actor ever resumes, so no timeout there can fire.
/// When no step starts for `limit`, the watchdog names the last one in
/// `HUNG` and on stderr, and starts a fresh copy of the app that goes on
/// after it. This one freezes its stuck main thread and waits for the copy,
/// so the command still ends when the pass does, and fails. A hang with no
/// step to go on after (before the first one, or again before any step past
/// the one a copy resumed after) ends the pass there instead.
final class SnapshotWatchdog: @unchecked Sendable {
    static let shared = SnapshotWatchdog()
    static let resumeKey = "ROME_SNAPSHOT_RESUME_AFTER"
    static let hungFile = "HUNG"
    /// Well above the longest step, a capture's wait and the pause after it.
    static let limit: TimeInterval = 60

    private let lock = NSLock()
    /// Before the first step there is nothing to resume after.
    private static let beforeFirstStep = "start"
    private var step = beforeFirstStep
    private var since = Date.now
    private var timer: DispatchSourceTimer?
    private var mainThread: thread_act_t = 0

    /// Called on the main thread, the one a hang freezes.
    func start(directory: URL) {
        let main = pthread_mach_thread_np(pthread_self())
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + 5, repeating: 5)
        timer.setEventHandler { [self] in check(directory) }
        lock.withLock { self.timer = timer; mainThread = main; since = .now }
        timer.resume()
    }

    /// A step started, whether or not it is captured.
    func reached(_ step: String) {
        lock.withLock {
            self.step = step
            since = .now
        }
    }

    private func check(_ directory: URL) {
        let stuck: String? = lock.withLock {
            guard Date.now.timeIntervalSince(since) > Self.limit else { return nil }
            timer?.cancel()
            return step
        }
        guard let stuck else { return }
        // Code between steps runs again in a copy, so a hang there comes
        // back before any new step: going on would start copies forever.
        let resumable = stuck != Self.beforeFirstStep && stuck != ProcessInfo.processInfo.environment[Self.resumeKey]
        let line = "\(stuck) did not finish in \(Int(Self.limit)) s; \(resumable ? "starting again after it" : "stopping the pass")\n"
        FileHandle.standardError.write(Data(line.utf8))
        let hung = directory.appending(path: Self.hungFile)
        if let file = try? FileHandle(forWritingTo: hung) {
            file.seekToEndOfFile()
            file.write(Data("\(stuck)\n".utf8))
            try? file.close()
        } else {
            FileManager.default.createFile(atPath: hung.path, contents: Data("\(stuck)\n".utf8))
        }
        guard resumable else { _exit(1) }
        // The same binary, arguments and environment, past the step that
        // hung. Replacing this process in place (exec) brings the app back
        // with no window on Mac Catalyst, so the copy is a new process.
        setenv(Self.resumeKey, stuck, 1)
        var child: pid_t = 0
        guard let path = Bundle.main.executablePath,
              posix_spawn(&child, path, nil, nil, CommandLine.unsafeArgv, environ) == 0
        else { _exit(1) }
        thread_suspend(lock.withLock { mainThread })
        var status: Int32 = 0
        while waitpid(child, &status, 0) == -1, errno == EINTR {}
        _exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 1)
    }
}
#endif
