import DraftKit
import SwiftUI

/// One thing a page loads. What was loaded stays while it loads again, and an old answer never replaces a newer one.
@MainActor @Observable
final class Loaded<Value> {
    private(set) var value: Value?
    private(set) var error: Error?
    @ObservationIgnored private var asked = 0

    /// Returns whether this answer is the one that shows now.
    @discardableResult
    func load(_ work: () async throws -> Value) async -> Bool {
        asked += 1
        let mine = asked
        do {
            let fresh = try await work()
            guard mine == asked else { return false }
            value = fresh; error = nil
            return true
        } catch is CancellationError {} catch { if mine == asked { self.error = error } }
        return false
    }
    func set(_ value: Value) { asked += 1; self.value = value; error = nil }
}

/// What the pages under More last showed. A page that opens again shows it at once and refreshes behind it.
/// It lives as long as the open workspace and only in memory, so a sign-out leaves nothing.
@MainActor @Observable
final class Pages {
    struct Runs { var rows: [Routine.Run]; var hasMore: Bool }

    let context = Loaded<ContextSnapshot?>()
    let connections = Loaded<[Connection]>()
    let provider = Loaded<ModelProvider>()
    let invite = Loaded<URL?>()
    let everyonesActivity = ActivityList(mine: false), myActivity = ActivityList(mine: true)
    let routines = Loaded<RoutinesResponse>()
    private let switches = RoutineSwitches()
    @ObservationIgnored private var runs: [String: Loaded<Runs>] = [:]
    @ObservationIgnored private var details: [String: Loaded<RunDetail>] = [:]
    @ObservationIgnored private let api: WorkspaceAPI

    init(api: WorkspaceAPI) { self.api = api }

    func runs(of routineId: String) -> Loaded<Runs> { Self.entry(routineId, in: &runs) }
    func detail(of runId: String) -> Loaded<RunDetail> { Self.entry(runId, in: &details) }
    private static func entry<Value>(_ id: String, in all: inout [String: Loaded<Value>]) -> Loaded<Value> {
        if let held = all[id] { return held }
        let made = Loaded<Value>()
        all[id] = made
        return made
    }

    // MARK: Routines

    func loadRoutines() async { await routines.load { try await api.routines() } }

    /// The routines as the person left their switches.
    var shownRoutines: [Routine] { (routines.value?.routines ?? []).map(switches.apply) }

    /// Moves the switch at once. When the save fails, the switch goes back and this throws.
    func turn(_ id: String, to isOn: Bool) async throws {
        try await switches.turn(id, to: isOn) { isOn in
            var saved = try await api.update(routine: id, ["enabled": .bool(isOn)])
            change { rows in
                guard let index = rows.firstIndex(where: { $0.id == id }) else { return }
                // An older server says in the answer to a save that nobody may edit, so the list decides.
                saved.canEdit = rows[index].canEdit
                rows[index] = saved
            }
        }
    }

    /// Starts with no answer yet, by routine. Each keeps its id, so trying again cannot start a second run.
    private var starts: [String: String] = [:]
    private(set) var unconfirmedStarts: Set<String> = []

    func start(routine id: String) async throws -> String {
        let requestId = starts[id] ?? UUID().uuidString.lowercased()
        starts[id] = requestId
        do {
            let status = try await api.run(routine: id, requestId: requestId)
            starts[id] = nil; unconfirmedStarts.remove(id)
            return status
        } catch {
            if case .refused? = error as? APIError { starts[id] = nil; unconfirmedStarts.remove(id) }
            else if (error as? APIError)?.mayHaveSaved == true { unconfirmedStarts.insert(id) }
            throw error
        }
    }

    func forget(routine id: String) { change { $0.removeAll { $0.id == id } } }

    private func change(_ work: (inout [Routine]) -> Void) {
        guard var answer = routines.value else { return }
        work(&answer.routines)
        routines.set(answer)
    }
}

/// The runs of everyone or of one person, newest first, as far back as was asked for.
@MainActor @Observable
final class ActivityList {
    let first = Loaded<ActivityPage>()
    private(set) var cursor: String?
    private var older: [ActivityRun] = []
    @ObservationIgnored private let mine: Bool
    /// Goes up with each new first page, so an older page that belongs to the last one is dropped.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var loadingOlder: Int?

    init(mine: Bool) { self.mine = mine }

    var runs: [ActivityRun] { (first.value?.runs ?? []) + older }

    func load(_ api: WorkspaceAPI) async {
        guard await first.load({ try await api.activity(mine: mine) }) else { return }
        generation += 1
        older = []
        cursor = first.value?.nextCursor
    }

    func loadOlder(_ api: WorkspaceAPI) async {
        let asked = generation
        guard let before = cursor, loadingOlder != asked else { return }
        loadingOlder = asked
        defer { if loadingOlder == asked { loadingOlder = nil } }
        guard let page = try? await api.activity(before: before, mine: mine), asked == generation else { return }
        let known = Set(runs.map(\.id))
        older += page.runs.filter { !known.contains($0.id) }
        cursor = page.nextCursor
    }
}

struct LoadedView<Value, Content: View, Bones: View>: View {
    let loaded: Loaded<Value>
    let what: String
    let reload: () async -> Void
    @ViewBuilder let content: (Value) -> Content
    @ViewBuilder let skeleton: () -> Bones
    private var isOffline: Bool { (loaded.error as? APIError) == .offline }
    var body: some View {
        Group {
            if let value = loaded.value { content(value).safeAreaInset(edge: .top, spacing: 0) { OfflineLine(isOffline: isOffline) } }
            else if loaded.error != nil { ScrollView { Failed(text: isOffline ? "You need a connection to see \(what)." : "Could not load \(what).", retry: reload) } }
            else { skeleton() }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
