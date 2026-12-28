import Foundation

/// A file waiting to go with a message. The bytes are the app's own copy, so they survive a restart.
public struct OutboxFile: Codable, Hashable, Identifiable, Sendable {
    public enum Phase: Codable, Hashable, Sendable {
        case local
        /// The server made a place for it. The bytes may or may not have arrived.
        case created(fileId: String)
        case ready(RoomFile)
    }
    public var id: String
    public var name: String
    public var sizeBytes: Int
    public var mime: String?
    /// The name of the copy in the account's files folder.
    public var localName: String
    public var width: Int?
    public var height: Int?
    public var phase: Phase = .local
    /// When the server made a place for it. The server deletes an unsent upload after a day.
    public var placedAt: Date?
    func isStale(_ now: Date) -> Bool { phase != .local && now.timeIntervalSince(placedAt ?? .distantPast) > 20 * 3600 }

    public init(id: String = UUID().uuidString.lowercased(), name: String, sizeBytes: Int, mime: String?, localName: String, width: Int? = nil, height: Int? = nil) {
        self.id = id; self.name = name; self.sizeBytes = sizeBytes; self.mime = mime; self.localName = localName; self.width = width; self.height = height
    }

    public var isImage: Bool { mime?.hasPrefix("image/") ?? false }
    public var isVideo: Bool { mime == "video/mp4" }
}

/// A message this phone is sending. It leaves the outbox when the server's copy is saved.
public struct OutboxMessage: Codable, Hashable, Identifiable, Sendable {
    public enum State: Codable, Hashable, Sendable {
        case waiting
        case failed(code: String)
        /// The server has it, and the room on this phone does not show it yet. It stays visible here until the room caught up
        /// with this change. It is never sent again.
        case arrived(changeSeq: Int)
        private enum FailedCodingKeys: String, CodingKey { case code = "reason" }
    }
    public var id: String
    public var roomId: String
    public var threadRootId: String?
    public var body: String
    public var files: [OutboxFile]
    public var createdAt: Date
    public var state: State = .waiting
    /// A send was tried and its answer was lost, so the server may already have the message.
    public var mayHaveArrived = false

    public init(id: String = UUID().uuidString.lowercased(), roomId: String, threadRootId: String?, body: String, files: [OutboxFile], createdAt: Date = Date()) {
        self.id = id; self.roomId = roomId; self.threadRootId = threadRootId; self.body = body; self.files = files; self.createdAt = createdAt
    }

    public var failure: String? { if case .failed(let code) = state { return code } else { return nil } }
    public var isFailed: Bool { failure != nil }
    public var hasArrived: Bool { if case .arrived = state { return true } else { return false } }
    /// The draft it came from. A reply that a full thread refused can only go to the chat.
    var draftPlace: String { failure?.hasPrefix("thread_full") == true ? roomId : threadRootId ?? roomId }
}

/// Text and files the person has not sent. `place` is a room id, or a thread's first message.
public struct Draft: Codable, Equatable, Sendable {
    public var text: String
    public var files: [OutboxFile]
    public init(text: String = "", files: [OutboxFile] = []) { self.text = text; self.files = files }
    public var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty }
}

/// The messages on their way, oldest first, and every rule about them. It does nothing itself: it says what to do next and takes
/// in how that went, so each rule can be tested without a network.
struct Outbox: Equatable, Sendable {
    enum Step: Equatable, Sendable {
        case upload(OutboxFile)
        /// The bytes may have arrived before an answer was lost, so the server is asked first.
        case confirm(OutboxFile, serverId: String)
        case post(fileIds: [String])
    }
    enum Next: Equatable, Sendable {
        case goOn
        /// Try the same again after a pause. `tries` says how often it went wrong in a row.
        case pause(tries: Int)
        case stop
    }
    /// How often the server may fail before the person is told. No connection never counts as its failure.
    static let patience = 6

    private(set) var messages: [OutboxMessage] = []
    private var tries: [String: Int] = [:]
    private var serverFailures: [String: Int] = [:]
    /// What was made again since the last good connection, by message and file, so a server that keeps refusing is not asked forever.
    private var remade: [String: Set<String>] = [:]

    init(_ messages: [OutboxMessage] = []) { self.messages = messages }

    // MARK: Asking

    subscript(_ id: String) -> OutboxMessage? { messages.first { $0.id == id } }

    /// The message a room sends now. One that failed holds the ones behind it, so the order stays.
    func next(in roomId: String) -> OutboxMessage? {
        messages.first { $0.roomId == roomId && !$0.hasArrived }.flatMap { $0.isFailed ? nil : $0 }
    }
    var rooms: Set<String> { Set(messages.map(\.roomId)) }
    /// Whether the server lacks something, so signing out would lose it.
    var hasUnsent: Bool { messages.contains { !$0.hasArrived } }
    var isSending: Bool { messages.contains { $0.state == .waiting } }

    /// Messages the server has and the room now shows, after it caught up with a change.
    func arrived(in roomId: String, through changeSeq: Int) -> [String] {
        messages.filter { if $0.roomId == roomId, case .arrived(let seq) = $0.state { seq <= changeSeq } else { false } }.map(\.id)
    }

    /// What to do now for a message. An old upload is made again first: the server can delete it while the message claims it.
    mutating func step(_ id: String, now: Date = .now) -> Step? {
        edit(id) { for index in $0.files.indices where $0.files[index].isStale(now) { $0.files[index].phase = .local } }
        guard let message = self[id] else { return nil }
        var ids: [String] = []
        for file in message.files {
            switch file.phase {
            case .local: return .upload(file)
            case .created(let serverId): return .confirm(file, serverId: serverId)
            case .ready(let saved): ids.append(saved.id)
            }
        }
        return .post(fileIds: ids)
    }

    // MARK: What happened

    mutating func add(_ message: OutboxMessage) { messages.append(message) }
    mutating func remove(_ id: String) { messages.removeAll { $0.id == id }; startOver(id) }
    mutating func retry(_ id: String) { edit(id) { $0.state = .waiting }; startOver(id) }

    mutating func uploadPlaced(_ fileId: String, of id: String, serverId: String, now: Date = .now) {
        editFile(fileId, of: id) { $0.phase = .created(fileId: serverId); $0.placedAt = now }
    }
    mutating func uploadReady(_ fileId: String, of id: String, _ saved: RoomFile) { editFile(fileId, of: id) { $0.phase = .ready(saved) } }

    /// From here on the server may have the message, whatever answer comes.
    mutating func willPost(_ id: String) { edit(id) { $0.mayHaveArrived = true } }
    mutating func arrived(_ id: String, changeSeq: Int) { edit(id) { $0.state = .arrived(changeSeq: changeSeq) } }

    /// The server refused the post itself, so it does not have the message.
    mutating func postRefused(_ id: String) { edit(id) { $0.mayHaveArrived = false } }

    mutating func went(wrong error: Error, at step: Step, of id: String) -> Next {
        guard let message = self[id] else { return .goOn }
        let problem = error as? APIError
        if problem?.isTemporary == true {
            remade[id] = nil
            tries[id, default: 0] += 1
            if case .unclear = problem { serverFailures[id, default: 0] += 1 }
            return serverFailures[id, default: 0] >= Self.patience ? fail(id, "unclear") : .pause(tries: tries[id]!)
        }
        // The server deletes uploads nobody sent within a day. The phone still has the bytes.
        if ["file_not_found", "file_not_ready"].contains(problem?.code) {
            switch step {
            case .confirm(let file, _) where remade[id, default: []].insert(file.id).inserted:
                editFile(file.id, of: id) { $0.phase = .local }
                return .goOn
            case .post where !message.files.isEmpty && remade[id, default: []].insert(id).inserted:
                edit(id) { for index in $0.files.indices { $0.files[index].phase = .local } }
                return .goOn
            default: break
            }
        }
        return fail(id, problem?.code ?? "unknown")
    }

    private mutating func fail(_ id: String, _ code: String) -> Next { edit(id) { $0.state = .failed(code: code) }; return .stop }
    private mutating func startOver(_ id: String) { tries[id] = nil; serverFailures[id] = nil; remade[id] = nil }
    private mutating func edit(_ id: String, _ change: (inout OutboxMessage) -> Void) {
        if let index = messages.firstIndex(where: { $0.id == id }) { change(&messages[index]) }
    }
    private mutating func editFile(_ fileId: String, of id: String, _ change: (inout OutboxFile) -> Void) {
        edit(id) { message in if let index = message.files.firstIndex(where: { $0.id == fileId }) { change(&message.files[index]) } }
    }
}
