import DraftKit
import SwiftUI

/// The person's own chat with Draft.
struct DraftChatView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Router.self) private var router
    @Environment(Toasts.self) private var toasts
    @Environment(FileStore.self) private var files
    @Environment(\.openURL) private var openURL
    @AppStorage("delegation-notice-seen") private var noticeSeen = false
    @State private var text = ""
    @State private var toEnd = 0
    @State private var isLoadingOlder = false
    @State private var isAtEnd = true
    @FocusState private var isFocused: Bool
    private static let suggestions = ["What needs me right now?", "What happened on my team this week?", "Help me follow up on my latest meeting"]

    private enum Row: Identifiable, Equatable {
        case item(TranscriptItem), waiting(HomeEngine.Waiting), request(AgentRequest), working, loading, suggestions
        var id: String {
            switch self {
            case .item(let item): "item-\(item.id)"
            case .waiting(let message): message.id
            case .request(let request): "request-\(request.id)"
            case .working: "working"
            case .loading: "loading"
            case .suggestions: "suggestions"
            }
        }
    }

    private var home: HomeEngine { workspace.home }

    private var rows: [Row] {
        var rows: [Row] = []
        if home.isWorking { rows.append(.working) }
        if home.waiting.isEmpty, home.requests.isEmpty, !home.hasOlder, !home.items.contains(where: { if case .person = $0 { true } else { false } }) { rows.append(.suggestions) }
        rows += home.requests.reversed().map(Row.request)
        rows += home.waiting.reversed().map(Row.waiting)
        rows += home.items.reversed().map(Row.item)
        if home.hasOlder { rows.append(.loading) }
        return rows
    }

    var body: some View {
        VStack(spacing: 0) {
            if !home.hasLoaded {
                if home.failed { Failed(text: "Could not load your chat with Draft.") { await home.reload() } } else {
                    Skeleton("Loading your chat with Draft") {
                        VStack(alignment: .leading, spacing: 16) {
                            Spacer(minLength: 0)
                            ForEach([200, 140], id: \.self) { width in
                                BoneBlock(width: width, height: 40, radius: 18).frame(maxWidth: .infinity, alignment: .trailing)
                                VStack(alignment: .leading, spacing: 2) { Bone(); Bone(); Bone(.body, 180) }
                            }
                            BoneBlock(height: 40, radius: 18)
                        }.padding(16)
                    }
                }
                Spacer(minLength: 0)
            } else {
                MessageList(rows: rows, toEnd: toEnd, onNearStart: loadOlder, onAtEnd: { isAtEnd = $0 }) { row in view(row).modifier(CellEnvironment(workspace: workspace, files: files, toasts: toasts, openURL: openURL)) }
                    .overlay(alignment: .bottomTrailing) {
                        if !isAtEnd {
                            Button { toEnd += 1 } label: { Image(systemName: "arrow.down").fontWeight(.semibold).frame(width: 40, height: 40).background(Color(.raised), in: .circle).overlay { Circle().strokeBorder(Color(.line)) } }.buttonStyle(PressButton()).foregroundStyle(Color(.accent)).padding(14).accessibilityLabel("Go to the newest message")
                        }
                    }
            }
            if home.hasLoaded { composer }
        }
        .onAppear { text = workspace.rooms.draft("home").text }
        .onDisappear { workspace.rooms.saveDrafts() }
        .onChange(of: text) { workspace.rooms.keep(draft: Draft(text: text), place: "home") }
    }

    private var suggestions: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Self.suggestions, id: \.self) { words in
                Button { send(words, isSuggestion: true) } label: { Text(words).font(.subheadline.weight(.medium)).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading) }.buttonStyle(SecondaryButton()).disabled(!home.canReply)
            }
        }
    }

    @ViewBuilder private func view(_ row: Row) -> some View {
        switch row {
        case .item(.person(_, _, let words, _)): own(words)
        case .item(.agent(_, let words, _)):
            MarkdownView(words).frame(maxWidth: .infinity, alignment: .leading)
                .foregroundStyle(Color(.textPrimary)).padding(.horizontal, 16).padding(.vertical, 8)
                .contextMenuCopy(words, toasts).accessibilityElement(children: .contain).accessibilityLabel("Draft").accessibilityIdentifier("draft-message")
        case .item(.steps(_, let names, let failed)): StepsLine(names: names, failed: failed)
        case .item(.note(_, let words)), .item(.decided(_, let words)): Text(words).font(.footnote).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 16).padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading)
        case .waiting(let waiting):
            VStack(alignment: .trailing, spacing: 0) {
                own(waiting.text).opacity(waiting.problem == nil ? 0.65 : 1)
                Text(waiting.problem ?? (waiting.isAccepted ? "Waiting for Draft" : "Sending…")).font(.caption).foregroundStyle(waiting.problem == nil ? Color(.textSecondary) : Color(.bad)).padding(.horizontal, 20)
                if waiting.problem != nil {
                    HStack(spacing: 20) {
                        Button(waiting.isRetryLost == true ? "Send as new" : "Try again") { Task { await home.retry(waiting.id) } }
                        Button("Delete", role: .destructive) { Task { do { try await home.discard(waiting.id) } catch is HomeEngine.DiscardProblem { toasts.show("Draft already has this message.") } catch { toasts.show("Could not delete it. Try again.", isError: true) } } }
                    }.font(.subheadline.weight(.semibold)).padding(.horizontal, 20).frame(minHeight: 44)
                }
            }
        case .request(let request): RequestCard(request: request).padding(.horizontal, 16).padding(.vertical, 8)
        case .working:
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text(home.isStopping ? "Stopping…" : "Draft is working…").font(.subheadline).foregroundStyle(Color(.textSecondary))
                Spacer()
                Button("Stop", action: stop).font(.subheadline.weight(.semibold)).disabled(home.isStopping).accessibilityIdentifier("stop-draft")
            }.padding(.horizontal, 16).frame(minHeight: 44)
        case .loading: ProgressView().padding(16).frame(maxWidth: .infinity)
        case .suggestions: suggestions.padding(16)
        }
    }

    private func own(_ words: String) -> some View {
        MarkdownView(words)
            .foregroundStyle(Color(.textPrimary)).padding(.horizontal, 14).padding(.vertical, 8)
            .background(Color(.surface), in: .rect(cornerRadius: 18))
            .contextMenuCopy(words, toasts)
            .padding(.leading, 48).padding(.horizontal, 16).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .trailing)
            .accessibilityElement(children: .contain).accessibilityLabel("You").accessibilityIdentifier("own-message")
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !home.canReply {
                HStack { Text("Draft can't reply right now.").font(.footnote); Spacer(); Button("Fix it in Connections") { router.open(.connections) }.font(.footnote.weight(.semibold)) }.padding(.horizontal, 16).padding(.top, 8)
            } else if !noticeSeen {
                HStack { Text("Sessions Draft starts are visible to your team.").font(.footnote).foregroundStyle(Color(.textSecondary)); Spacer(); Button("Got it") { noticeSeen = true }.font(.footnote.weight(.semibold)) }.padding(.horizontal, 16).padding(.top, 8)
            }
            VStack(spacing: 0) {
                TextField("Ask Draft…", text: $text, axis: .vertical).lineLimit(1...8).focused($isFocused).padding(.horizontal, 14).padding(.vertical, 10).accessibilityIdentifier("home-composer")
                HStack {
                    if !home.models.isEmpty {
                        Menu {
                            ForEach(home.models) { model in
                                Button { pick(model) } label: { if model.id == home.model { Label(model.name, systemImage: "checkmark") } else { Text(model.name) } }
                            }
                        } label: { HStack(spacing: 4) { Text(home.models.first { $0.id == home.model }?.name ?? "Model"); Image(systemName: "chevron.up.chevron.down").font(.caption2) }.font(.footnote).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 8).frame(minHeight: 44) }
                        .accessibilityLabel("Model")
                    }
                    Spacer()
                    Button { send(text); text = "" } label: {
                        Image(systemName: "paperplane.fill").fontWeight(.semibold).foregroundStyle(canSend ? Color(.onFill) : Color(.textSecondary)).frame(width: 40, height: 34).background(canSend ? Color(.fill) : Color(.surface), in: .rect(cornerRadius: 8)).frame(width: 48, height: 44)
                    }.disabled(!canSend).accessibilityLabel("Send").accessibilityIdentifier("home-send")
                }.padding(.horizontal, 6).padding(.bottom, 4)
            }
            .background(Color(.raised), in: .rect(cornerRadius: 14)).overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(.line)) }.padding(.horizontal, 10).padding(.vertical, 8)
        }.background(Color(.background))
    }

    private var canSend: Bool { home.canReply && !workspace.rooms.isOffline && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private func send(_ words: String, isSuggestion: Bool = false) { home.send(words); toEnd += 1; Analytics.track(.draftAsked(isSuggestion: isSuggestion)) }
    private func loadOlder() {
        guard home.hasOlder, !isLoadingOlder else { return }
        isLoadingOlder = true
        Task { await home.loadOlder(); isLoadingOlder = false }
    }
    private func stop() { Task { do { if try await !home.stopReply() { toasts.show("Could not confirm it stopped.", isError: true) } } catch { toasts.error(error) } } }
    private func pick(_ model: HomeModel) { Task { do { try await home.pick(model: model.id) } catch { toasts.error(error) } } }
}

private extension View {
    func contextMenuCopy(_ words: String, _ toasts: Toasts) -> some View {
        contentShape(.rect).onLongPressGesture(minimumDuration: 0.35) { UIImpactFeedbackGenerator(style: .medium).impactOccurred(); UIPasteboard.general.string = words; toasts.show("Copied") }
            .accessibilityAction(named: "Copy text") { UIPasteboard.general.string = words }
    }
}

struct StepsLine: View {
    let names: [String], failed: Int
    @State private var isOpen = false
    var body: some View {
        Button { isOpen.toggle() } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right").font(.caption2)
                    Text(names.count == 1 ? "1 step" : "\(names.count) steps")
                    if failed > 0 { Text(failed == 1 ? "1 failed" : "\(failed) failed").foregroundStyle(Color(.bad)) }
                }
                if isOpen { ForEach(Array(names.enumerated()), id: \.offset) { Text($0.element).font(.caption.monospaced()) } }
            }.font(.footnote).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 16).padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading).contentShape(.rect)
        }.buttonStyle(PressButton())
    }
}

/// Something Draft asks before it goes on: leave to use a tool, a plan, or questions.
struct RequestCard: View {
    let request: AgentRequest
    @Environment(\.workspace) private var workspace
    @Environment(Toasts.self) private var toasts
    @State private var picked: [Int: Set<String>] = [:]
    @State private var other: [Int: String] = [:]
    @State private var usesOther: Set<Int> = []
    @State private var reason = ""
    @State private var isBusy = false

    private var isQuestion: Bool { request.kind == "question" }
    private var answers: [Int: JSONValue]? {
        var all: [Int: JSONValue] = [:]
        for question in request.questions {
            var values = question.options.map(\.label).filter { picked[question.id]?.contains($0) == true }
            if usesOther.contains(question.id) || question.options.isEmpty {
                let words = (other[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if words.isEmpty { return nil }
                values.append(words)
            }
            if values.isEmpty { return nil }
            all[question.id] = question.allowsSeveral ? .array(values.map(JSONValue.string)) : .string(values[0])
        }
        return all
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(isQuestion ? "Draft has a question" : request.kind == "plan" ? "Draft has a plan" : "Draft wants to use \(request.tool)").font(.headline)
            if isQuestion { ForEach(request.questions) { question($0) } }
            else {
                if let plan = request.plan { MarkdownView(plan) }
                else if let input = request.input {
                    // All of it, because this is what the person says yes to.
                    ScrollView([.horizontal, .vertical]) { Text(input.string ?? input.pretty).font(.footnote.monospaced()).textSelection(.enabled).padding(10) }.frame(maxHeight: 260).background(Color(.surface), in: .rect(cornerRadius: 8))
                }
                TextField("Why not? (optional)", text: $reason, axis: .vertical).textFieldStyle(BoxField())
            }
            HStack(spacing: 10) {
                Button(isBusy ? "Sending…" : isQuestion ? "Send answer" : request.kind == "plan" ? "Approve plan" : "Allow") { decide(true) }.buttonStyle(PrimaryButton()).disabled(isBusy || (isQuestion && answers == nil)).accessibilityIdentifier("request-allow")
                Button(isQuestion ? "Skip" : "Don't allow") { decide(false) }.buttonStyle(SecondaryButton()).disabled(isBusy).accessibilityIdentifier("request-deny")
            }
        }
        .foregroundStyle(Color(.textPrimary)).frame(maxWidth: .infinity, alignment: .leading).padding(16)
        .background(Color(.raised), in: .rect(cornerRadius: 14)).overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color(.accent).opacity(0.6)) }
        .accessibilityElement(children: .contain).accessibilityIdentifier("request")
    }

    @ViewBuilder private func question(_ question: AgentQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(question.text).fontWeight(.medium)
            ForEach(question.options, id: \.self) { option in
                choice(option.label, option.description, isOn: picked[question.id]?.contains(option.label) == true, several: question.allowsSeveral) {
                    if question.allowsSeveral { picked[question.id, default: []].formSymmetricDifference([option.label]) } else { picked[question.id] = [option.label]; usesOther.remove(question.id) }
                }
            }
            if question.allowsOther, !question.options.isEmpty {
                choice("Other", nil, isOn: usesOther.contains(question.id), several: question.allowsSeveral) {
                    usesOther.formSymmetricDifference([question.id])
                    if !question.allowsSeveral { picked[question.id] = [] }
                }
            }
            if usesOther.contains(question.id) || question.options.isEmpty {
                let words = Binding(get: { other[question.id] ?? "" }, set: { other[question.id] = $0 })
                if question.isSecret { SecureField("Your answer", text: words).textFieldStyle(BoxField()) } else { TextField("Your answer", text: words, axis: .vertical).textFieldStyle(BoxField()) }
            }
        }
    }

    private func choice(_ label: String, _ detail: String?, isOn: Bool, several: Bool, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: several ? (isOn ? "checkmark.square.fill" : "square") : isOn ? "largecircle.fill.circle" : "circle").foregroundStyle(isOn ? Color(.accent) : Color(.textSecondary))
                VStack(alignment: .leading, spacing: 2) { Text(label); if let detail, !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(Color(.textSecondary)) } }
                Spacer(minLength: 0)
            }.frame(minHeight: 40).contentShape(.rect)
        }.buttonStyle(PressButton()).accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func decide(_ allow: Bool) {
        isBusy = true
        Task {
            defer { isBusy = false }
            do { try await workspace.home.decide(request, allow: allow, answers: allow && isQuestion ? answers : nil, message: allow || isQuestion ? nil : reason) } catch { toasts.error(error) }
        }
    }
}
