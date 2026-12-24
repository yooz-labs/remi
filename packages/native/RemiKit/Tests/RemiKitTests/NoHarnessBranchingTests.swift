import Foundation
import Testing

/// A new harness needs no change in the apps (ADR 0053): no source file names one, outside a short list.
///
/// A name is a quoted harness id, in any case, or a member of `AttachedHarness`. Comments and preview
/// code do not count. A file on the list may name them only for the reason beside it.
struct NoHarnessBranchingTests {
    static let allowed: [String: String] = [
        "RemiKit/Sources/RemiKit/Store/LegacyComposer.swift": "how v0.9.7 daemons and hubs are reached",
        "RemiKit/Sources/RemiKit/Protocol/HarnessLabel.swift": "the one function that names a harness on screen",
        "RemiKit/Sources/RemiKit/Store/NewSessionDraft.swift": "what a new session starts with",
        "RemiKit/Sources/RemiKit/Protocol/WireFields.swift": "the harnesses of terminal panes and of draft insertion",
        "RemiKit/Sources/RemiKit/Protocol/FileFetchProtocol.swift": "the harnesses of the file pane",
        "RemiKit/Sources/RemiKit/Store/MachinePanes.swift": "the terminal pane's conversation id from an older daemon",
        "RemiKit/Sources/RemiKit/Notifications/LocalQuestionNotificationPlan.swift": "a held card of an older daemon that omits its kind",
        "RemiKit/Sources/RemiUI/PreviewData.swift": "previews",
        "RemiKit/Sources/RemiUI/ComponentPreviews.swift": "previews",
        "iPhone/ScreenPreviews.swift": "previews",
    ]

    static let native = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()

    static func sources() throws -> [String] {
        let roots = ["RemiKit/Sources", "Mac", "iPhone"]
        return roots.flatMap { root -> [String] in
            let base = native.appendingPathComponent(root)
            let files = FileManager.default.enumerator(at: base, includingPropertiesForKeys: nil)?.compactMap { $0 as? URL } ?? []
            return files.filter { $0.pathExtension == "swift" }.map { root + $0.path.dropFirst(base.path.count) }
        }.sorted()
    }

    /// The lines of `source` that name a harness, by number.
    static func names(in source: String) -> [Int] {
        let name = /"(?i:claude|codex|agy|antigravity|opencode)"|[^\w\]\)]\.(claude|codex|agy|opencode)\b|AttachedHarness\.(claude|codex|agy|opencode)\b/
        // Nesting depth of `#if`, and the depths at which a DEBUG block with previews began.
        var found: [Int] = []
        let lines = source.components(separatedBy: "\n")
        var index = 0
        while index < lines.count {
            let line = lines[index].trimmingCharacters(in: .whitespaces)
            if line == "#if DEBUG", let end = blockEnd(lines, from: index), lines[index...end].contains(where: { $0.hasPrefix("#Preview") }) {
                index = end + 1
                continue
            }
            if !line.hasPrefix("//"), " \(line)".contains(name) { found.append(index + 1) }
            index += 1
        }
        return found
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

    @Test func noSourceNamesAHarnessOutsideTheList() throws {
        let sources = try Self.sources()
        #expect(sources.count > 150)
        for path in sources where Self.allowed[path] == nil {
            let text = try String(contentsOf: Self.native.appendingPathComponent(path), encoding: .utf8)
            for line in Self.names(in: text) {
                Issue.record("\(path):\(line) names a harness. Decide from the session's own `composer`, or say in this test why not.")
            }
        }
    }

    @Test func everyEntryIsStillNeeded() throws {
        for path in Self.allowed.keys {
            let text = try String(contentsOf: Self.native.appendingPathComponent(path), encoding: .utf8)
            #expect(!Self.names(in: text).isEmpty || Self.allowed[path] == "previews", "\(path) names no harness any more")
        }
    }

    @Test func theGuardSeesAComparisonInTheStore() throws {
        let path = "RemiKit/Sources/RemiKit/Store/MachineStore+ChatAndSessions.swift"
        #expect(Self.allowed[path] == nil)
        let text = try String(contentsOf: Self.native.appendingPathComponent(path), encoding: .utf8)
        #expect(Self.names(in: text).isEmpty)
        for added in ["        if session.harness == \"codex\" { return false }", "        if harness?.lowercased() != \"Claude\" {}",
                      "        case \"opencode\": break", "        guard binding.harness == .claude else { return }",
                      "        if x == AttachedHarness.agy {}"] {
            #expect(Self.names(in: text + "\n" + added).count == 1, "\(added)")
        }
        #expect(Self.names(in: "    // the \"codex\" path\n    let session = machine.claude").isEmpty)
    }
}
