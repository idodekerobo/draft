import DraftKit
import SwiftUI

/// A list cell does not inherit what its screen has, so it is handed over.
struct CellEnvironment: ViewModifier {
    let workspace: OpenWorkspace, files: FileStore, toasts: Toasts, openURL: OpenURLAction
    func body(content: Content) -> some View { content.environment(\.openWorkspace, workspace).environment(files).environment(toasts).environment(\.openURL, openURL) }
}

struct RoomView: View {
    let roomId: String
    @Environment(\.workspace) private var workspace
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase
    @Environment(FileStore.self) private var files
    @Environment(Toasts.self) private var toasts
    @Environment(\.openURL) private var openURL
    /// Nothing until the list is on screen, so opening a chat does not mark it as read by itself.
    @State private var isAtEnd: Bool?
    @State private var toEnd = 0
    @State private var target: String?
    @State private var older = Older.idle
    /// Where the person had read to when the chat opened. The "New" line stays there while they read.
    @State private var newAfter: Int?
    @State private var hasOpened = false
    @State private var sheet: MessageSheet?
    @State private var editing: RoomMessage?
    @State private var showsMembers = false
    private enum Older { case idle, loading, failed }

    private var engine: RoomsEngine { workspace.rooms }
    private var cells: CellEnvironment { CellEnvironment(workspace: workspace, files: files, toasts: toasts, openURL: openURL) }

    var body: some View {
        if let room = engine.room(roomId) { chat(room) }
        else {
            ContentUnavailableView("This chat isn't available", systemImage: "bubble.left", description: Text("It was removed, or you no longer have access."))
        }
    }

    private func chat(_ room: Room) -> some View {
        let title = engine.title(of: room)
        return VStack(spacing: 0) {
            OfflineLine(isOffline: engine.isOffline)
            MessageList(rows: rows(room, title), toEnd: toEnd, target: target, onNearStart: loadOlder, onAtEnd: { isAtEnd = $0; markRead() }) { row in
                ChatRowView(row: row, actions: actions, retryOlder: { older = .idle; loadOlder() })
                    .modifier(cells)
            }
            .overlay(alignment: .top) { if !reachesUnread(room) { unreadBar(room) } }
            .overlay(alignment: .bottom) {
                if isAtEnd == false, room.unread > 0 { pill("\(room.unread) new", "arrow.down") { toEnd += 1 } }
            }
            .overlay(alignment: .bottomTrailing) {
                if isAtEnd == false, room.unread == 0 {
                    Button { toEnd += 1 } label: { Image(systemName: "arrow.down").fontWeight(.semibold).frame(width: 40, height: 40).background(Color(.raised), in: .circle).overlay { Circle().strokeBorder(Color(.line)) } }
                        .padding(14).accessibilityLabel("Go to the newest message").accessibilityIdentifier("to-end")
                }
            }
            Composer(roomId: roomId, threadRootId: nil, prompt: "Message \(room.kind == .channel ? "#" : "")\(title)", editing: $editing) { toEnd += 1 }
        }
        .background(Color(.background))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button { showsMembers = true } label: {
                    VStack(spacing: 0) {
                        Text(room.kind == .channel ? "# \(title)" : title).font(.headline).lineLimit(1)
                        Text(room.kind == .channel ? "Everyone in your workspace" : room.isGroup ? "\(room.memberIds.count) people" : "Direct message").font(.caption).foregroundStyle(Color(.textSecondary))
                    }
                }.foregroundStyle(Color(.textPrimary)).accessibilityIdentifier("room-title")
            }
            ToolbarItem(placement: .topBarTrailing) { NotifyLevelMenu(room: room).environment(\.openWorkspace, workspace).environment(toasts) }
        }
        .toolbar(.hidden, for: .tabBar)
        .messageSheets($sheet, engine: engine, toasts: toasts, reply: openThread, edit: { editing = $0 })
        .sheet(isPresented: $showsMembers) { MembersView(room: room).environment(\.openWorkspace, workspace) }
        .onAppear {
            if !hasOpened { hasOpened = true; Analytics.track(.roomOpened(kind: room.analyticsKind)); if room.unread > 0 { newAfter = room.seenThroughSeq; if reachesUnread(room) { target = ChatRowItem.new.id } } }
            markRead()
        }
        .onChange(of: room.lastSeq) { markRead() }
        .onChange(of: scenePhase) { markRead() }
    }

    private var actions: MessageActions {
        MessageActions(openThread: openThread, showMenu: { sheet = .menu($0) }, retryEdit: { editing = $0 }, react: { engine.react($0, $1, on: $2, toasts: toasts) },
                       showReactions: { sheet = .names($0) }, addReaction: { sheet = .picker($0) })
    }

    private func openThread(_ message: RoomMessage) { router.open(.thread(roomId: roomId, rootId: message.id)) }

    private func rows(_ room: Room, _ title: String) -> [ChatRowItem] {
        var rows = ChatRowItem.pending(engine.pending(roomId: roomId, threadRootId: nil), saved: room.messages, engine: engine)
        rows += ChatRowItem.rows(room.messages, engine: engine, newAfter: newAfter)
        if engine.reachedStart(roomId) {
            rows.append(.start(room.kind == .channel ? "This is the start of # \(title). Everyone in your workspace can read it." : room.isGroup ? "This is the start of \(title)." : "This is the start of your chat with \(title)."))
        } else { rows.append(older == .failed ? .failed : .loading) }
        return rows
    }

    // MARK: Older messages and reading

    private func loadOlder() {
        guard older == .idle, !engine.reachedStart(roomId) else { return }
        older = .loading
        Task { older = await engine.loadOlder(roomId) ? .idle : .failed }
    }

    /// Whether everything unread is loaded, so reading to the end really passes it.
    private func reachesUnread(_ room: Room) -> Bool {
        room.unread == 0 || engine.reachedStart(roomId) || (room.messages.first?.seq ?? .max) <= room.seenThroughSeq + 1
    }

    private func markRead(all: Bool = false) {
        guard let room = engine.room(roomId), scenePhase == .active, all || (isAtEnd == true && reachesUnread(room)), room.lastSeq > room.seenThroughSeq else { return }
        engine.markRead(RoomRead(roomId: roomId, seq: room.lastSeq))
    }

    private func unreadBar(_ room: Room) -> some View {
        HStack {
            Button("\(room.unread) unread, go to the first") { goToFirstUnread() }
            Spacer()
            Button("Mark as read") { markRead(all: true) }.accessibilityIdentifier("mark-read")
        }
        .font(.subheadline.weight(.semibold)).foregroundStyle(Color(.onFill)).padding(.horizontal, 16).frame(minHeight: 44).background(Color(.fill))
    }

    private func goToFirstUnread() {
        Task {
            while let room = engine.room(roomId), !reachesUnread(room) { guard await engine.loadOlder(roomId) else { return } }
            target = ChatRowItem.new.id
        }
    }

    private func pill(_ text: String, _ icon: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(text, systemImage: icon).font(.subheadline.weight(.semibold)).foregroundStyle(Color(.onFill)).padding(.horizontal, 16).frame(height: 40).background(Color(.fill), in: .capsule).shadow(radius: 6, y: 2)
        }.buttonStyle(PressButton()).padding(12)
    }
}

struct MessageMenu: View {
    let message: RoomMessage
    let isOwn: Bool
    let reply: (() -> Void)?
    let edit: () -> Void
    let react: (String) -> Void
    let more: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(Toasts.self) private var toasts

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                ForEach(RoomReaction.quick, id: \.self) { emoji in
                    quick(Text(emoji).font(.title2)) { dismiss(); react(emoji) }.accessibilityIdentifier("quick-\(emoji)")
                }
                quick(Image(systemName: "plus").foregroundStyle(Color(.textSecondary)), action: more).accessibilityLabel("More emoji").accessibilityIdentifier("more-emoji")
            }.padding(.horizontal, 12).padding(.bottom, 10)
            if let reply { item("Reply in thread", "bubble.left.and.text.bubble.right", reply) }
            if isOwn { item("Edit message", "pencil", edit) }
            if !message.body.isEmpty { item("Copy text", "doc.on.doc") { UIPasteboard.general.string = message.body; toasts.show("Copied") } }
            Text("\(Words.day(message.createdAt)) at \(Words.time(message.createdAt))").font(.footnote).foregroundStyle(Color(.textSecondary)).padding(20)
            Spacer(minLength: 0)
        }
        .padding(.top, 24).frame(maxWidth: .infinity, alignment: .leading).background(Color(.background)).presentationDragIndicator(.visible)
    }

    private func quick(_ label: some View, action: @escaping () -> Void) -> some View {
        Button(action: action) { label.frame(width: 44, height: 44).background(Color(.surface), in: .circle).frame(maxWidth: .infinity) }.buttonStyle(PressButton())
    }

    private func item(_ title: String, _ icon: String, _ action: @escaping () -> Void) -> some View {
        Button { dismiss(); action() } label: {
            Label { Text(title) } icon: { Image(systemName: icon).frame(width: 28) }.font(.body).foregroundStyle(Color(.textPrimary)).padding(.horizontal, 20).frame(maxWidth: .infinity, minHeight: 52, alignment: .leading).contentShape(.rect)
        }.buttonStyle(PressButton()).accessibilityIdentifier("menu-\(title)")
    }
}

private extension View {
    /// The menu of a message, its emoji picker and who reacted, as one sheet.
    func messageSheets(_ sheet: Binding<MessageSheet?>, engine: RoomsEngine, toasts: Toasts, reply: ((RoomMessage) -> Void)?, edit: @escaping (RoomMessage) -> Void) -> some View {
        self.sheet(item: sheet) { shown in
            switch shown {
            case .menu(let message):
                MessageMenu(message: message, isOwn: message.isOwn(engine.viewerId), reply: reply.map { open in { open(message) } }, edit: { edit(message) },
                            react: { engine.react(message, $0, on: true, toasts: toasts) }, more: { sheet.wrappedValue = .picker(message) })
                    .environment(toasts).presentationDetents([.height(reply == nil ? 280 : 330)])
            case .picker(let message):
                EmojiPickerSheet { engine.react(message, $0, on: true, toasts: toasts) }
            case .names(let message):
                ReactionNames(message: message, viewerId: engine.viewerId, nameOf: engine.name(of:))
            }
        }
    }
}

private struct MembersView: View {
    let room: Room
    @Environment(\.workspace) private var workspace
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        let engine = workspace.rooms
        let people = room.kind == .channel ? engine.people : room.memberIds.map { RoomPerson(id: $0, name: engine.name(of: $0)) }
        NavigationStack {
            List(people) { person in
                HStack(spacing: 12) { Avatar(id: person.id, name: person.name, size: 32); Text(person.id == workspace.identity.id ? "\(person.name) (you)" : person.name) }.listRowBackground(Color(.raised))
            }
            .scrollContentBackground(.hidden).background(Color(.background))
            .navigationTitle(room.kind == .channel ? "Everyone in your workspace" : "People in this chat").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }.presentationDetents([.medium, .large])
    }
}

struct ThreadView: View {
    let roomId: String
    let rootId: String
    @Environment(\.workspace) private var workspace
    @Environment(\.scenePhase) private var scenePhase
    @Environment(FileStore.self) private var files
    @Environment(Toasts.self) private var toasts
    @Environment(\.openURL) private var openURL
    @State private var failed = false
    @State private var isAtEnd: Bool?
    @State private var toEnd = 0
    @State private var sheet: MessageSheet?
    @State private var editing: RoomMessage?
    private var engine: RoomsEngine { workspace.rooms }
    private var cells: CellEnvironment { CellEnvironment(workspace: workspace, files: files, toasts: toasts, openURL: openURL) }

    var body: some View {
        let thread = engine.thread(rootId)
        let isComplete = engine.threadIsComplete(rootId)
        VStack(spacing: 0) {
            OfflineLine(isOffline: engine.isOffline)
            if let root = engine.root(rootId, in: roomId), let room = engine.room(roomId) {
                MessageList(rows: rows(root, thread), toEnd: toEnd, onNearStart: {}, onAtEnd: { isAtEnd = $0; markRead() }) { row in
                    ChatRowView(row: row, actions: MessageActions(showMenu: { sheet = .menu($0) }, retryEdit: { editing = $0 }, react: { engine.react($0, $1, on: $2, toasts: toasts) },
                                                          showReactions: { sheet = .names($0) }, addReaction: { sheet = .picker($0) }), retryOlder: {}).modifier(cells)
                }
                if editing == nil, engine.threadIsTooLong(rootId) {
                    Text("This thread is too long to show in full, so you can't reply here.").font(.footnote).foregroundStyle(Color(.textSecondary)).padding(12).accessibilityIdentifier("thread-too-long")
                } else if failed, !isComplete {
                    Failed(text: engine.isOffline ? "You need a connection to load this thread." : "Could not load the replies.", retry: load)
                } else if isComplete, editing == nil, engine.threadIsFull(rootId, in: roomId) {
                    Text("This thread is full. Go on in the chat.").font(.footnote).foregroundStyle(Color(.textSecondary)).padding(12).accessibilityIdentifier("thread-full")
                } else if isComplete || editing != nil {
                    Composer(roomId: roomId, threadRootId: rootId, prompt: "Reply", editing: $editing) { toEnd += 1 }
                } else {
                    Skeleton("Loading replies") {
                        VStack(spacing: 14) { MessageBones(count: min(3, max(1, root.replyCount))); BoneBlock(height: 40, radius: 18) }.padding(16)
                    }
                }
                Color.clear.frame(height: 0).navigationTitle("Thread").toolbar {
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 0) {
                            Text("Thread").font(.headline)
                            Text("\(room.kind == .channel ? "# " : "")\(engine.title(of: room))").font(.caption).foregroundStyle(Color(.textSecondary)).lineLimit(1)
                        }
                    }
                }
            } else { ContentUnavailableView("This thread isn't available", systemImage: "bubble.left") }
        }
        .background(Color(.background)).navigationBarTitleDisplayMode(.inline).toolbar(.hidden, for: .tabBar)
        .messageSheets($sheet, engine: engine, toasts: toasts, reply: nil, edit: { editing = $0 })
        .task { await load() }
        .onDisappear { engine.closeThread(rootId: rootId) }
        .onChange(of: thread?.replies.last?.seq) { markRead() }
        .onChange(of: isComplete) { markRead() }
        .onChange(of: scenePhase) { markRead() }
    }

    private func load() async { failed = !(await engine.openThread(rootId: rootId, roomId: roomId)); markRead() }

    private func markRead() {
        guard scenePhase == .active, isAtEnd == true, engine.threadIsComplete(rootId), let last = engine.thread(rootId)?.replies.last else { return }
        engine.markRead(RoomRead(roomId: roomId, threadRootId: rootId, seq: last.seq))
    }

    private func rows(_ root: RoomMessage, _ thread: RoomsState.Thread?) -> [ChatRowItem] {
        let replies = thread?.replies ?? []
        var rows = ChatRowItem.pending(engine.pending(roomId: roomId, threadRootId: rootId), saved: replies, engine: engine)
        rows += ChatRowItem.rows(replies, engine: engine, showsReplies: false, showsDays: false)
        let count = max(root.replyCount, replies.count)
        if count > 0 { rows.append(.replies(count)) }
        return rows + ChatRowItem.rows([root], engine: engine, showsReplies: false)
    }
}
