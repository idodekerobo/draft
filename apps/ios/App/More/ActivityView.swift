import DraftKit
import SwiftUI

private extension ActivityRun.State {
    var color: Color { switch self { case .running: Color(.unread); case .succeeded: Color(.good); case .failed: Color(.bad) } }
}

struct ActivityView: View {
    @Environment(\.workspace) private var workspace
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
        // A context update always has a page of steps and changed documents. Any other run has one only when it has steps.
        let route = run.kind == "synthesis" || (run.stepCount ?? 0) > 0 ? Route.run(run.id) : .record(RunRecord(run))
        return VStack(alignment: .leading, spacing: 6) {
            NavigationLink(value: route) {
                HStack(alignment: .top, spacing: 10) {
                    StatusDot(color: run.state.color).padding(.top, 7)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(run.headline).fontWeight(.semibold)
                        Text([Words.moment(run.startedAt ?? run.createdAt), length].compactMap(\.self).joined(separator: ", ")).font(.footnote).foregroundStyle(Color(.textSecondary))
                        Text(Markdown.preview(run.resultText)).font(.subheadline).foregroundStyle(run.state == .failed ? Color(.bad) : Color(.textSecondary)).lineLimit(3)
                    }
                }
            }.accessibilityIdentifier("activity-\(run.headline)")
            if run.routineKind == "once", run.routineId != nil {
                Button(starting.contains(run.id) ? "Starting…" : unconfirmed.contains(run.id) ? "Start another run" : "Run again") { if unconfirmed.contains(run.id) { asksToRun = run } else { runAgain(run) } }.disabled(starting.contains(run.id))
                    .font(.subheadline.weight(.medium)).buttonStyle(.borderless).foregroundStyle(Color(.accent)).padding(.leading, 18)
            }
        }.padding(.vertical, 2)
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
                    if !run.documentsChanged.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Documents changed")
                            ForEach(run.documentsChanged, id: \.self) { Text($0).font(.footnote).foregroundStyle(Color(.textSecondary)) }
                        }
                    }
                }.listRowBackground(Color(.raised))
                if !run.steps.isEmpty {
                    Section("Steps") {
                        ForEach(run.steps) { step in
                            ForEach(step.runs) { one in
                                if one.hasTranscript { NavigationLink(value: Route.transcript(id: one.id, title: name(one, of: step))) { label(one, of: step) } } else { label(one, of: step) }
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

    /// A step that runs once works on no item, so it has no label of its own.
    private func name(_ run: RunDetail.StepRun, of step: RunDetail.Step) -> String { run.label.isEmpty ? plain(step.key) : run.label }

    private func label(_ step: RunDetail.StepRun, of parent: RunDetail.Step) -> some View {
        HStack(alignment: .top, spacing: 10) {
            StatusDot(color: step.status == "succeeded" ? Color(.good) : step.failureCode != nil || step.status == "failed" ? Color(.bad) : Color(.unread)).padding(.top, 7)
            VStack(alignment: .leading, spacing: 2) {
                Text(name(step, of: parent) + (step.attempt > 1 ? ", try \(step.attempt)" : "")).fontWeight(.medium)
                Text([plain(step.status), step.startedAt.flatMap { start in step.completedAt.map { Words.length($0.timeIntervalSince(start)) } }].compactMap(\.self).joined(separator: ", ")).font(.footnote).foregroundStyle(Color(.textSecondary))
                if let summary = step.summary, !summary.isEmpty { Text(Markdown.preview(summary)).font(.subheadline).foregroundStyle(Color(.textSecondary)).lineLimit(3) }
            }
        }
    }
    private func load() async { await run.load { try await workspace.api.run(id) } }
}

/// A run that streams to a session: what it was, how it ended, and its transcript from the start.
struct RunRecordView: View {
    let run: RunRecord
    @Environment(\.workspace) private var workspace
    @Environment(\.openURL) private var openURL
    @Environment(Account.self) private var account

    var body: some View {
        Group {
            if let session = run.sessionId {
                TranscriptPages(header: header) { cursor in
                    let page = try await workspace.api.view(session: session, after: cursor ?? 0, state: false).page
                    return RunTranscript(events: page.events, nextCursor: page.hasNewer ? page.readThrough : nil, unreadable: false)
                }
            } else {
                ScrollView { header; Text("Draft keeps no transcript for this kind of run.").font(.subheadline).foregroundStyle(Color(.textSecondary)).padding(16).frame(maxWidth: .infinity, alignment: .leading) }
            }
        }
        .page().navigationTitle(run.title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if run.isRoutine, let session = run.sessionId {
                Button { openURL(account.environment.webURL.appending(path: "routines/runs/\(session)")) } label: { Image(systemName: "safari") }.accessibilityLabel("Open on the web")
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) { StatusDot(color: run.state.color); Text(run.status).fontWeight(.semibold) }.accessibilityElement(children: .combine).accessibilityIdentifier("run-status")
                Text([Words.moment(run.startedAt), run.endedAt.map { Words.length($0.timeIntervalSince(run.startedAt)) }].compactMap(\.self).joined(separator: ", ")).font(.footnote).foregroundStyle(Color(.textSecondary))
            }
            if let result = run.result, !result.isEmpty { MarkdownView(result) }
            if run.state == .running { Text("It was still running when this list loaded. Pull down for newer steps.").font(.footnote).foregroundStyle(Color(.textSecondary)) }
        }
        .foregroundStyle(Color(.textPrimary)).padding(16).frame(maxWidth: .infinity, alignment: .leading).background(Color(.raised))
    }
}

struct TranscriptView: View {
    let stepRunId: String, title: String
    @Environment(\.workspace) private var workspace
    var body: some View {
        TranscriptPages(header: EmptyView()) { try await workspace.api.transcript(stepRun: stepRunId, cursor: $0) }
            .page().navigationTitle(title).navigationBarTitleDisplayMode(.inline)
    }
}

/// A transcript from its start, a page at a time, under what the caller already knows about it.
private struct TranscriptPages<Header: View>: View {
    let header: Header
    let page: (_ cursor: Int?) async throws -> RunTranscript
    @State private var events: [SessionEvent] = []
    @State private var cursor: Int?
    @State private var restFailed = false
    @State private var first = Loaded<RunTranscript>()
    private var isOffline: Bool { (first.error as? APIError) == .offline }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 4) {
                header
                if let start = first.value {
                    if start.unreadable { Text("Part of this transcript can't be read.").foregroundStyle(Color(.textSecondary)).padding(16) }
                    ForEach(Transcript.items(events, showsSubjects: true)) { item in
                        switch item {
                        case .person(_, let author, let text, _): block(author ?? "Task", text, Color(.surface))
                        case .agent(_, let text, _): block("Agent", text, .clear)
                        case .steps(_, let names, let failed): StepsLine(names: names, failed: failed)
                        case .note(_, let text), .decided(_, let text): Text(text).font(.footnote).foregroundStyle(Color(.textSecondary)).padding(.horizontal, 16)
                        }
                    }
                    if events.isEmpty, !start.unreadable { Text("Nothing was written down for this run.").foregroundStyle(Color(.textSecondary)).padding(16) }
                    if restFailed { Button("Could not load the rest. Try again") { restFailed = false; Task { await more() } }.font(.subheadline.weight(.medium)).foregroundStyle(Color(.accent)).padding(16) }
                    else if cursor != nil { ProgressView().frame(maxWidth: .infinity).padding(8).id(cursor).onAppear { Task { await more() } } }
                } else if let error = first.error {
                    if case .refused(_, 404, _, _)? = error as? APIError { Text("This transcript no longer exists.").foregroundStyle(Color(.textSecondary)).padding(16) }
                    else { Failed(text: isOffline ? "You need a connection to see this transcript." : "Could not load this transcript.", retry: load).frame(maxWidth: .infinity) }
                } else {
                    Skeleton("Loading this transcript") {
                        VStack(alignment: .leading, spacing: 32) {
                            ForEach([2, 4, 3], id: \.self) { lines in
                                VStack(alignment: .leading, spacing: 6) { Bone(.footnote, 50); ForEach(0..<lines, id: \.self) { Bone(.body, $0 == lines - 1 ? 180 : nil) } }
                            }
                        }.padding(16)
                    }
                }
            }.padding(.bottom, 12)
        }
        .refreshable { await load() }
        .safeAreaInset(edge: .top, spacing: 0) { OfflineLine(isOffline: isOffline && first.value != nil) }
        .task { if first.value == nil { await load() } }
    }

    private func block(_ who: String, _ text: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 6) { Text(who).font(.footnote.weight(.bold)).foregroundStyle(Color(.textSecondary)); MarkdownView(text) }
            .foregroundStyle(Color(.textPrimary)).padding(16).frame(maxWidth: .infinity, alignment: .leading).background(color)
    }
    private func load() async {
        guard await first.load({ try await page(nil) }), let start = first.value else { return }
        events = start.events; cursor = start.nextCursor; restFailed = false
    }
    private func more() async {
        guard let asked = cursor else { return }
        do {
            let next = try await page(asked)
            guard cursor == asked else { return }
            let known = Set(events.map(\.seq))
            events += next.events.filter { !known.contains($0.seq) }
            cursor = next.nextCursor
        } catch is CancellationError {} catch { if cursor == asked { restFailed = true } }
    }
}
