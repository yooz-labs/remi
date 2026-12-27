import Foundation
import SwiftUI

enum RemiTranscriptMarkup {
    static func chunks(for source: String, dynamicTypeSize: DynamicTypeSize = .large) -> [AttributedString] {
        // Parse before splitting so an emphasis span, link or fence can cross a Text boundary.
        let value = attributed(source)
        let characters = value.characters
        let (limit, lineLimit) = chunkLimits(for: dynamicTypeSize)
        var result: [AttributedString] = []
        var start = characters.startIndex
        while start < characters.endIndex {
            var end = start
            var newline: AttributedString.Index?
            var whitespace: AttributedString.Index?
            var lineBreaks = 0
            for count in 1...limit {
                let character = characters[end]
                characters.formIndex(after: &end)
                if character.isNewline {
                    lineBreaks += 1
                    if lineBreaks == lineLimit { break }
                }
                if end == characters.endIndex { break }
                if count >= limit * 7 / 10 {
                    if character.isNewline { newline = end }
                    if character.isWhitespace { whitespace = end }
                }
            }
            if end < characters.endIndex, lineBreaks < lineLimit {
                end = newline ?? whitespace ?? end
            }
            result.append(AttributedString(value[start..<end]))
            start = end
        }
        return result
    }

    private static func chunkLimits(for size: DynamicTypeSize) -> (characters: Int, lines: Int) {
        if size.isAccessibilitySize { return (160, 8) }
        if size >= .xLarge { return (600, 20) }
        return (1_500, 40)
    }

    static func displayChunks(_ chunks: [AttributedString]) -> [AttributedString] {
        chunks.enumerated().compactMap { index, chunk in
            let characters = chunk.characters
            var start = characters.startIndex
            var end = characters.endIndex
            // The stack supplies one line break between views, including when the split
            // fell just before a newline instead of just after it.
            if index > 0, chunks[index - 1].characters.last?.isNewline != true,
               characters.first?.isNewline == true {
                characters.formIndex(after: &start)
                if start == end { return nil }
            }
            if index < chunks.count - 1, characters.last?.isNewline == true {
                characters.formIndex(before: &end)
            }
            return AttributedString(chunk[start..<end])
        }
    }

    static func attributed(_ source: String) -> AttributedString {
        var value = AttributedString()
        var fence: Fence?
        var proseStart = source.startIndex
        var start = source.startIndex
        while start < source.endIndex {
            let lineEnd = source[start...].firstIndex(where: \.isNewline) ?? source.endIndex
            let next = lineEnd == source.endIndex ? lineEnd : source.index(after: lineEnd)
            let line = source[start..<lineEnd]
            if let open = fence {
                if open.closes(with: line) {
                    value.append(code(source[proseStart..<next]))
                    proseStart = next
                    fence = nil
                }
            } else if let opener = Fence(opening: line) {
                value.append(inline(source[proseStart..<start]))
                proseStart = start
                fence = opener
            }
            start = next
        }
        let remainder = source[proseStart...]
        value.append(fence == nil ? inline(remainder) : code(remainder))
        return value
    }

    private static func inline(_ source: Substring) -> AttributedString {
        var value = (try? AttributedString(
            markdown: String(source),
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(source)

        let unsafeLinkRanges = value.runs.compactMap { run -> Range<AttributedString.Index>? in
            guard let link = run.link, !allowedLinkSchemes.contains(link.scheme?.lowercased() ?? "") else {
                return nil
            }
            return run.range
        }
        for range in unsafeLinkRanges { value[range].link = nil }
        return value
    }

    private static func code(_ source: Substring) -> AttributedString {
        // Keep the delimiters and language label as well as every literal code line.
        var value = AttributedString(source)
        value.inlinePresentationIntent = .code
        return value
    }

    private static let allowedLinkSchemes: Set<String> = ["http", "https", "mailto"]

    private struct Fence {
        let marker: Character
        let length: Int

        init?(opening line: Substring) {
            let content = Self.afterIndent(line)
            guard let marker = content.first, marker == "`" || marker == "~" else { return nil }
            let run = content.prefix(while: { $0 == marker })
            guard run.count >= 3, marker != "`" || !content[run.endIndex...].contains(marker) else { return nil }
            self.marker = marker
            length = run.count
        }

        func closes(with line: Substring) -> Bool {
            let content = Self.afterIndent(line)
            let run = content.prefix(while: { $0 == marker })
            return run.count >= length && content[run.endIndex...].allSatisfy { $0 == " " || $0 == "\t" }
        }

        private static func afterIndent(_ line: Substring) -> Substring {
            let indent = line.prefix(3).prefix(while: { $0 == " " })
            return line[indent.endIndex...]
        }
    }
}
