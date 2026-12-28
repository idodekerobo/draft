import Foundation
import Observation

/// The person's rooms, kept current by live updates, with everything they can do in them.
/// Screens read it. Only it talks to the server and writes the saved copy.
@MainActor
@Observable
public final class RoomsEngine {
    public enum LoadState: Equatable, Sendable { case loading, ready, failed }
    public struct EditAttempt: Codable, Equatable, Sendable {
        var id = UUID()
        public var text: String
        /// Set when the edit did not go through. The text stays so the person can try again.
        public var problem: String?
    }

    public private(set) var state = RoomsState()
    public private(set) var load = LoadState.loading
    public private(set) var isOffline = false
    public private(set) var outbox: [OutboxMessage] = []
    /// Saved, because the new words may exist nowhere else until the server confirms them.
    public private(set) var edits: [String: EditAttempt] = [:] { didSet { if !stopped, edits != oldValue { try? store.save(edits, key: Self.editsKey) } } }
    private static let editsKey = "edits", editUnconfirmed = "Draft could not confirm your edit."
    /// How much of each file has been sent, by the file's id on this phone.
    public private(set) var uploads: [String: Double] = [:]
    public let viewerId: String
    /// Off until the server says that this person may still write here, so waiting words never go to a workspace they left.
    public var maySend = true { didSet { if maySend, !oldValue { resumeSending(); flushReads() } } }
    private struct Held: Error {}
    public enum Delivery: Equatable, Sendable { case sent, failed(code: String) }
    /// Hears once about each message the server has, and about each try that ended in a failure.
    @ObservationIgnored public var onDelivery: ((OutboxMessage, Delivery) -> Void)?

    @ObservationIgnored private let api: RoomsAPI
    @ObservationIgnored private let store: LocalStore
    @ObservationIgnored private let signals: SignalSource?
    @ObservationIgnored private var drafts: [String: Draft] = [:]
    @ObservationIgnored private var unsavedReads: [String: RoomRead] = [:]
    /// Live changes waiting for the change before them.
    @ObservationIgnored private var waiting: [String: [RoomMessage]] = [:]
    @ObservationIgnored private var repairs: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var repairAgain: Set<String> = []
    @ObservationIgnored private var senders: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var loops: [Task<Void, Never>] = []
    @ObservationIgnored private var refreshing: Task<Bool, Never>?
    @ObservationIgnored private var refreshAgain = false
    @ObservationIgnored private var readTimer: Task<Void, Never>?
    @ObservationIgnored private var flushing = false
    /// A counter that orders requests and changes of the room list, so an old answer cannot undo a newer decision.
    @ObservationIgnored private var clock = 0
    @ObservationIgnored private var addedAt: [String: Int] = [:]
    @ObservationIgnored private var removedAt: [String: Int] = [:]
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private let retryDelay: @Sendable (Int) -> Duration

    static let safetyCheck: Duration = .seconds(120)
    static let readDelay: Duration = .milliseconds(600)

    public init(viewerId: String, api: RoomsAPI, store: LocalStore, signals: SignalSource?,
                retryDelay: @escaping @Sendable (Int) -> Duration = { .seconds(min(60, 1 << min($0, 6))) }) {
        self.viewerId = viewerId
        self.api = api
        self.store = store
        self.signals = signals
        self.retryDelay = retryDelay
        guard let saved = try? store.load() else { return }
        for person in saved.people { state.people[person.id] = person }
        for room in saved.rooms { state.rooms[room.id] = .init(room) }
        state.threads = saved.threads.mapValues { .init(roomId: $0.roomId, root: $0.root, replies: [], isStale: true) }
        outbox = saved.outbox
        drafts = saved.drafts
        unsavedReads = saved.reads
        edits = (store.value([String: EditAttempt].self, key: Self.editsKey) ?? [:]).mapValues { EditAttempt(text: $0.text, problem: $0.problem ?? Self.editUnconfirmed) }
        if !saved.people.isEmpty { load = .ready }
        let used = Set((outbox.flatMap(\.files) + drafts.values.flatMap(\.files)).map(\.localName))
        for name in (try? FileManager.default.contentsOfDirectory(atPath: store.filesFolder.path)) ?? [] where !used.contains(name) {
            try? FileManager.default.removeItem(at: store.filesFolder.appending(path: name))
        }
    }

    // MARK: Life

    public func start() {
        guard loops.isEmpty, !stopped else { return }
        if let signals {
            loops.append(Task { [weak self, viewerId] in
                for await signal in signals.watch("signals:user:\(viewerId)") { self?.receive(signal) }
            })
        }
        loops.append(Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: Self.safetyCheck)
            }
        })
        resumeSending()
    }

    /// The app went to the background. iOS closes the socket soon after, so it is closed here first.
    public func pause() {
        saveDrafts()
        loops.forEach { $0.cancel() }
        loops = []
    }

    /// The account is gone from this phone. Nothing that arrives later may write.
    public func stop() {
        pause()
        stopped = true
        draftTimer?.cancel()
        readTimer?.cancel()
        refreshing?.cancel()
        repairs.values.forEach { $0.cancel() }
        senders.values.forEach { $0.cancel() }
        state = RoomsState()
        outbox = []; edits = [:]; drafts = [:]; unsavedReads = [:]; waiting = [:]; uploads = [:]
    }

    /// The network came back.
    public func networkReturned() {
        Task { await refresh() }
        resumeSending()
    }

    // MARK: Reading

    /// Rooms with the newest activity first.
    public var rooms: [Room] {
        state.rooms.values.map(\.room).sorted { ($0.lastMessageAt ?? $0.createdAt, $0.id) > ($1.lastMessageAt ?? $1.createdAt, $1.id) }
    }
    public func room(_ id: String) -> Room? { state.rooms[id]?.room }
    public func reachedStart(_ id: String) -> Bool { state.rooms[id]?.reachedStart ?? true }
    public var people: [RoomPerson] { state.people.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending } }
    public func name(of id: String) -> String { state.name(of: id) }
    public func title(of room: Room) -> String { room.title(viewerId: viewerId, nameOf: state.name(of:)) }
    public func thread(_ rootId: String) -> RoomsState.Thread? { state.threads[rootId] }

    /// Messages still being sent in a room or a thread, without those the server's copy already shows.
    public func pending(roomId: String, threadRootId: String?) -> [OutboxMessage] {
        outbox.filter { $0.roomId == roomId && $0.threadRootId == threadRootId }
    }

    /// Whether every reply is loaded. The server gives only the oldest 500.
    public func threadIsComplete(_ rootId: String) -> Bool {
        guard let thread = state.threads[rootId] else { return false }
        return !thread.isStale && thread.isComplete
    }
    public func threadIsTooLong(_ rootId: String) -> Bool {
        guard let thread = state.threads[rootId] else { return false }
        return !thread.isStale && !thread.isComplete
    }
    /// The server would take one more reply, and then never show it to anyone who opens the thread.
    public func threadIsFull(_ rootId: String, in roomId: String) -> Bool {
        max(state.threads[rootId]?.replies.count ?? 0, root(rootId, in: roomId)?.replyCount ?? 0) >= RoomLimits.repliesPerThread
    }

    // MARK: Live updates

    private struct Created: Decodable { let roomId: String }
    private struct Reads: Decodable { let reads: [RoomRead] }

    func receive(_ signal: Signal) {
        guard !stopped else { return }
        switch signal {
        case .catchUp:
            Task { await refresh() }
        case .event(let name, let payload):
            switch name {
            case "room.message":
                guard let message = try? DraftJSON.decoder.decode(RoomMessage.self, from: payload) else { return }
                receive(message)
            case "room.created":
                guard let room = try? DraftJSON.decoder.decode(Created.self, from: payload) else { return }
                repair(room.roomId)
            case "room.read":
                guard let body = try? DraftJSON.decoder.decode(Reads.self, from: payload) else { return }
                noteReads(body.reads)
                for read in body.reads where !state.applyRead(read, viewerId: viewerId) { recount(read) }
                save(Set(body.reads.map(\.roomId)))
            default: break
            }
        }
    }

    func receive(_ message: RoomMessage) {
        let confirmed = outbox.contains { $0.id == message.id }
        switch state.apply(message, viewerId: viewerId) {
        case .applied: settle(message, confirmed)
        case .appliedUncounted:
            settle(message, confirmed)
            if let rootId = message.threadRootId { recount(RoomRead(roomId: message.roomId, threadRootId: rootId, seq: 0)) }
        case .stale:
            // The room already has this change. The sent copy can still be in the outbox.
            state.applyReply(message)
            settle(message, confirmed)
        case .gap:
            waiting[message.roomId, default: []].append(message)
            repair(message.roomId)
        }
    }

    /// Saves the change, and takes the message out of the outbox in the same step.
    private func settle(_ message: RoomMessage, _ confirmed: Bool) {
        if confirmed { forget(message.id, saving: message.roomId) } else { save([message.roomId]) }
        if let rootId = message.threadRootId { saveThread(rootId) }
    }

    private func forget(_ id: String, saving roomId: String) {
        guard let message = outbox.first(where: { $0.id == id }) else { return }
        outbox.removeAll { $0.id == id }
        try? store.save(rooms: state.rooms[roomId].map { [$0.room] } ?? [], removingFromOutbox: [id])
        deleteFiles(message.files)
        if let rootId = message.threadRootId { shrink(rootId) }
        onDelivery?(message, .sent)
    }

    // MARK: Fetching

    /// Fetches every room. Returns whether it worked. Calls that overlap share one more request, so none misses a change.
    @discardableResult
    public func refresh() async -> Bool {
        if let refreshing {
            refreshAgain = true
            return await refreshing.value
        }
        let task = Task { [self] in
            var worked = false
            repeat {
                refreshAgain = false
                worked = await fetchAll()
            } while refreshAgain && !Task.isCancelled && worked
            refreshing = nil
            return worked
        }
        refreshing = task
        return await task.value
    }

    private func fetchAll() async -> Bool {
        clock += 1
        let asked = clock
        do {
            let fresh = try await api.list()
            guard !stopped else { return false }
            state.people = Dictionary(fresh.people.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
            let recent = Set(addedAt.filter { $0.value > asked }.keys)
            let gone = state.removeRooms(notIn: Set(fresh.rooms.map(\.id)).union(recent))
            if !gone.isEmpty {
                clock += 1
                gone.forEach { removedAt[$0] = clock }
                try? store.remove(rooms: gone)
            }
            try? store.save(people: fresh.people)
            for room in fresh.rooms where (removedAt[room.id] ?? 0) < asked {
                // A read that landed since the question is not in this answer.
                if (readAt[room.id] ?? 0) > asked { repair(room.id) } else { await take(room, asked: asked) }
            }
            load = .ready
            isOffline = false
            flushReads()
            resumeSending()
            return true
        } catch is CancellationError {
            return false
        } catch {
            guard !stopped else { return false }
            isOffline = error as? APIError == .offline
            if load != .ready { load = .failed }
            return false
        }
    }

    /// Fetches one room again. At most one request a room runs at a time.
    func repair(_ roomId: String) {
        guard !stopped else { return }
        if repairs[roomId] != nil {
            repairAgain.insert(roomId)
            return
        }
        repairs[roomId] = Task { [self] in
            var attempts = 0
            repeat {
                repairAgain.remove(roomId)
                clock += 1
                let asked = clock
                do {
                    let fresh = try await api.room(roomId)
                    guard !stopped, (removedAt[roomId] ?? 0) < asked else { break }
                    if (readAt[roomId] ?? 0) > asked, attempts < 3 { attempts += 1; repairAgain.insert(roomId); continue }
                    if state.rooms[roomId] == nil { clock += 1; addedAt[roomId] = clock }
                    await take(fresh, asked: asked)
                    if waiting[roomId]?.isEmpty == false, attempts < 3 { attempts += 1; repairAgain.insert(roomId) }
                } catch let error as APIError where error.code == "room_not_found" {
                    drop(roomId)
                } catch {
                    // The next refresh repairs it.
                }
            } while repairAgain.contains(roomId) && !Task.isCancelled && !stopped
            repairs[roomId] = nil
        }
    }

    func drop(_ roomId: String) {
        guard !stopped else { return }
        clock += 1
        removedAt[roomId] = clock
        state.remove(roomId)
        waiting[roomId] = nil
        try? store.remove(rooms: [roomId])
    }

    /// Puts a fetched room in place, with loaded history fetched again when a change was missed, then applies what waited for it.
    private func take(_ fresh: Room, asked: Int) async {
        var older: [RoomMessage] = []
        if state.missedChanges(fresh), let first = fresh.messages.first?.seq, let oldest = state.rooms[fresh.id]?.room.messages.first?.seq, oldest < first {
            var before = first
            while before > oldest, let page = try? await api.older(roomId: fresh.id, before: before), !page.isEmpty {
                older = page + older
                before = page[0].seq
                if page.count < RoomLimits.pageSize { break }
            }
            // Without the whole stretch the list would have a hole, so older pages load again as the person scrolls.
            if before > oldest { older = [] }
            // The person can lose the room while its history loads.
            guard !stopped, (removedAt[fresh.id] ?? 0) < asked else { return }
        }
        let before = state.rooms[fresh.id]?.room
        guard state.applySnapshot(fresh, older: older, unsavedReads: unsavedReads) else { return drainWaiting(fresh.id) }
        for message in fresh.messages where outbox.contains(where: { $0.id == message.id }) { forget(message.id, saving: fresh.id) }
        drainWaiting(fresh.id)
        if state.rooms[fresh.id]?.room != before { save([fresh.id]) }
        let stale = state.threads.filter { $0.value.roomId == fresh.id && $0.value.isStale && openThreads.contains($0.key) }
        for rootId in stale.keys { Task { await loadThread(rootId: rootId, roomId: fresh.id) } }
    }

    private func drainWaiting(_ roomId: String) {
        let held = (waiting.removeValue(forKey: roomId) ?? []).sorted { $0.changeSeq < $1.changeSeq }
        for (index, message) in held.enumerated() {
            let confirmed = outbox.contains { $0.id == message.id }
            switch state.apply(message, viewerId: viewerId) {
            case .gap:
                waiting[roomId] = Array(held[index...])
                return
            case .stale:
                state.applyReply(message)
                settle(message, confirmed)
            case .applied, .appliedUncounted: settle(message, confirmed)
            }
        }
    }

    /// Loads one page of older messages. Returns false when it could not.
    public func loadOlder(_ roomId: String) async -> Bool {
        for attempt in 0..<4 {
            guard let held = state.rooms[roomId], !held.reachedStart, let first = held.room.messages.first?.seq else { return true }
            clock += 1
            let asked = clock
            guard let page = try? await api.older(roomId: roomId, before: first), !stopped else { return false }
            // A change or a read that landed during the request may be missing from the page, so it is asked for again.
            if (readAt[roomId] ?? 0) > asked, attempt < 3 { continue }
            if state.rooms[roomId]?.room.lastChangeSeq != held.room.lastChangeSeq, attempt < 3 { continue }
            guard state.rooms[roomId]?.room.lastChangeSeq == held.room.lastChangeSeq else { return false }
            if state.prepend(page, to: roomId, before: first, generation: held.generation) { return true }
        }
        return false
    }

    @ObservationIgnored private var openThreads: Set<String> = []
    public func openThread(rootId: String, roomId: String) async -> Bool {
        openThreads.insert(rootId)
        // The copy may have missed anything while it was closed, so it only shows until the server answers.
        func isMissing() -> Bool { state.threads[rootId].map { $0.isStale && $0.replies.isEmpty } ?? true }
        if isMissing(), var saved = await store.thread(rootId), !stopped, state.rooms[roomId] != nil, isMissing(), openThreads.contains(rootId) {
            saved.isStale = true
            state.threads[rootId] = saved
        }
        return await loadThread(rootId: rootId, roomId: roomId)
    }
    public func closeThread(rootId: String) {
        openThreads.remove(rootId)
        shrink(rootId)
    }
    /// The database keeps a closed thread. A waiting reply still needs its first message.
    private func shrink(_ rootId: String) {
        guard !openThreads.contains(rootId), let thread = state.threads[rootId] else { return }
        state.threads[rootId] = outbox.contains { $0.threadRootId == rootId } ? .init(roomId: thread.roomId, root: thread.root, replies: [], isStale: true) : nil
    }

    @discardableResult
    private func loadThread(rootId: String, roomId: String) async -> Bool {
        for attempt in 0..<4 {
            guard let held = state.rooms[roomId] else { return false }
            clock += 1
            let asked = clock
            guard let seq = root(rootId, in: roomId)?.seq, let replies = try? await api.replies(roomId: roomId, rootId: rootId),
                  let root = try? await api.older(roomId: roomId, before: seq + 1).last, root.id == rootId, !stopped else { return false }
            guard openThreads.contains(rootId) else { return false }
            if (readAt[roomId] ?? 0) > asked, attempt < 3 { continue }
            if state.rooms[roomId]?.room.lastChangeSeq != held.room.lastChangeSeq, attempt < 3 { continue }
            if state.setReplies(replies, root: root, roomId: roomId, generation: held.generation) {
                state.setSummary(root)
                saveThread(rootId)
                return true
            }
        }
        return false
    }

    /// The message a thread is about, from the room when it is loaded there.
    public func root(_ rootId: String, in roomId: String) -> RoomMessage? {
        state.rooms[roomId]?.room.messages.first { $0.id == rootId } ?? state.threads[rootId]?.root
    }

    /// Asks the server for counts the phone cannot work out: a room's, and those of one older message in it.
    private func recount(_ read: RoomRead) {
        repair(read.roomId)
        guard let rootId = read.threadRootId, let root = root(rootId, in: read.roomId) else { return }
        summaryAsks[rootId, default: 0] += 1
        let ask = summaryAsks[rootId]
        Task { [self] in
            guard let fresh = try? await api.older(roomId: read.roomId, before: root.seq + 1).last, fresh.id == rootId, !stopped, summaryAsks[rootId] == ask else { return }
            state.setSummary(fresh)
        }
    }
    @ObservationIgnored private var summaryAsks: [String: Int] = [:]

    /// When a read position last changed, on the same clock as requests.
    @ObservationIgnored private var readAt: [String: Int] = [:]
    private func noteReads(_ reads: [RoomRead]) {
        clock += 1
        for read in reads { readAt[read.roomId] = clock }
    }

    // MARK: New chat

    public func create(_ input: CreateRoomInput) async throws -> Room {
        let room = try await api.create(input)
        guard !stopped else { throw CancellationError() }
        clock += 1
        addedAt[room.id] = clock
        await take(room, asked: clock)
        return state.rooms[room.id]?.room ?? room
    }

    /// Chats that could be the one a lost answer made. The person picks; the app never guesses.
    public func possibleMatches(_ input: CreateRoomInput) -> [Room] {
        let wanted = Set(input.memberIds + [viewerId])
        return rooms.filter { room in
            guard room.kind == input.kind, room.name?.lowercased() == input.name?.lowercased() else { return false }
            return room.kind == .channel || Set(room.memberIds) == wanted
        }
    }

    // MARK: Drafts

    public func draft(_ place: String) -> Draft { drafts[place] ?? Draft() }
    public func save(draft: Draft, place: String) {
        keep(draft: draft, place: place)
        saveDrafts()
    }
    /// Takes the draft at once and writes it to disk soon after, so typing stays fast.
    public func keep(draft: Draft, place: String) {
        guard !stopped, drafts[place] ?? Draft() != draft else { return }
        drafts[place] = draft.text.isEmpty && draft.files.isEmpty ? nil : draft
        unsavedDrafts.insert(place)
        draftTimer = draftTimer ?? Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            self?.draftTimer = nil
            self?.saveDrafts()
        }
    }
    public func saveDrafts() {
        guard !stopped else { return }
        for place in unsavedDrafts { try? store.save(draft: draft(place), place: place) }
        unsavedDrafts = []
    }
    @ObservationIgnored private var unsavedDrafts: Set<String> = []
    @ObservationIgnored private var draftTimer: Task<Void, Never>?

    /// How many files are being made ready for each draft. They count for the limit, also after the person left the chat.
    public private(set) var preparing: [String: Int] = [:]
    public func reserve(_ count: Int, in place: String) -> Bool {
        guard draft(place).files.count + preparing[place, default: 0] + count <= RoomLimits.filesPerMessage else { return false }
        preparing[place, default: 0] += count
        return true
    }
    public func release(_ count: Int, in place: String) { preparing[place] = max(0, preparing[place, default: 0] - count) }

    /// Goes up when something other than typing changed a draft, so an open chat shows it.
    public private(set) var draftChanges = 0
    /// Adds a file to the draft as it is now. Preparing it can take longer than the person stays in the chat.
    public func attach(_ file: OutboxFile, to place: String) {
        guard !stopped else { return deleteFiles([file]) }
        var draft = draft(place)
        draft.files.append(file)
        save(draft: draft, place: place)
        draftChanges += 1
    }

    // MARK: Sending

    /// Saves the message on the phone and shows it at once. Returns false when the phone could not save it.
    @discardableResult
    public func send(roomId: String, threadRootId: String?, body: String, files: [OutboxFile]) -> Bool {
        guard !stopped else { return false }
        let message = OutboxMessage(roomId: roomId, threadRootId: threadRootId, body: body, files: files)
        do { try store.enqueue(message, clearingDraft: threadRootId ?? roomId) } catch { return false }
        drafts[threadRootId ?? roomId] = nil
        outbox.append(message)
        pump(roomId)
        return true
    }

    public func retry(_ id: String) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        outbox[index].state = .waiting
        try? store.update(outbox[index])
        pump(outbox[index].roomId)
    }

    public func discard(_ id: String) {
        guard let message = outbox.first(where: { $0.id == id }) else { return }
        outbox.removeAll { $0.id == id }
        try? store.removeFromOutbox(id)
        deleteFiles(message.files)
        if let rootId = message.threadRootId { shrink(rootId) }
        pump(message.roomId)
    }

    /// Puts a message that did not go through back in the draft, above anything written since, so a bad file can be taken out.
    /// One that may have arrived stays, and its words and files are copied. Returns the draft's place, or nil when it could not be saved.
    public func editAgain(_ id: String) -> String? {
        guard !stopped, let message = outbox.first(where: { $0.id == id }), case .failed(let reason) = message.state else { return nil }
        let isFull = ["thread_full", "thread_full_unsure"].contains { Self.reason(APIError.refused(code: $0, status: 0, message: nil, field: nil)) == reason }
        let place = isFull ? message.roomId : message.threadRootId ?? message.roomId
        let files = !message.mayHaveArrived ? message.files : message.files.compactMap { file in
            let copy = OutboxFile(name: file.name, sizeBytes: file.sizeBytes, mime: file.mime, localName: "\(UUID().uuidString)-\(file.localName.suffix(80))", width: file.width, height: file.height)
            return (try? FileManager.default.copyItem(at: localCopy(file), to: localCopy(copy))) == nil ? nil : copy
        }
        let old = draft(place)
        let draft = Draft(text: [message.body, old.text].filter { !$0.isEmpty }.joined(separator: "\n"), files: files + old.files)
        do { try store.save(draft: draft, place: place, removingFromOutbox: message.mayHaveArrived ? nil : id) } catch { return nil }
        drafts[place] = draft
        draftChanges += 1
        if !message.mayHaveArrived {
            outbox.removeAll { $0.id == id }
            if let rootId = message.threadRootId { shrink(rootId) }
            pump(message.roomId)
        }
        return place
    }

    public var hasUnsent: Bool { !outbox.isEmpty || !edits.isEmpty }

    private func resumeSending() { Set(outbox.map(\.roomId)).forEach(pump) }

    /// Sends a room's messages one at a time, oldest first. A message that failed holds the ones behind it.
    private func pump(_ roomId: String) {
        guard !stopped, maySend, senders[roomId] == nil, outbox.first(where: { $0.roomId == roomId })?.isFailed == false else { return }
        senders[roomId] = Task { [self] in
            var failures = 0, again = false
            while !Task.isCancelled, !stopped, maySend, let message = outbox.first(where: { $0.roomId == roomId }), !message.isFailed {
                do {
                    try await deliver(message)
                    failures = 0
                } catch is Held {
                    again = true
                    break
                } catch is CancellationError {
                    // The person took the message back, and the ones behind it still go.
                    again = !outbox.contains { $0.id == message.id }
                    break
                } catch let error as APIError where error.isTemporary {
                    failures += 1
                    if error == .offline { isOffline = true }
                    if case .unclear = error, failures >= 6 { fail(message.id, "Draft could not save it. Try again.", code: "unclear"); break }
                    try? await Task.sleep(for: retryDelay(failures))
                } catch {
                    fail(message.id, Self.reason(error), code: (error as? APIError)?.code ?? "unknown")
                    if (error as? APIError)?.code == "room_not_found" { repair(roomId) }
                    break
                }
            }
            senders[roomId] = nil
            if again { pump(roomId) }
        }
    }

    private func fail(_ id: String, _ reason: String, code: String) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        outbox[index].state = .failed(reason: reason)
        try? store.update(outbox[index])
        onDelivery?(outbox[index], .failed(code: code))
    }

    private func change(_ id: String, _ edit: (inout OutboxMessage) -> Void) throws {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { throw CancellationError() }
        edit(&outbox[index])
        try store.update(outbox[index])
    }

    private func deliver(_ given: OutboxMessage) async throws {
        var message = given
        // An old upload can be deleted by the server while the message claims it. The phone still has the bytes, and the
        // server answers with the first message for a known id, whatever files come with it.
        if message.files.contains(where: \.isStale) {
            try change(message.id) { message in for index in message.files.indices where message.files[index].isStale { message.files[index].phase = .local } }
            message = outbox.first { $0.id == given.id } ?? message
        }
        // After a lost answer the server may hold this message with these files, so it is asked first with the same content.
        if message.mayHaveArrived, let ids = Self.readyIds(message) {
            do { return try await post(message, fileIds: ids) }
            catch let error as APIError where ["file_not_found", "file_not_ready"].contains(error.code) {
                try change(message.id) { message in
                    message.mayHaveArrived = false
                    for index in message.files.indices { message.files[index].phase = .local }
                }
            }
        }
        var ids: [String] = []
        for file in message.files { ids.append(try await upload(file.id, of: message.id, roomId: message.roomId)) }
        do { try await post(message, fileIds: ids) }
        catch let error as APIError where error.code == "file_not_found" && !ids.isEmpty {
            // The server deletes uploads nobody sent within a day. The phone still has the bytes.
            try change(message.id) { message in for index in message.files.indices { message.files[index].phase = .local } }
            ids = []
            for file in message.files { ids.append(try await upload(file.id, of: message.id, roomId: message.roomId)) }
            try await post(message, fileIds: ids)
        }
    }

    /// The server would take reply 501 and then never show it, so each reply asks for the thread's count first.
    /// Returns the reply when an earlier try turns out to have worked.
    private func checkRoom(in rootId: String, for message: OutboxMessage) async throws -> RoomMessage? {
        guard let root = root(rootId, in: message.roomId) else { return nil }
        guard let fresh = try await api.older(roomId: message.roomId, before: root.seq + 1).last, fresh.id == rootId else { throw APIError.unclear(status: 0) }
        guard fresh.replyCount >= RoomLimits.repliesPerThread else { return nil }
        let isUnsure = outbox.first { $0.id == message.id }?.mayHaveArrived == true
        if isUnsure, let found = try await api.replies(roomId: message.roomId, rootId: rootId).first(where: { $0.id == message.id }) { return found }
        throw APIError.refused(code: isUnsure ? "thread_full_unsure" : "thread_full", status: 0, message: nil, field: nil)
    }

    private static func readyIds(_ message: OutboxMessage) -> [String]? {
        let ids = message.files.compactMap { file -> String? in if case .ready(let saved) = file.phase { return saved.id } else { return nil } }
        return ids.count == message.files.count ? ids : nil
    }

    private func post(_ message: OutboxMessage, fileIds: [String]) async throws {
        var arrived: RoomMessage?
        if let rootId = message.threadRootId { arrived = try await checkRoom(in: rootId, for: message) }
        guard !stopped else { throw CancellationError() }
        guard maySend else { throw Held() }
        try change(message.id) { $0.mayHaveArrived = true }
        do {
            let saved = if let arrived { arrived } else { try await api.send(roomId: message.roomId, SendMessageInput(id: message.id, body: message.body, threadRootId: message.threadRootId, fileIds: fileIds)) }
            guard !stopped else { throw CancellationError() }
            receive(saved)
            // The room had a gap, so the message waits for the repair. The server has it, so it must not be sent again.
            if outbox.contains(where: { $0.id == saved.id }) { await repairs[message.roomId]?.value }
            if outbox.contains(where: { $0.id == saved.id }) { forget(saved.id, saving: message.roomId) }
        } catch let error as APIError {
            if case .refused = error { try change(message.id) { $0.mayHaveArrived = false } }
            throw error
        }
    }

    private func upload(_ fileId: String, of messageId: String, roomId: String) async throws -> String {
        guard let file = outbox.first(where: { $0.id == messageId })?.files.first(where: { $0.id == fileId }) else { throw CancellationError() }
        func set(_ phase: OutboxFile.Phase) throws {
            try change(messageId) { message in
                if let index = message.files.firstIndex(where: { $0.id == fileId }) { message.files[index].phase = phase; if case .created = phase { message.files[index].placedAt = .now } }
            }
        }
        switch file.phase {
        case .ready(let saved): return saved.id
        case .created(let serverId):
            // The bytes may have arrived before the answer was lost.
            do {
                let saved = try await api.completeUpload(roomId: roomId, fileId: serverId)
                try set(.ready(saved))
                return saved.id
            } catch let error as APIError where ["file_not_ready", "file_not_found"].contains(error.code) { break }
        case .local: break
        }
        let copy = store.filesFolder.appending(path: file.localName)
        guard FileManager.default.fileExists(atPath: copy.path) else {
            throw APIError.refused(code: "file_missing", status: 0, message: nil, field: nil)
        }
        let made = try await api.createUpload(roomId: roomId, name: file.name, size: file.sizeBytes)
        try set(.created(fileId: made.fileId))
        try await api.upload(copy, to: made.uploadURL) { [weak self] part in
            Task { @MainActor in if self?.stopped == false { self?.uploads[fileId] = part } }
        }
        let saved = try await api.completeUpload(roomId: roomId, fileId: made.fileId)
        try set(.ready(saved))
        uploads[fileId] = nil
        return saved.id
    }

    public func localCopy(_ file: OutboxFile) -> URL { store.filesFolder.appending(path: file.localName) }
    public func deleteFiles(_ files: [OutboxFile]) {
        for file in files {
            uploads[file.id] = nil
            try? FileManager.default.removeItem(at: localCopy(file))
        }
    }

    // MARK: Editing

    /// Shows the new text at once. The saved text stays below it until the server answers.
    /// Edits of one message go one after the other, so the last one written is the last one saved.
    @discardableResult
    public func edit(_ message: RoomMessage, body: String) async -> Bool {
        guard message.isOwn(viewerId), !stopped else { return false }
        let attempt = EditAttempt(text: body), before = editing[message.id]
        edits[message.id] = attempt
        let task = Task { [self] in
            _ = await before?.value
            // A newer edit took its place while it waited.
            guard !stopped, edits[message.id]?.id == attempt.id else { return true }
            return await save(attempt, of: message)
        }
        editing[message.id] = task
        defer { if editing[message.id] == task { editing[message.id] = nil } }
        return await task.value
    }
    @ObservationIgnored private var editing: [String: Task<Bool, Never>] = [:]

    private func save(_ attempt: EditAttempt, of message: RoomMessage) async -> Bool {
        let body = attempt.text
        func end(_ problem: String?) {
            guard edits[message.id]?.id == attempt.id else { return }
            if let problem { edits[message.id]?.problem = problem } else { edits[message.id] = nil }
        }
        for _ in 0..<50 where !maySend && !stopped { try? await Task.sleep(for: .milliseconds(200)) }
        guard !stopped else { return false }
        guard maySend else { end("You are offline. Your edit was not saved."); return false }
        do {
            let saved = try await api.edit(roomId: message.roomId, messageId: message.id, body: body)
            guard !stopped else { return false }
            receive(saved)
            await repairs[message.roomId]?.value
            end(nil)
            return true
        } catch let error as APIError {
            guard !stopped else { return false }
            if case .refused = error { end(Self.reason(error)); return false }
            end(error == .offline ? "You are offline. Your edit was not saved." : Self.editUnconfirmed)
            if error != .offline || !isOffline, await holds(message, body) { end(nil) }
            return false
        } catch {
            if !stopped { end(Self.editUnconfirmed) }
            return false
        }
    }

    /// The answer to an edit was lost. Reads the place that holds the message to see whether it was saved.
    private func holds(_ message: RoomMessage, _ body: String) async -> Bool {
        let found: RoomMessage?
        if let rootId = message.threadRootId {
            found = try? await api.replies(roomId: message.roomId, rootId: rootId).first { $0.id == message.id }
        } else {
            found = try? await api.older(roomId: message.roomId, before: message.seq + 1).last { $0.id == message.id }
        }
        guard !stopped, let found, found.body == body else { return false }
        receive(found)
        return true
    }

    /// An edit on its way may still win, so going back to the old words is an edit too.
    public func isSaving(edit id: String) -> Bool { editing[id] != nil }
    public func forgetEdit(_ id: String) { edits[id] = nil }

    // MARK: Read positions

    public func markRead(_ read: RoomRead) {
        guard !stopped, (unsavedReads[read.key]?.seq ?? -1) < read.seq else { return }
        if read.threadRootId == nil, let room = room(read.roomId), read.seq <= room.seenThroughSeq { return }
        unsavedReads[read.key] = read
        try? store.save(read: read)
        let known = state.applyRead(read, viewerId: viewerId)
        save([read.roomId])
        if !known { countAgain[read.key] = read }
        readTimer = readTimer ?? Task { [weak self] in
            try? await Task.sleep(for: Self.readDelay)
            self?.readTimer = nil
            self?.flushReads()
        }
    }
    @ObservationIgnored private var countAgain: [String: RoomRead] = [:]

    public func flushReads() {
        guard !stopped, maySend, !flushing, !unsavedReads.isEmpty else { return }
        flushing = true
        let batch = Array(unsavedReads.values.prefix(100))
        Task { [self] in
            defer { flushing = false }
            guard (try? await api.markRead(batch)) != nil, !stopped else { return }
            for read in batch where (unsavedReads[read.key]?.seq ?? 0) <= read.seq { unsavedReads[read.key] = nil }
            try? store.confirm(reads: batch)
            noteReads(batch)
            let asks = countAgain.values
            countAgain = [:]
            asks.forEach(recount)
            if !unsavedReads.isEmpty { Task { self.flushReads() } }
        }
    }

    // MARK: Saving

    private func save(_ roomIds: Set<String>) {
        guard !stopped else { return }
        store.saveLater(rooms: roomIds.compactMap { state.rooms[$0]?.room })
    }
    private func saveThread(_ rootId: String) {
        // A closed thread holds only its first message, which must not replace the saved copy.
        guard !stopped, openThreads.contains(rootId), let thread = state.threads[rootId] else { return }
        store.saveLater(thread: thread, rootId: rootId)
    }

    // MARK: Words

    static func reason(_ error: Error) -> String {
        switch (error as? APIError)?.code {
        case "room_not_found": "This chat isn't available any more."
        case "room_archived": "This chat is archived."
        case "thread_not_found": "This thread isn't available any more."
        case "thread_full_unsure": "This thread is full. The reply may have been sent."
        case "thread_full": "This thread is full. Send it in the chat instead."
        case "message_not_found": "This message can't be edited."
        case "message_empty": "Write something first."
        case "too_many_files": "Send up to 10 files at a time."
        case "file_too_large": "Files can be up to 50 MB."
        case "unsupported_type": "Draft can't take this type of file."
        case "file_missing": "The file is no longer on this phone."
        case "upload_failed": "The file could not be uploaded."
        case "name_taken": "A channel with this name exists already."
        case "name_required": "Give it a name."
        case "members_required": "Pick at least one person."
        case "member_not_found": "One of these people is no longer in your workspace."
        case .some, .none: (error as? APIError) == .offline ? "You are offline." : "Something went wrong. Try again."
        }
    }
    public static func message(for error: Error) -> String { reason(error) }
}
