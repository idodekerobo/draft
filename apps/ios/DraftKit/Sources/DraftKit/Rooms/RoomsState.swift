import Foundation

/// The rooms on the phone and the rules that change them. It has no input or output, so every rule can be tested alone.
public struct RoomsState: Equatable, Sendable {
    public struct Held: Equatable, Sendable {
        /// `messages` holds every loaded top-level message without a hole, oldest first. It can reach further back than the saved ones.
        public var room: Room
        /// Goes up when a missed change makes loaded history untrustworthy. Answers asked for under an older number are dropped.
        public var generation = 0
        public var reachedStart: Bool

        init(_ room: Room) {
            self.room = room
            reachedStart = room.messages.count < RoomLimits.pageSize
        }
    }

    public struct Thread: Equatable, Sendable, Codable {
        public var roomId: String
        /// The message the thread is about, which can be older than the room's loaded ones.
        public var root: RoomMessage?
        public var replies: [RoomMessage]
        /// A change in the room was missed, so an edit or a reply may be absent.
        public var isStale = false
        /// Every reply is loaded. The server gives only the oldest 500.
        public var isComplete = false
    }

    public enum Outcome: Equatable, Sendable {
        case applied
        /// Applied, but the counts need the server: the message it answers is older than the room's newest page.
        case appliedUncounted
        case stale
        /// An earlier change was missed, or the room is unknown.
        case gap
    }

    public internal(set) var rooms: [String: Held] = [:]
    public internal(set) var people: [String: RoomPerson] = [:]
    public internal(set) var threads: [String: Thread] = [:]

    public init() {}

    public func name(of userId: String) -> String { people[userId]?.name ?? "Former teammate" }

    // MARK: Live changes

    mutating func apply(_ message: RoomMessage, viewerId: String) -> Outcome {
        guard var held = rooms[message.roomId] else { return .gap }
        if message.changeSeq <= held.room.lastChangeSeq { return .stale }
        if message.changeSeq != held.room.lastChangeSeq + 1 { return .gap }

        let isNew = message.seq > held.room.lastSeq
        let own = message.isOwn(viewerId)
        var outcome = Outcome.applied
        held.room.lastChangeSeq = message.changeSeq
        if isNew {
            held.room.lastSeq = message.seq
            held.room.lastMessageAt = message.createdAt
        }
        if isNew, !own, message.mentionedUserIds.contains(viewerId) { held.room.hasMention = true }
        if !isNew {
            if let index = held.room.messages.firstIndex(where: { $0.id == message.id }) {
                held.room.messages[index] = held.room.messages[index].updated(with: message)
            }
        } else if let rootId = message.threadRootId {
            // An older page carries no watermark, so it may count this reply already. Only the server knows.
            if let index = held.room.messages.firstIndex(where: { $0.id == rootId }), index >= held.room.messages.count - RoomLimits.pageSize {
                if !own, held.room.messages[index].inThread { held.room.hasThreadNews = true }
                held.room.messages[index].replyCount += 1
                held.room.messages[index].newReplies += own ? 0 : 1
                held.room.messages[index].lastReplyAt = message.createdAt
                held.room.messages[index].inThread = held.room.messages[index].inThread || own
            } else {
                outcome = .appliedUncounted
            }
        } else {
            var top = message
            top.replyCount = 0; top.newReplies = 0; top.lastReplyAt = nil; top.inThread = own
            held.room.messages.append(top)
            if !own { held.room.unread += 1 }
        }
        rooms[message.roomId] = held
        applyReply(message)
        return outcome
    }

    /// Puts a reply, or an edit of one, into its loaded thread. The newest copy wins, whichever arrives first.
    mutating func applyReply(_ message: RoomMessage) {
        guard let rootId = message.threadRootId else {
            if let root = threads[message.id]?.root { threads[message.id]?.root = root.updated(with: message) }
            return
        }
        guard var thread = threads[rootId] else { return }
        if let index = thread.replies.firstIndex(where: { $0.id == message.id }) {
            guard thread.replies[index].changeSeq < message.changeSeq else { return }
            thread.replies[index] = message
        } else {
            let at = thread.replies.lastIndex { $0.seq < message.seq }.map { $0 + 1 } ?? 0
            thread.replies.insert(message, at: at)
        }
        threads[rootId] = thread
    }

    // MARK: Reactions

    func held(_ message: RoomMessage) -> RoomMessage? {
        rooms[message.roomId]?.room.messages.first { $0.id == message.id }
            ?? message.threadRootId.flatMap { threads[$0]?.replies.first { $0.id == message.id } }
            ?? threads[message.id]?.root
    }

    /// Changes this person's reaction everywhere the message is held. The version stays, so the server's copy replaces it.
    mutating func react(_ emoji: String, on: Bool, by userId: String, to message: RoomMessage) {
        func change(_ held: inout RoomMessage) { if held.id == message.id { held.reactions = held.reactions.setting(emoji, by: userId, on: on) } }
        if let index = rooms[message.roomId]?.room.messages.firstIndex(where: { $0.id == message.id }) { change(&rooms[message.roomId]!.room.messages[index]) }
        let rootId = message.threadRootId ?? message.id
        guard var thread = threads[rootId] else { return }
        if thread.root != nil { change(&thread.root!) }
        for index in thread.replies.indices { change(&thread.replies[index]) }
        threads[rootId] = thread
    }

    // MARK: Server snapshots

    /// Whether a snapshot shows that this phone missed a change, so loaded history before it cannot be trusted.
    func missedChanges(_ fresh: Room) -> Bool {
        guard let held = rooms[fresh.id] else { return false }
        return fresh.lastChangeSeq > held.room.lastChangeSeq
    }

    /// Puts a fetched room in place. `older` holds pages fetched again after a missed change, ending where the snapshot begins.
    /// Returns false for a snapshot that is older than what the phone has.
    @discardableResult
    mutating func applySnapshot(_ fresh: Room, older: [RoomMessage] = [], unsavedReads: [String: RoomRead] = [:]) -> Bool {
        guard var held = rooms[fresh.id] else {
            rooms[fresh.id] = Held(fresh)
            replay(Array(unsavedReads.values), in: fresh.id)
            return true
        }
        if fresh.lastChangeSeq < held.room.lastChangeSeq { return false }
        let seen = RoomRead(roomId: fresh.id, seq: held.room.seenThroughSeq)
        let missed = fresh.lastChangeSeq > held.room.lastChangeSeq
        let firstFresh = fresh.messages.first?.seq ?? 0
        let kept = missed ? older.filter { $0.seq < firstFresh } : held.room.messages.filter { $0.seq < firstFresh }
        // Counts of replies on kept history come from the page they were loaded with.
        held.reachedStart = kept.isEmpty ? fresh.messages.count < RoomLimits.pageSize : held.reachedStart && (!missed || !older.isEmpty)
        held.room = fresh
        held.room.messages = kept + fresh.messages
        if missed {
            held.generation += 1
            for (rootId, thread) in threads where thread.roomId == fresh.id { threads[rootId]?.isStale = true }
        }
        rooms[fresh.id] = held
        replay(unsavedReads.values + [seen], in: fresh.id)
        return true
    }

    /// Takes the whole list. A room the server no longer lists is gone for this person. Returns the ids of removed rooms.
    mutating func setNotifyLevel(_ level: String?, roomId: String) { rooms[roomId]?.room.notifyLevel = level }

    mutating func removeRooms(notIn listed: Set<String>) -> [String] {
        let gone = rooms.keys.filter { !listed.contains($0) }
        gone.forEach { remove($0) }
        return gone
    }

    mutating func remove(_ roomId: String) {
        rooms[roomId] = nil
        threads = threads.filter { $0.value.roomId != roomId }
    }

    /// Adds an older page above the loaded messages. Drops it when it was asked for before a repair, or no longer fits.
    @discardableResult
    mutating func prepend(_ page: [RoomMessage], to roomId: String, before: Int, generation: Int, unsavedReads: [String: RoomRead] = [:]) -> Bool {
        guard var held = rooms[roomId], held.generation == generation, held.room.messages.first?.seq == before else { return false }
        let known = Set(held.room.messages.map(\.id))
        held.room.messages = page.filter { !known.contains($0.id) } + held.room.messages
        if page.count < RoomLimits.pageSize { held.reachedStart = true }
        rooms[roomId] = held
        replay(Array(unsavedReads.values), in: roomId)
        return true
    }

    /// Puts a whole thread in place. `root` was read after the replies, so its count proves whether they are all there.
    @discardableResult
    mutating func setReplies(_ replies: [RoomMessage], root: RoomMessage, roomId: String, generation: Int) -> Bool {
        guard let held = rooms[roomId], held.generation == generation else { return false }
        // A live reply that landed while the request was in flight is newer than its answer.
        let arrived = threads[root.id]?.isStale == false ? threads[root.id]!.replies : []
        threads[root.id] = Thread(roomId: roomId, root: root, replies: replies, isComplete: replies.count < RoomLimits.repliesPerThread || replies.count >= root.replyCount)
        arrived.forEach { applyReply($0) }
        return true
    }

    /// Takes the server's counts for one loaded message. The server does not know reads that are still on their way to it.
    mutating func setSummary(_ message: RoomMessage, unsavedReads: [String: RoomRead] = [:]) {
        guard let index = rooms[message.roomId]?.room.messages.firstIndex(where: { $0.id == message.id }) else { return }
        let held = rooms[message.roomId]!.room.messages[index]
        rooms[message.roomId]!.room.messages[index] = held.changeSeq > message.changeSeq ? message.updated(with: held) : message
        replay(Array(unsavedReads.values), in: message.roomId)
    }

    // MARK: Reads

    /// Moves a read position forward. Returns false when the loaded messages cannot prove the new count, so the server must be asked.
    @discardableResult
    mutating func applyRead(_ read: RoomRead, viewerId: String) -> Bool {
        guard var held = rooms[read.roomId] else { return true }
        var known = true
        if let rootId = read.threadRootId {
            guard let index = held.room.messages.firstIndex(where: { $0.id == rootId }) else { return false }
            if read.seq >= held.room.lastSeq {
                held.room.messages[index].newReplies = 0
            } else if let thread = threads[rootId], !thread.isStale {
                let fresh = thread.replies.filter { $0.seq > read.seq && !$0.isOwn(viewerId) }.count
                held.room.messages[index].newReplies = min(held.room.messages[index].newReplies, fresh)
            } else if held.room.messages[index].newReplies > 0 {
                known = false
            }
            let loadedNews = held.room.messages.contains { $0.inThread && $0.newReplies > 0 }
            // An older thread that is not loaded may still have news.
            if held.room.hasThreadNews, !loadedNews, !held.reachedStart { known = false }
            held.room.hasThreadNews = loadedNews
        } else {
            // The event repeats what the other device asked for, which can be past the end.
            let read = RoomRead(roomId: read.roomId, seq: min(read.seq, held.room.lastSeq))
            if read.seq <= held.room.seenThroughSeq { return true }
            held.room.seenThroughSeq = read.seq
            if read.seq >= held.room.lastSeq {
                held.room.unread = 0
            } else if held.reachedStart || (held.room.messages.first?.seq ?? .max) <= read.seq + 1 {
                let left = held.room.messages.filter { $0.seq > read.seq && !$0.isOwn(viewerId) }.count
                held.room.unread = min(held.room.unread, left)
            } else {
                known = false
            }
        }
        if !held.room.hasThreadNews, held.room.seenThroughSeq >= held.room.lastSeq { held.room.hasMention = false }
        rooms[read.roomId] = held
        return known
    }

    /// A read the server has not confirmed must not come back as unread.
    private mutating func replay(_ reads: [RoomRead], in roomId: String) {
        for read in reads where read.roomId == roomId {
            if let rootId = read.threadRootId {
                guard let index = rooms[roomId]?.room.messages.firstIndex(where: { $0.id == rootId }), read.seq >= rooms[roomId]!.room.lastSeq else { continue }
                rooms[roomId]!.room.messages[index].newReplies = 0
                rooms[roomId]!.room.hasThreadNews = rooms[roomId]!.room.messages.contains { $0.inThread && $0.newReplies > 0 }
            } else if read.seq > rooms[roomId]!.room.seenThroughSeq {
                rooms[roomId]!.room.seenThroughSeq = read.seq
                let left = rooms[roomId]!.room.messages.filter { $0.seq > read.seq }.count
                rooms[roomId]!.room.unread = read.seq >= rooms[roomId]!.room.lastSeq ? 0 : min(rooms[roomId]!.room.unread, left)
            }
        }
    }

    // MARK: Counts

    /// Unread messages over the given rooms. The tab badges use it, and an app badge can later.
    public func unreadCount(where include: (Room) -> Bool = { _ in true }) -> Int {
        rooms.values.reduce(0) { $0 + (include($1.room) ? $1.room.unread : 0) }
    }
}
