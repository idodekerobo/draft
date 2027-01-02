import Foundation

public struct CreateRoomInput: Codable, Sendable {
    public var kind: RoomKind
    public var name: String?
    public var memberIds: [String]
    public init(kind: RoomKind, name: String?, memberIds: [String]) { self.kind = kind; self.name = name; self.memberIds = memberIds }
}

public struct SendMessageInput: Codable, Equatable, Sendable {
    public var id: String
    public var body: String
    public var threadRootId: String?
    public var fileIds: [String]
    public var mentionedUserIds: [String]? = nil
}

/// What the sync layer needs from the server.
public protocol RoomsAPI: Sendable {
    func list() async throws -> RoomsOverview
    func room(_ id: String) async throws -> Room
    func create(_ input: CreateRoomInput) async throws -> Room
    func older(roomId: String, before: Int) async throws -> [RoomMessage]
    func replies(roomId: String, rootId: String) async throws -> [RoomMessage]
    func send(roomId: String, _ input: SendMessageInput) async throws -> RoomMessage
    func edit(roomId: String, messageId: String, body: String, mentionedUserIds: [String]) async throws -> RoomMessage
    func react(roomId: String, messageId: String, emoji: String, on: Bool) async throws -> RoomMessage
    func markRead(_ reads: [RoomRead]) async throws
    func setNotifyLevel(roomId: String, level: RoomNotifyLevel?) async throws
    func createUpload(roomId: String, name: String, size: Int) async throws -> (fileId: String, uploadURL: URL)
    func upload(_ file: URL, to link: URL, progress: @escaping @Sendable (Double) -> Void) async throws
    func completeUpload(roomId: String, fileId: String) async throws -> RoomFile
    func fileURLs(_ ids: [String]) async throws -> [String: RoomFileURLs]
}

public final class HTTPRoomsAPI: RoomsAPI {
    private let client: APIClient
    private let base: String

    public init(client: APIClient, workspaceId: String) {
        self.client = client
        base = "/workspaces/\(workspaceId)/rooms"
    }

    private struct RoomBody: Decodable { let room: Room }
    private struct MessageBody: Decodable { let message: RoomMessage }
    private struct MessagesBody: Decodable { let messages: [RoomMessage] }
    private struct RepliesBody: Decodable { let replies: [RoomMessage] }
    private struct ReadsBody: Encodable { let reads: [RoomRead] }
    private struct TextBody: Encodable { let body: String; let mentionedUserIds: [String] }
    private struct ReactionBody: Encodable { let emoji: String; let on: Bool }
    private struct NewFile: Encodable { let name: String; let size: Int }
    private struct MadeFile: Decodable { struct File: Decodable { let id: String }; let file: File; let uploadUrl: URL }
    private struct FileBody: Decodable { let file: RoomFile }
    private struct FileIds: Encodable { let fileIds: [String] }
    private struct URLsBody: Decodable { let urls: [String: RoomFileURLs] }

    public func list() async throws -> RoomsOverview { try await client.get(base) }
    public func room(_ id: String) async throws -> Room { (try await client.get("\(base)/\(id)") as RoomBody).room }
    public func create(_ input: CreateRoomInput) async throws -> Room { (try await client.call("POST", base, body: input) as RoomBody).room }
    public func older(roomId: String, before: Int) async throws -> [RoomMessage] {
        (try await client.get("\(base)/\(roomId)/messages", query: ["before": String(before)]) as MessagesBody).messages
    }
    public func replies(roomId: String, rootId: String) async throws -> [RoomMessage] {
        (try await client.get("\(base)/\(roomId)/messages/\(rootId)/replies") as RepliesBody).replies
    }
    public func send(roomId: String, _ input: SendMessageInput) async throws -> RoomMessage {
        (try await client.call("POST", "\(base)/\(roomId)/messages", body: input) as MessageBody).message
    }
    public func edit(roomId: String, messageId: String, body: String, mentionedUserIds: [String]) async throws -> RoomMessage {
        (try await client.call("PATCH", "\(base)/\(roomId)/messages/\(messageId)", body: TextBody(body: body, mentionedUserIds: mentionedUserIds)) as MessageBody).message
    }
    public func react(roomId: String, messageId: String, emoji: String, on: Bool) async throws -> RoomMessage {
        (try await client.call("POST", "\(base)/\(roomId)/messages/\(messageId)/reactions", body: ReactionBody(emoji: emoji, on: on)) as MessageBody).message
    }
    /// The server reads an explicit null as "back to my default".
    private struct LevelBody: Encodable {
        let level: String?
        enum Key: String, CodingKey { case level }
        func encode(to encoder: Encoder) throws {
            var box = encoder.container(keyedBy: Key.self)
            try box.encode(level, forKey: .level)
        }
    }
    public func setNotifyLevel(roomId: String, level: RoomNotifyLevel?) async throws {
        try await client.run("PATCH", "\(base)/\(roomId)/notify-level", body: LevelBody(level: level?.rawValue))
    }
    public func markRead(_ reads: [RoomRead]) async throws { try await client.run("POST", "\(base)/read", body: ReadsBody(reads: reads)) }

    public func createUpload(roomId: String, name: String, size: Int) async throws -> (fileId: String, uploadURL: URL) {
        let made: MadeFile = try await client.call("POST", "\(base)/\(roomId)/files", body: NewFile(name: name, size: size))
        return (made.file.id, made.uploadUrl)
    }
    public func upload(_ file: URL, to link: URL, progress: @escaping @Sendable (Double) -> Void) async throws {
        try await SignedUpload.put(file, to: link, progress: progress)
    }
    public func completeUpload(roomId: String, fileId: String) async throws -> RoomFile {
        (try await client.call("POST", "\(base)/\(roomId)/files/\(fileId)/complete") as FileBody).file
    }
    public func fileURLs(_ ids: [String]) async throws -> [String: RoomFileURLs] {
        (try await client.call("POST", "\(base)/file-urls", body: FileIds(fileIds: ids)) as URLsBody).urls
    }
}

/// Sends a file straight to storage on a link the server signed. The person's token never goes with it.
enum SignedUpload {
    static func put(_ file: URL, to link: URL, progress: @escaping @Sendable (Double) -> Void) async throws {
        var request = URLRequest(url: link, timeoutInterval: 300)
        request.httpMethod = "PUT"
        request.setValue(contentType(file.pathExtension), forHTTPHeaderField: "Content-Type")
        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        let answer: URLResponse
        do { (_, answer) = try await session.upload(for: request, fromFile: file, delegate: ProgressDelegate(progress)) }
        catch is CancellationError { throw CancellationError() }
        catch let error as URLError where error.code == .cancelled { throw CancellationError() }
        catch { throw APIError.offline }
        let status = (answer as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw status >= 500 ? APIError.unclear(status: status) : APIError.refused(code: "upload_failed", status: status, message: nil, field: nil)
        }
    }

    static func contentType(_ ext: String) -> String {
        switch ext.lowercased() {
        case "jpg", "jpeg": "image/jpeg"
        case "png": "image/png"
        case "gif": "image/gif"
        case "webp": "image/webp"
        case "mp4": "video/mp4"
        case "pdf": "application/pdf"
        default: "application/octet-stream"
        }
    }

    private final class ProgressDelegate: NSObject, URLSessionTaskDelegate, Sendable {
        let report: @Sendable (Double) -> Void
        init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }
        func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
            if totalBytesExpectedToSend > 0 { report(Double(totalBytesSent) / Double(totalBytesExpectedToSend)) }
        }
    }
}
