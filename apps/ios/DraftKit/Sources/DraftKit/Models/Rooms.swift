import Foundation

public enum RoomLimits {
    public static let pageSize = 40
    public static let fileBytes = 50 * 1024 * 1024
    public static let filesPerMessage = 10
    public static let messageCharacters = 20_000
    public static let nameCharacters = 80
    public static let members = 50
    /// The replies route returns at most this many, oldest first, with no way to ask for more.
    public static let repliesPerThread = 500
    public static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp"]
    public static let fileExtensions: Set<String> = imageExtensions.union([
        "txt", "md", "csv", "tsv", "json", "jsonl", "log", "yaml", "yml", "toml", "ini", "xml", "sql", "sh",
        "py", "js", "jsx", "ts", "tsx", "css", "go", "rs", "java", "kt", "swift", "rb", "php", "c", "h", "cpp", "hpp",
        "pdf", "mp4",
    ])
}

public enum RoomKind: String, Codable, Sendable { case channel, dm }
public enum AuthorKind: String, Codable, Sendable { case person, agent }

public struct RoomPerson: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public init(id: String, name: String) { self.id = id; self.name = name }
}

public struct RoomFile: Codable, Hashable, Identifiable, Sendable {
    public enum Kind: Sendable { case image, video, file }
    public var id: String
    public var name: String
    public var mime: String?
    public var sizeBytes: Int
    public var metadata: JSONValue

    public init(id: String, name: String, mime: String?, sizeBytes: Int, metadata: JSONValue = .object([:])) {
        self.id = id; self.name = name; self.mime = mime; self.sizeBytes = sizeBytes; self.metadata = metadata
    }

    public var kind: Kind {
        switch mime {
        case "video/mp4": .video
        case "image/png", "image/jpeg", "image/gif", "image/webp": .image
        default: .file
        }
    }

    /// Set for a short: a video with a title, a summary and what it was made from.
    public var short: Short? {
        guard metadata["type"]?.string == "short", let title = metadata["title"]?.string else { return nil }
        let sources = metadata["sources"]?.array?.compactMap { $0["title"]?.string } ?? []
        return Short(title: title, summary: metadata["summary"]?.string ?? "", script: metadata["script"]?.string ?? "",
                     seconds: metadata["durationSeconds"]?.number ?? 0, sources: sources, hasCover: metadata["hasCover"]?.bool ?? false)
    }

    public struct Short: Hashable, Sendable {
        public let title: String
        public let summary: String
        public let script: String
        public let seconds: Double
        public let sources: [String]
        public let hasCover: Bool
    }
}

/// One emoji on a message and who added it. A person's agent is counted apart from the person.
public struct RoomReaction: Codable, Hashable, Identifiable, Sendable {
    public var emoji: String
    public var userIds: [String]
    public var agentUserIds: [String]
    public var id: String { emoji }
    public init(emoji: String, userIds: [String] = [], agentUserIds: [String] = []) { self.emoji = emoji; self.userIds = userIds; self.agentUserIds = agentUserIds }

    public static let quick = ["👍", "👀", "✅", "❤️", "😂", "🎉"]
    public var count: Int { userIds.count + agentUserIds.count }
    public func names(viewerId: String, nameOf: (String) -> String) -> String {
        (userIds.map { $0 == viewerId ? "You" : nameOf($0) } + agentUserIds.map { $0 == viewerId ? "Your agent" : "\(nameOf($0))'s agent" }).joined(separator: ", ")
    }
}

extension [RoomReaction] {
    /// The list with this person's own reaction added or taken away.
    func setting(_ emoji: String, by userId: String, on: Bool) -> Self {
        var next = self
        guard let index = next.firstIndex(where: { $0.emoji == emoji }) else { return on ? next + [RoomReaction(emoji: emoji, userIds: [userId])] : next }
        if on == next[index].userIds.contains(userId) { return next }
        if on { next[index].userIds.append(userId) } else { next[index].userIds.removeAll { $0 == userId } }
        if next[index].count == 0 { next.remove(at: index) }
        return next
    }
}

/// A message as the API and live updates send it. The reply fields come only with a top-level message from the API.
public struct RoomMessage: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var roomId: String
    /// Display order in the room.
    public var seq: Int
    /// The version: goes up with each edit.
    public var changeSeq: Int
    public var authorKind: AuthorKind
    public var authorUserId: String?
    public var agentRunId: String?
    public var threadRootId: String?
    public var body: String
    public var createdAt: Date
    public var editedAt: Date?
    public var files: [RoomFile]
    public var mentionedUserIds: [String] = []
    public var reactions: [RoomReaction] = []
    public var replyCount: Int
    public var newReplies: Int
    public var lastReplyAt: Date?
    public var inThread: Bool
    var metadata: JSONValue?

    public init(id: String, roomId: String, seq: Int, changeSeq: Int, authorKind: AuthorKind = .person, authorUserId: String? = nil,
                agentRunId: String? = nil, threadRootId: String? = nil, body: String = "", createdAt: Date = Date(), editedAt: Date? = nil,
                files: [RoomFile] = [], replyCount: Int = 0, newReplies: Int = 0, lastReplyAt: Date? = nil, inThread: Bool = false, metadata: JSONValue? = nil) {
        self.id = id; self.roomId = roomId; self.seq = seq; self.changeSeq = changeSeq; self.authorKind = authorKind
        self.authorUserId = authorUserId; self.agentRunId = agentRunId; self.threadRootId = threadRootId; self.body = body
        self.createdAt = createdAt; self.editedAt = editedAt; self.files = files; self.replyCount = replyCount
        self.newReplies = newReplies; self.lastReplyAt = lastReplyAt; self.inThread = inThread; self.metadata = metadata
    }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        id = try box.decode(String.self, forKey: .id)
        roomId = try box.decode(String.self, forKey: .roomId)
        seq = try box.decode(Int.self, forKey: .seq)
        changeSeq = try box.decode(Int.self, forKey: .changeSeq)
        authorKind = try box.decode(AuthorKind.self, forKey: .authorKind)
        authorUserId = try box.decodeIfPresent(String.self, forKey: .authorUserId)
        agentRunId = try box.decodeIfPresent(String.self, forKey: .agentRunId)
        threadRootId = try box.decodeIfPresent(String.self, forKey: .threadRootId)
        body = try box.decode(String.self, forKey: .body)
        createdAt = try box.decode(Date.self, forKey: .createdAt)
        editedAt = try box.decodeIfPresent(Date.self, forKey: .editedAt)
        files = try box.decodeIfPresent([RoomFile].self, forKey: .files) ?? []
        mentionedUserIds = try box.decodeIfPresent([String].self, forKey: .mentionedUserIds) ?? []
        replyCount = try box.decodeIfPresent(Int.self, forKey: .replyCount) ?? 0
        newReplies = try box.decodeIfPresent(Int.self, forKey: .newReplies) ?? 0
        lastReplyAt = try box.decodeIfPresent(Date.self, forKey: .lastReplyAt)
        inThread = try box.decodeIfPresent(Bool.self, forKey: .inThread) ?? false
        metadata = try box.decodeIfPresent(JSONValue.self, forKey: .metadata)
        reactions = try box.decodeIfPresent([RoomReaction].self, forKey: .reactions) ?? []
    }

    public func isOwn(_ viewerId: String) -> Bool { authorKind == .person && authorUserId == viewerId }

    /// The outside app that posted this through a webhook. No person or agent wrote it.
    public var app: (id: String, name: String)? {
        guard authorKind == .agent, authorUserId == nil, let name = metadata?["appName"]?.string else { return nil }
        return (metadata?["webhookId"]?.string ?? name, name)
    }

    /// Takes a newer copy of the same message and keeps what this reader knows about its replies.
    func updated(with newer: RoomMessage) -> RoomMessage {
        var next = newer
        next.replyCount = replyCount
        next.newReplies = newReplies
        next.lastReplyAt = lastReplyAt
        next.inThread = inThread
        return next
    }
}

public struct Room: Codable, Hashable, Identifiable, Sendable {
    public var id: String
    public var kind: RoomKind
    /// Nil only for a one-to-one chat.
    public var name: String?
    /// Empty for a channel: everyone in the workspace is in it.
    public var memberIds: [String]
    public var createdAt: Date
    public var lastSeq: Int
    public var lastChangeSeq: Int
    public var lastMessageAt: Date?
    public var seenThroughSeq: Int
    public var unread: Int
    public var hasThreadNews: Bool
    /// Something unread mentions the reader. Missing from an older backend.
    public var hasMention: Bool?
    /// A `RoomNotifyLevel`, or nil for the person's default.
    public var notifyLevel: String?
    /// The newest top-level messages, oldest first.
    public var messages: [RoomMessage]

    public init(id: String, kind: RoomKind = .channel, name: String? = nil, memberIds: [String] = [], createdAt: Date = Date(), lastSeq: Int = 0,
                lastChangeSeq: Int = 0, lastMessageAt: Date? = nil, seenThroughSeq: Int = 0, unread: Int = 0, hasThreadNews: Bool = false, messages: [RoomMessage] = []) {
        self.id = id; self.kind = kind; self.name = name; self.memberIds = memberIds; self.createdAt = createdAt; self.lastSeq = lastSeq
        self.lastChangeSeq = lastChangeSeq; self.lastMessageAt = lastMessageAt; self.seenThroughSeq = seenThroughSeq; self.unread = unread
        self.hasThreadNews = hasThreadNews; self.messages = messages
    }

    public var isGroup: Bool { kind == .dm && name != nil }
    public func otherMember(than viewerId: String) -> String? { memberIds.first { $0 != viewerId } }

    /// What the room is called for this reader. A one-to-one chat has the other person's name.
    public func title(viewerId: String, nameOf: (String) -> String) -> String {
        if let name { return name }
        return otherMember(than: viewerId).map(nameOf) ?? "Direct message"
    }
}

public struct RoomsOverview: Codable, Sendable {
    public var rooms: [Room]
    public var people: [RoomPerson]
    public init(rooms: [Room], people: [RoomPerson]) { self.rooms = rooms; self.people = people }
}

/// One saved read position: of a room, or of a thread when `threadRootId` is set.
public struct RoomRead: Codable, Hashable, Sendable {
    public var roomId: String
    public var threadRootId: String?
    public var seq: Int
    public init(roomId: String, threadRootId: String? = nil, seq: Int) { self.roomId = roomId; self.threadRootId = threadRootId; self.seq = seq }
    public var key: String { threadRootId ?? roomId }
}

public struct RoomFileURLs: Codable, Hashable, Sendable {
    public var url: URL
    public var downloadUrl: URL
    public var coverUrl: URL?
}

/// An agent's words never look like a person typed them.
public func authorLabel(_ message: RoomMessage, nameOf: (String) -> String) -> String {
    if message.authorKind == .person { return message.authorUserId.map(nameOf) ?? "Former teammate" }
    guard let owner = message.authorUserId else { return message.app?.name ?? "Draft" }
    return message.agentRunId != nil ? "Draft, for \(nameOf(owner))" : "\(nameOf(owner))'s agent"
}
