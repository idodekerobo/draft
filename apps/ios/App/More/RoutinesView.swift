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
    @State private var routines = Loaded<RoutinesResponse>()
    @State private var isCreating = false
    @State private var busy: Set<String> = []

    var body: some View {
        LoadedView(loaded: routines, what: "routines", reload: load) { answer in
            List {
                if answer.routines.isEmpty { Text("No routines yet.").foregroundStyle(Color(.textSecondary)).listRowBackground(Color.clear) }
                ForEach(answer.routines) { routine in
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
                            Toggle(routine.title, isOn: Binding(get: { routine.enabled }, set: { turn(routine, $0) })).labelsHidden().disabled(!(routine.canEdit ?? answer.canEdit) || busy.contains(routine.id)).tint(Color(.good))
                        }
                    }.listRowBackground(Color(.raised))
                }
            }.refreshable { await load() }
        }
        .page().navigationTitle("Routines")
        .toolbar { if routines.value?.canEdit == true { Button { isCreating = true; Analytics.track(.routineSetupStarted) } label: { Image(systemName: "plus") }.accessibilityLabel("New routine").accessibilityIdentifier("new-routine") } }
        .sheet(isPresented: $isCreating) { RoutineForm(routine: nil, agents: routines.value?.agents) { await load() }.environment(\.openWorkspace, workspace).environment(toasts) }
        .task { await load() }
    }

    private func load() async { await routines.load { try await workspace.api.routines() } }

    private func turn(_ routine: Routine, _ isOn: Bool) {
        busy.insert(routine.id)
        Task {
            defer { busy.remove(routine.id) }
            do {
                let saved = try await workspace.api.update(routine: routine.id, ["enabled": .bool(isOn)])
                if var answer = routines.value, let index = answer.routines.firstIndex(where: { $0.id == saved.id }) { answer.routines[index] = saved; routines.set(answer) }
            } catch { toasts.show(RoutineWords.error(error), isError: true) }
            await load()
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
    @State private var routine = Loaded<(routine: Routine?, canEdit: Bool)>()
    @State private var runs: [Routine.Run] = []
    @State private var hasMoreRuns = false
    @State private var isEditing = false
    @State private var asksToDelete = false
    /// The answer to a start was lost. It may be running, so another start needs a clear yes.
    @State private var isUnconfirmed = false
    @State private var asksToRunAgain = false
    @State private var isStarting = false

    var body: some View {
        LoadedView(loaded: routine, what: "this routine", reload: load) { answer in
            if let routine = answer.routine { details(routine, canEdit: answer.canEdit) } else { ContentUnavailableView("This routine no longer exists", systemImage: "clock.badge.xmark") }
        }
        .page().navigationTitle("Routine").navigationBarTitleDisplayMode(.inline).task { await load() }
    }

    private func details(_ routine: Routine, canEdit: Bool) -> some View {
        let settings = routine.agent.map { ($0.prompt, $0.harness, $0.model) } ?? routine.builtIn.map { ($0.prompt, $0.harness, $0.model) }
        return List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(routine.title).font(.title2.bold())
                    Text(routine.scheduleDescription).foregroundStyle(Color(.textSecondary))
                    if let next = routine.nextRunAt, routine.enabled { Text("Next: \(Words.moment(next))").font(.subheadline).foregroundStyle(Color(.textSecondary)) }
                }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 0, trailing: 4))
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
                    if runs.isEmpty { Text("No runs yet.").foregroundStyle(Color(.textSecondary)) }
                    ForEach(runs) { run in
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
                    if hasMoreRuns { Button("Show older runs") { Task { await moreRuns() } } }
                }.listRowBackground(Color(.raised))
            }
            if canEdit, routine.agent != nil {
                Section { Button("Delete routine", role: .destructive) { asksToDelete = true } }.listRowBackground(Color(.raised))
            }
        }
        .refreshable { await load() }
        .toolbar { if canEdit, routine.agent != nil, routine.editable == "full", routine.kind != "once" { Button("Edit") { isEditing = true }.accessibilityIdentifier("edit-routine") } }
        .sheet(isPresented: $isEditing) { RoutineForm(routine: routine) { await load() }.environment(\.openWorkspace, workspace).environment(toasts) }
        .confirmationDialog("Delete “\(routine.title)”?", isPresented: $asksToDelete, titleVisibility: .visible) { Button("Delete", role: .destructive, action: delete) } message: { Text("Its past runs go too.") }
        .confirmationDialog("Start another run?", isPresented: $asksToRunAgain, titleVisibility: .visible) { Button("Start another run", action: run) } message: { Text("The first one may still run, so the work can happen twice.") }
    }

    private func load() async {
        await routine.load {
            let answer = try await workspace.api.routines()
            let found = answer.routines.first { $0.id == id }
            return (found, found?.canEdit ?? answer.canEdit)
        }
        guard routine.value?.routine?.agent != nil, let first = try? await workspace.api.runs(routine: id) else { return }
        runs = first
        hasMoreRuns = first.count >= 20
    }

    private func moreRuns() async {
        guard let last = runs.last, let more = try? await workspace.api.runs(routine: id, before: last) else { return toasts.show("Could not load older runs.", isError: true) }
        let known = Set(runs.map(\.id))
        runs += more.filter { !known.contains($0.id) }
        hasMoreRuns = more.count >= 20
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
        Task { do { try await workspace.api.delete(routine: id); dismiss(); toasts.show("Routine deleted") } catch { toasts.show(RoutineWords.error(error), isError: true) } }
    }
}

struct RoutineForm: View {
    let routine: Routine?
    var agents: [String: String]?
    let onSaved: () async -> Void
    @Environment(\.workspace) private var workspace
    @Environment(\.dismiss) private var dismiss
    @Environment(Toasts.self) private var toasts
    @State private var title: String
    @State private var prompt: String
    @State private var harness: String
    @State private var model: String?
    @State private var preset: String
    @State private var time: Date
    @State private var weekday: String
    @State private var timezone: String
    @State private var isSaving = false
    @State private var problem: String?
    @State private var isUnconfirmed = false

    private static let presets = [("hourly", "Every hour"), ("daily", "Every day"), ("weekdays", "Weekdays"), ("weekly", "Every week")]
    private static let weekdays = [("mon", "Monday"), ("tue", "Tuesday"), ("wed", "Wednesday"), ("thu", "Thursday"), ("fri", "Friday"), ("sat", "Saturday"), ("sun", "Sunday")]

    init(routine: Routine?, agents: [String: String]? = nil, onSaved: @escaping () async -> Void) {
        self.routine = routine
        self.onSaved = onSaved
        self.agents = agents
        _title = State(initialValue: routine?.title ?? "")
        _prompt = State(initialValue: routine?.agent?.prompt ?? "")
        _harness = State(initialValue: routine?.agent?.harness ?? "claude")
        _model = State(initialValue: routine?.agent?.model)
        _preset = State(initialValue: routine?.preset ?? "daily")
        _weekday = State(initialValue: routine?.weekday ?? "mon")
        _timezone = State(initialValue: routine?.timezone ?? TimeZone.current.identifier)
        let parts = (routine?.time ?? "09:00").split(separator: ":").compactMap { Int($0) }
        _time = State(initialValue: Calendar.current.date(bySettingHour: parts.first ?? 9, minute: parts.count > 1 ? parts[1] : 0, second: 0, of: .now) ?? .now)
    }

    private var clock: String { let parts = Calendar.current.dateComponents([.hour, .minute], from: time); return String(format: "%02d:%02d", parts.hour ?? 9, parts.minute ?? 0) }
    private var usesTime: Bool { ["daily", "weekdays", "weekly"].contains(preset) }
    private var schedule: RoutineSchedule { RoutineSchedule(preset: preset, time: usesTime ? clock : nil, weekday: preset == "weekly" ? weekday : nil, timezone: timezone) }
    private var hasPlainSchedule: Bool { routine.map { routine in Self.presets.contains { $0.0 == routine.preset } && routine.kind == "recurring" } ?? true }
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
                if let problem { Text(problem).foregroundStyle(Color(.bad)).accessibilityIdentifier("routine-problem") }
                Section("Name") { TextField("Weekly summary", text: $title).accessibilityIdentifier("routine-title") }
                Section("What should it do?") { TextField("Tell the agent what to do each time", text: $prompt, axis: .vertical).lineLimit(5...16).accessibilityIdentifier("routine-prompt") }
                Section {
                    if hasPlainSchedule {
                        Picker("How often", selection: $preset) { ForEach(Self.presets, id: \.0) { Text($0.1).tag($0.0) } }
                        if preset == "weekly" { Picker("Day", selection: $weekday) { ForEach(Self.weekdays, id: \.0) { Text($0.1).tag($0.0) } } }
                        if usesTime { DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute) }
                        Picker("Timezone", selection: $timezone) { ForEach(Array(Set(TimeZone.knownTimeZoneIdentifiers + ["UTC", timezone])).sorted(), id: \.self) { Text($0.replacingOccurrences(of: "_", with: " ")).tag($0) } }.pickerStyle(.navigationLink)
                    } else { LabeledContent("Runs", value: routine?.scheduleDescription ?? "") }
                } header: { Text("When") } footer: { if !hasPlainSchedule { Text("Change this schedule on the web.") } }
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
                    let old = RoutineSchedule(preset: routine.preset, time: ["daily", "weekdays", "weekly"].contains(routine.preset) ? routine.time : nil, weekday: routine.preset == "weekly" ? routine.weekday : nil, timezone: routine.timezone)
                    if hasPlainSchedule, schedule != old { change["when"] = .object(["schedule": try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(schedule))]) }
                    if !change.isEmpty { _ = try await workspace.api.update(routine: routine.id, change) }
                } else { _ = try await workspace.api.create(NewRoutine(title: title, prompt: prompt, harness: harness, model: model, schedule: schedule)) }
                await onSaved()
                dismiss()
                toasts.show(routine == nil ? "Routine created" : "Saved")
            } catch let error as APIError {
                if case .refused = error { problem = RoutineWords.error(error) }
                else if error == .offline || routine != nil { problem = RoutineWords.error(error) }
                if routine == nil, case .unclear = error { isUnconfirmed = true; problem = "Draft could not confirm it was made. Check the list before you create it again." }
                await onSaved()
            } catch {}
        }
    }
}
