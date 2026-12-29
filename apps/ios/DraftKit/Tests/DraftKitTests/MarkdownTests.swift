import Foundation
import Testing
@testable import DraftKit

struct MarkdownTests {
    func words(_ text: AttributedString) -> String { String(text.characters) }

    @Test func readsTheBlocksAgentsWrite() {
        let blocks = Markdown.parse("# Title\nHello **you**\nsecond line\n\n- one\n  - two\n1. three\n\n```swift\nlet a = 1\n\n# not a heading\n```\n> said\n\n| A | B |\n|---|:-:|\n| 1 | a\\|b |\n| 2 |\n\n---")
        #expect(blocks.count == 7)
        guard case .heading(1, let title) = blocks[0], case .paragraph(let text) = blocks[1], case .list(let items) = blocks[2], case .code(let code) = blocks[3],
              case .quote(let quote) = blocks[4], case .table(let header, let rows) = blocks[5], case .rule = blocks[6] else { Issue.record("wrong blocks"); return }
        #expect(words(title) == "Title")
        #expect(words(text) == "Hello you\nsecond line")
        #expect(items.map(\.depth) == [0, 1, 0])
        #expect(items.map(\.marker) == ["•", "•", "1."])
        #expect(code == "let a = 1\n\n# not a heading")
        #expect(words(quote) == "said")
        #expect(header.map(words) == ["A", "B"])
        #expect(rows.map { $0.map(words) } == [["1", "a|b"], ["2", ""]])
    }

    @Test func unsafeLinksAndPicturesDoNothing() {
        let text = Markdown.inline("[a](javascript:alert(1)) [b](draftapp://x) ![pic](https://x.test/p.png) [c](https://ok.test) https://bare.test/x")
        let links = text.runs.compactMap { $0.link?.absoluteString }
        #expect(links.filter { $0.contains("javascript") || $0.contains("draftapp") }.isEmpty)
        #expect(links.contains("https://ok.test"))
        #expect(links.contains("https://bare.test/x"))
        #expect(text.runs.allSatisfy { $0.imageURL == nil })
    }

    @Test func aHugeTableIsShownAsText() {
        let wide = (0..<1000).map { "\($0)" }.joined(separator: "|") + "\n" + Array(repeating: "-", count: 1000).joined(separator: "|") + "\na|b\nafter"
        guard case .code(let text) = Markdown.parse(wide).first else { Issue.record("not text"); return }
        #expect(text.hasSuffix("a|b"))
        #expect(Markdown.parse(wide).count == 2)
        guard case .table = Markdown.parse("a|b\n-|-\n1|2").first else { Issue.record("not a table"); return }
    }

    @Test func aPreviewIsOneCleanLine() {
        #expect(Markdown.preview("\n## Done with **it**\nmore") == "Done with it")
    }

    @Test(arguments: ["", "```", "|", "|-|", "- ", ">", "****", "[", "| a |\n|---|"]) func oddTextNeverStopsTheApp(text: String) { _ = Markdown.parse(text) }
}
