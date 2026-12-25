import SwiftUI

/// Screens pushed on the main stack.
enum Route: Hashable {
    case taskChat(chatId: String, title: String)
    /// An app main chat, pushed over its app inside the app's sheet.
    case appChat(chatId: String)
}

/// The pages the drawer switches between. Each is the root of the main stack,
/// so picking one in the drawer shows it in place, never pushed over Chat.
enum MainSection: Hashable {
    case chat
    case search
    /// The guardian's apps.
    case apps
    /// A Concierge topic chat.
    case topic(String)
    /// A blank topic chat, which creates its chat on the first send.
    case newTopic(UUID)
}

/// Pages pushed inside the Settings sheet.
enum SettingsRoute: Hashable {
    case instances
    /// This phone's connections.
    case connections
    /// One connection's page, by its id.
    case connection(String)
    /// One connection's live reads, by its id.
    case liveReads(String)
    /// A synced connection's Sync history, by its personal-data source.
    case syncHistory(String)
    /// One of the Rome's accounts and services, by its key.
    case service(String)
    /// The service or account a tapped link names, as the sheet's first page,
    /// and the link on the instance.
    case linkedService(String, page: URL?)
    /// The default model and the AI accounts.
    case aiModel
    /// Every share link of the signed-in person.
    case sharedLinks
    /// What Rome sends to the AI companies, as the consent page said.
    case aiData
    /// The members of this Rome.
    case team
    /// The microphone, and the voice conversation's voice and speed.
    case voice
    /// Feedback to the Rome team.
    case feedback
    /// One of Rome Cloud's pages: the privacy policy or the terms.
    case legal(LegalPage)
}

/// The signed-in app: Chat as the home screen, the drawer that pushes it aside,
/// and the Tasks and Settings sheets. On a regular width (an iPad, unless the
/// window is narrow) the drawer is pinned beside the page instead.
///
/// Both widths draw the same tree: the drawer and the page's stack sit in one
/// `ZStack` and only their frames and offsets change. A window resized across
/// compact and regular (Split View, Stage Manager) keeps the stack, its pushed
/// pages and their state.
struct MainShell: View {
    let workspace: Workspace
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// The pinned drawer on a regular width: shown, or slid away by the header's button.
    @State private var sidebarShown = true
    @State private var section: MainSection = .chat
    @State private var path: [Route] = []
    @State private var drawerOpen = false
    /// Marks this view as the one that set the chat on screen.
    @State private var screenID = UUID()
    /// The Agent page, opened from a chat header's mascot.
    @State private var agentPage: AgentRoute?
    /// The Agent page's last tab, kept while the instance is open.
    @State private var agentTab: AgentTab = .tasks
    /// Pages pushed inside the Agent page: a task chat from its Tasks, or
    /// another task chat linked from there. Back returns to the Tasks.
    @State private var agentPath: [Route] = []
    /// A page of the instance opened from inside the Agent page, over it.
    @State private var agentLinkPage: URL?
    /// An app opened from inside the Agent page, in a sheet over it.
    @State private var agentApp: InstalledApp?
    /// Where the Agent page finds the avatar it zooms out of.
    @Namespace private var agentZoom
    /// A blank topic chat that started its chat keeps its view under the new id.
    @State private var startedTopics: [String: UUID] = [:]
    @State private var showSettings = false
    /// What another app shared, while its chat is picked.
    @State private var sendTo: IncomingShare?
    /// Goes up with each widget link followed: a later one wins.
    @State private var linkSerial = 0
    /// A short notice after a widget link, such as an app that is gone.
    @State private var linkNotice: String?
    /// "See usage" was pressed inside the Agent page: Settings opens as it closes.
    @State private var openUsageAfterCover = false
    /// This window's actions for the views far below (`ShellActions`).
    @State private var actions = ShellActions()
    @State private var settingsPath: [SettingsRoute] = []
    /// The page Settings' sheet starts on, for a connection link; nil starts
    /// it on Settings itself.
    @State private var settingsRoot: SettingsRoute?
    /// A page of the instance, in a sheet over the main stack.
    @State private var page: URL?
    /// An app of the instance, in a sheet over the main stack.
    @State private var openApp: InstalledApp?
    /// The page of `openApp` a chat linked to, in place of its first.
    @State private var openAppStart: URL?
    /// Pages pushed inside `openApp`'s sheet: its app main chat, and a task
    /// chat opened from there. Back returns to the app as it was.
    @State private var appPath: [Route] = []
    /// The app whose chat button waits for its app main chat to be made.
    @State private var appChatOpening: String?
    /// The same for `agentApp`.
    @State private var agentAppStart: URL?
    /// A file linked in a chat, opened over the main stack.
    @State private var linkedFile: LinkedFileRequest?
    /// A file linked in a chat inside the Agent page, opened over it.
    @State private var agentLinkedFile: LinkedFileRequest?
    #if DEBUG
    @State private var settingsPreview = false
    @State private var photoViewerPreview = false
    @State private var pagePreview: URL?
    @State private var appPreview: InstalledApp?
    @State private var connectPreview: String?
    @State private var folderPickerPreview: [FolderPickerRoute]?
    @State private var chatSettingsPreview: String?
    @State private var loginPreview: AIAccount?
    #endif

    /// The drawer pinned beside the page rather than pushed aside.
    static func usesSidebar(_ sizeClass: UserInterfaceSizeClass?) -> Bool {
        sizeClass == .regular
    }

    /// Mac Catalyst, which only runs the tests and the phone-sized snapshot
    /// pass, keeps the phone's layout.
    private var usesSidebar: Bool { Self.usesSidebar(sizeClass) && !ProcessInfo.processInfo.isMacCatalystApp }

    /// Whether the topic list is on screen: the pinned sidebar while it
    /// shows, else the drawer while it is open.
    private var topicListShown: Bool { usesSidebar ? sidebarShown : drawerOpen }

    var body: some View {
        // Split in two: as one chain, the type checker gives up on CI.
        presented
        .onChange(of: path) { Keyboard.dismiss() }
        .onChange(of: appPath) { Keyboard.dismiss() }
        .onChange(of: agentPage) { _, shown in
            Keyboard.dismiss()
            // Opened or closed, it starts on its own page again.
            agentPath = []
            agentLinkPage = nil
            agentApp = nil
        }
        // The banner that offers a sign-in must not be covered, and a web
        // view on the expired session shows nothing useful.
        .onChange(of: model.sessionExpired) { _, expired in
            guard expired else { return }
            sendTo = nil
            // The Agent page's own sheet goes with it.
            if agentPage != nil { showSettings = false }
            agentPage = nil
            openApp = nil
            page = nil
        }
        .onChange(of: showSettings) { _, shown in if shown { Keyboard.dismiss() } }
        .onChange(of: page) { _, shown in if shown != nil { Keyboard.dismiss() } }
        .onChange(of: openApp) { _, shown in
            if shown != nil { Keyboard.dismiss() } else { openAppStart = nil }
            // Closed, or another app in its place: it opens on the app.
            appPath = []
        }
        // A tap on the widget: its app, Apps or Chat in front, nothing over it.
        // Taken on appear too: a link routed while this shell was being
        // built (a sign-in, a switch) waits for it.
        .onChange(of: model.widgetRequest, initial: true) {
            guard let link = model.takeWidgetLink(for: workspace.instanceID) else { return }
            Task { await follow(link) }
        }
        // A tapped "sign in again" notice: Settings at Apple Health's Sync history.
        // Taken on appear too: a tap that launched the app came before this shell.
        .onChange(of: model.settingsRequest, initial: true) {
            guard let routes = model.takeSettingsRequest() else { return }
            agentPage = nil
            page = nil
            openApp = nil
            closeDrawer()
            openSettings(routes)
        }
        // A tapped push for this instance: its chat in front, nothing over it.
        .onChange(of: model.chatRequest) { _, request in
            sendTo = nil
            agentPage = nil
            showSettings = false
            page = nil
            openApp = nil
            closeDrawer()
            show(request.topicId.map(MainSection.topic) ?? .chat)
        }
        .animation(.spring(response: 0.35, dampingFraction: 0.85), value: model.sessionExpired)
        // A window that turns wide pins the drawer; the one it pushed aside is closed.
        .onChange(of: usesSidebar) { drawerOpen = false }
        #if DEBUG
        .onAppear { PerfProbe.start(model: model) }
        .onChange(of: model.debugCommand) { _, command in
            switch command {
            case .drawer(let open):
                // Pinned, the drawer stays on screen in every capture.
                if !usesSidebar { open ? openDrawer() : closeDrawer() }
            case .agent(let tab):
                if let tab { agentTab = tab }
                agentPage = tab == nil ? nil : AgentRoute(tasksChatId: conciergeChatID, chatKey: conciergeChatID)
            case .agentBlank(let tab):
                agentTab = tab
                agentPage = AgentRoute(tasksChatId: "", chatKey: "snapshot-blank")
            case .agentChat(let id, let tab):
                agentTab = tab
                agentPage = AgentRoute(tasksChatId: id, chatKey: id)
            case .agentRoute(let routes):
                agentPath = routes
            case .route(let routes):
                show(.chat)
                path = routes
            case .section(let picked): show(picked)
            case .settings(let routes):
                settingsPath = routes ?? []
                settingsRoot = nil
                if SnapshotRunner.directory != nil { settingsPreview = routes != nil } else { showSettings = routes != nil }
            case .page(let url):
                if SnapshotRunner.directory != nil { pagePreview = url } else { page = url }
            case .app(let app):
                if SnapshotRunner.directory != nil { appPreview = app } else { openApp = app }
            case .photoViewer(let open):
                photoViewerPreview = open
            case .connectSheet(let id):
                connectPreview = id
            case .aiLoginSheet(let account):
                loginPreview = account
            case .folderPicker(let routes):
                folderPickerPreview = routes
            case .chatSettings(let id):
                chatSettingsPreview = id
            case .composerPhotos, .appIdeas, nil: break
            }
        }
        #endif
    }

    /// The shell with its sheets and covers; `body` adds the reactions to state.
    private var presented: some View {
        GeometryReader { geometry in
            let _ = PerfProbe.count("shellBody")
            let width = min(318, geometry.size.width * 0.81)
            // Pinned, the drawer takes this much of the width beside the page;
            // pushed aside (compact), none, and the slide moves the page instead.
            let column: CGFloat = usesSidebar && sidebarShown ? width : 0

            DrawerSlide(
                width: width,
                column: column,
                pinned: usesSidebar,
                pinnedShown: sidebarShown,
                edge: !usesSidebar && !drawerOpen && path.isEmpty,
                open: $drawerOpen
            ) {
                DrawerView(
                    workspace: workspace,
                    section: section,
                    onSection: { picked in
                        show(picked)
                        closeDrawer()
                    },
                    onNewTopic: {
                        show(.newTopic(UUID()))
                        closeDrawer()
                    },
                    // The sheet rises over the open drawer, and the drawer is still
                    // there when it closes: one motion each way, never two at once.
                    onSettings: { openSettings() },
                    // The open chat archived or deleted from its row: the main
                    // Chat shows, as from the chat's own header; the drawer stays.
                    onTopicGone: leave
                )
                .frame(width: width, height: geometry.size.height)
            } page: {
                NavigationStack(path: $path) {
                    root
                    .navigationDestination(for: Route.self) { route in
                        destination(route)
                    }
                }
                .environment(\.chatLinkOpener, actions.linkOpener)
                .environment(\.openUsage, actions.openUsage)
                .environment(\.connectDevice, model.deviceConnectAction)
                .environment(\.openTaskChat, actions.openTaskChat)
                .environment(\.returnToVoiceConversation, actions.returnToVoiceConversation)
                .environment(\.agentZoom, agentZoom)
                .environment(\.visibleChat, visibleChat)
                // While an app's sheet is up, these show from inside it (`appSheet`).
                .instancePageSheet(workspace: workspace, url: gated($page, openApp == nil))
                .sheet(item: $openApp) { app in appSheet(app) }
                .linkedFileViewer(backend: workspace.backend, request: gated($linkedFile, openApp == nil), top: geometry.safeAreaInsets.top + 58, shown: { workspace.linkedFileShown = $0 }) { page = $0 }
                .environment(\.isVisitor, workspace.isVisitor)
                .environment(\.shareAgentName, AgentName.display(workspace.agentName))
                // Over the page, so beside a pinned drawer they sit above the chat.
                // The page reaches under the status bar; they start below it.
                .overlay(alignment: .top) { banners.padding(.top, geometry.safeAreaInsets.top) }
                .frame(width: geometry.size.width - column, height: geometry.size.height + geometry.safeAreaInsets.top + geometry.safeAreaInsets.bottom)
            }
        }
        // The keyboard moves only the page, which makes room for it itself:
        // a pinned drawer beside the chat stays where it is, its bottom row too.
        .ignoresSafeArea(.keyboard)
        .fullScreenCover(item: gated($agentPage, openApp == nil), onDismiss: agentCoverClosed) { route in
            agentCover(route)
        }
        .sheet(isPresented: gated($showSettings, openApp == nil && agentPage == nil)) {
            settingsSheet
        }
        .fullScreenCover(item: $sendTo) { share in
            SendToScreen(workspace: workspace, rome: model.instances.count > 1 ? model.currentInstance?.name : nil, onPick: { send(share, to: $0) }, onClose: { sendTo = nil })
        }
        // A connect card's device connection: its authorization, then the card checks.
        .sheet(item: gated(connectRequest, openApp == nil)) { request in
            connectSheet(request)
        }
        #if DEBUG
        .overlay {
            if photoViewerPreview {
                // Snapshot runs only: the viewer in place of its full-screen cover.
                PhotoViewer(images: [.markdown(ImageSource(src: "/projects/demo/trip/hotel.jpg"), alt: "河原町酒店外观", src: "/projects/demo/trip/hotel.jpg", position: 0)], start: 0)
            }
            // Snapshot runs only, for the same reason: the sheets in a stand-in frame.
            if let pagePreview {
                SheetStandIn { InstancePageScreen(workspace: workspace, url: pagePreview) }
            }
            if let appPreview {
                SheetStandIn { AppWebScreen(workspace: workspace, app: appPreview) }
            }
            if settingsPreview {
                SheetStandIn { settingsSheet }
            }
            if let loginPreview {
                ZStack(alignment: .bottom) {
                    Color.black.opacity(0.4).ignoresSafeArea()
                    Group {
                        switch loginPreview {
                        case .chatgpt:
                            ChatGPTLoginSheet(backend: workspace.backend, preview: .code("K7QF-2M9D", URL(string: "https://auth.openai.com/codex/device")))
                        case .claude:
                            ClaudeLoginSheet(backend: workspace.backend, preview: .ready(URL(string: "https://claude.ai/oauth/authorize")!), previewRejected: true)
                        }
                    }
                    .frame(height: 560)
                    .background(Palette.sheet)
                    .clipShape(UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .continuous))
                }
                .ignoresSafeArea(edges: .bottom)
            }
            if let connectPreview {
                ZStack(alignment: .bottom) {
                    Color.black.opacity(0.4).ignoresSafeArea()
                    ConnectDeviceSheet(request: DeviceConnectRequest(capability: connectPreview) { _ in }, standIn: true)
                        .background(Palette.sheet)
                        .clipShape(UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .continuous))
                }
                .ignoresSafeArea(edges: .bottom)
            }
            if let folderPickerPreview {
                // A large sheet's frame: the page shows a strip above it.
                ZStack(alignment: .bottom) {
                    Color.black.opacity(0.4).ignoresSafeArea()
                    WorkingFolderPicker(backend: workspace.backend, initialRoutes: folderPickerPreview) { _ in }
                        .clipShape(UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .continuous))
                        .padding(.top, 12)
                }
                .id(folderPickerPreview)
            }
            if let chatSettingsPreview {
                ZStack(alignment: .bottom) {
                    Color.black.opacity(0.4).ignoresSafeArea()
                    ChatSettingsSheet(workspace: workspace, chatId: chatSettingsPreview, appMain: workspace.topicChat(chatSettingsPreview)?.appMain == true, connection: workspace.topicChat(chatSettingsPreview)?.connection)
                        .clipShape(UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .continuous))
                        .padding(.top, 12)
                }
                .id(chatSettingsPreview)
            }
        }
        #endif
        // Which chat is in front, for pushes: none under a sheet or the drawer.
        .onChange(of: visibleChat, initial: true) { _, chat in model.show(chat, by: screenID) }
        .onChange(of: workspace.mainChatServerID) { model.rewatch() }
        .onAppear {
            installShellActions()
            workspace.register(actions)
        }
        // What toggling the navigation does depends on the width.
        .onChange(of: usesSidebar) { installShellActions() }
        .onDisappear {
            model.hide(by: screenID)
            // The actions hold this view's state, which they must not
            // outlive. The Agent page's cover takes the shell off screen too
            // and uses them meanwhile; the workspace empties them when it
            // stops, cover or not.
            guard agentPage == nil else { return }
            actions.reset()
            workspace.unregister(actions)
        }
        .sensoryFeedback(.impact(weight: .light), trigger: drawerOpen)
        .onChange(of: drawerOpen) { _, open in
            if open {
                Keyboard.dismiss()
                workspace.archivedTopics.refresh()
            }
        }
        // Only a topic list on screen follows turns; showing reads it again.
        .onChange(of: topicListShown, initial: true) { _, shown in
            workspace.topics.setShown(shown)
        }
        // Whatever covers or replaces the chat takes the keyboard with it;
        // the composer keeps its text.
    }

    /// `binding` while `here` holds, else nothing. A view that presents a
    /// sheet presents nothing else, so what a chat opens over itself shows
    /// from the shell, or, while an app's sheet is up, from inside the sheet.
    private func gated<Item>(_ binding: Binding<Item?>, _ here: Bool) -> Binding<Item?> {
        Binding(get: { here ? binding.wrappedValue : nil }, set: { if here { binding.wrappedValue = $0 } })
    }

    private func gated(_ binding: Binding<Bool>, _ here: Bool) -> Binding<Bool> {
        Binding(get: { here && binding.wrappedValue }, set: { if here { binding.wrappedValue = $0 } })
    }

    /// A connect card's device connection; closing it unanswered declines.
    private var connectRequest: Binding<DeviceConnectRequest?> {
        Binding(get: { model.connections.request }, set: { if $0 == nil { model.connections.request?.finish(false) } })
    }

    private func connectSheet(_ request: DeviceConnectRequest) -> some View {
        ConnectDeviceSheet(request: request)
            .presentationBackground(Palette.sheet)
            .presentationCornerRadius(22)
    }

    /// The Agent page, in a cover over the shell or over an app's sheet.
    private func agentCover(_ route: AgentRoute) -> some View {
        // Its own stack: a task opens inside the page, and back returns
        // to the Tasks as they were.
        NavigationStack(path: $agentPath) {
            AgentPage(workspace: workspace, route: route, tab: $agentTab, onOpenTask: { chat in
                agentPath.append(.taskChat(chatId: chat.id, title: chat.name))
            }, onClose: { agentPage = nil })
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Route.self) { route in
                destination(route)
            }
        }
        .environment(model)
        .environment(\.chatLinkOpener, actions.linkOpener)
        // Settings is a sheet of this view: the cover closes first.
        .environment(\.openUsage, actions.openUsageFromCover)
        .environment(\.connectDevice, model.deviceConnectAction)
        .environment(\.visibleChat, visibleChat)
        .environment(\.isVisitor, workspace.isVisitor)
        .environment(\.shareAgentName, AgentName.display(workspace.agentName))
        .instancePageSheet(workspace: workspace, url: $agentLinkPage)
        .appSheet(workspace: workspace, app: $agentApp, start: agentAppStart)
        .sheet(isPresented: gated($showSettings, agentPage != nil)) {
            settingsSheet
        }
        .linkedFileViewer(backend: workspace.backend, request: $agentLinkedFile, shown: { workspace.linkedFileShown = $0 }) { agentLinkPage = $0 }
        .presentationBackground(Palette.bg)
        .agentZoomTransition(route.zoomSource, in: agentZoom)
    }

    /// Settings is a sheet of the view under the cover, so it waits for the
    /// cover to be gone.
    private func agentCoverClosed() {
        guard openUsageAfterCover else { return }
        openUsageAfterCover = false
        openSettings()
    }

    /// An app in its sheet, with a stack of its own: the chat button pushes
    /// the app main chat over the app, and Back returns to the app as it was
    /// (DESIGN.md 12). What the chat opens shows over the sheet, from inside it.
    private func appSheet(_ app: InstalledApp) -> some View {
        NavigationStack(path: $appPath) {
            AppWebScreen(workspace: workspace, app: app, startURL: openAppStart, onChat: { openAppChat($0) }, chatOpening: appChatOpening == app.id, onAskRome: { await askRomeInAppChat($0, comment: $1) })
                .navigationDestination(for: Route.self) { route in
                    destination(route)
                }
        }
        .id(app.id)
        .environment(\.chatLinkOpener, actions.linkOpener)
        .environment(\.openUsage, actions.openUsage)
        .environment(\.connectDevice, model.deviceConnectAction)
        .environment(\.openTaskChat, actions.openTaskChat)
        .environment(\.returnToVoiceConversation, actions.returnToVoiceConversation)
        .environment(\.agentZoom, agentZoom)
        .environment(\.visibleChat, visibleChat)
        .environment(\.isVisitor, workspace.isVisitor)
        .environment(\.shareAgentName, AgentName.display(workspace.agentName))
        .instancePageSheet(workspace: workspace, url: gated($page, openApp != nil))
        .linkedFileViewer(backend: workspace.backend, request: gated($linkedFile, openApp != nil), shown: { workspace.linkedFileShown = $0 }) { page = $0 }
        .fullScreenCover(item: gated($agentPage, openApp != nil), onDismiss: agentCoverClosed) { route in
            agentCover(route)
        }
        .sheet(isPresented: gated($showSettings, openApp != nil && agentPage == nil)) {
            settingsSheet
        }
        .sheet(item: gated(connectRequest, openApp != nil)) { request in
            connectSheet(request)
        }
        .modifier(WebSheetPresentation(dragToClose: false))
    }

    /// A tap on the widget: its app, Apps or Chat in front, nothing over it.
    /// Everything presented closes first, the screens' own sheets and covers
    /// included (a photo, a share sheet, a page from an app), and the link is
    /// followed once they are gone, so the app never opens under one. A later
    /// tap wins over one still on its way.
    private func follow(_ link: WidgetLink) async {
        linkSerial += 1
        let mine = linkSerial
        sendTo = nil
        agentPage = nil
        agentPath = []
        agentLinkPage = nil
        agentApp = nil
        showSettings = false
        page = nil
        openApp = nil
        closeDrawer()
        Keyboard.dismiss()
        await Presentations.dismissAll()
        guard mine == linkSerial else { return }
        switch link {
        case .app(_, let appId):
            show(.apps)
            switch await WidgetApps.resolve(appId, in: workspace) {
            case .found(let app):
                guard mine == linkSerial else { return }
                path = []
                openApp = app
            case .gone:
                // Never a quiet nothing: the Apps grid, and why.
                guard mine == linkSerial else { return }
                path = []
                say(String(localized: "App not found"))
            }
        case .apps:
            show(.apps)
            path = []
        case .chat:
            show(.chat)
            path = []
        case .newApp:
            show(.chat)
            path = []
            workspace.composerPrefills[conciergeChatID] = AppIdea.own.prompt
        case .share:
            // In place at once: the guardian comes from another app, not from Chat.
            var instant = Transaction()
            instant.disablesAnimations = true
            withTransaction(instant) { sendTo = model.takeShare() }
        }
    }

    /// The picked chat in front, with the share in its composer, unsent.
    private func send(_ share: IncomingShare, to target: SendToScreen.Target) {
        let chat: String
        switch target {
        case .newChat:
            let key = UUID()
            chat = DraftStore.blankChat(key)
            show(.newTopic(key))
        case .main:
            chat = conciergeChatID
            show(.chat)
        case .topic(let id):
            chat = id
            show(.topic(id))
        }
        workspace.composerShares[chat] = share
        sendTo = nil
    }

    private func say(_ text: String) {
        linkNotice = text
        Task {
            try? await Task.sleep(for: .seconds(3))
            if linkNotice == text { linkNotice = nil }
        }
    }

    /// Session expired, at the top of the page's column.
    @ViewBuilder
    private var banners: some View {
        if let linkNotice {
            TopBanner(kind: .error, text: linkNotice)
                .readableColumn()
                .padding(.top, 58)
                .transition(.move(edge: .top).combined(with: .opacity))
        }
        if model.sessionExpired {
            TopBanner(kind: .error, text: String(localized: "Session expired"), actionTitle: String(localized: "Sign in again")) {
                Task { await model.reauthenticate() }
            }
            .readableColumn()
            .padding(.top, 58)
            .transition(.move(edge: .top).combined(with: .opacity))
        }
    }

    @ViewBuilder
    private func destination(_ route: Route) -> some View {
        switch route {
        case .taskChat(let chatId, let title):
            TaskChatScreen(workspace: workspace, chatId: chatId, initialTitle: title)
                .id(chatId)
        case .appChat(let chatId):
            appChatScreen(chatId)
        }
    }

    /// An app main chat over its app, in the app's sheet: Back in place of
    /// the drawer button, on the chat's own page color, not the sheet's.
    private func appChatScreen(_ chatId: String) -> some View {
        TopicChatScreen(
            workspace: workspace,
            chatId: chatId,
            draftKey: chatId,
            onMenu: { if !appPath.isEmpty { appPath.removeLast() } },
            onAgent: { id, tab in
                if let tab { agentTab = tab }
                agentPage = AgentRoute(tasksChatId: id ?? chatId, chatKey: id ?? chatId)
            },
            onArchived: { appPath = [] },
            onCreated: { _ in },
            inFront: visibleChat == chatId,
            backs: true,
            // Its app is the page under it, as it was.
            onOpenApp: { _ in appPath = [] }
        )
        .environment(\.offScreen, visibleChat != chatId)
        .environment(\.pageBackground, Palette.bg)
        // Keep the swipe-back gesture with a hidden navigation bar.
        .background(SwipeBackEnabler())
        .id(chatId)
    }

    /// What the chat rows call back into the shell. The environment holds
    /// these objects, never closures made in `body`: a shell update changes
    /// none of them, so it draws no row and no message's text again.
    private func installShellActions() {
        actions.linkOpener.run = { openChatLink($0) }
        actions.toggleNavigation.run = { _ in toggleNavigation() }
        actions.openAgent.run = { tab in
            if let tab { agentTab = tab }
            agentPage = AgentRoute(tasksChatId: conciergeChatID, chatKey: conciergeChatID)
        }
        actions.openTaskChat.run = { pushChat(.taskChat(chatId: $0.chatId, title: $0.title)) }
        // A page's voice conversation line: that chat in front, as from the drawer.
        actions.returnToVoiceConversation.run = { chat in
            openApp = nil
            show(chat == workspace.concierge.sessionId ? .chat : .topic(chat))
            closeDrawer()
        }
        actions.openUsage.run = { _ in openSettings() }
        actions.openUsageFromCover.run = { _ in
            openUsageAfterCover = true
            agentPage = nil
        }
    }

    /// A link tapped in chat text: an app in its sheet, a chat in place, a
    /// file in Quick Look, a connection in Settings' sheet, a page of the
    /// instance in the app's web view in a sheet, anything else as the system
    /// opens it.
    private func openChatLink(_ url: URL) -> OpenURLAction.Result {
        switch AppLinks.chatLink(url, origin: workspace.backend.origin, apps: workspace.apps) {
        case .app(let id, let page, let start):
            Task { await openLinkedApp(id, page: page, start: start) }
        case .chat(let id, let page):
            Task { await openLinkedChat(id, page: page) }
        case .file(let file):
            openLinkedFile(LinkedFileRequest(file: file))
        case .unopenableFile:
            openLinkedFile(LinkedFileRequest(file: nil))
        case .connections(let service, let page):
            openLinkedConnections(service, page: page)
        case .page(let url):
            openLinkedPage(url)
        case .external, .system:
            return .systemAction
        }
        return .handled
    }

    /// Over whatever is in front: the Agent page covers the main stack.
    private func openLinkedPage(_ url: URL) {
        if agentPage != nil { agentLinkPage = url } else { page = url }
    }

    /// Settings' sheet, starting on the Connections page or the one a link
    /// names. The services are the guardian's, so a visitor's link to one
    /// stays a page of the instance.
    private func openLinkedConnections(_ service: String?, page: URL?) {
        if service != nil, workspace.isVisitor {
            if let page { openLinkedPage(page) }
            return
        }
        openSettings(root: service.map { .linkedService($0, page: page) } ?? .connections)
    }

    private func openSettings(_ path: [SettingsRoute] = [], root: SettingsRoute? = nil) {
        settingsRoot = root
        settingsPath = path
        showSettings = true
    }

    private func openLinkedFile(_ request: LinkedFileRequest) {
        if agentPage != nil { agentLinkedFile = request } else { linkedFile = request }
    }

    /// An app just built may not be in the list yet: it is read again first.
    /// Still missing, the link opens as a page.
    private func openLinkedApp(_ id: String, page: URL?, start: URL?) async {
        var app = workspace.apps.first { $0.id == id }
        if app == nil, let all = try? await workspace.backend.apps() {
            await workspace.keepApps(all)
            app = all.first { $0.id == id }
        }
        if let app {
            if agentPage != nil {
                agentAppStart = start
                agentApp = app
            } else if openApp?.id == app.id {
                // Its own chat linked it: back to the app, as it was.
                appPath = []
            } else {
                openAppStart = start
                openApp = app
            }
        } else if let page {
            openLinkedPage(page)
        }
    }

    /// Pushes a chat on the stack in front: the Agent page's, an app's
    /// sheet's, else the main one.
    private func pushChat(_ route: Route) {
        if agentPage != nil {
            agentPath.append(route)
        } else if openApp != nil {
            appPath.append(route)
        } else {
            path.append(route)
        }
    }

    /// A topic chat or the main Chat shows in place of the page, the Agent
    /// page and an app's sheet closing first; a task chat is pushed where the
    /// link was. A chat
    /// the app does not open stays a page of the instance.
    private func openLinkedChat(_ id: String, page: URL?) async {
        switch await workspace.chatLinkTarget(id) {
        case .main?:
            agentPage = nil
            openApp = nil
            show(.chat)
        case .topic(let id)?:
            agentPage = nil
            openApp = nil
            show(.topic(id))
        case .taskChat(let id, let title)?:
            pushChat(.taskChat(chatId: id, title: title))
        case nil:
            if let page { openLinkedPage(page) }
        }
    }

    private var root: some View {
        // Chat stays alive under the other pages: rebuilt, its list would load
        // again from the top and scroll down while the drawer closes onto it.
        ZStack {
            // References and a flag, no closures: a shell update that
            // changes none of them leaves Chat's body alone. Not
            // `.equatable()`: that keeps iOS 26 from fading the rows under
            // Chat's header.
            ChatScreen(
                workspace: workspace,
                shell: actions,
                // The same answer the server watch and push banners go by: a
                // sheet, the drawer or a pushed page over Chat hides it.
                visible: visibleChat == conciergeChatID
            )
            .opacity(section == .chat ? 1 : 0)
            .environment(\.offScreen, section != .chat || covered)
            .allowsHitTesting(section == .chat)
            // A container of its own: the `false` below would otherwise reach
            // each element and undo every `accessibilityHidden` inside Chat.
            .accessibilityElement(children: .contain)
            .accessibilityHidden(section != .chat)
            switch section {
            case .chat:
                EmptyView()
            case .topic(let chatId):
                topicScreen(chatId: chatId, draftKey: chatId)
                    .id(startedTopics[chatId]?.uuidString ?? chatId)
            case .newTopic(let key):
                topicScreen(chatId: nil, key: key, draftKey: DraftStore.blankChat(key))
                    .id(key.uuidString)
            case .apps:
                AppsScreen(workspace: workspace, onMenu: { toggleNavigation() }, onOpen: { app in
                    openApp = app
                }, onStart: { prompt in
                    // The main Chat, with the prompt in its composer to edit.
                    show(.chat)
                    workspace.composerPrefills[conciergeChatID] = prompt
                })
                .environment(\.offScreen, covered)
            case .search:
                SearchScreen(workspace: workspace, onMenu: { toggleNavigation() }) { hit in
                    switch workspace.openSearchHit(hit.session) {
                    case .main: show(.chat)
                    case .topic(let id): show(.topic(id))
                    case .taskChat(let id, let title): path.append(.taskChat(chatId: id, title: title))
                    }
                }
            }
        }
    }

    /// An app's chat button: its app main chat pushed over the app in the
    /// app's sheet, where the web opens it beside the app. A chat the list
    /// holds opens at once; the first open waits while the server makes it
    /// and its messages are read, the button turning, and a second tap
    /// meanwhile does nothing. The chat
    /// already open under the sheet is not opened twice: the sheet closes onto it.
    private func openAppChat(_ app: InstalledApp) {
        guard appChatOpening == nil else { return }
        if let id = workspace.listedAppMainChat(app.id) { return showAppChat(id) }
        appChatOpening = app.id
        Task {
            let id = await workspace.openAppMainChat(app.id)
            // Its newest messages first: the chat slides in with them, not
            // with a spinner where they will be.
            if let id { await workspace.topicStore(id).refreshLatest() }
            appChatOpening = nil
            // The sheet closed or shows another app by now: nothing to push onto.
            guard let id, openApp?.id == app.id else { return }
            showAppChat(id)
        }
    }

    /// Ask Rome on text selected in the app: its app main chat opened as the
    /// chat button opens it, with `comment` as a chip in its composer. If the
    /// sheet closed or shows another app meanwhile, the chip waits for the
    /// chat's next open. Answers false when the chat could not be opened.
    private func askRomeInAppChat(_ app: InstalledApp, comment: CommentDraft) async -> Bool {
        var id = workspace.listedAppMainChat(app.id)
        if id == nil {
            id = await workspace.openAppMainChat(app.id)
            if let id { await workspace.topicStore(id).refreshLatest() }
        }
        guard let id else { return false }
        workspace.commentPrefills[id, default: []].append(comment)
        if openApp?.id == app.id { showAppChat(id) }
        return true
    }

    private func showAppChat(_ id: String) {
        if section == .topic(id) && path.isEmpty {
            openApp = nil
        } else {
            appPath = [.appChat(chatId: id)]
        }
    }

    /// A topic chat archived or deleted from the drawer: if it is open, the
    /// main Chat shows, as from the chat's own header.
    private func leave(_ chatId: String) {
        if let next = Self.section(after: section, retired: chatId) { show(next) }
    }

    /// Where the shell goes when topic chat `retired` leaves: the main Chat
    /// if it is the open one, else nowhere (nil).
    static func section(after current: MainSection, retired: String) -> MainSection? {
        current == .topic(retired) ? .chat : nil
    }

    /// A pushed page, the Agent page's cover or a large sheet (an app, a
    /// dashboard page, Settings) hides the stack's root. A sheet leaves the
    /// root on screen, so its animations would keep running under it.
    private var covered: Bool { sendTo != nil || !path.isEmpty || agentPage != nil || openApp != nil || page != nil || showSettings || workspace.linkedFileShown }

    private func topicScreen(chatId: String?, key: UUID? = nil, draftKey: String) -> some View {
        TopicChatScreen(
            workspace: workspace,
            chatId: chatId,
            draftKey: draftKey,
            onMenu: { toggleNavigation() },
            onAgent: { id, tab in
                // A blank chat has no tasks yet; its Tasks tab shows the empty state.
                if let tab { agentTab = tab }
                agentPage = AgentRoute(tasksChatId: id ?? "", chatKey: id ?? draftKey)
            },
            onArchived: { show(.chat) },
            onCreated: { id in
                if let key { startedTopics[id] = key }
                var instant = Transaction()
                instant.disablesAnimations = true
                withTransaction(instant) { section = .topic(id) }
            },
            // A blank chat has no id for `visibleChat`: in front, as that
            // answer goes, means nothing over it, the drawer included.
            inFront: !covered && !drawerOpen,
            // An app chat's avatar: its app in a sheet over the chat, whose
            // chat button closes the sheet onto this chat when it is the app main chat.
            onOpenApp: { app in openApp = app }
        )
        .environment(\.offScreen, covered)
    }

    /// Swaps the stack's root with no motion of its own; the drawer's slide is
    /// the only movement the guardian sees.
    private func show(_ picked: MainSection) {
        // The page left behind stays in the tree (Chat only fades out), so its
        // composer would keep the keyboard; with the drawer pinned no drawer
        // opening has taken it first.
        Keyboard.dismiss()
        var instant = Transaction()
        instant.disablesAnimations = true
        withTransaction(instant) {
            path = []
            section = picked
        }
    }

    /// Settings slides up with its own stack, so its pages (instances,
    /// Connections, Voice, Shared links, Rome Cloud's terms) push inside the
    /// sheet and the X closes all of it.
    /// A connection link opens the sheet on that page instead (`settingsRoot`),
    /// so its X goes back to the chat at once.
    private var settingsSheet: some View {
        NavigationStack(path: $settingsPath) {
            Group {
                if let settingsRoot {
                    settingsPage(settingsRoot, onClose: { showSettings = false })
                } else {
                    SettingsScreen(
                        workspace: workspace,
                        onInstances: { settingsPath.append(.instances) },
                        onConnections: { settingsPath.append(.connections) },
                        onAIModel: { settingsPath.append(.aiModel) },
                        onSharedLinks: { settingsPath.append(.sharedLinks) },
                        onAIData: { settingsPath.append(.aiData) },
                        onTeam: { settingsPath.append(.team) },
                        onVoice: { settingsPath.append(.voice) },
                        onFeedback: { settingsPath.append(.feedback) },
                        onLegal: { settingsPath.append(.legal($0)) },
                        onClose: { showSettings = false }
                    )
                }
            }
            .navigationDestination(for: SettingsRoute.self) { route in
                // Every page here hides the bar, which turns the edge swipe
                // off; it comes back once for all of them, so no page misses it.
                settingsPage(route).background(SwipeBackEnabler())
            }
        }
        .environment(\.pageBackground, Palette.secondaryPage)
        .presentationBackground(Palette.secondaryPage)
    }

    /// A page of Settings. `onClose` is set where it is the sheet's first.
    @ViewBuilder
    private func settingsPage(_ route: SettingsRoute, onClose: (() -> Void)? = nil) -> some View {
        switch route {
        case .instances:
            InstancesScreen(onSwitched: {
                showSettings = false
                show(.chat)
            })
        case .connections:
            ConnectionsScreen(
                isVisitor: workspace.isVisitor,
                services: workspace.services,
                onConnection: { settingsPath.append(.connection($0)) },
                onService: { settingsPath.append(.service($0)) },
                onClose: onClose
            )
        case .service(let key):
            ServiceConnectionScreen(store: workspace.services, key: key, onOpen: { settingsPath.append(.service($0)) })
        case .linkedService(let name, let page):
            LinkedServiceScreen(
                workspace: workspace,
                name: name,
                page: page,
                onOpen: { settingsPath.append(.service($0)) },
                onUnknown: { settingsRoot = .connections },
                onClose: { showSettings = false }
            )
        case .connection(let id):
            ConnectionScreen(
                id: id,
                onActivity: { settingsPath.append(.liveReads(id)) },
                onHistory: { source in settingsPath.append(.syncHistory(source)) }
            )
        case .liveReads(let id):
            NodeRequestsScreen(capability: id)
        case .syncHistory(let source):
            SyncHistoryScreen(source: source)
        case .aiModel:
            if workspace.canManageAITools {
                AIModelScreen(store: workspace.aiModel, backend: workspace.backend)
            }
        case .sharedLinks:
            SharedLinksScreen(store: workspace.sharedLinks)
        case .aiData:
            AIDataSharingScreen(workspace: workspace)
        case .team:
            TeamScreen(backend: workspace.backend)
        case .voice:
            VoiceScreen(workspace: workspace)
        case .feedback:
            FeedbackScreen(backend: workspace.backend)
        case .legal(let page):
            LegalPageScreen(page: page)
        }
    }

    // MARK: Drawer motion

    static let drawerSpring = Animation.spring(response: 0.38, dampingFraction: 0.86)

    /// The chat on screen, by its store's id.
    private var visibleChat: String? {
        if sendTo != nil { return nil }
        if agentPage != nil {
            return Self.visibleChat(pushed: agentPath, covered: agentLinkPage != nil || agentApp != nil || showSettings || workspace.sheetCoversChat)
        }
        if openApp != nil {
            return Self.visibleChat(pushed: appPath, covered: page != nil || showSettings || workspace.sheetCoversChat)
        }
        return Self.visibleChat(section: section, path: path, covered: drawerOpen || showSettings || page != nil || openApp != nil || workspace.sheetCoversChat)
    }

    /// The chat on screen while the Agent page or an app's sheet is up: the
    /// chat pushed last inside it, unless a sheet covers it; the page itself
    /// shows none.
    static func visibleChat(pushed: [Route], covered: Bool) -> String? {
        guard !covered, let last = pushed.last else { return nil }
        switch last {
        case .taskChat(let chatId, _), .appChat(let chatId): return chatId
        }
    }

    /// The chat on screen: none while something covers the page (the drawer,
    /// the Settings sheet, an app's or an instance page's sheet, a chat's
    /// share sheets, a linked file); a pushed task chat; else the section's chat. Chat's read marks, the
    /// server's watch and push banners all go by this one answer, with
    /// `visibleChat(agentPath:covered:)` while the Agent page is up.
    static func visibleChat(section: MainSection, path: [Route], covered: Bool) -> String? {
        if covered { return nil }
        switch path.last {
        case .taskChat(let chatId, _)?, .appChat(let chatId)?: return chatId
        case nil: break
        }
        switch section {
        case .chat: return conciergeChatID
        case .topic(let chatId): return chatId
        default: return nil
        }
    }

    private func openDrawer() {
        withAnimation(Self.drawerSpring) { drawerOpen = true }
    }

    /// The header's drawer button: opens the drawer, or slides the pinned one
    /// away and back, the page following its edge.
    private func toggleNavigation() {
        guard usesSidebar else { return openDrawer() }
        Keyboard.dismiss()
        withAnimation(Self.drawerSpring) { sidebarShown.toggle() }
        if sidebarShown { workspace.archivedTopics.refresh() }
    }

    private func closeDrawer() {
        withAnimation(Self.drawerSpring) { drawerOpen = false }
    }
}

/// The drawer and the page, and the drag that slides one over the other. The
/// drag's state lives here, not in the shell: a drag tick runs only this body,
/// and the drawer and the page, built once by the shell, are the same values
/// each time, so SwiftUI leaves their trees alone while the finger moves. Only
/// the offsets, corners, shadow and page color below follow it.
private struct DrawerSlide<Drawer: View, Page: View>: View {
    let width: CGFloat
    /// Pinned beside the page (regular width): how much width it takes.
    let column: CGFloat
    let pinned: Bool
    let pinnedShown: Bool
    /// The left edge opens the drawer.
    let edge: Bool
    @Binding var open: Bool
    let drawer: Drawer
    let page: Page

    /// How far a swipe from the left edge has pulled the closed drawer out.
    @State private var edgePull: CGFloat = 0
    /// The finger's pull on the open drawer while a drag runs. It springs back
    /// to zero with the drawer when the drag ends or the system cancels it.
    @GestureState(resetTransaction: Transaction(animation: MainShell.drawerSpring))
    private var drag = DrawerDrag()
    /// The axis the running drag locked on its first movement, for `onEnded`,
    /// which gets only the final translation.
    @State private var dragAxis: DragAxis?

    /// Built here, once per shell update, never per drag tick.
    init(
        width: CGFloat, column: CGFloat, pinned: Bool, pinnedShown: Bool, edge: Bool, open: Binding<Bool>,
        @ViewBuilder drawer: () -> Drawer, @ViewBuilder page: () -> Page
    ) {
        self.width = width
        self.column = column
        self.pinned = pinned
        self.pinnedShown = pinnedShown
        self.edge = edge
        _open = open
        self.drawer = drawer()
        self.page = page()
    }

    var body: some View {
        let progress = pinned ? 0 : dragProgress
        ZStack(alignment: .topLeading) {
            Palette.drawer.ignoresSafeArea()

            drawer
                // Pinned, it slides in from the left edge as the page makes room.
                .offset(x: pinned ? column - width : (progress - 1) * 36)
                // Closed, it is not drawn: under a page still fading in (the
                // opening screen's hand-off) its rows showed through.
                .opacity(pinned ? (pinnedShown ? 1 : 0) : (progress > 0 ? 0.4 + 0.6 * progress : 0))
                .allowsHitTesting(pinned ? pinnedShown : open)

            page
                // Pushed aside, the page becomes a card of its own color, following the drag.
                .environment(\.pageBackground, Palette.blend(Palette.bg, Palette.drawerPage, progress))
                .clipShape(RoundedRectangle(cornerRadius: 44 * progress, style: .continuous))
                .overlay {
                    if progress > 0 {
                        RoundedRectangle(cornerRadius: 44 * progress, style: .continuous)
                            .fill(Color.clear)
                            .contentShape(Rectangle())
                            .onTapGesture { close() }
                    }
                }
                .shadow(color: .black.opacity(0.12 * progress), radius: 15, x: -8, y: 0)
                .offset(x: column + width * progress)
                .ignoresSafeArea()
                .background {
                    DrawerEdgeSwipe(enabled: edge, onPull: { edgePull = $0 }, onEnd: endEdgeSwipe)
                }
        }
        // While the drawer is open, a sideways drag anywhere, on the drawer or
        // the uncovered chat, pulls it closed.
        .gesture(drawerDrag, including: open ? .all : .subviews)
    }

    /// A drag's direction is fixed by its first movement, so a vertical scroll
    /// never moves the drawer.
    struct DrawerDrag {
        var horizontal: Bool?
        var offset: CGFloat = 0
    }

    struct DragAxis {
        let start: CGPoint
        let horizontal: Bool
    }

    /// How far the drawer is out, 0 to 1, the finger's pull included.
    private var dragProgress: CGFloat {
        let base: CGFloat = open ? 1 : 0
        return min(1, max(0, base + (drag.offset + edgePull) / width))
    }

    private func close() {
        withAnimation(MainShell.drawerSpring) { open = false }
    }

    /// The swipe from the edge ended, `flung` where it was heading: the drawer
    /// goes on out, or springs back.
    private func endEdgeSwipe(travel: CGFloat, flung: CGFloat) {
        withAnimation(MainShell.drawerSpring) {
            edgePull = 0
            if passes(travel: travel, flung: flung) { open = true }
        }
    }

    /// Far or fast enough to open or close the drawer.
    private func passes(travel: CGFloat, flung: CGFloat) -> Bool {
        travel > width * 0.35 || flung > width * 0.5
    }

    /// Closes the open drawer from anywhere, following the finger.
    /// The translation is read in screen space: the chat moves under the finger,
    /// and reading it in the chat's own space would feed the motion back into itself.
    private var drawerDrag: some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .updating($drag) { value, state, _ in
                let move = value.translation
                if state.horizontal == nil { state.horizontal = abs(move.width) > abs(move.height) }
                guard state.horizontal == true else { return }
                state.offset = min(0, move.width)
            }
            .onChanged { value in
                // A new start point is a new drag, also after a cancelled one.
                // The rule matches the one above, on the same first movement.
                if dragAxis?.start != value.startLocation {
                    let horizontal = abs(value.translation.width) > abs(value.translation.height)
                    dragAxis = DragAxis(start: value.startLocation, horizontal: horizontal)
                    // The drawer starts to move: the keyboard goes now, not
                    // once it is open. A vertical scroll leaves it alone.
                    if horizontal {
                        Keyboard.dismiss()
                        // A drawer drag that starts in a glide stops it first.
                        Scrolling.stopGlides()
                    }
                }
            }
            .onEnded { value in
                defer { dragAxis = nil }
                guard let axis = dragAxis, axis.start == value.startLocation, axis.horizontal else { return }
                if passes(travel: -value.translation.width, flung: -value.predictedEndTranslation.width) { close() }
            }
    }
}

/// The swipe from the left edge that opens the drawer. It recognizes on the
/// view that holds the whole page and draws nothing over it, so a tap, a press
/// or an up and down scroll that starts at the edge still reaches what is
/// under the finger. A swipe that starts on a button takes the touch from it.
private struct DrawerEdgeSwipe: UIViewRepresentable {
    let enabled: Bool
    /// The finger's way to the right so far.
    let onPull: (CGFloat) -> Void
    /// Its way when it lifts, and where it was heading. Both are 0 when the
    /// system cancels the swipe.
    let onEnd: (_ travel: CGFloat, _ flung: CGFloat) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> Anchor {
        let anchor = Anchor()
        anchor.isUserInteractionEnabled = false
        anchor.pan = context.coordinator.pan
        return anchor
    }

    func updateUIView(_ anchor: Anchor, context: Context) {
        context.coordinator.onPull = onPull
        context.coordinator.onEnd = onEnd
        if context.coordinator.pan.isEnabled != enabled { context.coordinator.pan.isEnabled = enabled }
    }

    static func dismantleUIView(_ anchor: Anchor, coordinator: Coordinator) {
        coordinator.pan.view?.removeGestureRecognizer(coordinator.pan)
    }

    /// Finds the view of the controller that holds the page. A sheet or a
    /// cover has its own controller, so its touches never come here.
    final class Anchor: UIView {
        var pan: UIPanGestureRecognizer?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil, let pan else { return }
            var responder = next
            while let current = responder, !(current is UIViewController) { responder = current.next }
            guard let host = (responder as? UIViewController)?.view, pan.view !== host else { return }
            host.addGestureRecognizer(pan)
        }
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        /// How far from the edge a swipe may start.
        static let reach: CGFloat = 22

        let pan = UIPanGestureRecognizer()
        var onPull: (CGFloat) -> Void = { _ in }
        var onEnd: (CGFloat, CGFloat) -> Void = { _, _ in }

        override init() {
            super.init()
            pan.maximumNumberOfTouches = 1
            pan.delegate = self
            pan.addTarget(self, action: #selector(moved))
        }

        @objc private func moved() {
            let travel = max(0, pan.translation(in: pan.view).x)
            switch pan.state {
            case .began:
                // The drawer starts to move: the keyboard goes now, not once
                // it is open, and a list still gliding stops.
                Keyboard.dismiss()
                Scrolling.stopGlides()
                onPull(travel)
            case .changed:
                onPull(travel)
            case .ended:
                // A quarter second on at the speed it lifted with.
                onEnd(travel, travel + pan.velocity(in: pan.view).x * 0.25)
            case .cancelled, .failed:
                onEnd(0, 0)
            default:
                break
            }
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            touch.location(in: pan.view).x < Self.reach
        }

        /// The first movement decides, so an up and down scroll never moves the drawer.
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            let move = pan.translation(in: pan.view)
            return move.x > abs(move.y)
        }

        /// A list or a wide table under the finger scrolls only once this is
        /// not a swipe to the right.
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other is UIPanGestureRecognizer && other.view is UIScrollView
        }
    }
}
