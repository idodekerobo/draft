import Foundation

/// The same rules as `mentionedIds` in core/src/rooms.ts: a mention is `@Full Name`, outside code.
public enum Mentions {
    public static let limit = 50

    /// Everyone for a channel, the members for a chat. Never yourself.
    public static func mentionable(in room: Room, people: [RoomPerson], viewerId: String) -> [RoomPerson] {
        people.filter { $0.id != viewerId && (room.kind == .channel || room.memberIds.contains($0.id)) }
    }

    /// The server drops anyone who cannot read the room.
    public static func ids(in body: String, people: [RoomPerson]) -> [String] {
        var text = body.replacing(#/```[\s\S]*?```|`[^`\n]*`/#, with: " ")
        var found: [String] = []
        // Longest first, so "@Sam Lee" is not also read as "@Sam".
        for name in Set(people.map(\.name)).sorted(by: { $0.count > $1.count }) {
            let pattern = "(^|[^\\p{L}\\p{N}_])@\(NSRegularExpression.escapedPattern(for: name))(?![\\p{L}\\p{N}_])"
            guard text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil else { continue }
            text = text.replacingOccurrences(of: pattern, with: "$1 ", options: [.regularExpression, .caseInsensitive])
            found += people.filter { $0.name == name }.map(\.id)
        }
        return Array(found.prefix(limit))
    }

    /// Where each name is written as `@Name`, outside code, for marking it on screen.
    public static func ranges(in body: String, names: [String]) -> [NSRange] {
        let whole = NSRange(location: 0, length: body.utf16.count)
        func matches(_ pattern: String) -> [NSRange] {
            (try? NSRegularExpression(pattern: pattern, options: .caseInsensitive))?.matches(in: body, range: whole).map(\.range) ?? []
        }
        var taken = matches("```[\\s\\S]*?```|`[^`\\n]*`")
        var found: [NSRange] = []
        for name in Set(names).sorted(by: { $0.count > $1.count }) {
            let pattern = "(?<![\\p{L}\\p{N}_])@\(NSRegularExpression.escapedPattern(for: name))(?![\\p{L}\\p{N}_])"
            for range in matches(pattern) where !taken.contains(where: { NSIntersectionRange($0, range).length > 0 }) {
                taken.append(range)
                found.append(range)
            }
        }
        return found
    }

    /// The `@` being typed at the end of the text, or nil. One space is allowed, for a first and last name.
    public static func query(in text: String) -> String? {
        guard let match = text.firstMatch(of: #/(?:^|\s)@([^\s@]*(?: [^\s@]*)?)$/#) else { return nil }
        return String(match.1)
    }

    public static func matching(_ people: [RoomPerson], query: String, limit: Int = 5) -> [RoomPerson] {
        let typed = query.lowercased()
        return Array(people.filter { person in
            let name = person.name.lowercased()
            return name.hasPrefix(typed) || name.split(separator: " ").contains { $0.hasPrefix(typed) }
        }.prefix(limit))
    }

    /// Puts the picked name in place of what was typed.
    public static func complete(_ text: String, with person: RoomPerson) -> String {
        guard let typed = query(in: text) else { return text }
        return String(text.dropLast(typed.count + 1)) + "@\(person.name) "
    }
}
