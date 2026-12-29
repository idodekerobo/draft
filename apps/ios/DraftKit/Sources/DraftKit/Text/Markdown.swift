import Foundation

/// Markdown as the app draws it. Text in it comes from people and agents, so pictures never load and only web and mail links open.
public enum MarkdownBlock: Equatable, Sendable {
    public struct Item: Equatable, Sendable { public let depth: Int; public let marker: String; public let text: AttributedString }
    case heading(level: Int, AttributedString)
    case paragraph(AttributedString)
    case list([Item])
    case code(String)
    case quote(AttributedString)
    case table(header: [AttributedString], rows: [[AttributedString]])
    case rule
}

public enum Markdown {
    public static func parse(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var index = 0
        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(inline(paragraph.joined(separator: "\n")))) }
            paragraph = []
        }
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let fence = ["```", "~~~"].first(where: { trimmed.hasPrefix($0) }) {
                flush()
                var code: [String] = []
                index += 1
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(fence) { code.append(lines[index]); index += 1 }
                blocks.append(.code(code.joined(separator: "\n")))
            } else if trimmed.isEmpty {
                flush()
            } else if let match = trimmed.firstMatch(of: #/^(#{1,6})\s+(.+?)\s*#*$/#) {
                flush()
                blocks.append(.heading(level: match.1.count, inline(String(match.2))))
            } else if trimmed.wholeMatch(of: #/(-\s*){3,}|(\*\s*){3,}|(_\s*){3,}/#) != nil {
                flush()
                blocks.append(.rule)
            } else if trimmed.hasPrefix(">") {
                flush()
                var quoted: [String] = []
                while index < lines.count, case let text = lines[index].trimmingCharacters(in: .whitespaces), text.hasPrefix(">") {
                    quoted.append(String(text.dropFirst()).trimmingCharacters(in: .whitespaces)); index += 1
                }
                index -= 1
                blocks.append(.quote(inline(quoted.joined(separator: "\n"))))
            } else if trimmed.contains("|"), index + 1 < lines.count, isDivider(lines[index + 1]) {
                flush()
                let first = index
                index += 2
                while index < lines.count, lines[index].contains("|") { index += 1 }
                let columns = line.count { $0 == "|" } + 1
                // Every cell is a view, so a huge table is shown as the text it was.
                guard columns <= 50, columns * (index - first) <= 2_000 else {
                    blocks.append(.code(lines[first..<index].joined(separator: "\n")))
                    continue
                }
                index = first + 2
                let header = cells(line)
                var rows: [[AttributedString]] = []
                while index < lines.count, lines[index].contains("|") {
                    let row = cells(lines[index])
                    rows.append((0..<header.count).map { $0 < row.count ? row[$0] : AttributedString() })
                    index += 1
                }
                index -= 1
                blocks.append(.table(header: header, rows: rows))
            } else if listItem(line) != nil {
                flush()
                var items: [MarkdownBlock.Item] = []
                while index < lines.count {
                    if let item = listItem(lines[index]) { items.append(.init(depth: item.depth, marker: item.marker, text: inline(item.text))) }
                    else if lines[index].hasPrefix("  "), !lines[index].trimmingCharacters(in: .whitespaces).isEmpty, let last = items.popLast() {
                        items.append(.init(depth: last.depth, marker: last.marker, text: last.text + AttributedString("\n") + inline(lines[index].trimmingCharacters(in: .whitespaces))))
                    } else { break }
                    index += 1
                }
                index -= 1
                blocks.append(.list(items))
            } else {
                paragraph.append(line)
            }
            index += 1
        }
        flush()
        return blocks
    }

    private static func listItem(_ line: String) -> (depth: Int, marker: String, text: String)? {
        guard let match = line.firstMatch(of: #/^(\s*)([-*+]|\d{1,4}[.)])\s+(.+)$/#) else { return nil }
        let depth = min(match.1.reduce(0) { $0 + ($1 == "\t" ? 2 : 1) } / 2, 4)
        let text = String(match.3)
        for (box, marker) in [("[ ] ", "☐"), ("[x] ", "☑"), ("[X] ", "☑")] where text.hasPrefix(box) { return (depth, marker, String(text.dropFirst(4))) }
        return (depth, match.2.first!.isNumber ? "\(match.2.dropLast())." : "•", text)
    }

    private static func isDivider(_ line: String) -> Bool {
        line.contains("-") && line.wholeMatch(of: #/\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*/#) != nil
    }

    private static func cells(_ line: String) -> [AttributedString] {
        var text = line.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "\\|", with: "\u{1}")
        if text.hasPrefix("|") { text.removeFirst() }
        if text.hasSuffix("|") { text.removeLast() }
        return text.split(separator: "|", omittingEmptySubsequences: false).map { inline($0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "\u{1}", with: "|")) }
    }

    /// Whether a tapped link may open.
    public static func isSafe(_ link: URL) -> Bool { ["http", "https", "mailto"].contains(link.scheme?.lowercased() ?? "") }

    static func inline(_ text: String) -> AttributedString {
        var result = (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible))) ?? AttributedString(text)
        for run in result.runs {
            if run.imageURL != nil { result[run.range].imageURL = nil }
            if let link = run.link, !isSafe(link) { result[run.range].link = nil }
        }
        let plain = String(result.characters)
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return result }
        for match in detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
            guard let url = match.url, isSafe(url), let range = Range(match.range, in: plain) else { continue }
            let start = result.characters.index(result.startIndex, offsetBy: plain.distance(from: plain.startIndex, to: range.lowerBound))
            let end = result.characters.index(start, offsetBy: plain.distance(from: range.lowerBound, to: range.upperBound))
            if result[start..<end].runs.allSatisfy({ $0.link == nil }) { result[start..<end].link = url }
        }
        return result
    }

    /// One line without marks, for a list row.
    public static func preview(_ text: String) -> String {
        let line = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty && !$0.hasPrefix("```") } ?? ""
        let words = line.replacingOccurrences(of: #"^(#{1,6}|>|[-*+])\s+"#, with: "", options: .regularExpression)
        return String(inline(words).characters)
    }
}
