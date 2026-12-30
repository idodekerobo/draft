import DraftKit
import SwiftUI

/// Keeps parsed text, so scrolling does not parse the same message again.
@MainActor
private enum ParsedText {
    final class Box { let blocks: [MarkdownBlock]; init(_ blocks: [MarkdownBlock]) { self.blocks = blocks } }
    static let cache: NSCache<NSString, Box> = { let cache = NSCache<NSString, Box>(); cache.countLimit = 1_500; return cache }()
    static func blocks(_ text: String) -> [MarkdownBlock] {
        if let box = cache.object(forKey: text as NSString) { return box.blocks }
        let box = Box(Markdown.parse(text))
        cache.setObject(box, forKey: text as NSString)
        return box.blocks
    }
}

struct MarkdownView: View {
    let text: String
    /// Names to mark where they are written as `@Name`.
    let mentions: [String]
    init(_ text: String, mentions: [String] = []) { self.text = text; self.mentions = mentions }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(ParsedText.blocks(text).enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let text): Text(text).font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline).padding(.top, 4).accessibilityAddTraits(.isHeader)
                case .paragraph(let text): Text(styled(text))
                case .quote(let text):
                    Text(styled(text)).foregroundStyle(Color(.textSecondary)).padding(.leading, 12)
                        .overlay(alignment: .leading) { RoundedRectangle(cornerRadius: 2).fill(Color(.line)).frame(width: 3) }
                case .rule: Divider().overlay(Color(.line))
                case .code(let code):
                    ScrollView(.horizontal, showsIndicators: false) { Text(code).font(.system(.footnote, design: .monospaced)).padding(10) }
                        .background(Color(.surface), in: .rect(cornerRadius: 8)).overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Color(.line)) }
                case .list(let items):
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(item.marker).foregroundStyle(Color(.textSecondary)).frame(minWidth: 16, alignment: .trailing)
                                Text(styled(item.text))
                            }.padding(.leading, CGFloat(item.depth) * 18)
                        }
                    }
                case .table(let header, let rows):
                    ScrollView(.horizontal) {
                        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                            GridRow { ForEach(Array(header.enumerated()), id: \.offset) { cell($0.element).fontWeight(.semibold) } }.background(Color(.surface))
                            ForEach(Array(rows.enumerated()), id: \.offset) { row in
                                Divider()
                                GridRow { ForEach(Array(row.element.enumerated()), id: \.offset) { cell($0.element) } }
                            }
                        }
                        .font(.subheadline).overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(Color(.line)) }.padding(1)
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func cell(_ text: AttributedString) -> some View { Text(styled(text)).padding(.horizontal, 10).padding(.vertical, 7).frame(maxWidth: 260, alignment: .leading) }

    private func styled(_ text: AttributedString) -> AttributedString {
        var text = text
        for run in text.runs where run.inlinePresentationIntent?.contains(.code) == true {
            text[run.range].font = .system(.callout, design: .monospaced)
            text[run.range].backgroundColor = Color(.surface)
        }
        for name in mentions {
            var rest = text.startIndex..<text.endIndex
            while let found = text[rest].range(of: "@\(name)", options: .caseInsensitive) {
                if !text[found].runs.contains(where: { $0.inlinePresentationIntent?.contains(.code) == true || $0.link != nil }) {
                    text[found].foregroundColor = Color.accentColor
                    text[found].backgroundColor = Color(.selected)
                    text[found].inlinePresentationIntent = .stronglyEmphasized
                }
                rest = found.upperBound..<text.endIndex
            }
        }
        return text
    }
}
