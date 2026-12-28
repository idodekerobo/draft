import DraftKit
import SwiftUI

private extension ActivityRun.State {
    var color: Color { switch self { case .running: Color(.unread); case .succeeded: Color(.good); case .failed: Color(.bad) } }
}

struct ActivityView: View {
    @Environment(\.workspace) private var workspace
    @Environment(\.openURL) private var openURL
    @Environment(Account.self) private var account
    @Environment(Toasts.self) private var toasts
    @AppStorage("activity-mine") private var mine = false
    @Environment(Pages.self) private var pages
    @State private var asksToRun: ActivityRun?
    @State private var unconfirmed: Set<String> = []
    @State private var starting: Set<String> = []
    private var activity: ActivityList { mine ? pages.myActivity : pages.everyonesActivity }

    var body: some View {
        VStack(spacing: 0) {
            Picker("Whose", selection: $mine) { Text("Everyone").tag(false); Text("Mine").tag(true) }.pickerStyle(.segmented).shownInReplay().padding(.horizontal, 16).padding(.vertical, 8)
            LoadedView(loaded: activity.first, what: "activity", reload: load) { page in
                List {
                    if let upcoming = page.upcoming, !upcoming.isEmpty {
                        Section("Coming up") { ForEach(upcoming) { item in NavigationLink(value: Route.routine(item.id)) { LabeledContent(item.title, value: Words.moment(item.runAt)) } } }.listRowBackground(Color(.raised))
                    }
                    Section(page.upcoming?.isEmpty == false ? "Past" : "") {
                        if activity.runs.isEmpty { Text("No activity yet. Draft will list your workspace runs here.").foregroundStyle(Color(.textSecondary)) }
                        ForEach(activity.runs) { row($0) }
                        if let cursor = activity.cursor { ProgressView().frame(maxWidth: .infinity).id(cursor).onAppear { Task { await activity.loadOlder(workspace.api) } } }
                    }.listRowBackground(Color(.raised))
                }.refreshable { await load() }
            } skeleton: {
                SkeletonList("Loading activity") {
                    ForEach(0..<6, id: \.self) { row in
                        HStack(alignment: .top, spacing: 10) {
                            BoneBlock(width: 8, height: 8, radius: 4).padding(.top, 7)
                            VStack(alignment: .leading, spacing: 2) { Bone(.body, [170, 220, 140][row % 3]); Bone(.footnote, 120); Bone(.subheadline) }
                        }.padding(.vertical, 2)
                    }
                }
            }
        }
        .page().navigationTitle("Activity").task(id: mine) { await load() }
        .confirmationDialog("Start another run?", isPresented: Binding(get: { asksToRun != nil }, set: { if !$0 { asksToRun = nil } }), titleVisibility: .visible, presenting: asksToRun) { run in
            Button("Start another run") { runAgain(run) }
        } message: { _ in Text("The first one may still run, so the work can happen twice.") }
    }

    private func row(_ run: ActivityRun) -> some View {
        let length = run.startedAt.flatMap { start in run.completedAt.map { Words.length($0.timeIntervalSince(start)) } }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 10) {
                StatusDot(color: run.state.color).padding(.top, 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text(run.headline).fontWeight(.semibold)
                    Text([Words.moment(run.startedAt ?? run.createdAt), length].compactMap(\.self).joined(separator: ", ")).font(.footnote).foregroundStyle(Color(.textSecondary))
                    Text(Markdown.preview(run.resultText)).font(.subheadline).foregroundStyle(run.state == .failed ? Color(.bad) : Color(.textSecondary)).lineLimit(3)
                }
            }
            HStack(spacing: 18) {
                if let steps = run.stepCount, steps > 0 { NavigationLink("View steps", value: Route.run(run.id)).fixedSize() }
                if run.kind == "routine", let session = run.sessionId { Button("Open on the web") { openURL(account.environment.webURL.appending(path: "routines/runs/\(session)")) } }
                if run.routineKind == "once", run.routineId != nil {
                    Button(starting.contains(run.id) ? "Starting…" : unconfirmed.contains(run.id) ? "Start another run" : "Run again") { if unconfirmed.contains(run.id) { asksToRun = run } else { runAgain(run) } }.disabled(starting.contains(run.id))
                }
            }.font(.subheadline.weight(.medium)).buttonStyle(.borderless).foregroundStyle(Color(.accent)).padding(.leading, 18)
        }.padding(.vertical, 2).accessibilityElement(children: .contain).accessibilityIdentifier("activity-row")
    }

    private func load() async { await activity.load(workspace.api) }

    private func runAgain(_ run: ActivityRun) {
        guard let routine = run.routineId else { return }
        starting.insert(run.id)
        Task {
            defer { starting.remove(run.id) }
            do {
                let status = try await workspace.api.run(routine: routine)
                unconfirmed.remove(run.id)
                toasts.show(status == "queued" ? "Waiting to start" : status == "failed" ? "The run could not start" : "Started", isError: status == "failed")
            } catch let error as APIError {
                if case .refused = error {} else { unconfirmed.insert(run.id) }
                toasts.show(RoutineWords.error(error), isError: true)
            } catch {}
            await load()
        }
    }
}

struct RunView: View {
    let id: String
    @Environment(\.workspace) private var workspace
    @Environment(Pages.self) private var pages
    private var run: Loaded<RunDetail> { pages.detail(of: id) }

    var body: some View {
        LoadedView(loaded: run, what: "this run", reload: load) { run in
            List {
                Section {
                    LabeledContent("Status", value: plain(run.status))
                    if let start = run.startedAt { LabeledContent("Started", value: Words.moment(start)) }
                    if let start = run.startedAt, let end = run.completedAt { LabeledContent("Took", value: Words.length(end.timeIntervalSince(start))) }
                    if let summary = run.summary, !summary.isEmpty { MarkdownView(summary) }
                    if let code = run.failureCode { LabeledContent("Problem", value: plain(code)) }
                    if !run.documentsChanged.isEmpty { LabeledContent("Documents changed", value: "\(run.documentsChanged.count)") }
                }.listRowBackground(Color(.raised))
                if !run.steps.isEmpty {
                    Section("Steps") {
                        ForEach(run.steps) { step in
                            ForEach(step.runs) { one in
                                if one.hasTranscript { NavigationLink(value: Route.transcript(id: one.id, title: one.label)) { label(one) } } else { label(one) }
                            }
                            if step.runs.isEmpty { LabeledContent(plain(step.key), value: plain(step.status)) }
                        }
                    }.listRowBackground(Color(.raised))
                }
            }.refreshable { await load() }
        } skeleton: {
            SkeletonList("Loading this run") {
                Section {
                    ForEach(["Status", "Started", "Took"], id: \.self) { name in HStack { Text(name); Spacer(); Bone(.body, 90) } }
                    VStack(alignment: .leading, spacing: 2) { Bone(); Bone(); Bone(.body, 160) }
                }
                Section("Steps") {
                    ForEach(0..<3, id: \.self) { row in
                        HStack(alignment: .top, spacing: 10) {
                            BoneBlock(width: 8, height: 8, radius: 4).padding(.top, 7)
                            VStack(alignment: .leading, spacing: 2) { Bone(.body, [150, 190, 120][row]); Bone(.footnote, 100) }
                        }
                    }
                }
            }
        }.page().navigationTitle(run.value?.routineTitle ?? "Run").navigationBarTitleDisplayMode(.inline).task { await load() }
    }

    private func plain(_ code: String) -> String { let words = code.replacingOccurrences(of: "_", with: " "); return words.prefix(1).uppercased() + words.dropFirst() }

    private func label(_ step: RunDetail.StepRun) -> some View {
        HStack(alignment: .top, spacing: 10) {
            StatusDot(color: step.status == "succeeded" ? Color(.good) : step.failureCode != nil || step.status == "failed" ? Color(.bad) : Color(.unread)).padding(.top, 7)
            VStack(alignment: .leading, spacing: 2) {
                Text(step.label + (step.attempt > 1 ? ", try \(step.attempt)" : "")).fontWeight(.medium)
                Text([plain(step.status), step.startedAt.flatMap { start in step.completedAt.map { Words.length($0.timeIntervalSince(start)) } }].compactMap(\.self).joined(separator: ", ")).font(.footnote).foregroundStyle(Color(.textSecondary))
                if let summary = step.summary, !summary.isEmpty { Text(Markdown.preview(summary)).font(.subheadline).foregroundStyle(Color(.textSecondary)).lineLimit(3) }
            }
        }
    }
    private func load() async { await run.load { try await workspace.api.run(id) } }
}

struct TranscriptView: View {
    let stepRunId: String, title: String
    @Environment(\.workspace) private var workspace
    @State private var events: [SessionEvent] = []
    @State private var cursor: Int?
    @State private var first = Loaded<RunTranscript>()

    var body: some View {
        LoadedView(loaded: first, what: "this transcript", reload: load) { page in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    if page.unreadable { Text("Part of this transcript can't be read.").foregroundStyle(Color(.textSecondary)).padding(16) }
                    ForEach(Transcript.items(events)) { item in
                        switch item {
                        case .person(_, _, let text, _): block("Task", text, Color(.surface))
                        case .agent(_, let text, _): block("Agent", text, .clear)
                        case .steps(_, let names, let failed): StepsLine(names: names, failed: failed)
                        case .note(_, let text), .decided(_, let text): Text(text).font(.footnote).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 16)
                        }
                    }
                    if events.isEmpty, !page.unreadable { Text("Nothing was written down for this step.").foregroundStyle(Color(.textSecondary)).padding(16) }
                    if cursor != nil { ProgressView().frame(maxWidth: .infinity).id(cursor).onAppear { Task { await more() } } }
                }.padding(.vertical, 12)
            }
        } skeleton: {
            Skeleton("Loading this transcript") {
                VStack(alignment: .leading, spacing: 32) {
                    ForEach([2, 4, 3], id: \.self) { lines in
                        VStack(alignment: .leading, spacing: 6) { Bone(.footnote, 50); ForEach(0..<lines, id: \.self) { Bone(.body, $0 == lines - 1 ? 180 : nil) } }
                    }
                    Spacer(minLength: 0)
                }.padding(16).padding(.vertical, 12)
            }
        }.page().navigationTitle(title).navigationBarTitleDisplayMode(.inline).task { await load() }
    }

    private func block(_ who: String, _ text: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) { Text(who).font(.footnote.weight(.bold)).foregroundStyle(Color(.textSecondary)); MarkdownView(text) }
            .foregroundStyle(Color(.textPrimary)).padding(16).frame(maxWidth: .infinity, alignment: .leading).background(color)
    }
    private func load() async {
        await first.load { try await workspace.api.transcript(stepRun: stepRunId) }
        if let page = first.value { events = page.events; cursor = page.nextCursor }
    }
    private func more() async {
        guard let asked = cursor, let page = try? await workspace.api.transcript(stepRun: stepRunId, cursor: asked), cursor == asked else { return }
        let known = Set(events.map(\.seq))
        events += page.events.filter { !known.contains($0.seq) }
        cursor = page.nextCursor
    }
}
