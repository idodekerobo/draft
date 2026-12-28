import DraftKit
import SafariServices
import SwiftUI

struct ConnectionsView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Pages.self) private var pages
    @State private var opened: ToolCatalog.Tool?
    private var connections: Loaded<[Connection]> { pages.connections }

    var body: some View {
        LoadedView(loaded: connections, what: "connections", reload: load) { rows in
            List {
                Section("Draft's agent") {
                    NavigationLink { ClaudeHelp() } label: {
                        HStack { VStack(alignment: .leading, spacing: 2) { Text("Claude Code").fontWeight(.semibold); Text(Self.aboutClaude).font(.footnote).foregroundStyle(Color(.textSecondary)) }; Spacer(); ConnectionState(state: !workspace.home.hasLoaded ? .pending : workspace.home.canReply ? .connected(nil) : .attention) }
                    }.accessibilityIdentifier("tool-claude")
                }.listRowBackground(Color(.raised))
                section("Yours", ToolCatalog.all.filter(\.isPersonal), rows)
                section("Your workspace's", ToolCatalog.all.filter { !$0.isPersonal }, rows)
            }.refreshable { await load() }
        } skeleton: {
            SkeletonList("Loading connections") {
                bones("Draft's agent", [("Claude Code", Self.aboutClaude)])
                bones("Yours", ToolCatalog.all.filter(\.isPersonal).map { ($0.name, $0.about) })
                bones("Your workspace's", ToolCatalog.all.filter { !$0.isPersonal }.map { ($0.name, $0.about) })
            }
        }
        .page().navigationTitle("Connections").task { await load() }
        .sheet(item: $opened) { tool in ConnectionSheet(tool: tool, rows: connections.value ?? [], refresh: load).environment(\.openWorkspace, workspace) }
    }

    private static let aboutClaude = "Runs Draft's chat, routines and context updates"
    /// The tools are always the same, so only their state is a bone.
    private func bones(_ title: String, _ tools: [(name: String, about: String)]) -> some View {
        Section(title) {
            ForEach(tools, id: \.name) { tool in
                HStack { VStack(alignment: .leading, spacing: 2) { Text(tool.name).fontWeight(.semibold); Text(tool.about).font(.footnote).foregroundStyle(Color(.textSecondary)) }; Spacer(); Bone(.footnote, 60) }
            }
        }
    }

    private func section(_ title: String, _ tools: [ToolCatalog.Tool], _ rows: [Connection]) -> some View {
        Section(title) {
            ForEach(tools) { tool in
                let state = ToolCatalog.state(of: tool, in: rows)
                Button { opened = tool } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) { Text(tool.name).fontWeight(.semibold); Text(tool.about).font(.footnote).foregroundStyle(Color(.textSecondary)).multilineTextAlignment(.leading) }
                        Spacer()
                        ConnectionState(state: state)
                    }.foregroundStyle(Color(.textPrimary)).contentShape(.rect)
                }.accessibilityIdentifier("tool-\(tool.id)")
            }
        }.listRowBackground(Color(.raised))
    }
    private func load() async { await connections.load { try await workspace.api.connections() } }
}

/// The login is made in a terminal, so the phone can only say how.
private struct ClaudeHelp: View {
    @Environment(\.workspace) private var workspace
    var body: some View {
        List {
            Section { HStack { Text("Status"); Spacer(); ConnectionState(state: workspace.home.canReply ? .connected(nil) : .attention) } }.listRowBackground(Color(.raised))
            Section("Connect it at a computer") {
                Text("1. Run `claude setup-token` in a terminal and copy the token.")
                Text("2. Open Draft for Mac, then Connections, then Claude Code.")
                Text("3. Paste the token. Everyone in your workspace shares it.")
            }.listRowBackground(Color(.raised))
        }.page().navigationTitle("Claude Code").navigationBarTitleDisplayMode(.inline).refreshable { await workspace.home.reload() }
    }
}

private struct ConnectionState: View {
    let state: ToolCatalog.State
    var body: some View {
        switch state {
        case .connected: Label("Connected", systemImage: "checkmark.circle.fill").foregroundStyle(Color(.good)).font(.footnote).labelStyle(.titleAndIcon).fixedSize()
        case .pending: Text("Pending").font(.footnote).foregroundStyle(Color(.unread))
        case .attention: Label("Reconnect", systemImage: "exclamationmark.circle.fill").font(.footnote).foregroundStyle(Color(.bad)).fixedSize()
        case .off: Text("Connect").font(.footnote.weight(.semibold)).foregroundStyle(Color(.accent))
        }
    }
}

private struct ConnectionSheet: View {
    let tool: ToolCatalog.Tool
    let rows: [Connection]
    let refresh: () async -> Void
    @Environment(\.workspace) private var workspace
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(Account.self) private var account
    @State private var key = ""
    @State private var usesWorkspaceKey = false
    @State private var isBusy = false
    @State private var note: String?
    @State private var problem: String?
    @State private var page: Page?
    @State private var asksToDisconnect: String??
    @State private var attempt: Task<Void, Never>?
    private struct Page: Identifiable { let url: URL; var id: String { url.absoluteString } }

    private var state: ToolCatalog.State { ToolCatalog.state(of: tool, in: rows) }
    /// Granola can have the person's own key and the workspace's key at the same time.
    private var accounts: [(label: String, kind: String?)] {
        let live = rows.filter { $0.provider == tool.id && !["revoked", "disconnected"].contains($0.status ?? "") }
        if tool.id == "granola" {
            var found: [(String, String?)] = []
            if live.contains(where: { $0.accountKind != "workspace" && $0.isMine != false }) { found.append(("Your key", "personal")) }
            if live.contains(where: { $0.accountKind == "workspace" }) { found.append(("The workspace's key", "workspace")) }
            return found
        }
        return state == .off ? [] : [(live.first { !tool.isPersonal || $0.isMine != false }?.displayName ?? tool.name, nil)]
    }

    var body: some View {
        NavigationStack {
            Form {
                Section { Text(tool.about); HStack { Text("Status"); Spacer(); ConnectionState(state: state) } }.listRowBackground(Color(.raised))
                if let problem { Text(problem).foregroundStyle(Color(.bad)).listRowBackground(Color(.raised)).accessibilityIdentifier("connection-problem") }
                if let note { Text(note).foregroundStyle(Color(.textSecondary)).listRowBackground(Color(.raised)) }
                Section { setup }.listRowBackground(Color(.raised))
                if !accounts.isEmpty {
                    Section("Connected") {
                        ForEach(accounts, id: \.label) { item in
                            HStack { Text(item.label).lineLimit(1); Spacer(); Button("Disconnect", role: .destructive) { asksToDisconnect = .some(item.kind) }.disabled(isBusy) }
                        }
                    }.listRowBackground(Color(.raised))
                }
            }
            .page().navigationTitle(tool.name).navigationBarTitleDisplayMode(.inline).toolbar { Button("Done") { dismiss() } }
            .sheet(item: $page) { SafariView(url: $0.url).ignoresSafeArea() }
            .confirmationDialog("Disconnect \(tool.name)?", isPresented: Binding(get: { asksToDisconnect != nil }, set: { if !$0 { asksToDisconnect = nil } }), titleVisibility: .visible) {
                let kind = asksToDisconnect ?? nil
                Button("Disconnect", role: .destructive) { disconnect(kind) }
            } message: { Text(tool.isPersonal ? "Draft stops reading it for you." : "Draft stops reading it for everyone in your workspace.") }
            .onDisappear { attempt?.cancel(); key = "" }
        }
    }

    @ViewBuilder private var setup: some View {
        switch tool.setup {
        case .google, .github:
            Button(isBusy ? "Connecting…" : state == .off ? "Connect \(tool.name)" : "Connect again") { connect() }.disabled(isBusy).accessibilityIdentifier("connect")
            if tool.id == "google_drive", state != .off { Button("Choose folders on the web") { openWeb() } }
        case .key:
            if tool.id == "granola" { Picker("Whose key", selection: $usesWorkspaceKey) { Text("Mine").tag(false); Text("The workspace's").tag(true) }.pickerStyle(.segmented).shownInReplay() }
            SecureField("\(tool.name) API key", text: $key).textContentType(.init(rawValue: "")).autocorrectionDisabled().textInputAutocapitalization(.never).accessibilityIdentifier("api-key")
            Button(isBusy ? "Connecting…" : "Connect") { saveKey() }.disabled(isBusy || key.trimmingCharacters(in: .whitespaces).isEmpty)
        case .web:
            Text("Setting this up needs a computer.").foregroundStyle(Color(.textSecondary))
            Button("Open Connections on the web") { openWeb() }
        }
    }

    private func openWeb() { openURL(account.environment.webURL.appending(path: "connections")) }

    private func saveKey() {
        isBusy = true; problem = nil
        Task {
            defer { isBusy = false }
            do {
                try await workspace.api.connect(provider: tool.id, key: key.trimmingCharacters(in: .whitespacesAndNewlines), accountKind: tool.id == "granola" ? (usesWorkspaceKey ? "workspace" : "personal") : nil)
                key = ""
                await refresh()
                dismiss()
            } catch { problem = (error as? APIError) == .offline ? "You are offline." : "Could not connect \(tool.name). Check your API key." }
        }
    }

    /// Opens the provider's page and waits for this one attempt to end.
    private func connect() {
        isBusy = true; problem = nil; note = nil
        attempt = Task {
            defer { isBusy = false }
            do {
                let start = try await workspace.api.startConnect(tool.setup)
                page = Page(url: start.link)
                let end = Date().addingTimeInterval(10 * 60)
                while !Task.isCancelled, Date() < end {
                    try await Task.sleep(for: .seconds(2))
                    let answer: ConnectPoll
                    do { answer = try await workspace.api.pollConnect(tool.setup, code: start.code) }
                    catch let error as APIError where error.isTemporary { continue }
                    if ["connected", "completed", "complete", "success"].contains(answer.status) { page = nil; await refresh(); note = "\(tool.name) is connected."; return }
                    if answer.errorCode == "approval_required" || answer.status == "requested" { page = nil; note = "An owner of your GitHub organization must approve this. You can close this page."; return }
                    if ["error", "failed", "expired"].contains(answer.status) { page = nil; problem = answer.errorMessage ?? "Could not connect \(tool.name). Try again."; return }
                    // The page was closed and nothing came of it.
                    if page == nil {
                        try await Task.sleep(for: .seconds(3))
                        if let last = try? await workspace.api.pollConnect(tool.setup, code: start.code), last.status == "pending" { await refresh(); return }
                    }
                }
                if !Task.isCancelled { page = nil; problem = "This took too long. Try again." }
            } catch let error as APIError {
                page = nil
                problem = error.code == "not_found" || error.code == "session_not_found" ? "This attempt ended. Try again." : RoomsEngine.message(for: error)
            } catch {}
        }
    }

    private func disconnect(_ kind: String?) {
        isBusy = true; problem = nil
        Task {
            defer { isBusy = false }
            do { try await workspace.api.disconnect(provider: tool.id, accountKind: kind); await refresh(); dismiss() }
            catch { problem = "Could not disconnect \(tool.name). Try again." }
        }
    }
}

struct SafariView: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> SFSafariViewController { SFSafariViewController(url: url) }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
