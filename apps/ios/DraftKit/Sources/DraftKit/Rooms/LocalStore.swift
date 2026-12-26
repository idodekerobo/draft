import Foundation
import GRDB

/// One account's data in one workspace: a small database and a folder of files waiting to be sent.
public final class LocalStore: @unchecked Sendable {
    public let folder: URL
    public var filesFolder: URL { folder.appending(path: "files", directoryHint: .isDirectory) }
    private let queue: DatabaseQueue
    /// Raise it when a saved copy can no longer be read. What the person has not sent is always kept.
    static let copyVersion = 1

    public struct Saved: Sendable {
        public var rooms: [Room] = []
        public var people: [RoomPerson] = []
        public var threads: [String: RoomsState.Thread] = [:]
        public var outbox: [OutboxMessage] = []
        public var drafts: [String: Draft] = [:]
        public var reads: [String: RoomRead] = [:]
    }

    public convenience init(folder: URL) throws { try self.init(folder: folder, copyVersion: Self.copyVersion) }
    init(folder: URL, copyVersion: Int) throws {
        self.folder = folder
        try FileManager.default.createDirectory(at: folder.appending(path: "files"), withIntermediateDirectories: true)
        var hidden = folder
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try hidden.setResourceValues(values)
        #if os(iOS)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: folder.path)
        #endif
        var configuration = Configuration()
        configuration.prepareDatabase { try $0.execute(sql: "PRAGMA secure_delete = ON") }
        queue = try DatabaseQueue(path: folder.appending(path: "draft.sqlite").path, configuration: configuration)
        try queue.write { db in
            try db.execute(sql: """
                CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json BLOB NOT NULL);
                CREATE TABLE IF NOT EXISTS draft (place TEXT PRIMARY KEY, json BLOB NOT NULL);
                CREATE TABLE IF NOT EXISTS read (key TEXT PRIMARY KEY, json BLOB NOT NULL);
                CREATE TABLE IF NOT EXISTS value (key TEXT PRIMARY KEY, json BLOB NOT NULL);
                """)
            if try Int.fetchOne(db, sql: "PRAGMA user_version") != copyVersion {
                try db.execute(sql: """
                    DROP TABLE IF EXISTS room; DROP TABLE IF EXISTS message; DROP TABLE IF EXISTS thread; DROP TABLE IF EXISTS person;
                    DELETE FROM value WHERE key = 'home';
                    CREATE TABLE room (id TEXT PRIMARY KEY, json BLOB NOT NULL);
                    CREATE TABLE message (id TEXT PRIMARY KEY, roomId TEXT NOT NULL, seq INTEGER NOT NULL, json BLOB NOT NULL);
                    CREATE INDEX message_room ON message (roomId, seq);
                    CREATE TABLE thread (rootId TEXT PRIMARY KEY, roomId TEXT NOT NULL, json BLOB NOT NULL);
                    CREATE TABLE person (id TEXT PRIMARY KEY, name TEXT NOT NULL);
                    PRAGMA user_version = \(copyVersion);
                    """)
            }
        }
    }

    public func load() throws -> Saved {
        try queue.read { db in
            var saved = Saved()
            var messages: [String: [RoomMessage]] = [:]
            for data in try Data.fetchAll(db, sql: "SELECT json FROM message ORDER BY roomId, seq") {
                let message = try DraftJSON.decoder.decode(RoomMessage.self, from: data)
                messages[message.roomId, default: []].append(message)
            }
            saved.rooms = try Data.fetchAll(db, sql: "SELECT json FROM room").map {
                var room = try DraftJSON.decoder.decode(Room.self, from: $0)
                room.messages = messages[room.id] ?? []
                return room
            }
            saved.people = try Row.fetchAll(db, sql: "SELECT id, name FROM person").map { RoomPerson(id: $0["id"], name: $0["name"]) }
            saved.outbox = try Data.fetchAll(db, sql: "SELECT json FROM outbox ORDER BY position").map { try DraftJSON.decoder.decode(OutboxMessage.self, from: $0) }
            // Other threads are read when they open.
            for rootId in Set(saved.outbox.compactMap(\.threadRootId)) {
                saved.threads[rootId] = try Data.fetchOne(db, sql: "SELECT json FROM thread WHERE rootId = ?", arguments: [rootId]).map { try DraftJSON.decoder.decode(RoomsState.Thread.self, from: $0) }
            }
            for row in try Row.fetchAll(db, sql: "SELECT place, json FROM draft") {
                saved.drafts[row["place"]] = try DraftJSON.decoder.decode(Draft.self, from: row["json"] as Data)
            }
            for data in try Data.fetchAll(db, sql: "SELECT json FROM read") {
                let read = try DraftJSON.decoder.decode(RoomRead.self, from: data)
                saved.reads[read.key] = read
            }
            return saved
        }
    }

    // MARK: Things only this phone has. These finish before they return.

    /// Saves the message and clears the draft it came from, or does neither.
    public func enqueue(_ message: OutboxMessage, clearingDraft place: String) throws {
        try queue.write { db in
            let position = (try Int.fetchOne(db, sql: "SELECT max(position) FROM outbox") ?? 0) + 1
            try db.execute(sql: "INSERT INTO outbox (id, position, json) VALUES (?, ?, ?)", arguments: [message.id, position, try DraftJSON.encoder.encode(message)])
            try db.execute(sql: "DELETE FROM draft WHERE place = ?", arguments: [place])
        }
    }

    public func update(_ message: OutboxMessage) throws {
        let json = try DraftJSON.encoder.encode(message)
        try queue.write { try $0.execute(sql: "UPDATE outbox SET json = ? WHERE id = ?", arguments: [json, message.id]) }
    }

    public func removeFromOutbox(_ id: String) throws {
        try queue.write { try $0.execute(sql: "DELETE FROM outbox WHERE id = ?", arguments: [id]) }
    }

    /// Saves the draft, and in the same step takes the message it came from out of the outbox.
    public func save(draft: Draft, place: String, removingFromOutbox id: String? = nil) throws {
        try queue.write { db in
            if let id { try db.execute(sql: "DELETE FROM outbox WHERE id = ?", arguments: [id]) }
            if draft.text.isEmpty && draft.files.isEmpty { try db.execute(sql: "DELETE FROM draft WHERE place = ?", arguments: [place]) }
            else { try db.execute(sql: "INSERT OR REPLACE INTO draft (place, json) VALUES (?, ?)", arguments: [place, try DraftJSON.encoder.encode(draft)]) }
        }
    }

    public func save(read: RoomRead) throws {
        let json = try DraftJSON.encoder.encode(read)
        try queue.write { try $0.execute(sql: "INSERT OR REPLACE INTO read (key, json) VALUES (?, ?)", arguments: [read.key, json]) }
    }

    /// Removes only what the server confirmed. A position that moved on while the request was in flight stays.
    public func confirm(reads: [RoomRead]) throws {
        try queue.write { db in
            for read in reads {
                guard let data = try Data.fetchOne(db, sql: "SELECT json FROM read WHERE key = ?", arguments: [read.key]) else { continue }
                if try DraftJSON.decoder.decode(RoomRead.self, from: data).seq <= read.seq { try db.execute(sql: "DELETE FROM read WHERE key = ?", arguments: [read.key]) }
            }
        }
    }

    // MARK: The copy of what the server has

    /// Saves rooms with their newest messages, and in the same step drops outbox rows the server has confirmed.
    public func save(rooms: [Room], removingFromOutbox confirmed: [String] = []) throws {
        try queue.write { db in
            try Self.write(rooms, db)
            for id in confirmed { try db.execute(sql: "DELETE FROM outbox WHERE id = ?", arguments: [id]) }
        }
    }

    /// Writes without making the screen wait. Every write goes through one queue, so the order stays the same.
    public func saveLater(rooms: [Room]) {
        guard !rooms.isEmpty else { return }
        queue.asyncWrite({ try Self.write(rooms, $0) }, completion: { _, _ in })
    }
    public func saveLater(thread: RoomsState.Thread, rootId: String) {
        queue.asyncWrite({ db in
            try db.execute(sql: "INSERT OR REPLACE INTO thread (rootId, roomId, json) VALUES (?, ?, ?)", arguments: [rootId, thread.roomId, try DraftJSON.encoder.encode(thread)])
            // Only the last ones used stay, and those with a reply that is not sent.
            try db.execute(sql: "DELETE FROM thread WHERE rowid NOT IN (SELECT rowid FROM thread ORDER BY rowid DESC LIMIT 100) AND rootId NOT IN (SELECT ifnull(json_extract(CAST(json AS TEXT), '$.threadRootId'), '') FROM outbox)")
        }, completion: { _, _ in })
    }
    public func thread(_ rootId: String) async -> RoomsState.Thread? {
        try? await queue.read { db in
            try Data.fetchOne(db, sql: "SELECT json FROM thread WHERE rootId = ?", arguments: [rootId]).map { try DraftJSON.decoder.decode(RoomsState.Thread.self, from: $0) }
        }
    }
    /// Waits until everything asked for so far is written.
    func finishWriting() { try? queue.write { _ in } }

    private static func write(_ rooms: [Room], _ db: Database) throws {
        for room in rooms {
            var head = room
            head.messages = []
            try db.execute(sql: "INSERT OR REPLACE INTO room (id, json) VALUES (?, ?)", arguments: [room.id, try DraftJSON.encoder.encode(head)])
            try db.execute(sql: "DELETE FROM message WHERE roomId = ?", arguments: [room.id])
            let insert = try db.makeStatement(sql: "INSERT OR REPLACE INTO message (id, roomId, seq, json) VALUES (?, ?, ?, ?)")
            for message in room.messages.suffix(RoomLimits.pageSize) {
                try insert.execute(arguments: [message.id, room.id, message.seq, try DraftJSON.encoder.encode(message)])
            }
        }
    }

    public func save(people: [RoomPerson]) throws {
        try queue.write { db in
            try db.execute(sql: "DELETE FROM person")
            for person in people { try db.execute(sql: "INSERT OR REPLACE INTO person (id, name) VALUES (?, ?)", arguments: [person.id, person.name]) }
        }
    }

    public func remove(rooms ids: [String]) throws {
        try queue.write { db in
            for id in ids {
                for table in ["message", "thread"] { try db.execute(sql: "DELETE FROM \(table) WHERE roomId = ?", arguments: [id]) }
                try db.execute(sql: "DELETE FROM room WHERE id = ?", arguments: [id])
                try db.execute(sql: "DELETE FROM draft WHERE place = ?", arguments: [id])
            }
        }
    }

    /// Any other small value, such as the last loaded page of Draft's thread.
    public func save(_ value: some Encodable, key: String) throws {
        let json = try DraftJSON.encoder.encode(value)
        try queue.write { try $0.execute(sql: "INSERT OR REPLACE INTO value (key, json) VALUES (?, ?)", arguments: [key, json]) }
    }

    public func value<T: Decodable>(_ type: T.Type, key: String) -> T? {
        let data = try? queue.read { try Data.fetchOne($0, sql: "SELECT json FROM value WHERE key = ?", arguments: [key]) }
        return data.flatMap { try? DraftJSON.decoder.decode(type, from: $0) }
    }

    /// Closes the database and deletes the folder with everything in it.
    public func destroy() throws {
        try queue.close()
        try FileManager.default.removeItem(at: folder)
    }

    public func close() { try? queue.close() }
}
