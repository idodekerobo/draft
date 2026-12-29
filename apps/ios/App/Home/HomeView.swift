import DraftKit
import SwiftUI

/// Draft's Home, as on a phone in the web app: what needs the person, and the chat with Draft.
struct HomeView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Router.self) private var router
    @Environment(NeedsYouModel.self) private var needs

    var body: some View {
        @Bindable var router = router
        VStack(spacing: 0) {
            Picker("Home", selection: $router.showsDraftChat) {
                Text(needs.rows.isEmpty ? "Needs you" : "Needs you (\(needs.rows.count))").tag(false)
                Text(!router.showsDraftChat && workspace.home.hasNews ? "Chat •" : "Chat").tag(true)
            }
            .pickerStyle(.segmented).padding(.horizontal, 16).padding(.vertical, 8).accessibilityIdentifier("home-switch").shownInReplay()
            OfflineLine(isOffline: workspace.rooms.isOffline)
            if router.showsDraftChat { DraftChatView() } else { NeedsYouView() }
        }
        .background(Color(.background)).navigationTitle("Home").navigationBarTitleDisplayMode(.inline)
        .onChange(of: workspace.home.latestSeq, initial: true) { if router.showsDraftChat { workspace.home.markSeen() } }
        .onChange(of: router.showsDraftChat) { if router.showsDraftChat { workspace.home.markSeen() } }
    }
}

@MainActor @Observable
final class NeedsYouModel {
    private(set) var rows: [NeedsYouRow] = []
    private(set) var isPartial = false
    private(set) var hasLoaded = false
    private(set) var failed = false
    private(set) var busy: Set<String> = []
    @ObservationIgnored private let api: WorkspaceAPI
    /// Goes up with each action, so a list asked for before it cannot bring the row back.
    @ObservationIgnored private var changes = 0

    init(api: WorkspaceAPI) { self.api = api }

    func keepFresh() async {
        while !Task.isCancelled {
            if UIApplication.shared.applicationState != .background { await load() }
            try? await Task.sleep(for: .seconds(30))
        }
    }

    func load() async {
        let asked = changes
        do {
            let fresh = try await api.needsYou()
            guard asked == changes else { return }
            rows = fresh.rows; isPartial = fresh.partial ?? false; hasLoaded = true; failed = false
        } catch is CancellationError {} catch { failed = true }
    }

    static func refusal(_ error: Error) -> String {
        guard let error = error as? APIError else { return "Could not save that. Try again." }
        if error == .offline { return "You are offline." }
        return switch error.code {
        case "not_found": "That item is gone."
        case "not_recipient": "Only the person it was sent to can act on it."
        case "not_actionable": "There is nothing to do on this one."
        case "already_acted": "Already handled."
        case "stale_undo": "Too late to undo: a later step was taken."
        case "not_admin": "Only an admin can decide this."
        case "already_decided": "Someone already decided this."
        case "person_not_found": "That person is gone."
        default: "Could not save that. Try again."
        }
    }

    /// Does one thing with a row and takes the row away when it worked.
    func act(_ row: NeedsYouRow, toasts: Toasts, undo: (() async throws -> Void)? = nil, done: String, _ work: @escaping () async throws -> Void) {
        guard !busy.contains(row.id) else { return }
        busy.insert(row.id)
        Task {
            defer { busy.remove(row.id) }
            do {
                try await work()
                changes += 1
                withAnimation { rows.removeAll { $0.id == row.id } }
                toasts.show(done, undo: undo.map { undo in { Task {
                    do { try await undo() } catch { toasts.show(Self.refusal(error), isError: true) }
                    self.changes += 1
                    await self.load()
                } } })
            } catch is CancellationError {} catch { toasts.show(Self.refusal(error), isError: true) }
            await load()
        }
    }
}

struct NeedsYouView: View {
    @Environment(NeedsYouModel.self) private var needs
    var body: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                if !needs.hasLoaded { if needs.failed { Failed(text: "Could not load this.", retry: needs.load) } else { Skeleton("Loading what needs you") { CardBones() } } }
                else {
                    if needs.isPartial { Failed(text: "Some items didn't load.", retry: needs.load) }
                    if needs.rows.isEmpty, !needs.isPartial {
                        ContentUnavailableView("Nothing needs you right now", systemImage: "checkmark.circle").padding(.top, 80)
                    }
                    ForEach(needs.rows) { NeedsYouCard(row: $0) }
                }
            }.padding(16)
        }.refreshable { await needs.load() }
        .onAppear { if needs.hasLoaded { Analytics.track(.homeViewed(needsYou: needs.rows.count)) } }
        .onChange(of: needs.hasLoaded) { Analytics.track(.homeViewed(needsYou: needs.rows.count)) }
    }
}

private struct NeedsYouCard: View {
    let row: NeedsYouRow
    @Environment(\.workspace) private var workspace
    @Environment(\.openURL) private var openURL
    @Environment(Account.self) private var account
    @Environment(NeedsYouModel.self) private var needs
    @Environment(Router.self) private var router
    @Environment(Toasts.self) private var toasts
    @State private var answer = ""

    private static let answerLimit = 2_000
    /// Counted as the server counts it.
    private var answerLength: Int { answer.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count }
    private var isBusy: Bool { needs.busy.contains(row.id) }
    private var isOff: Bool { isBusy || workspace.rooms.isOffline }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(row.tag).font(.caption.weight(.bold)).foregroundStyle(Color(.accent)).padding(.horizontal, 8).padding(.vertical, 3).background(Color(.selected), in: .capsule)
            Text(row.headline).font(.body.weight(.semibold))
            if let detail = row.detail { MarkdownView(detail).font(.subheadline).foregroundStyle(Color(.textSecondary)) }
            if row.actions.contains(.answer) {
                TextField("Your answer", text: $answer, axis: .vertical).lineLimit(2...6).textFieldStyle(BoxField()).accessibilityIdentifier("answer")
                if answerLength > Self.answerLimit { Text("\(answerLength - Self.answerLimit) characters too long").font(.footnote).foregroundStyle(Color(.bad)) }
            }
            if !row.actions.isEmpty {
                HStack(spacing: 10) {
                    ForEach(Array(row.actions.enumerated()), id: \.offset) { index, action in
                        if index == 0 { button(action).buttonStyle(PrimaryButton()) } else { button(action).buttonStyle(SecondaryButton()) }
                    }
                }.padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(16).background(Color(.raised), in: .rect(cornerRadius: 14)).overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(.line)) }
        .accessibilityElement(children: .contain).accessibilityIdentifier("needs-\(row.tag)")
    }

    @ViewBuilder private func button(_ action: NeedsYouRow.Action) -> some View {
        let api = workspace.api
        let id = row.notification?.id ?? row.id
        switch action {
        case .answer: Button(isBusy ? "Saving…" : "Send answer") {
            let text = answer.trimmingCharacters(in: .whitespacesAndNewlines)
            needs.act(row, toasts: toasts, done: "Answer sent") { try await api.answer(notification: id, text: text) }
        }.disabled(isOff || answerLength == 0 || answerLength > Self.answerLimit)
        case .done: Button(isBusy ? "Saving…" : "Done") { needs.act(row, toasts: toasts, undo: { try await api.notification(id, "undo") }, done: "Marked done") { try await api.notification(id, "done") } }.disabled(isOff)
        case .notMine: Button("Not mine") { needs.act(row, toasts: toasts, undo: { try await api.notification(id, "undo") }, done: "Marked as not yours") { try await api.notification(id, "not_mine") } }.disabled(isOff)
        case .approvePerson(let person): Button(isBusy ? "Saving…" : "Approve") { needs.act(row, toasts: toasts, done: "Approved") { try await api.decide(person: person, approve: true) } }.disabled(isOff)
        case .rejectPerson(let person): Button("Reject") { needs.act(row, toasts: toasts, done: "Rejected") { try await api.decide(person: person, approve: false) } }.disabled(isOff)
        case .openSession(let session): Button("Review") {
            Analytics.track(.homeCardOpened(kind: "approval"))
            if session == workspace.home.sessionId { router.showsDraftChat = true } else { openURL(account.environment.webURL.appending(path: "sessions/\(session)")) }
        }
        case .openRun(let run): Button("View run") { Analytics.track(.homeCardOpened(kind: "input_request")); router.open(.run(run)) }
        case .openConnections: Button("Reconnect") { Analytics.track(.homeCardOpened(kind: "connection_attention")); router.open(.connections) }
        }
    }
}
