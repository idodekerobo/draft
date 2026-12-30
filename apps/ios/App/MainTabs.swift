import DraftKit
import SwiftUI
import UserNotifications

enum Route: Hashable {
    case room(String)
    case thread(roomId: String, rootId: String)
    case routines, routine(String), context, document(ContextDocument), activity, run(String), record(RunRecord), transcript(id: String, title: String), connections, settings
}

/// Where the app is. Each tab keeps its own place, as in Slack.
@MainActor @Observable
final class Router {
    enum Tab: Hashable { case home, chats, dms, more }
    var tab = Tab.home
    var paths: [Tab: [Route]] = [:]
    var isNewChatOpen = false
    /// Set by a link or a row that wants the other half of Home.
    var showsDraftChat = false

    func open(_ route: Route, in tab: Tab? = nil) {
        if let tab { self.tab = tab }
        if paths[self.tab]?.last != route { paths[self.tab, default: []].append(route) }
    }

    var visibleRoom: String? {
        switch paths[tab]?.last {
        case .room(let id): id
        case .thread(let roomId, _): roomId
        default: nil
        }
    }
}

extension EnvironmentValues {
    private struct WorkspaceKey: EnvironmentKey { static let defaultValue: OpenWorkspace? = nil }
    /// Set for everything inside `MainTabs`, which shows only with an open workspace.
    var workspace: OpenWorkspace { openWorkspace! }
    /// SwiftUI reads a value before it sets it, so the one that is set can be empty.
    var openWorkspace: OpenWorkspace? {
        get { self[WorkspaceKey.self] }
        set { self[WorkspaceKey.self] = newValue }
    }
}

struct MainTabs: View {
    let workspace: OpenWorkspace
    @Environment(Account.self) private var account
    @State private var router = Router()
    @State private var files: FileStore
    @State private var needs: NeedsYouModel
    @State private var pages: Pages
    /// One for each open workspace, so a late answer has nowhere to show after a sign-out.
    @State private var toasts = Toasts()
    @Environment(\.openURL) private var openURL

    init(workspace: OpenWorkspace) {
        self.workspace = workspace
        _files = State(initialValue: FileStore(api: workspace.roomsAPI, folder: workspace.temporaryFolder))
        _needs = State(initialValue: NeedsYouModel(api: workspace.api))
        _pages = State(initialValue: Pages(api: workspace.api))
    }

    private var rooms: RoomsEngine { workspace.rooms }
    private var push: PushCenter { .shared }
    private var badge: Int { rooms.state.unreadCount { $0.kind == .dm } + needs.rows.count }
    private var canOpenPush: Bool { push.opened.map { rooms.room($0.roomId) != nil } ?? false }

    private func openPush() {
        guard let target = push.opened, target.workspaceId == workspace.id, let room = rooms.room(target.roomId) else { return }
        push.opened = nil
        router.isNewChatOpen = false
        router.tab = room.kind == .channel ? .chats : .dms
        router.paths[router.tab] = [.room(room.id)] + (target.threadRootId.map { [.thread(roomId: room.id, rootId: $0)] } ?? [])
    }

    var body: some View {
        TabView(selection: $router.tab) {
            Tab("Home", systemImage: "house", value: .home) { stack(.home) { HomeView() } }
                .badge(needs.rows.count)
            Tab("Channels", systemImage: "number", value: .chats) { stack(.chats) { ChannelsView() } }
                .badge(rooms.state.unreadCount { $0.kind == .channel })
            Tab("DMs", systemImage: "bubble.left.and.bubble.right", value: .dms) { stack(.dms) { DirectMessagesView() } }
                .badge(rooms.state.unreadCount { $0.kind == .dm })
            Tab("More", systemImage: "ellipsis", value: .more) { stack(.more) { MoreView() } }
        }
        .environment(\.openWorkspace, workspace)
        .environment(router)
        .environment(files)
        .environment(needs)
        .environment(pages)
        .environment(\.openURL, OpenURLAction { link in
            if let roomId = account.environment.roomId(in: link), rooms.room(roomId) != nil { router.open(.room(roomId)); return .handled }
            return Markdown.isSafe(link) ? .systemAction : .discarded
        })
        .sheet(isPresented: $router.isNewChatOpen) {
            NewChatView().environment(\.openWorkspace, workspace).environment(router)
        }
        .environment(toasts)
        .overlay(alignment: .top) { ToastView(toasts: toasts) }
        .task { await needs.keepFresh() }
        .task { await push.refresh() }
        // Sent again on each launch, so a token the server lost comes back.
        .task(id: push.token) {
            guard let token = push.token, let app = Bundle.main.bundleIdentifier else { return }
            try? await workspace.api.registerDevice(token: token, appId: app, isSandbox: PushCenter.isSandbox)
        }
        .onChange(of: canOpenPush, initial: true) { openPush() }
        .onChange(of: push.opened, initial: true) { openPush() }
        .onChange(of: badge, initial: true) { _, count in UNUserNotificationCenter.current().setBadgeCount(count) }
        .onChange(of: router.visibleRoom, initial: true) { _, roomId in
            push.visibleRoom = roomId
            guard let roomId else { return }
            push.clearDelivered(roomId: roomId)
            // Asked at the first chat, when a notification has a clear use.
            Task { await push.refresh(); if push.permission == .notDetermined { await push.ask() } }
        }
        .onChange(of: router.analyticsView, initial: true) { _, view in Analytics.track(.viewNavigated(view)) }
        .onAppear {
            rooms.onDelivery = { [weak rooms] message, delivery in
                guard let kind = rooms?.room(message.roomId)?.analyticsKind else { return }
                let isReply = message.threadRootId != nil
                switch delivery {
                case .sent: Analytics.track(.roomMessageSent(kind: kind, isReply: isReply, files: message.files.count))
                case .failed(let code): Analytics.track(.roomMessageFailed(kind: kind, isReply: isReply, code: code))
                }
            }
        }
        .onChange(of: Set(rooms.state.rooms.keys)) { old, new in
            let gone = old.subtracting(new)
            if !gone.isEmpty { files.forget(rooms: gone) }
        }
    }

    private func stack(_ tab: Router.Tab, @ViewBuilder root: () -> some View) -> some View {
        NavigationStack(path: Binding(get: { router.paths[tab] ?? [] }, set: { router.paths[tab] = $0 })) {
            root()
                .navigationDestination(for: Route.self) { route in
                    Group {
                        switch route {
                        case .room(let id): RoomView(roomId: id).id(id)
                        case .thread(let roomId, let rootId): ThreadView(roomId: roomId, rootId: rootId).id(rootId)
                        case .routines: RoutinesView()
                        case .routine(let id): RoutineView(id: id)
                        case .context: ContextView()
                        case .document(let document): DocumentView(document: document)
                        case .activity: ActivityView()
                        case .run(let id): RunView(id: id)
                        case .record(let run): RunRecordView(run: run)
                        case .transcript(let id, let title): TranscriptView(stepRunId: id, title: title)
                        case .connections: ConnectionsView()
                        case .settings: SettingsView()
                        }
                    }
                    .background(Color(.background))
                }
        }
    }
}
