import DraftKit
import SwiftUI

enum RoutineWords {
    static func error(_ error: Error) -> String {
        guard let error = error as? APIError else { return "Could not save this. Try again." }
        if error == .offline { return "You are offline." }
        guard case .refused(let code, _, let message, let field) = error else { return "Draft could not confirm it was saved." }
        switch code {
        case "codex_not_connected", "codex_needs_reconnect": return "Connect Codex for routines first."
        case "claude_not_connected", "claude_needs_reconnect": return "Connect Claude Code for routines first."
        case "forbidden": return "You can't change routines in this workspace."
        case "already_running": return "This routine is already running."
        case "codex_login_busy": return "Another Codex run is using the login. Try again when it finishes."
        case "run_failed": return "The run could not start. Try again."
        case "not_found": return "This routine no longer exists."
        default: break
        }
        switch field?.split(separator: ".").last.map(String.init) {
        case "title": return "Enter a name for this routine."
        case "prompt": return "Describe what the routine should do."
        case "time": return "Enter a valid time."
        case "timezone": return "Choose a valid timezone."
        case "harness": return "Choose an agent."
        case "model": return "Choose a model."
        case "when", "schedule", "events": return "Choose when it runs again."
        case "limit": return "This workspace has reached its limit of routines."
        default: return message ?? "Could not save this. Try again."
        }
    }
    static func last(_ routine: Routine) -> String? {
        guard let run = routine.lastRun else { return nil }
        let state = ["succeeded", "completed"].contains(run.status) ? "Worked" : ["failed", "timed_out", "cancelled"].contains(run.status) ? "Failed" : "Running"
        return run.completedAt.map { "\(state) \(Words.ago($0))" } ?? state
    }
}

struct RoutinesView: View {
    @Environment(\.workspace) private var workspace
    @Environment(Toasts.self) private var toasts
    @Environment(Pages.self) private var pages
    @State private var isCreating = false
    private var routines: Loaded<RoutinesResponse> { pages.routines }

    var body: some View {
        LoadedView(loaded: routines, what: "routines", reload: load) { answer in
            List {
                if answer.routines.isEmpty { Text("No routines yet.").foregroundStyle(Color(.textSecondary)).listRowBackground(Color.clear) }
                ForEach(pages.shownRoutines) { routine in
                    HStack {
                        NavigationLink(value: Route.routine(routine.id)) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(routine.title).fontWeight(.semibold)
                                Text(routine.scheduleDescription).font(.subheadline).foregroundStyle(Color(.textSecondary))
                                if routine.needsReconnect { Text("Needs a connection").font(.footnote).foregroundStyle(Color(.bad)) }
                                else if let last = RoutineWords.last(routine) { Text(last).font(.footnote).foregroundStyle(Color(.textSecondary)) }
                            }
                        }.accessibilityIdentifier("routine-\(routine.title)")
                        if routine.kind != "once" {
                            Toggle(routine.title, isOn: Binding(get: { routine.enabled }, set: { turn(routine, $0) })).labelsHidden().disabled(!(routine.canEdit ?? answer.canEdit)).tint(Color(.good))
                        }
                    }.listRowBackground(Color(.raised))
                }
            }.refreshable { await load() }
        } skeleton: {
            SkeletonList("Loading routines") {
                ForEach(0..<6, id: \.self) { row in
                    HStack {
                        VStack(alignment: .leading, spacing: 3) { Bone(.body, [150, 200, 120][row % 3]); Bone(.subheadline, 130); Bone(.footnote, 100) }
                        Spacer()
                        BoneBlock(width: 50, height: 30, radius: 15)
                    }
                }
            }
        }
        .page().navigationTitle("Routines")
        .toolbar { if routines.value?.canEdit == true { Button { isCreating = true; Analytics.track(.routineSetupStarted) } label: { Image(systemName: "plus") }.accessibilityLabel("New routine").accessibilityIdentifier("new-routine") } }
        .sheet(isPresented: $isCreating) { RoutineForm(routine: nil, agents: routines.value?.agents, connected: routines.value?.connectedProviders) { await load() }.environment(\.openWorkspace, workspace).environment(toasts) }
        .task { await load() }
    }

    private func load() async { await pages.loadRoutines() }

    private func turn(_ routine: Routine, _ isOn: Bool) {
        Task {
            do { try await pages.turn(routine.id, to: isOn) } catch {
                toasts.show(RoutineWords.error(error), isError: true)
                // The answer may be lost and not the save, so the server says where the switch is.
                await load()
            }
        }
    }
}

struct RoutineView: View {
    let id: String
    @Environment(\.workspace) private var workspace
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss
    @Environment(Account.self) private var account
    @Environment(Toasts.self) private var toasts
    @Environment(Pages.self) private var pages
    /// The saved list can be older than this routine, so only a fresh one can say that it is gone.
    @State private var isGone = false
    /// Keeps the page as it was while it closes.
    @State private var deleted: Routine?
    @State private var isEditing = false
    @State private var asksToDelete = false
    /// The answer to a start was lost. It may be running, so another start needs a clear yes.
    @State private var isUnconfirmed = false
    @State private var asksToRunAgain = false
    @State private var isStarting = false

    var body: some View {
        LoadedView(loaded: pages.routines, what: "this routine", reload: load) { answer in
            if let routine = pages.shownRoutines.first(where: { $0.id == id }) ?? deleted { details(routine, canEdit: routine.canEdit ?? answer.canEdit) }
            else if isGone { ContentUnavailableView("This routine no longer exists", systemImage: "clock.badge.xmark") }
            else if pages.routines.error != nil { ScrollView { Failed(text: "Could not load this routine.", retry: load) } }
            else { bones }
        } skeleton: { bones }
        .page().navigationTitle("Routine").navigationBarTitleDisplayMode(.inline).task { await load() }
    }

    private var bones: some View {
        SkeletonList("Loading this routine") {
            Section { VStack(alignment: .leading, spacing: 6) { Bone(.title2, 220); Bone(.body, 150); Bone(.subheadline, 130) }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16)) }
            Section { Bone(.body, 80) }
            Section("What it does") { VStack(alignment: .leading, spacing: 2) { Bone(); Bone(); Bone(.body, 190) } }
            Section("Agent") { HStack { Text("Runs on"); Spacer(); Bone(.body, 110) } }
        }
    }

    private func details(_ routine: Routine, canEdit: Bool) -> some View {
        let runs = pages.runs(of: id)
        let settings = routine.agent.map { ($0.prompt, $0.harness, $0.model) } ?? routine.builtIn.map { ($0.prompt, $0.harness, $0.model) }
        return List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(routine.title).font(.title2.bold())
                    Text(routine.scheduleDescription).foregroundStyle(Color(.textSecondary))
                    if let next = routine.nextRunAt, routine.enabled { Text("Next: \(Words.moment(next))").font(.subheadline).foregroundStyle(Color(.textSecondary)) }
                }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
            }
            if canEdit {
                Section {
                    if isUnconfirmed { Text("Draft could not confirm the start. It may be running.").font(.subheadline).foregroundStyle(Color(.bad)) }
                    Button(isStarting ? "Starting…" : isUnconfirmed ? "Start another run" : routine.firedAt != nil ? "Run again" : "Run now") { if isUnconfirmed { asksToRunAgain = true } else { run() } }.disabled(isStarting).accessibilityIdentifier("run-now")
                }.listRowBackground(Color(.raised))
            }
            if let (prompt, harness, model) = settings {
                Section("What it does") { MarkdownView(prompt) }.listRowBackground(Color(.raised))
                Section("Agent") {
                    LabeledContent("Runs on", value: RoutineAgents.label(harness: harness, model: model))
                    if let agent = routine.agent {
                        if let steps = agent.steps, !steps.isEmpty { LabeledContent("Steps", value: "\(steps.count)") }
                        let access = [agent.canReadGmail == true ? "Gmail" : nil, agent.canEditDrive == true ? "Google Drive" : nil, agent.canUseCalendar == true ? "Calendar" : nil, agent.canNotify == true ? "Messages to teammates" : nil].compactMap(\.self)
                        if !access.isEmpty { LabeledContent("Can use", value: access.joined(separator: ", ")) }
                        if let name = agent.createdByName { LabeledContent("Made by", value: name) }
                    }
                }.listRowBackground(Color(.raised))
            } else if !routine.routineDescription.isEmpty { Section("What it does") { Text(routine.routineDescription) }.listRowBackground(Color(.raised)) }
            if routine.agent != nil {
                Section("Past runs") {
                    if runs.value?.rows.isEmpty == true { Text("No runs yet.").foregroundStyle(Color(.textSecondary)) }
                    if runs.value == nil {
                        if runs.error != nil { Button("Could not load past runs. Try again") { Task { await loadRuns() } } }
                        else {
                            Skeleton("Loading past runs") {
                                HStack(alignment: .top, spacing: 10) {
                                    BoneBlock(width: 8, height: 8, radius: 4).padding(.top, 7)
                                    VStack(alignment: .leading, spacing: 2) { Bone(.body, 130); Bone(.subheadline) }
                                }
                            }
                        }
                    }
                    ForEach(runs.value?.rows ?? []) { run in
                        Button { openURL(account.environment.webURL.appending(path: "routines/runs/\(run.id)")) } label: {
                            HStack(alignment: .top, spacing: 10) {
                                StatusDot(color: run.status == "failed" ? Color(.bad) : run.endedAt == nil ? Color(.unread) : Color(.good)).padding(.top, 7)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(Words.moment(run.startedAt)).fontWeight(.medium)
                                    if let text = run.result ?? run.skipReason { Text(Markdown.preview(text)).font(.subheadline).foregroundStyle(Color(.textSecondary)).lineLimit(2) }
                                }
                                Spacer()
                                Image(systemName: "arrow.up.right").font(.footnote).foregroundStyle(Color(.textSecondary)).accessibilityLabel("Opens the web")
                            }.foregroundStyle(Color(.textPrimary))
                        }
                    }
                    if runs.value?.hasMore == true { Button("Show older runs") { Task { await moreRuns() } } }
                }.listRowBackground(Color(.raised))
            }
            if canEdit, routine.agent != nil {
                Section { Button("Delete routine", role: .destructive) { asksToDelete = true } }.listRowBackground(Color(.raised))
            }
        }
        .refreshable { await load() }
        .toolbar { if canEdit, routine.agent != nil, routine.editable == "full", routine.kind != "once" { Button("Edit") { isEditing = true }.accessibilityIdentifier("edit-routine") } }
        .sheet(isPresented: $isEditing) { RoutineForm(routine: routine, connected: pages.routines.value?.connectedProviders) { await load() }.environment(\.openWorkspace, workspace).environment(toasts) }
        .confirmationDialog("Delete “\(routine.title)”?", isPresented: $asksToDelete, titleVisibility: .visible) { Button("Delete", role: .destructive, action: delete) } message: { Text("Its past runs go too.") }
        .confirmationDialog("Start another run?", isPresented: $asksToRunAgain, titleVisibility: .visible) { Button("Start another run", action: run) } message: { Text("The first one may still run, so the work can happen twice.") }
    }

    private func load() async {
        let didLoad = await pages.routines.load { try await workspace.api.routines() }
        let routine = pages.shownRoutines.first { $0.id == id }
        if didLoad { isGone = routine == nil }
        if routine?.agent != nil { await loadRuns() }
    }

    private func loadRuns() async {
        await pages.runs(of: id).load {
            let first = try await workspace.api.runs(routine: id)
            return .init(rows: first, hasMore: first.count >= 20)
        }
    }

    private func moreRuns() async {
        let runs = pages.runs(of: id)
        guard let last = runs.value?.rows.last, let more = try? await workspace.api.runs(routine: id, before: last), let shown = runs.value?.rows else { return toasts.show("Could not load older runs.", isError: true) }
        let known = Set(shown.map(\.id))
        runs.set(.init(rows: shown + more.filter { !known.contains($0.id) }, hasMore: more.count >= 20))
    }

    private func run() {
        isStarting = true
        Task {
            defer { isStarting = false }
            do {
                let status = try await workspace.api.run(routine: id)
                isUnconfirmed = false
                toasts.show(status == "queued" ? "Waiting to start" : status == "failed" ? "The run could not start" : "Started", isError: status == "failed")
            } catch let error as APIError {
                if case .refused = error {} else if error != .signedOut { isUnconfirmed = true }
                toasts.show(RoutineWords.error(error), isError: true)
            } catch {}
            await load()
        }
    }

    private func delete() {
        Task { do { try await workspace.api.delete(routine: id); deleted = pages.shownRoutines.first { $0.id == id }; pages.forget(routine: id); dismiss(); toasts.show("Routine deleted") } catch { toasts.show(RoutineWords.error(error), isError: true) } }
    }
}

struct RoutineForm: View {
    let routine: Routine?
    var agents: [String: String]?
    /// The tools with a live connection. Nil means unknown, so every trigger is offered.
    var connected: [String]?
    let onSaved: () async -> Void
    @Environment(\.workspace) private var workspace
    @Environment(\.dismiss) private var dismiss
    @Environment(Toasts.self) private var toasts
    @State private var title: String
    @State private var prompt: String
    @State private var harness: String
    @State private var model: String?
    @State private var isOnSchedule: Bool
    @State private var events: [String]
    @State private var preset: String
    @State private var time: Date
    @State private var weekday: String
    @State private var timezone: String
    @State private var isSaving = false
    @State private var problem: String?
    @State private var isUnconfirmed = false

    private static let presets = [("hourly", "Every hour"), ("daily", "Every day"), ("weekdays", "Weekdays"), ("weekly", "Every week")]
    private static let weekdays = [("mon", "Monday"), ("tue", "Tuesday"), ("wed", "Wednesday"), ("thu", "Thursday"), ("fri", "Friday"), ("sat", "Saturday"), ("sun", "Sunday")]

    init(routine: Routine?, agents: [String: String]? = nil, connected: [String]? = nil, onSaved: @escaping () async -> Void) {
        self.routine = routine
        self.onSaved = onSaved
        self.agents = agents
        self.connected = connected
        _title = State(initialValue: routine?.title ?? "")
        _prompt = State(initialValue: routine?.agent?.prompt ?? "")
        _harness = State(initialValue: routine?.agent?.harness ?? "claude")
        _model = State(initialValue: routine?.agent?.model)
        _isOnSchedule = State(initialValue: routine?.kind != "event")
        _events = State(initialValue: routine?.agent?.events ?? [])
        _preset = State(initialValue: routine.map { $0.kind == "event" || Self.keepsSchedule($0) ? "daily" : $0.preset } ?? "daily")
        _weekday = State(initialValue: routine?.weekday ?? "mon")
        // A routine on triggers has a placeholder schedule in UTC, which nobody chose.
        let chosen = routine?.kind == "event" ? nil : routine
        _timezone = State(initialValue: chosen?.timezone ?? TimeZone.current.identifier)
        let parts = (chosen?.time ?? "09:00").split(separator: ":").compactMap { Int($0) }
        _time = State(initialValue: Calendar.current.date(bySettingHour: parts.first ?? 9, minute: parts.count > 1 ? parts[1] : 0, second: 0, of: .now) ?? .now)
    }

    private var clock: String { let parts = Calendar.current.dateComponents([.hour, .minute], from: time); return String(format: "%02d:%02d", parts.hour ?? 9, parts.minute ?? 0) }
    private var usesTime: Bool { ["daily", "weekdays", "weekly"].contains(preset) }
    private var schedule: RoutineSchedule { RoutineSchedule(preset: preset, time: usesTime ? clock : nil, weekday: preset == "weekly" ? weekday : nil, timezone: timezone) }
    /// A schedule the phone cannot show, such as a cron. It stays as it is, unless the routine moves to triggers.
    private static func keepsSchedule(_ routine: Routine) -> Bool { !presets.contains { $0.0 == routine.preset } }
    private var keepsSchedule: Bool { routine.map { Self.keepsSchedule($0) && $0.kind != "event" } ?? false }
    private var start: RoutineStart { !isOnSchedule ? .events(events) : keepsSchedule ? oldStart ?? .schedule(schedule) : .schedule(schedule) }
    private var oldStart: RoutineStart? {
        guard let routine else { return nil }
        if routine.kind == "event" { return .events(routine.agent?.events ?? []) }
        return .schedule(RoutineSchedule(preset: routine.preset, time: ["daily", "weekdays", "weekly"].contains(routine.preset) ? routine.time : nil, weekday: routine.preset == "weekly" ? routine.weekday : nil, timezone: routine.timezone))
    }
    private var offered: (triggers: [RoutineTriggers.Trigger], missing: [String]) { RoutineTriggers.offered(connected: connected, picked: events) }
    private var whenFooter: String? {
        if isOnSchedule { return keepsSchedule ? "Change this schedule on the web." : nil }
        let connect = offered.missing.isEmpty ? nil : "To use more triggers, connect \(offered.missing.formatted(.list(type: .or))) in More, Connections."
        let none = events.isEmpty ? "With no trigger picked, it runs only when someone presses Run now." : nil
        return [none, connect].compactMap(\.self).joined(separator: "\n\n")
    }
    /// A new agent resets steps, tools and effort, and a new model resets effort. The phone cannot show those, so the web does it.
    private var modelIsFixed: Bool { routine?.agent?.reasoningEffort != nil || routine?.agent?.steps?.isEmpty == false }
    private var models: [RoutineAgents.Model] {
        let known = RoutineAgents.all.first { $0.id == harness }?.models ?? []
        guard let model, !known.contains(where: { $0.alias == model }) else { return known }
        return known + [RoutineAgents.Model(alias: model, label: model)]
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") { TextField("Weekly summary", text: $title).accessibilityIdentifier("routine-title") }
                Section("What should it do?") { TextField("Tell the agent what to do each time", text: $prompt, axis: .vertical).lineLimit(5...16).accessibilityIdentifier("routine-prompt") }
                Section {
                    Picker("When it runs", selection: $isOnSchedule) { Text("On a schedule").tag(true); Text("On a trigger").tag(false) }.pickerStyle(.segmented).accessibilityIdentifier("routine-start")
                    if !isOnSchedule {
                        ForEach(offered.triggers) { trigger in
                            Toggle(trigger.label, isOn: Binding { events.contains(trigger.id) } set: { isOn in
                                events.removeAll { $0 == trigger.id }
                                if isOn { events.append(trigger.id) }
                            }).tint(Color(.good)).accessibilityIdentifier("trigger-\(trigger.id)")
                        }
                    } else if !keepsSchedule {
                        Picker("How often", selection: $preset) { ForEach(Self.presets, id: \.0) { Text($0.1).tag($0.0) } }
                        if preset == "weekly" { Picker("Day", selection: $weekday) { ForEach(Self.weekdays, id: \.0) { Text($0.1).tag($0.0) } } }
                        if usesTime { DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute) }
                        Picker("Timezone", selection: $timezone) { ForEach(Array(Set(TimeZone.knownTimeZoneIdentifiers + ["UTC", timezone])).sorted(), id: \.self) { Text($0.replacingOccurrences(of: "_", with: " ")).tag($0) } }.pickerStyle(.navigationLink)
                    } else { LabeledContent("Runs", value: routine?.scheduleDescription ?? "") }
                } header: { Text("When") } footer: { if let whenFooter, !whenFooter.isEmpty { Text(whenFooter) } }
                Section {
                    if routine == nil { Picker("Agent", selection: $harness) { ForEach(RoutineAgents.all) { Text($0.label).tag($0.id) } } }
                    else { LabeledContent("Agent", value: RoutineAgents.all.first { $0.id == harness }?.label ?? harness) }
                    if let status = agents?[harness], status != "connected" { Text(harness == "codex" ? "Connect Codex for routines on a computer first." : "Connect Claude Code for routines on a computer first.").font(.subheadline).foregroundStyle(Color(.bad)) }
                    if modelIsFixed { LabeledContent("Model", value: models.first { $0.alias == model }?.label ?? "Default") }
                    else { Picker("Model", selection: $model) { ForEach(models, id: \.self) { Text($0.label).tag($0.alias) } } }
                } footer: {
                    Text(routine == nil ? "It can read your context and \(RoutineAgents.alwaysOn(harness)). Add tools, such as Gmail or web search, on the web." : "Change the agent, its tools and its steps on the web.")
                }
            }
            .page().navigationTitle(routine == nil ? "New routine" : "Edit routine").navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .top, spacing: 0) {
                if let problem {
                    Text(problem).font(.subheadline).foregroundStyle(Color(.bad)).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.vertical, 10).background(Color(.background)).accessibilityIdentifier("routine-problem")
                }
            }
            .onChange(of: harness) { model = nil }
            .interactiveDismissDisabled(isSaving)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving { ProgressView() } else { Button(isUnconfirmed ? "Create another" : routine == nil ? "Create" : "Save", action: save).disabled(title.trimmingCharacters(in: .whitespaces).isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("save-routine") }
                }
            }
        }.tint(Color(.accent))
    }

    private func save() {
        let title = title.trimmingCharacters(in: .whitespaces), prompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        isSaving = true
        problem = nil
        Task {
            defer { isSaving = false }
            do {
                if let routine {
                    var change: [String: JSONValue] = [:]
                    if title != routine.title { change["title"] = .string(title) }
                    if prompt != routine.agent?.prompt { change["prompt"] = .string(prompt) }
                    if model != routine.agent?.model { change["model"] = model.map(JSONValue.string) ?? .null }
                    if let oldStart, let when = try start.change(from: oldStart, oldEvents: routine.agent?.events ?? []) { change["when"] = when }
                    if !change.isEmpty { _ = try await workspace.api.update(routine: routine.id, change) }
                } else { _ = try await workspace.api.create(NewRoutine(title: title, prompt: prompt, harness: harness, model: model, when: start)) }
                await onSaved()
                dismiss()
                toasts.show(routine == nil ? "Routine created" : "Saved")
            } catch is CancellationError {} catch {
                problem = RoutineWords.error(error)
                if routine == nil, (error as? APIError)?.mayHaveSaved == true { isUnconfirmed = true; problem = "Draft could not confirm it was made. Check the list before you create it again." }
                await onSaved()
            }
        }
    }
}
