import CoreText
import Foundation

/// The emoji the picker offers, from the file `apps/ios/scripts/emoji-list.ts` writes.
public enum EmojiList {
    public struct Emoji: Decodable, Hashable, Identifiable, Sendable {
        public let emoji: String
        /// Its name and search words.
        let words: String
        public let skins: [String]?
        public var id: String { emoji }
        enum CodingKeys: String, CodingKey { case emoji = "e", words = "s", skins = "k" }
    }
    public struct Group: Decodable, Identifiable, Sendable {
        public let id: Int
        public let name: String
        public var emojis: [Emoji]
    }

    public static let groups: [Group] = {
        guard let url = Bundle.module.url(forResource: "emoji", withExtension: "json"), let data = try? Data(contentsOf: url),
              let all = try? JSONDecoder().decode([Group].self, from: data) else { return [] }
        return all.map { group in var group = group; group.emojis = group.emojis.filter { canDraw($0.emoji) }; return group }.filter { !$0.emojis.isEmpty }
    }()

    public static func search(_ text: String) -> [Emoji] {
        let wanted = text.lowercased().split(separator: " ")
        guard !wanted.isEmpty else { return [] }
        return groups.flatMap(\.emojis).filter { emoji in wanted.allSatisfy { emoji.words.contains($0) } }
    }

    /// An emoji newer than this system draws as a box, or as its parts side by side.
    static func canDraw(_ emoji: String) -> Bool {
        let font = CTFontCreateWithName("AppleColorEmoji" as CFString, 16, nil)
        let text = NSAttributedString(string: emoji, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
        let line = CTLineCreateWithAttributedString(text)
        let runs = CTLineGetGlyphRuns(line) as! [CTRun]
        guard runs.count == 1, CTRunGetGlyphCount(runs[0]) == 1 else { return false }
        let used = (CTRunGetAttributes(runs[0]) as NSDictionary)[kCTFontAttributeName as String] as! CTFont
        return (CTFontCopyPostScriptName(used) as String).contains("AppleColorEmoji")
    }
}
