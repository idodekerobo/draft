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
    var isStale: Bool { phase != .local && Date().timeIntervalSince(placedAt ?? .distantPast) > 20 * 3600 }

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
        case failed(reason: String)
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

    public var isFailed: Bool { if case .failed = state { return true } else { return false } }
}

/// Text and files the person has not sent. `place` is a room id, or a thread's first message.
public struct Draft: Codable, Equatable, Sendable {
    public var text: String
    public var files: [OutboxFile]
    public init(text: String = "", files: [OutboxFile] = []) { self.text = text; self.files = files }
    public var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty }
}
