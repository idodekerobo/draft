import Foundation
import Observation

/// Draft's own thread on Home: its messages, what is waiting to be sent, and what Draft asks.
@MainActor
@Observable
public final class HomeEngine {
    public struct Waiting: Codable, Equatable, Identifiable, Sendable {
        public var id: String
        public var text: String
        /// Set when it did not go through.
        public var problem: String?
        /// The server has it, so it is not sent again.
        public var isAccepted = false
        /// The server hides a message before it sends it again, so after a lost answer only this copy is left.
        public var isRetryLost: Bool?
        /// The Home thread it was first sent to. The same id must never go to another one.
        public var sessionId: String?
        /// A send was tried and its answer was lost, so Draft may already have it.
        public var mayHaveArrived: Bool?
    }
    public enum DiscardProblem: Error { case alreadyTaken }
    struct Saved: Codable { var sessionId: String; var events: [SessionEvent] }

    public private(set) var items: [TranscriptItem] = []
    public private(set) var requests: [AgentRequest] = []
    public private(set) var waiting: [Waiting] = []
    public private(set) var isWorking = false
    public private(set) var isStopping = false
    public private(set) var canReply = true
    public private(set) var hasOlder = false
    public private(set) var hasLoaded = false
    public private(set) var failed = false
    public private(set) var model: String?
    public private(set) var models: [HomeModel] = []
    public private(set) var sessionId: String?
    /// The newest event. Home compares it with what the person has seen.
    public private(set) var latestSeq = 0
    private struct Seen: Codable, Equatable { var sessionId: String; var seq: Int }
    private var seen: Seen?
    public var hasNews: Bool { hasLoaded && latestSeq > (seen?.sessionId == sessionId ? seen?.seq ?? 0 : 0) }

    /// Off until the server says that this person may still write here, so waiting words never go to a workspace they left.
    @ObservationIgnored public var maySend = true { didSet { if maySend, !oldValue { deliver() } } }
    @ObservationIgnored private let api: WorkspaceAPI
    @ObservationIgnored private let store: LocalStore
    @ObservationIgnored private let signals: SignalSource?
    @ObservationIgnored private var events: [Int: SessionEvent] = [:]
    @ObservationIgnored private var inputs: [SessionInput] = []
    @ObservationIgnored private var session: SessionState?
    @ObservationIgnored private var readThrough = 0
    @ObservationIgnored private var oldest: Int?
    @ObservationIgnored private var loops: [Task<Void, Never>] = []
    @ObservationIgnored private var catching: Task<Void, Never>?
    @ObservationIgnored private var catchAgain = false
    @ObservationIgnored private var sending = false
    /// Numbers the fetches. A message taken by the server and absent from a later fetch is done.
    @ObservationIgnored private var fetches = 0
    /// One more fetch is waited for, because the server reads the text and the waiting messages one after the other.
    @ObservationIgnored private var acceptedDuring: [String: Int] = [:]
    @ObservationIgnored private var lastSnapshot = 0
    /// A fetch asked for before a delete can still list the message. A message sent again has a new id, so these never return.
    @ObservationIgnored private var dismissed: Set<String> = []
    @ObservationIgnored private var stopId: String?
    /// The snapshot lists at most this many waiting messages.
    static let inputLimit = 20
    @ObservationIgnored private var stopped = false

    private static let savedKey = "home", waitingKey = "home-waiting", seenKey = "home-seen"
    private static let retryLost = "Retry not confirmed. It may have been sent.", threadEnded = "Not sent. This chat started over."
    static let safetyCheck: Duration = .seconds(60)

    public init(api: WorkspaceAPI, store: LocalStore, signals: SignalSource?) {
        self.api = api
        self.store = store
        self.signals = signals
        waiting = store.value([Waiting].self, key: Self.waitingKey) ?? []
        seen = store.value(Seen.self, key: Self.seenKey)
        for index in waiting.indices where waiting[index].isRetryLost == true { waiting[index].problem = waiting[index].problem ?? Self.retryLost }
        if let saved = store.value(Saved.self, key: Self.savedKey) {
            sessionId = saved.sessionId
            saved.events.forEach { events[$0.seq] = $0 }
            hasLoaded = true
            rebuild()
        }
    }

    public func start() {
        guard loops.isEmpty, !stopped else { return }
        loops.append(Task { [weak self] in
            while !Task.isCancelled {
                await self?.reload()
                try? await Task.sleep(for: Self.safetyCheck)
            }
        })
    }

    public func pause() {
        loops.forEach { $0.cancel() }
        loops = []
        listeningTo = nil
    }

    public func stop() {
        stopped = true
        pause()
        catching?.cancel()
        events = [:]; items = []; waiting = []; requests = []; inputs = []
    }

    @ObservationIgnored private var listeningTo: String?
    private func listen(_ id: String) {
        guard let signals, listeningTo != id, !loops.isEmpty else { return }
        listeningTo = id
        loops.append(Task { [weak self] in
            for await _ in signals.watch("signals:session:\(id)") {
                guard let self, self.listeningTo == id else { return }
                await self.catchUp()
            }
        })
    }

    /// Fetches from the start: which session Home is, then what is new in it.
    public func reload() async {
        guard !stopped else { return }
        do {
            let home = try await api.homeSession()
            guard !stopped else { return }
            if home.session.id != sessionId {
                sessionId = home.session.id
                events = [:]; inputs = []; session = nil; readThrough = 0; oldest = nil
            }
            canReply = home.canReply
            model = home.session.model
            listen(home.session.id)
            await catchUp()
            if models.isEmpty { models = (try? await api.homeModels()) ?? [] }
        } catch is CancellationError {
        } catch { if !hasLoaded { failed = true } }
    }

    /// One fetch at a time. A signal that lands during a fetch asks for one more.
    func catchUp() async {
        if let catching {
            catchAgain = true
            return await catching.value
        }
        let task = Task { [self] in
            repeat {
                catchAgain = false
                await fetchNew()
            } while catchAgain && !Task.isCancelled && !stopped
            catching = nil
        }
        catching = task
        await task.value
    }

    private func fetchNew() async {
        guard let id = sessionId else { return }
        fetches += 1
        let number = fetches
        do {
            var view = try await api.view(session: id, after: readThrough > 0 ? readThrough : nil)
            guard !stopped, id == sessionId else { return }
            let snapshot = view.snapshot
            if readThrough == 0 {
                // The first page is the newest one. A saved copy that does not reach it would leave a hole.
                events = [:]
                oldest = view.page.before
                hasOlder = view.page.hasOlder
            }
            merge(view.page)
            while view.page.hasNewer {
                view = try await api.view(session: id, after: readThrough, through: view.page.through, state: false)
                guard !stopped, id == sessionId else { return }
                merge(view.page)
            }
            if let snapshot {
                lastSnapshot = number
                session = snapshot.session
                inputs = snapshot.inputs
                requests = snapshot.approvals.compactMap(AgentRequest.init)
            }
            hasLoaded = true
            failed = false
            rebuild()
            try? store.save(Saved(sessionId: id, events: events.values.sorted { $0.seq < $1.seq }.suffix(200)), key: Self.savedKey)
            deliver()
        } catch is CancellationError {
        } catch { if !hasLoaded { failed = true } }
    }

    private func merge(_ page: SessionView.Page) {
        for event in page.events + page.dependencies { events[event.seq] = event }
        readThrough = max(readThrough, page.readThrough)
    }

    public func loadOlder() async {
        guard let id = sessionId, hasOlder, let before = oldest, let view = try? await api.view(session: id, before: before, state: false), !stopped, id == sessionId else { return }
        for event in view.page.events + view.page.dependencies where events[event.seq] == nil { events[event.seq] = event }
        oldest = view.page.before
        hasOlder = view.page.hasOlder
        rebuild()
    }

    private func rebuild() {
        let sorted = events.values.sorted { $0.seq < $1.seq }
        items = Transcript.items(sorted)
        latestSeq = sorted.last?.seq ?? 0
        let arrived = Transcript.arrivedInputs(sorted)
        let serverIds = Set(inputs.map(\.id))
        waiting.removeAll { message in
            // Draft's thread shows it, so it arrived, also when the answer to sending it was lost.
            if arrived.contains(String(message.id.prefix(8))) { return message.isRetryLost != true }
            return message.isAccepted && message.isRetryLost != true && !serverIds.contains(message.id) && inputs.count < Self.inputLimit && lastSnapshot > (acceptedDuring[message.id] ?? 0) + 1
        }
        for input in inputs where input.mine != false && !dismissed.contains(input.id) {
            // The server tries an uncertain one again by itself.
            let problem = input.state == "failed" ? "Not sent" : nil
            if let index = waiting.firstIndex(where: { $0.id == input.id }) {
                waiting[index].isAccepted = true
                waiting[index].problem = problem
                waiting[index].isRetryLost = nil
            } else if !arrived.contains(String(input.id.prefix(8))), ["failed", "uncertain", "queued", "delivering"].contains(input.state) {
                waiting.append(Waiting(id: input.id, text: input.text, problem: problem, isAccepted: true))
            }
        }
        saveWaiting()
        let lastPerson = sorted.last { $0.kind == "user_message" && $0.payload["agent_id"]?.string == nil }?.seq ?? 0
        let settled = max(session?.lastTurnSettledSeq ?? 0, sorted.last { $0.kind == "turn_settled" }?.seq ?? 0)
        isWorking = session != nil && requests.isEmpty && (lastPerson > settled || inputs.contains { ["queued", "delivering"].contains($0.state) })
        if let stopId, sorted.contains(where: { $0.sourceId == "stop:\(stopId)" }) { isStopping = false; self.stopId = nil }
    }

    private func saveWaiting() { if !stopped { try? store.save(waiting, key: Self.waitingKey) } }

    /// The person looks at the newest message.
    public func markSeen() {
        guard !stopped, hasNews, let sessionId else { return }
        seen = Seen(sessionId: sessionId, seq: latestSeq)
        try? store.save(seen, key: Self.seenKey)
    }

    // MARK: Acting

    public func send(_ text: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, !stopped else { return }
        waiting.append(Waiting(id: UUID().uuidString.lowercased(), text: words))
        saveWaiting()
        deliver()
    }

    /// Sends what the server does not have yet, oldest first. The id stays the same, so a lost answer cannot send it twice.
    private func deliver() {
        guard !sending, !stopped, maySend, let id = sessionId, waiting.contains(where: { !$0.isAccepted && $0.problem == nil }) else { return }
        sending = true
        Task { [self] in
            defer {
                sending = false
                if sessionId != id { deliver() }
            }
            while !stopped, maySend, sessionId == id, let next = waiting.first(where: { !$0.isAccepted && $0.problem == nil }) {
                if let first = next.sessionId, first != id {
                    set(next.id) { $0.isRetryLost = true; $0.problem = $0.mayHaveArrived == true ? Self.retryLost : Self.threadEnded }
                    continue
                }
                let wasUnsure = next.mayHaveArrived == true
                set(next.id) { $0.sessionId = id; $0.mayHaveArrived = true }
                do {
                    try await api.send(session: id, text: next.text, inputId: next.id)
                    acceptedDuring[next.id] = fetches
                    set(next.id) { $0.isAccepted = true }
                    isWorking = true
                    Task { await self.catchUp() }
                } catch {
                    let error = error as? APIError
                    set(next.id) {
                        $0.mayHaveArrived = Self.mayHaveArrived(error, wasUnsure: wasUnsure)
                        if ["session_ended", "session_not_found"].contains(error?.code) {
                            // Home has another thread now. The person decides whether the words go there.
                            $0.isRetryLost = true
                            $0.problem = $0.mayHaveArrived == true ? Self.retryLost : Self.threadEnded
                        } else {
                            $0.problem = error == .offline ? "You are offline" : error?.code == "queue_full" ? "Draft has too many messages waiting" : "Not sent"
                        }
                    }
                    if ["session_ended", "session_not_found"].contains(error?.code) { Task { await self.reload() } }
                }
            }
        }
    }

    private static func mayHaveArrived(_ error: APIError?, wasUnsure: Bool) -> Bool {
        switch error {
        // The server looks for the id before it gives these, so an earlier try did not arrive either.
        case .refused(let code, _, _, _) where ["session_ended", "queue_full", "queue_too_large"].contains(code): false
        case .refused, .offline, .signedOut: wasUnsure
        default: true
        }
    }

    private func set(_ id: String, _ change: (inout Waiting) -> Void) {
        guard let index = waiting.firstIndex(where: { $0.id == id }) else { return }
        change(&waiting[index])
        saveWaiting()
    }

    public func retry(_ id: String) async {
        guard let message = waiting.first(where: { $0.id == id }), let session = sessionId else { return }
        for _ in 0..<50 where !maySend && !stopped { try? await Task.sleep(for: .milliseconds(200)) }
        guard maySend, !stopped, waiting.contains(where: { $0.id == id }) else { return }
        if message.isRetryLost == true {
            // The person chose to send it again, so it is a new message.
            waiting.removeAll { $0.id == id }
            return send(message.text)
        }
        set(id) { $0.problem = nil }
        if message.isAccepted {
            set(id) { $0.isRetryLost = true }
            do {
                try await api.act(session: session, input: id, action: "resend")
                set(id) { $0.isRetryLost = nil }
            } catch { set(id) { $0.problem = Self.retryLost } }
            await catchUp()
        } else { deliver() }
    }

    public var hasUnsent: Bool { waiting.contains { !$0.isAccepted || $0.isRetryLost == true } }

    /// Throws when the server could not be asked or Draft already took the message, and removes nothing then.
    public func discard(_ id: String) async throws {
        guard let message = waiting.first(where: { $0.id == id }), let session = sessionId else { return }
        if message.isAccepted || message.mayHaveArrived == true {
            var isGone = false
            // One that waits is cancelled, and one that failed is dismissed.
            for action in ["cancel", "dismiss"] where !isGone {
                do { try await api.act(session: message.sessionId ?? session, input: id, action: action); isGone = true }
                catch let error as APIError where ["input_not_actionable", "session_not_found"].contains(error.code) {}
            }
            if !isGone, message.isRetryLost != true {
                let before = lastSnapshot
                await catchUp()
                guard lastSnapshot > before else { throw APIError.offline }
                if inputs.contains(where: { $0.id == id }) || Transcript.arrivedInputs(Array(events.values)).contains(String(id.prefix(8))) { throw DiscardProblem.alreadyTaken }
            }
        }
        dismissed.insert(id)
        inputs.removeAll { $0.id == id }
        waiting.removeAll { $0.id == id }
        saveWaiting()
    }

    /// Returns whether the stop was confirmed.
    public func stopReply() async throws -> Bool {
        guard let id = sessionId, !isStopping else { return true }
        isStopping = true
        do { stopId = try await api.stop(session: id) } catch { isStopping = false; throw error }
        await catchUp()
        for _ in 0..<40 where isStopping { try? await Task.sleep(for: .milliseconds(500)) }
        defer { isStopping = false; stopId = nil }
        return !isStopping
    }

    public func pick(model: String) async throws {
        guard let id = sessionId else { return }
        try await api.setModel(session: id, model: model)
        self.model = model
    }

    /// Answers a request. A card someone else already closed disappears with the next fetch.
    public func decide(_ request: AgentRequest, allow: Bool, answers: [Int: JSONValue]? = nil, message: String? = nil) async throws {
        guard let id = sessionId else { return }
        do {
            try await api.decide(session: id, request: request.id, allow: allow, answers: answers.map { Dictionary(uniqueKeysWithValues: $0.map { (String($0.key), $0.value) }) }, message: message)
        } catch let error as APIError where ["already_decided", "request_closed", "request_not_found"].contains(error.code) {}
        requests.removeAll { $0.id == request.id }
        await catchUp()
    }
}
