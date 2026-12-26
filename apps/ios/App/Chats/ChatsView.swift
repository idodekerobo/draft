import DraftKit
import SwiftUI

/// Every chat in sections, like Slack's first tab.
struct ChatsView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Router.self) private var router
    @State private var search = ""
    @AppStorage("channels-open") private var channelsOpen = true
    @AppStorage("dms-open") private var directOpen = true

    private var engine: RoomsEngine { workspace.rooms }
    private func matches(_ room: Room) -> Bool { search.isEmpty || engine.title(of: room).localizedCaseInsensitiveContains(search) }

    var body: some View {
        let rooms = engine.rooms.filter(matches)
        let channels = rooms.filter { $0.kind == .channel }.sorted { ($0.name ?? "").localizedStandardCompare($1.name ?? "") == .orderedAscending }
        let direct = rooms.filter { $0.kind == .dm }
        Group {
            switch engine.load {
            case .loading: ScrollView { Skeleton() }
            case .failed: Failed(text: "Could not load your chats.") { await engine.refresh() }
            case .ready:
                List {
                    if rooms.isEmpty {
                        Text(search.isEmpty ? "No chats yet. Start one with the pencil." : "No chat matches “\(search)”.").foregroundStyle(Color(.textSecondary)).listRowBackground(Color.clear).listRowSeparator(.hidden)
                    }
                    if !channels.isEmpty { section("Channels", $channelsOpen, channels) }
                    if !direct.isEmpty { section("Direct messages", $directOpen, direct) }
                }
                .listStyle(.plain).environment(\.defaultMinListRowHeight, 44)
                .refreshable { await engine.refresh() }
            }
        }
        .scrollContentBackground(.hidden)
        .frame(maxHeight: .infinity)
        .safeAreaInset(edge: .top, spacing: 0) { OfflineLine(isOffline: engine.isOffline) }
        .overlay(alignment: .bottomTrailing) { NewChatButton() }
        .background(Color(.background))
        .navigationTitle("Chats")
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find a chat")
        .autocorrectionDisabled()
    }

    private func section(_ title: String, _ isOpen: Binding<Bool>, _ rooms: [Room]) -> some View {
        Section {
            // A closed section still shows what is unread, as in Slack.
            ForEach(rooms.filter { isOpen.wrappedValue || $0.unread > 0 || !search.isEmpty }) { room in
                Button { router.open(.room(room.id)) } label: { ChatRow(room: room) }
                    .listRowBackground(Color.clear).listRowSeparator(.hidden).listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                    .accessibilityIdentifier("chat-\(engine.title(of: room))")
            }
        } header: {
            Button { withAnimation(.snappy) { isOpen.wrappedValue.toggle() } } label: {
                HStack {
                    Text(title).font(.subheadline.weight(.semibold))
                    Spacer()
                    Image(systemName: "chevron.down").font(.footnote.weight(.semibold)).rotationEffect(.degrees(isOpen.wrappedValue ? 0 : -90))
                }.foregroundStyle(Color(.textSecondary)).frame(minHeight: 36).contentShape(.rect)
            }.buttonStyle(.plain).accessibilityValue(isOpen.wrappedValue ? "Open" : "Closed")
        }
    }
}

private struct ChatRow: View {
    let room: Room
    @Environment(\.workspace) private var workspace
    var body: some View {
        let title = workspace.rooms.title(of: room)
        let isNew = room.unread > 0
        HStack(spacing: 12) {
            RoomIcon(room: room, size: 24)
            Text(title).fontWeight(isNew ? .bold : .regular).foregroundStyle(isNew || room.hasThreadNews ? Color(.textPrimary) : Color(.textSecondary)).lineLimit(1)
            Spacer(minLength: 8)
            if !workspace.rooms.draft(room.id).isEmpty { Image(systemName: "pencil").font(.footnote).foregroundStyle(Color(.textSecondary)).accessibilityLabel("Draft message") }
            if room.hasThreadNews { Image(systemName: "bubble.left.and.text.bubble.right").font(.footnote).foregroundStyle(Color(.unread)).accessibilityLabel("New replies") }
            if isNew { CountBadge(count: room.unread) }
        }
        .frame(minHeight: 44).contentShape(.rect).accessibilityElement(children: .combine)
    }
}

struct RoomIcon: View {
    let room: Room
    var size: CGFloat = 24
    @Environment(\.workspace) private var workspace
    var body: some View {
        if room.kind == .channel {
            Image(systemName: "number").font(.system(size: size * 0.7, weight: .medium)).foregroundStyle(Color(.textSecondary)).frame(width: size, height: size).accessibilityHidden(true)
        } else if room.isGroup {
            RoundedRectangle(cornerRadius: size * 0.22).fill(Color(.surface)).frame(width: size, height: size)
                .overlay { Text("\(room.memberIds.count)").font(.system(size: size * 0.45, weight: .semibold)).foregroundStyle(Color(.textSecondary)) }.accessibilityHidden(true)
        } else {
            let other = room.otherMember(than: workspace.identity.id) ?? workspace.identity.id
            Avatar(id: other, name: workspace.rooms.name(of: other), size: size)
        }
    }
}

struct NewChatButton: View {
    @Environment(Router.self) private var router
    var body: some View {
        Button { router.isNewChatOpen = true } label: {
            Image(systemName: "square.and.pencil").font(.title3.weight(.semibold)).foregroundStyle(Color(.onFill)).frame(width: 56, height: 56)
                .background(Color(.fill), in: .circle).shadow(color: .black.opacity(0.2), radius: 8, y: 3)
        }
        .padding(20).accessibilityLabel("New chat").accessibilityIdentifier("new-chat")
    }
}

/// Group chats and one-to-one chats, newest first, with the last message.
struct DirectMessagesView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Router.self) private var router
    private var engine: RoomsEngine { workspace.rooms }

    var body: some View {
        let rooms = engine.rooms.filter { $0.kind == .dm }
        Group {
            switch engine.load {
            case .loading: ScrollView { Skeleton() }
            case .failed: Failed(text: "Could not load your chats.") { await engine.refresh() }
            case .ready where rooms.isEmpty:
                ContentUnavailableView("No direct messages yet", systemImage: "bubble.left.and.bubble.right", description: Text("Start a chat with one person or a group."))
            case .ready:
                List(rooms) { room in
                    Button { router.open(.room(room.id)) } label: { row(room) }
                        .listRowBackground(Color.clear).listRowSeparatorTint(Color(.line)).accessibilityIdentifier("dm-\(engine.title(of: room))")
                }
                .listStyle(.plain).refreshable { await engine.refresh() }
            }
        }
        .scrollContentBackground(.hidden)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .safeAreaInset(edge: .top, spacing: 0) { OfflineLine(isOffline: engine.isOffline) }
        .overlay(alignment: .bottomTrailing) { NewChatButton() }
        .background(Color(.background))
        .navigationTitle("DMs")
    }

    private func row(_ room: Room) -> some View {
        HStack(alignment: .top, spacing: 12) {
            RoomIcon(room: room, size: 44)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(engine.title(of: room)).fontWeight(room.unread > 0 ? .bold : .semibold).lineLimit(1)
                    Spacer()
                    if let at = room.lastMessageAt { Text(Words.short(at)).font(.footnote).foregroundStyle(Color(.textSecondary)) }
                }
                HStack(alignment: .top) {
                    Text(preview(room)).font(.subheadline).foregroundStyle(room.unread > 0 ? Color(.textPrimary) : Color(.textSecondary)).lineLimit(2).multilineTextAlignment(.leading)
                    Spacer()
                    if room.unread > 0 { CountBadge(count: room.unread) }
                    else if room.hasThreadNews { Circle().fill(Color(.unread)).frame(width: 8, height: 8).accessibilityLabel("New replies") }
                }
            }
        }
        .foregroundStyle(Color(.textPrimary)).padding(.vertical, 6).contentShape(.rect).accessibilityElement(children: .combine)
    }

    private func preview(_ room: Room) -> String {
        guard let last = room.messages.last else { return "No messages yet" }
        let text = Markdown.preview(last.body)
        let words = text.isEmpty ? last.files.first.map { $0.short?.title ?? $0.name } ?? "" : text
        if last.isOwn(workspace.identity.id) { return "You: \(words)" }
        return room.isGroup || last.authorKind == .agent ? "\(authorLabel(last, nameOf: engine.name(of:))): \(words)" : words
    }
}
