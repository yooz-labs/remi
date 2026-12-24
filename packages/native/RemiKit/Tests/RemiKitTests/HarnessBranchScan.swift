import Foundation

/// Finds the places in Swift source that decide something from a harness's name (ADR 0053).
///
/// This reads text, not types. It knows a harness by its spelling: the name `harness`, a name that ends
/// in `Harness`, a parameter of type `AttachedHarness`, and a local name that was given one of these.
/// Next to such a value any fixed text counts, so a name that this app does not know is found too. A
/// known name counts wherever it stands. Passing a harness on, or comparing two of them, is no decision.
struct HarnessBranchScan {
    /// Constants and yes-or-no functions of other files that stand for a harness's name, as `Type.name`.
    var exported: Set<String> = []

    struct Finding: Equatable, CustomStringConvertible {
        let line: Int
        let text: String
        var description: String { "\(line): \(text)" }
    }

    private static let known = #""(?i:claude|codex|agy|antigravity|opencode)""#
    private static let literal = #""[^"\n]*""#

    // MARK: Scanning

    /// `code` is what `code(_:)` made of the source, so that several rounds read it once.
    func findings(in code: String) -> [Finding] { findings(in: code, Self.locals(in: code)) }

    private func findings(in code: String, _ locals: Locals) -> [Finding] {
        // `harness` where a rule starts with it, and `session.harness` where something comes before it.
        let harness = Self.harnessExpression(locals.harnesses)
        let whole = #"(?:[\w?!]+(?:\(\))?\.)*"# + harness
        // What a harness is compared with: fixed text, a member such as `.claude`, or a name for either.
        var fixed = [Self.literal, #"(?<![\w\])?!])\.[a-z]\w*\b(?!\()"#, #"/\^?[\w|()]+\$?/"#] + exported.map(NSRegularExpression.escapedPattern(for:))
        if !locals.constants.isEmpty { fixed.append("\\b(?:\(locals.constants.sorted().joined(separator: "|")))\\b") }
        let text = "(?:\(fixed.joined(separator: "|")))"
        let tests = "hasPrefix|hasSuffix|contains|starts|elementsEqual|compare|caseInsensitiveCompare|"
            + "localizedCaseInsensitiveCompare|localizedCaseInsensitiveContains|localizedStandardContains|wholeMatch|firstMatch|prefixMatch"
        var rules = [
            // A known name, wherever it stands.
            Self.known, #"(?<![\w\])])\.(?:claude|codex|agy|opencode)\b"#, #"\bAttachedHarness\.(?!init\b|self\b|Type\b)\w+"#,
            // `harness == "x"`, either way round, also behind `??`, and as a pattern.
            "\(harness)\\s*(?:==|!=|~=)\\s*\\(?\(text)", "\(text)\\)?\\s*(?:==|!=|~=)\\s*\\(?\(whole)",
            "\\bcase\\s+\(text)\\??\\s*=\\s*\(whole)",
            "\\bswitch\\s+\\(?\(whole)",
            // `names.contains(harness)`, `table[harness]`, `harness.hasPrefix("x")`, `same(harness, "x")`.
            "\\.(?:contains|firstIndex|lastIndex|index)\\(\\s*(?:of:\\s*)?\(whole)\\s*\\)",
            "[\\w\\])}]\\s*\\[\\s*\(whole)\\s*(?:\\]|,\\s*default:)",
            "\(harness)\\s*[?!]?\\.(?:\(tests))\\(\\s*(?:\\w+:\\s*)?\(text)",
            "\\bsame\\(\\s*\(whole)\\s*,\\s*\(text)", "\\bsame\\(\\s*\(text)\\s*,\\s*\(whole)",
            // `harness.map { $0 == "x" }`
            "\(harness)\\s*[?!]?\\.\\w+\\s*\\{[^{}]*(?:==|!=|\\.contains|\\bsame\\(|\\bcase\\b)[^{}]*\(text)[^{}]*\\}",
        ]
        rules += exported.map { "(?<![\\w.])\(NSRegularExpression.escapedPattern(for: $0))\\b" }
        let lines = Set(rules.flatMap { Self.matches($0, in: code) }.map { Self.line(of: $0.range.location, in: code) })
        let all = code.components(separatedBy: "\n")
        return lines.sorted().map { Finding(line: $0, text: all[$0 - 1].trimmingCharacters(in: .whitespaces)) }
    }

    /// The constants that hold a harness's name in this code, and the functions that take a harness, look
    /// at its name and answer anything but a text to show, as `Type.name`. `self.exported` counts, so that a name for a
    /// name is found in the next round.
    func exports(in code: String) -> Set<String> {
        let types = Self.matches(#"\b(?:enum|struct|class|actor|extension)\s+(\w+)"#, in: code)
            .map { (body: Self.body(from: $0.range.location, in: code), name: Self.group(1, of: $0, in: code)) }
        func qualified(_ match: NSTextCheckingResult) -> String? {
            types.last { NSLocationInRange(match.range.location, $0.body) }.map { "\($0.name).\(Self.group(1, of: match, in: code))" }
        }
        let names = "(?:\((exported.map(NSRegularExpression.escapedPattern(for:)) + [Self.known, #"(?<![\w\])])\.(?:claude|codex|agy|opencode)\b"#]).joined(separator: "|")))"
        let constants = Self.matches(#"\bstatic\s+(?:let|var)\s+(\w+)[^=\n{]*=([^\n]*)"#, in: code)
            .filter { !Self.matches(names, in: Self.group(2, of: $0, in: code)).isEmpty }
        let locals = Self.locals(in: code)
        let functions = Self.matches(#"\bstatic\s+func\s+(\w+)\([^)]*\bharness\b[^)]*\)\s*->\s*([\w?]+)"#, in: code).filter {
            let body = (code as NSString).substring(with: Self.body(from: $0.range.location, in: code))
            return !["String", "String?"].contains(Self.group(2, of: $0, in: code)) && !findings(in: body, locals).isEmpty
        }
        return Set((constants + functions).compactMap(qualified))
    }

    // MARK: Text

    /// The source without comments and without preview code, on the same lines. A text that cannot be a
    /// name becomes an empty one, and what it interpolates stays as code.
    static func code(_ source: String) -> String {
        // Most files never mention one, and then there is nothing to read.
        guard source.range(of: "harness|claude|codex|agy|opencode", options: [.regularExpression, .caseInsensitive]) != nil else { return "" }
        var lines = source.components(separatedBy: "\n")
        var index = 0
        while index < lines.count {
            if lines[index].trimmingCharacters(in: .whitespaces) == "#if DEBUG", let end = blockEnd(lines, from: index),
               lines[index...end].contains(where: { $0.hasPrefix("#Preview") }) {
                for each in index...end { lines[each] = "" }
                index = end
            }
            index += 1
        }
        let text = Array(lines.joined(separator: "\n").utf8)
        var position = 0
        return String(decoding: scan(text, &position, until: nil), as: UTF8.self)
    }

    private static func byte(_ character: Unicode.Scalar) -> UInt8 { UInt8(ascii: character) }

    /// Reads code up to the closing parenthesis of an interpolation, or to the end.
    private static func scan(_ text: [UInt8], _ at: inout Int, until end: UInt8?) -> [UInt8] {
        func next() -> UInt8? { at + 1 < text.count ? text[at + 1] : nil }
        var out: [UInt8] = []
        var depth = 0
        while at < text.count {
            let byte = text[at]
            if byte == Self.byte("/"), next() == Self.byte("/") {
                while at < text.count, text[at] != Self.byte("\n") { at += 1 }
            } else if byte == Self.byte("/"), next() == Self.byte("*") {
                at += 2
                while at < text.count, !(text[at] == Self.byte("*") && next() == Self.byte("/")) {
                    if text[at] == Self.byte("\n") { out.append(text[at]) }
                    at += 1
                }
                at += 2
            } else if byte == Self.byte("\"") {
                out += string(text, &at)
            } else {
                if byte == Self.byte("(") { depth += 1 }
                if byte == Self.byte(")") {
                    if depth == 0, end != nil { return out }
                    depth -= 1
                }
                out.append(byte)
                at += 1
            }
        }
        return out
    }

    private static func string(_ text: [UInt8], _ at: inout Int) -> [UInt8] {
        let quote = byte("\"")
        func closes(_ long: Bool) -> Bool {
            text[at] == quote && (!long || (at + 2 < text.count && text[at + 1] == quote && text[at + 2] == quote))
        }
        let long = closes(true)
        at += long ? 3 : 1
        var content: [UInt8] = [], code: [UInt8] = []
        while at < text.count, !closes(long) {
            if text[at] == byte("\\"), at + 1 < text.count {
                content.append(text[at])
                if text[at + 1] == byte("(") {
                    at += 2
                    code += [byte(" "), byte("(")] + scan(text, &at, until: byte(")")) + [byte(")")]
                    at += 1
                } else { at += 2 }
                continue
            }
            if text[at] == byte("\n") { code.append(text[at]) }
            content.append(text[at])
            at += 1
        }
        at += long ? 3 : 1
        let isName = !content.isEmpty && content.count <= 32 && content.allSatisfy {
            (byte("a")...byte("z")).contains($0) || (byte("A")...byte("Z")).contains($0) || (byte("0")...byte("9")).contains($0)
                || $0 == byte("-") || $0 == byte("_")
        }
        return [quote] + (isName ? content : []) + [quote] + code
    }

    private static func blockEnd(_ lines: [String], from start: Int) -> Int? {
        var depth = 0
        for index in start..<lines.count {
            let line = lines[index].trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("#if") { depth += 1 }
            if line.hasPrefix("#endif") { depth -= 1; if depth == 0 { return index } }
        }
        return nil
    }

    // MARK: Names

    /// Local names for a harness, and for fixed text or a collection of it. Names of the whole file, as
    /// if it had one scope.
    private typealias Locals = (harnesses: Set<String>, constants: Set<String>)
    private static func locals(in code: String) -> Locals {
        var harnesses = Set(matches(#"\b(\w+)\s*:\s*AttachedHarness\b"#, in: code).map { group(1, of: $0, in: code) })
        var constants = Set(matches(#"\b(?:let|var)\s+(\w+)[^=\n{]*=\s*(?:Set\(|\[)?\s*(?:"[^"\n]*"|\[?\s*"[^"\n]+"\s*[:,\]])"#, in: code)
            .map { group(1, of: $0, in: code) })
        // A name for a name, up to a few steps.
        for _ in 0..<3 {
            let harness = harnessExpression(harnesses)
            harnesses.formUnion(matches("\\b(?:let|var)\\s+(\\w+)[^=\\n{]*=\\s*(?:try[?!]?\\s*)?(?:[\\w?!]+(?:\\(\\))?\\.)*\(harness)\\s*(?:$|[,;{}]|\\?\\?|else\\b)", in: code)
                .map { group(1, of: $0, in: code) })
            if !constants.isEmpty {
                constants.formUnion(matches("\\b(?:let|var)\\s+(\\w+)\\s*=\\s*(?:\(constants.sorted().joined(separator: "|")))\\s*(?:$|[;}])", in: code)
                    .map { group(1, of: $0, in: code) })
            }
        }
        return (harnesses.subtracting(["harness"]), constants)
    }

    private static func harnessExpression(_ names: Set<String>) -> String {
        let name = "\\b(?:harness|\\w+Harness\(names.sorted().map { "|" + $0 }.joined()))\\b"
        let same = #"(?:\s*[?!]?\s*\.\s*(?:rawValue|description|capitalized|lowercased\(\)|uppercased\(\)|trimmingCharacters\([^()]*\)))*[?!]?"#
        // `(session.harness ?? "none").lowercased()` too.
        return "\(name)\(same)(?:\\s*\\?\\?[^()\\n=]*\\)?\(same))?"
    }

    /// From a declaration to the end of its braces.
    private static func body(from start: Int, in code: String) -> NSRange {
        let text = Array(code.utf16)
        var depth = 0
        for at in start..<text.count {
            if text[at] == UInt16(byte("{")) { depth += 1 }
            if text[at] == UInt16(byte("}")) {
                depth -= 1
                if depth == 0 { return NSRange(location: start, length: at + 1 - start) }
            }
        }
        return NSRange(location: start, length: text.count - start)
    }

    // MARK: Regular expressions

    private static func matches(_ pattern: String, in text: String) -> [NSTextCheckingResult] {
        guard let expression = try? NSRegularExpression(pattern: pattern, options: .anchorsMatchLines) else { fatalError("Bad pattern \(pattern)") }
        return expression.matches(in: text, range: NSRange(text.startIndex..., in: text))
    }

    private static func group(_ index: Int, of match: NSTextCheckingResult, in text: String) -> String {
        Range(match.range(at: index), in: text).map { String(text[$0]) } ?? ""
    }

    private static func line(of location: Int, in text: String) -> Int {
        (text as NSString).substring(to: location).count { $0 == "\n" } + 1
    }
}
