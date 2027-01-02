import Foundation
@testable import DraftKit

/// The room rules of the database functions, in memory, for one workspace.
final class FakeServer: @unchecked Sendable {
    struct Stored { var message: RoomMessage; var order: Int }
    private let lock = NSRecursiveLock()
    var rooms: [String: Room] = [:]
    var messages: [String: [RoomMessage]] = [:]
    var seen: [String: [String: Int]] = [:]
    var uploads: [String: (room: String, name: String, size: Int, arrived: Bool, sent: Bool)] = [:]
    var people = [RoomPerson(id: "ada", name: "Ada"), RoomPerson(id: "sam", name: "Sam")]
    var listeners: [String: (Signal) -> Void] = [:]
    /// Drops live updates for these people, as a closed socket does.
    var deaf: Set<String> = []

    func locked<T>(_ work: () throws -> T) rethrows -> T { lock.lock(); defer { lock.unlock() }; return try work() }

    @discardableResult
    func addRoom(_ id: String, kind: RoomKind = .channel, name: String? = nil, members: [String] = []) -> String {
        locked { rooms[id] = Room(id: id, kind: kind, name: name ?? id, memberIds: members); messages[id] = [] }
        return id
    }

    private func tell(_ name: String, _ payload: some Encodable, to only: String? = nil) {
        let data = try! DraftJSON.encoder.encode(payload)
        for (person, listener) in listeners where !deaf.contains(person) && (only == nil || only == person) { listener(.event(name: name, payload: data)) }
    }

    @discardableResult
    func post(_ room: String, by author: String, _ body: String, id: String = UUID().uuidString, root: String? = nil, files: [String] = [], agent: Bool = false) throws -> RoomMessage {
        try locked {
            guard rooms[room] != nil else { throw APIError.refused(code: "room_not_found", status: 404, message: nil, field: nil) }
            if let held = messages[room]!.first(where: { $0.id == id }) { return held }
            for file in files {
                guard let row = uploads[file], !row.sent else { throw APIError.refused(code: "file_not_found", status: 404, message: nil, field: nil) }
                guard row.arrived else { throw APIError.refused(code: "file_not_ready", status: 409, message: nil, field: nil) }
            }
            files.forEach { uploads[$0]!.sent = true }
            rooms[room]!.lastSeq += 1
            rooms[room]!.lastChangeSeq += 1
            let message = RoomMessage(id: id, roomId: room, seq: rooms[room]!.lastSeq, changeSeq: rooms[room]!.lastChangeSeq, authorKind: agent ? .agent : .person,
                                      authorUserId: author, threadRootId: root, body: body, createdAt: Date(timeIntervalSince1970: 1_800_000_000 + Double(rooms[room]!.lastSeq)),
                                      files: files.map { RoomFile(id: $0, name: uploads[$0]!.name, mime: "image/jpeg", sizeBytes: uploads[$0]!.size) })
            messages[room]!.append(message)
            rooms[room]!.lastMessageAt = message.createdAt
            tell("room.message", message)
            return message
        }
    }

    @discardableResult
    func edit(_ room: String, _ id: String, _ body: String) throws -> RoomMessage {
        try locked {
            guard let index = messages[room]?.firstIndex(where: { $0.id == id }) else { throw APIError.refused(code: "message_not_found", status: 404, message: nil, field: nil) }
            rooms[room]!.lastChangeSeq += 1
            messages[room]![index].body = body
            messages[room]![index].changeSeq = rooms[room]!.lastChangeSeq
            messages[room]![index].editedAt = Date(timeIntervalSince1970: 1_900_000_000)
            tell("room.message", messages[room]![index])
            return messages[room]![index]
        }
    }

    @discardableResult
    func react(_ room: String, _ id: String, _ emoji: String, by person: String, on: Bool) throws -> RoomMessage {
        try locked {
            guard let index = messages[room]?.firstIndex(where: { $0.id == id }) else { throw APIError.refused(code: "message_not_found", status: 404, message: nil, field: nil) }
            let next = messages[room]![index].reactions.setting(emoji, by: person, on: on)
            guard next != messages[room]![index].reactions else { return messages[room]![index] }
            rooms[room]!.lastChangeSeq += 1
            messages[room]![index].reactions = next
            messages[room]![index].changeSeq = rooms[room]!.lastChangeSeq
            tell("room.message", messages[room]![index])
            return messages[room]![index]
        }
    }

    func page(_ room: String, for person: String, before: Int? = nil) -> [RoomMessage] {
        locked {
            let all = messages[room] ?? []
            return all.filter { $0.threadRootId == nil && $0.seq < before ?? .max }.suffix(40).map { top in
                var top = top
                let replies = all.filter { $0.threadRootId == top.id }
                top.replyCount = replies.count
                top.newReplies = replies.filter { $0.seq > seen[person]?[top.id] ?? 0 && !$0.isOwn(person) }.count
                top.lastReplyAt = replies.last?.createdAt
                top.inThread = top.isOwn(person) || replies.contains { $0.isOwn(person) }
                return top
            }
        }
    }

    func snapshot(_ room: String, for person: String) throws -> Room {
        try locked {
            guard var found = rooms[room] else { throw APIError.refused(code: "room_not_found", status: 404, message: nil, field: nil) }
            found.seenThroughSeq = seen[person]?[room] ?? 0
            found.unread = messages[room]!.filter { $0.threadRootId == nil && $0.seq > found.seenThroughSeq && !$0.isOwn(person) }.count
            found.messages = page(room, for: person)
            found.hasThreadNews = messages[room]!.contains { root in
                root.threadRootId == nil && messages[room]!.contains { $0.threadRootId == root.id && $0.seq > seen[person]?[root.id] ?? 0 && !$0.isOwn(person) }
                    && (root.isOwn(person) || messages[room]!.contains { $0.threadRootId == root.id && $0.isOwn(person) })
            }
            return found
        }
    }

    func markRead(_ reads: [RoomRead], for person: String) {
        locked {
            for read in reads where rooms[read.roomId] != nil {
                seen[person, default: [:]][read.key] = max(seen[person]?[read.key] ?? 0, min(read.seq, rooms[read.roomId]!.lastSeq))
            }
            tell("room.read", ["reads": reads], to: person)
        }
    }
}

/// One person's connection to the fake server, with the ways a phone's connection fails.
final class FakeAPI: RoomsAPI, @unchecked Sendable {
    let server: FakeServer
    let person: String
    var offline = false
    /// The write happens and its answer is lost, this many times.
    var loseAnswers = 0
    var sent: [SendMessageInput] = []
    /// Runs after the server answered and before the phone gets it.
    var beforeAnswer: ((String) async -> Void)?

    init(_ server: FakeServer, _ person: String) { self.server = server; self.person = person }

    private func reach() async throws { await Task.yield(); if offline { throw APIError.offline } }
    private func answer<T>(_ what: String, _ value: T, write: Bool = false) async throws -> T {
        await beforeAnswer?(what)
        if write, loseAnswers > 0 { loseAnswers -= 1; throw APIError.unclear(status: 502) }
        return value
    }

    func list() async throws -> RoomsOverview {
        try await reach()
        let overview = try server.locked { RoomsOverview(rooms: try server.rooms.keys.sorted().map { try server.snapshot($0, for: person) }, people: server.people) }
        return try await answer("list", overview)
    }
    func room(_ id: String) async throws -> Room { try await reach(); return try await answer("room", try server.snapshot(id, for: person)) }
    func create(_ input: CreateRoomInput) async throws -> Room {
        try await reach()
        let id = server.addRoom(UUID().uuidString, kind: input.kind, name: input.name, members: input.memberIds)
        return try await answer("create", try server.snapshot(id, for: person), write: true)
    }
    func older(roomId: String, before: Int) async throws -> [RoomMessage] { try await reach(); return try await answer("older", server.page(roomId, for: person, before: before)) }
    func replies(roomId: String, rootId: String) async throws -> [RoomMessage] {
        try await reach()
        return try await answer("replies", Array(server.locked { server.messages[roomId]!.filter { $0.threadRootId == rootId } }.prefix(500)))
    }
    func send(roomId: String, _ input: SendMessageInput) async throws -> RoomMessage {
        try await reach()
        sent.append(input)
        return try await answer("send", try server.post(roomId, by: person, input.body, id: input.id, root: input.threadRootId, files: input.fileIds), write: true)
    }
    func edit(roomId: String, messageId: String, body: String, mentionedUserIds: [String]) async throws -> RoomMessage {
        try await reach()
        return try await answer("edit", try server.edit(roomId, messageId, body), write: true)
    }
    func react(roomId: String, messageId: String, emoji: String, on: Bool) async throws -> RoomMessage {
        try await reach()
        return try await answer("react", try server.react(roomId, messageId, emoji, by: person, on: on), write: true)
    }
    func markRead(_ reads: [RoomRead]) async throws { try await reach(); server.markRead(reads, for: person); _ = try await answer("read", (), write: true) }
    func setNotifyLevel(roomId: String, level: RoomNotifyLevel?) async throws { try await reach(); server.locked { server.rooms[roomId]?.notifyLevel = level?.rawValue } }
    func createUpload(roomId: String, name: String, size: Int) async throws -> (fileId: String, uploadURL: URL) {
        try await reach()
        let id = UUID().uuidString
        server.locked { server.uploads[id] = (roomId, name, size, false, false) }
        return (id, URL(string: "https://storage.test/\(id)")!)
    }
    func upload(_ file: URL, to link: URL, progress: @escaping @Sendable (Double) -> Void) async throws {
        try await reach()
        server.locked { server.uploads[link.lastPathComponent]?.arrived = true }
        _ = try await answer("put", (), write: true)
    }
    func completeUpload(roomId: String, fileId: String) async throws -> RoomFile {
        try await reach()
        guard let row = server.locked({ server.uploads[fileId] }) else { throw APIError.refused(code: "file_not_found", status: 404, message: nil, field: nil) }
        guard row.arrived else { throw APIError.refused(code: "file_not_ready", status: 409, message: nil, field: nil) }
        return RoomFile(id: fileId, name: row.name, mime: "image/jpeg", sizeBytes: row.size)
    }
    func fileURLs(_ ids: [String]) async throws -> [String: RoomFileURLs] { [:] }
}

struct FakeSignals: SignalSource {
    let server: FakeServer
    let person: String
    func watch(_ topic: String) -> AsyncStream<Signal> {
        AsyncStream { continuation in
            server.locked { server.listeners[person] = { continuation.yield($0) } }
            continuation.yield(.catchUp)
            continuation.onTermination = { [server, person] _ in server.locked { server.listeners[person] = nil } }
        }
    }
}

func scratchFolder() -> URL { FileManager.default.temporaryDirectory.appending(path: "draftkit-\(UUID().uuidString)", directoryHint: .isDirectory) }

/// Waits until a condition is true. Fails loudly instead of hanging.
@MainActor
func until(_ what: String, _ check: () -> Bool) async throws {
    for _ in 0..<2_000 {
        if check() { return }
        try await Task.sleep(for: .milliseconds(2))
    }
    throw NSError(domain: "until", code: 0, userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for \(what)"])
}
