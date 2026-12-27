import Foundation
import Testing
@testable import RemiUI

@Suite struct TranscriptMarkupTests {
    @Test func preservesWhitespaceAndInlineEmphasis() {
        let value = RemiTranscriptMarkup.attributed("Keep  **this**\nline")

        #expect(String(value.characters) == "Keep  this\nline")
        #expect(value.runs.contains { run in
            run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true
        })
    }

    @Test func keepsWebAndMailLinksButDropsUntrustedSchemes() {
        let value = RemiTranscriptMarkup.attributed(
            "[Web](https://example.com) [Mail](mailto:hello@example.com) [Run](javascript:alert(1))"
        )
        let links = value.runs.compactMap(\.link)

        #expect(links.map(\.scheme) == ["https", "mailto"])
        #expect(String(value.characters) == "Web Mail Run")
    }

    @Test func malformedMarkdownRemainsReadable() {
        let value = RemiTranscriptMarkup.attributed("Unclosed **emphasis and `code")
        #expect(!value.characters.isEmpty)
    }

    @Test(arguments: [false, true])
    func boundsLongUnbrokenAndMultilineMessages(accessibilitySize: Bool) {
        let limit = accessibilitySize ? RemiTranscriptMarkup.accessibilityCharacterLimit : RemiTranscriptMarkup.characterLimit
        for source in [
            String(repeating: "👩🏽‍💻x", count: 10_100),
            String(repeating: "Short line\n\n", count: 2_000),
            String(repeating: "words with spaces ", count: 1_200)
        ] {
            let chunks = RemiTranscriptMarkup.chunks(for: source, accessibilitySize: accessibilitySize)
            let strings = chunks.map { String($0.characters) }
            #expect(chunks.count > 1)
            #expect(strings.allSatisfy { !$0.isEmpty && $0.count <= limit })
            #expect(strings.allSatisfy { $0.count(where: \.isNewline) <= RemiTranscriptMarkup.lineLimit })
            #expect(strings.joined() == source)
        }
    }

    @Test func prefersNewlineNearTheCharacterLimit() {
        let paragraph = String(repeating: "x", count: 1_100) + "\n\n"
        let chunks = RemiTranscriptMarkup.chunks(for: paragraph + String(repeating: "y", count: 900))
        #expect(chunks.first.map { String($0.characters) } == paragraph)
    }

    @Test func keepsFormattingAcrossChunks() {
        let label = String(repeating: "formatted ", count: 140) + "end"
        let chunks = RemiTranscriptMarkup.chunks(for: "**[\(label)](https://example.com)**")
        #expect(chunks.count > 1)
        #expect(chunks.map { String($0.characters) }.joined() == label)
        #expect(chunks.flatMap { $0.runs }.allSatisfy {
            $0.link?.host == "example.com" && $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true
        })
    }

    @Test(arguments: ["````", "~~~~"])
    func preservesFencedCodeVerbatimAcrossChunks(fence: String) {
        let code = "\(fence)swift\r\n" + String(repeating: "  let x = `**literal**`\r\n\r\n", count: 900)
            + "\(fence.dropLast())\r\n  [literal](https://example.com)\r\n\(fence)\r\n"
        let chunks = RemiTranscriptMarkup.chunks(for: "**Before**\n\n" + code + "\n*After*")
        let runs = chunks.flatMap { $0.runs }
        let codeParts: [String] = chunks.flatMap { chunk in
            chunk.runs.compactMap { run in
                guard run.inlinePresentationIntent?.contains(.code) == true else { return nil }
                return String(chunk[run.range].characters)
            }
        }
        #expect(codeParts.count > 1)
        #expect(codeParts.joined() == code)
        #expect(chunks.map { String($0.characters) }.joined() == "Before\n\n" + code + "\nAfter")
        #expect(runs.allSatisfy { $0.link == nil })
        #expect(runs.last?.inlinePresentationIntent?.contains(.emphasized) == true)
    }

    @Test func aPreviewEndingInsideAFenceKeepsItsCodeLines() {
        let preview = "```sh\n  echo **literal**\n  echo end…"
        let value = RemiTranscriptMarkup.attributed(preview)
        #expect(String(value.characters) == preview)
        #expect(value.runs.first?.inlinePresentationIntent?.contains(.code) == true)
    }
}
