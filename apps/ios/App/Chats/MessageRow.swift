import DraftKit
import SwiftUI

/// One row of a chat. Rows are compared, so only those that changed are drawn again.
enum ChatRowItem: Identifiable, Equatable {
    struct Message: Equatable {
        var message: RoomMessage
        var author: String
        var isGrouped: Bool
        var isOwn: Bool
        var showsReplies = true
        var edit: RoomsEngine.EditAttempt?
        var mentions: [String] = []
        var viewerId = ""
        /// Who added each reaction, in order.
        var reactors: [String] = []
    }
    case message(Message)
    case pending(OutboxMessage, progress: Double?)
    case day(String, id: String)
    case new
    case replies(Int)
    case start(String)
    case loading
    case failed

    var id: String {
        switch self {
        // The same id before and after the server has it, so a sent message does not blink.
        case .message(let row): row.message.id
        case .pending(let message, _): message.id
        case .day(_, let id): "day-\(id)"
        case .new: "new"
        case .replies: "replies"
        case .start: "start"
        case .loading: "loading"
        case .failed: "failed"
        }
    }

    /// Builds the rows of a list of messages, oldest first in, newest first out.
    @MainActor
    static func rows(_ messages: [RoomMessage], engine: RoomsEngine, newAfter: Int? = nil, showsReplies: Bool = true, showsDays: Bool = true) -> [ChatRowItem] {
        var rows: [ChatRowItem] = []
        rows.reserveCapacity(messages.count + 8)
        let calendar = Calendar.current
        var previous: RoomMessage?
        var dayEnd = Date.distantPast
        var hasLine = newAfter == nil
        for message in messages {
            let isNewDay = message.createdAt >= dayEnd
            if isNewDay {
                dayEnd = calendar.dateInterval(of: .day, for: message.createdAt)?.end ?? message.createdAt
                if showsDays { rows.append(.day(Words.day(message.createdAt), id: message.id)) }
            }
            var isGrouped = false
            if let previous, !isNewDay {
                isGrouped = previous.authorKind == message.authorKind && previous.authorUserId == message.authorUserId && (previous.agentRunId == nil) == (message.agentRunId == nil) && previous.app?.id == message.app?.id
                    && message.createdAt.timeIntervalSince(previous.createdAt) < 300
            }
            if !hasLine, let newAfter, message.seq > newAfter, !message.isOwn(engine.viewerId) { rows.append(.new); hasLine = true; isGrouped = false }
            rows.append(.message(.init(message: message, author: authorLabel(message, nameOf: engine.name(of:)), isGrouped: isGrouped, isOwn: message.isOwn(engine.viewerId),
                                       showsReplies: showsReplies, edit: engine.edits[message.id], mentions: message.mentionedUserIds.map(engine.name(of:)),
                                       viewerId: engine.viewerId, reactors: message.reactions.map { $0.names(viewerId: engine.viewerId, nameOf: engine.name(of:)) })))
            previous = message
        }
        return rows.reversed()
    }

    @MainActor
    static func pending(_ messages: [OutboxMessage], saved: [RoomMessage], engine: RoomsEngine) -> [ChatRowItem] {
        let known = Set(saved.suffix(60).map(\.id))
        return messages.filter { !known.contains($0.id) }.reversed().map { message in
            let parts = message.files.compactMap { engine.uploads[$0.id] }
            return .pending(message, progress: parts.isEmpty ? nil : parts.reduce(0, +) / Double(message.files.count))
        }
    }
}

struct MessageActions {
    var openThread: ((RoomMessage) -> Void)?
    var showMenu: (RoomMessage) -> Void
    var retryEdit: (RoomMessage) -> Void
    var react: (RoomMessage, String, Bool) -> Void
    var showReactions: (RoomMessage) -> Void
    var addReaction: (RoomMessage) -> Void
}

struct ChatRowView: View {
    let row: ChatRowItem
    let actions: MessageActions
    let retryOlder: () -> Void

    var body: some View {
        switch row {
        case .message(let row): MessageRow(row: row, actions: actions)
        case .pending(let message, let progress): PendingRow(message: message, progress: progress)
        case .day(let text, _): line(text, Color(.line), Color(.textSecondary))
        case .new: line("New", Color(.bad), Color(.bad))
        case .replies(let count): line(count == 1 ? "1 reply" : "\(count) replies", Color(.line), Color(.textSecondary))
        case .start(let text): Text(text).foregroundStyle(Color(.textSecondary)).padding(16).frame(maxWidth: .infinity, alignment: .leading)
        case .loading: ProgressView().padding(16).frame(maxWidth: .infinity)
        case .failed: Button("Could not load older messages. Try again", action: retryOlder).font(.callout).padding(16).frame(maxWidth: .infinity)
        }
    }

    private func line(_ text: String, _ color: Color, _ words: Color) -> some View {
        HStack(spacing: 10) {
            Rectangle().fill(color).frame(height: 1)
            Text(text).font(.footnote.weight(.semibold)).foregroundStyle(words).fixedSize()
            Rectangle().fill(color).frame(height: 1)
        }.padding(.horizontal, 16).padding(.vertical, 10).accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
    }
}

private struct MessageRow: View {
    let row: ChatRowItem.Message
    let actions: MessageActions
    @State private var showsAll = false
    private var message: RoomMessage { row.message }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if row.isGrouped { Color.clear.frame(width: 36, height: 1) }
            else { Avatar(id: message.app?.id ?? message.authorUserId ?? "", name: row.author, isAgent: message.authorKind == .agent && message.app == nil).padding(.top, 3) }
            VStack(alignment: .leading, spacing: 3) {
                if !row.isGrouped {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(row.author).fontWeight(.bold).lineLimit(1)
                        if message.authorKind == .agent { AuthorTag(isApp: message.app != nil) }
                        Text(Words.time(message.createdAt)).font(.caption).foregroundStyle(Color(.textSecondary)).fixedSize()
                    }
                }
                let text = row.edit?.text ?? message.body
                if text.count > 2_500, !showsAll {
                    MarkdownView(text, mentions: row.mentions).fixedSize(horizontal: false, vertical: true).frame(height: 420, alignment: .top).clipped()
                    Button("Show more") { showsAll = true }.font(.subheadline.weight(.semibold)).frame(minHeight: 36)
                } else if !text.isEmpty { MarkdownView(text, mentions: row.mentions).opacity(row.edit == nil ? 1 : 0.6) }
                if let edit = row.edit {
                    if let problem = edit.problem { Button("\(problem) Tap to fix it") { actions.retryEdit(message) }.font(.footnote).foregroundStyle(Color(.bad)) }
                    else { Text("Saving…").font(.caption).foregroundStyle(Color(.textSecondary)) }
                } else if message.editedAt != nil { Text("(edited)").font(.caption).foregroundStyle(Color(.textSecondary)) }
                if !message.files.isEmpty { FilesView(files: message.files, roomId: message.roomId) }
                if !message.reactions.isEmpty {
                    ReactionPills(message: message, viewerId: row.viewerId, names: row.reactors, react: { actions.react(message, $0, $1) },
                                  showNames: { actions.showReactions(message) }, add: { actions.addReaction(message) })
                }
                if row.showsReplies, message.replyCount > 0 { replies }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(Color(.textPrimary))
        .padding(.horizontal, 16).padding(.top, row.isGrouped ? 2 : 8).padding(.bottom, 2)
        .background(Color(.background)).contentShape(.rect)
        .onTapGesture { actions.openThread?(message) }
        .onLongPressGesture(minimumDuration: 0.35) { UIImpactFeedbackGenerator(style: .medium).impactOccurred(); actions.showMenu(message) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("message")
        .accessibilityAction(named: "More actions") { actions.showMenu(message) }
    }

    private var replies: some View {
        Button { actions.openThread?(message) } label: {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.text.bubble.right").font(.footnote)
                Text(message.replyCount == 1 ? "1 reply" : "\(message.replyCount) replies").fontWeight(.semibold)
                if message.newReplies > 0 { Text("\(message.newReplies) new").fontWeight(.semibold).foregroundStyle(Color(.unread)) }
                if let at = message.lastReplyAt { Text(Words.moment(at)).foregroundStyle(Color(.textSecondary)) }
            }.font(.footnote).foregroundStyle(Color(.accent)).padding(.vertical, 6).contentShape(.rect)
        }.buttonStyle(PressButton()).accessibilityIdentifier("open-replies")
    }
}

/// The words of an agent or an outside app never look like a person typed them.
struct AuthorTag: View {
    let isApp: Bool
    var body: some View {
        Text(isApp ? "APP" : "AGENT").font(.caption2.weight(.bold)).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 5).padding(.vertical, 2)
            .background(Color(.surface), in: .rect(cornerRadius: 4)).accessibilityLabel(isApp ? "App" : "Agent").fixedSize()
    }
}

private struct PendingRow: View {
    let message: OutboxMessage
    let progress: Double?
    @Environment(\.workspace) private var workspace
    @Environment(Toasts.self) private var toasts
    @State private var isAsking = false

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Avatar(id: workspace.identity.id, name: workspace.identity.name).padding(.top, 3)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(workspace.rooms.name(of: workspace.identity.id)).fontWeight(.bold)
                    Text(message.isFailed ? "Not sent" : message.hasArrived ? Words.moment(message.createdAt) : workspace.rooms.isOffline ? "Waiting for a connection" : "Sending…").font(.caption).foregroundStyle(message.isFailed ? Color(.bad) : Color(.textSecondary))
                }
                if !message.body.isEmpty { MarkdownView(message.body, mentions: Mentions.ids(in: message.body, people: workspace.rooms.people).map(workspace.rooms.name(of:))) }
                ForEach(message.files) { LocalFileTile(file: $0) }
                if let progress, !message.isFailed { ProgressView(value: progress).frame(maxWidth: 260) }
                if let code = message.failure {
                    Text(RoomsEngine.reason(code: code)).font(.footnote).foregroundStyle(Color(.bad))
                    HStack(spacing: 20) {
                        Button("Try again") { workspace.rooms.retry(message.id) }.accessibilityIdentifier("retry-message")
                        Button(message.mayHaveArrived ? "Copy to draft" : "Edit") {
                            guard let place = workspace.rooms.editAgain(message.id) else { return toasts.show("Your phone could not save the draft. Free some space and try again.", isError: true) }
                            if place != message.threadRootId ?? message.roomId { toasts.show("It is in the chat's message box now.") }
                        }.accessibilityIdentifier("edit-unsent")
                        Button("Delete", role: .destructive) { isAsking = true }
                    }.font(.subheadline.weight(.semibold)).frame(minHeight: 36)
                }
            }.frame(maxWidth: .infinity, alignment: .leading).opacity(message.isFailed || message.hasArrived ? 1 : 0.65)
        }
        .foregroundStyle(Color(.textPrimary)).padding(.horizontal, 16).padding(.vertical, 6)
        .accessibilityElement(children: .contain).accessibilityIdentifier("pending-message")
        .confirmationDialog("Delete this message?", isPresented: $isAsking, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { workspace.rooms.discard(message.id) }
        } message: { if message.mayHaveArrived { Text("It may already have been sent. Deleting it here does not take it back.") } }
    }
}
