import Foundation
import Testing

/// A new harness needs no change in the apps (ADR 0053): no source decides anything from a harness's
/// name, outside the places below. `HarnessBranchScan` says what counts and what it cannot see.
struct NoHarnessBranchingTests {
    /// Lines that may look at a name, and why. `code` is part of the line; nil is the whole file.
    struct Exemption: Sendable {
        let file: String
        var code: String?
        let why: String

        func covers(_ finding: HarnessBranchScan.Finding) -> Bool { code.map(finding.text.contains) ?? true }
    }

    private static let olderPath = "a daemon or hub without the composer, reached as v0.9.7 did"
    private static let olderFrame = "chat_submit_request reaches this one harness (ADR 0043)"
    private static let insertion = "image_insert_request writes into this one harness's draft (ADR 0042)"
    private static let unnamed = "a daemon older than the field names no harness"
    private static let hostFamily = "the host serves this frame family for these harnesses only (ADR 0045, 0047)"
    private static let offered = "what a machine offers for a new session when it does not say"
    private static let kit = "RemiKit/Sources/RemiKit/", ui = "RemiKit/Sources/RemiUI/"
    private static let usageCopy = "names the source reported on the usage wire, independent of a session's harness"
    private static let usagePresentation = kit + "Store/ProfileUsagePresentation.swift"

    static let exemptions = [
        Exemption(file: usagePresentation, code: "case .claude:", why: usageCopy),
        Exemption(file: usagePresentation, code: "case .codex:", why: usageCopy),
        Exemption(file: usagePresentation, code: #"inlineSource = "Codex""#, why: usageCopy),
        Exemption(file: usagePresentation, code: "row.refreshSource?.known == .claude", why: usageCopy),
        Exemption(file: usagePresentation, code: "$0.source.known == .claude", why: usageCopy),
        Exemption(file: kit + "Store/LegacyComposer.swift", why: olderPath),
        Exemption(file: kit + "Protocol/HarnessLabel.swift", why: "names a harness on screen, and says which one a small card leaves out"),
        Exemption(file: ui + "PreviewData.swift", why: "previews"),

        Exemption(file: kit + "Protocol/ComposerReadiness.swift", code: "LegacyComposer.isAlwaysReadOnly(harness)", why: olderPath),
        Exemption(file: kit + "Protocol/Session.swift", code: "SessionChatMode.legacy(", why: olderPath),
        Exemption(file: kit + "Protocol/WireMessages.swift", code: "SessionChatMode.legacy(", why: olderPath),
        Exemption(file: kit + "Transport/RemiConnection.swift", code: "knownCodexSessions", why: olderPath),
        Exemption(file: ui + "SessionInteractionBar.swift", code: "LegacyComposer.sendsStructured(harness)", why: olderPath),
        Exemption(file: kit + "Protocol/StructuredChatProtocol.swift", code: "LegacyComposer.structuredHarness", why: olderFrame),

        Exemption(file: kit + "Transport/RemiConnection.swift", code: "LegacyComposer.insertsImages(", why: insertion),
        Exemption(file: kit + "Store/MachineImageAttachments.swift", code: "LegacyComposer.insertsImages(", why: insertion),
        Exemption(file: kit + "Protocol/ImageProtocol.swift", code: "allowed: AttachedHarness.imageInsertion", why: insertion),
        Exemption(file: kit + "Protocol/WireFields.swift", code: "static let imageInsertion: Set<AttachedHarness>", why: insertion),

        Exemption(file: kit + "Protocol/WireFields.swift", code: "AttachedHarness(known:", why: "the names that the two sets below are made of"),
        Exemption(file: kit + "Protocol/WireFields.swift", code: "static let terminalView: Set<AttachedHarness>", why: hostFamily),
        Exemption(file: kit + "Protocol/WireFields.swift", code: "allowed?.contains(harness)", why: hostFamily),
        Exemption(file: kit + "Protocol/TerminalViewProtocol.swift", code: "allowed: AttachedHarness.terminalView", why: hostFamily),
        Exemption(file: kit + "Protocol/FileFetchProtocol.swift", code: "AttachedHarness.fileFetch", why: hostFamily),
        Exemption(file: kit + "Protocol/FileFetchProtocol.swift", code: "static let fileFetch: Set<AttachedHarness>", why: hostFamily),
        Exemption(file: kit + "Store/MachinePanes.swift", code: "!AttachedHarness.terminalView.contains(harness)", why: hostFamily),
        Exemption(file: kit + "Store/MachinePanes.swift", code: "!AttachedHarness.fileFetch.contains(binding.harness)", why: hostFamily),

        Exemption(file: kit + "Store/MachinePanes.swift", code: "session.harness ?? LegacyComposer.unnamedHarness", why: unnamed),
        Exemption(file: kit + "Store/MachinePanes.swift", code: "session.claudeSessionId", why: "an older daemon sends this harness's id in a field of its own"),
        Exemption(file: ui + "SessionInteractionBar.swift", code: "harness: String = LegacyComposer.unnamedHarness", why: unnamed),
        Exemption(file: "Mac/MacLiveRootView.swift", code: "harness ?? LegacyComposer.unnamedHarness", why: unnamed),
        Exemption(file: "iPhone/PhoneLiveRootView.swift", code: "harness ?? LegacyComposer.unnamedHarness", why: unnamed),
        Exemption(file: kit + "Notifications/LocalQuestionNotificationPlan.swift", code: "question.kind == nil && question.held == true",
                  why: "a held question of this harness carries no kind"),
        Exemption(file: ui + "PendingQuestionPresentation.swift", code: "HarnessLabel.isUsual(value)", why: "leaves the usual name out of a small card"),
        Exemption(file: kit + "Store/NewSessionDraft.swift", code: "defaultHarnesses", why: offered),
        Exemption(file: kit + "Store/MachineStore.swift", code: "?? NewSessionDraft.defaultHarnesses", why: offered),
        Exemption(file: kit + "Store/MachineStoreModels.swift", code: "harnesses = NewSessionDraft.defaultHarnesses", why: offered),
        Exemption(file: kit + "Store/NewSessionDraft.swift", code: "availableHarnesses.contains(harness)", why: "the machine's own list decides"),
        Exemption(file: ui + "RemiProfileGuideViews.swift", code: "profileGuideHarnesses", why: "the host's profile_guide_request accepts only these harnesses (ADR 0051 A4)"),
    ]

    /// The apps' sources by path, as the scan reads them.
    private static let sources: [String: String] = {
        let native = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        var found: [String: String] = [:]
        for root in ["RemiKit/Sources", "Mac", "iPhone"] {
            let base = native.appendingPathComponent(root)
            for case let file as URL in FileManager.default.enumerator(at: base, includingPropertiesForKeys: nil) ?? .init()
            where file.pathExtension == "swift" {
                found[root + file.path.dropFirst(base.path.count)] = (try? String(contentsOf: file, encoding: .utf8)).map(HarnessBranchScan.code)
            }
        }
        return found
    }()

    /// Names for a name are found in a few rounds.
    private static let scan: HarnessBranchScan = {
        var scan = HarnessBranchScan()
        for _ in 0..<3 { scan.exported = sources.values.reduce(into: []) { $0.formUnion(scan.exports(in: $1)) } }
        return scan
    }()

    private static let findings = sources.mapValues { scan.findings(in: $0) }

    @Test func noSourceDecidesFromAHarnessOutsideTheList() {
        #expect(Self.sources.count > 150)
        for (path, found) in Self.findings {
            let allowed = Self.exemptions.filter { $0.file == path }
            for finding in found where !allowed.contains(where: { $0.covers(finding) }) {
                Issue.record("\(path):\(finding) looks at a harness's name. Decide from the session's own `composer`, or say in this test why not.")
            }
        }
    }

    @Test(arguments: exemptions) func everyExemptionIsStillNeeded(_ exemption: Exemption) {
        #expect(Self.findings[exemption.file]?.contains(where: exemption.covers) == true, "\(exemption) covers nothing any more")
    }

    /// Other files export these, so a decision can hide behind them.
    @Test func theNamesForANameAreKnown() {
        for name in ["LegacyComposer.structuredHarness", "LegacyComposer.unnamedHarness", "LegacyComposer.sendsStructured",
                     "LegacyComposer.insertsImages", "DiscoverableSession.supportsNativeChat", "SessionChatMode.legacy",
                     "NewSessionDraft.defaultHarnesses", "HarnessLabel.isUsual", "AttachedHarness.fileFetch"] {
            #expect(Self.scan.exported.contains(name), "\(name)")
        }
        #expect(!Self.scan.exported.contains("HarnessLabel.name"), "A label decides nothing")
        var other = HarnessBranchScan()
        let ids = #"enum Ids { static let first = "codex"; static let limit = "x"; static let second = Ids.first }"#
            .replacingOccurrences(of: "; ", with: "\n")
        for _ in 0..<2 { other.exported = other.exports(in: HarnessBranchScan.code(ids)) }
        #expect(other.exported == ["Ids.first", "Ids.second"])
    }

    // MARK: Probes

    private static let clean = "RemiKit/Sources/RemiKit/Store/MachineStore+ChatAndSessions.swift"

    @Test func aDecisionAddedToTheStoreIsFound() throws {
        let text = try #require(Self.sources[Self.clean])
        #expect(Self.scan.findings(in: text).isEmpty)
        let added = HarnessBranchScan.code(#"if session.harness == "new-agent" { return false }"#)
        #expect(Self.scan.findings(in: text + "\n" + added).count == 1)
    }

    @Test(arguments: [
        // A known name.
        #"if session.harness == "codex" { return false }"#,
        #"if harness?.lowercased() != "Claude" {}"#,
        #"case "opencode": break"#,
        "guard binding.harness == .claude else { return }",
        "if x == AttachedHarness.agy {}",
        #"send(to: "codex")"#,
        // A name for a name, from another file.
        "if session.harness == LegacyComposer.structuredHarness { return }",
        "if LegacyComposer.sendsStructured(session.harness) { return }",
        "if kind == LegacyComposer.unnamedHarness { return }",
        "let mode = SessionChatMode.legacy(harness: name, acceptsTypedChat: nil)",
        "if NewSessionDraft.defaultHarnesses.contains(kind) { return }",
        // A registered set, an enum or static member that no list here knows.
        "if AttachedHarness.terminalView.contains(binding.harness) { return }",
        "if binding.harness == AttachedHarness.future { return }",
        "if binding.harness == .future { return }",
        "if .future == binding.harness { return }",
        "if case .future = binding.harness { return }",
        // A name that this app does not know, in every form.
        #"if session.harness == "new-agent" { return }"#,
        #"if "new-agent" != session?.harness { return }"#,
        #"if (session.harness ?? "none") == "new-agent" { return }"#,
        #"if session.harness!.lowercased() == "new-agent" { return }"#,
        #"if hello.harness?.rawValue == "new-agent" { return }"#,
        #"switch session.harness { case "new-agent": break; default: break }"#,
        "switch binding.harness.rawValue { default: break }",
        #"if case "new-agent"? = session.harness { return }"#,
        #"if ["new-agent"].contains(session.harness) { return }"#,
        #"if Set(["new-agent"]).contains(session.harness ?? "") { return }"#,
        #"let how = ["new-agent": 1][session.harness]"#,
        #"let how = table[session.harness, default: 0]"#,
        #"if session.harness.hasPrefix("new") { return }"#,
        #"if session.harness.caseInsensitiveCompare("new-agent") == .orderedSame { return }"#,
        "if session.harness.wholeMatch(of: /new|old/) != nil { return }",
        #"if WireGuards.same(session.harness, "new-agent") { return }"#,
        #"let own = session.harness.map { $0 == "new-agent" } ?? false"#,
        #"if currentHarness == "new-agent" { return }"#,
        // Behind a local name, for the harness or for the text.
        #"let mine = "new-agent"; if session.harness == mine { return }"#,
        #"let mine = "new-agent"; let other = mine; if session.harness == other { return }"#,
        #"let mine: Set<String> = ["new-agent"]; if mine.contains(session.harness) { return }"#,
        #"let kind = session.harness; if kind == "new-agent" { return }"#,
        #"if let kind = session.harness, kind == "new-agent" { return }"#,
        #"func how(_ kind: AttachedHarness) -> Bool { kind == .future }"#,
        #"Text("Agent \(session.harness == "new-agent" ? "yes" : "no")")"#,
    ]) func aDecisionIsFound(_ code: String) {
        #expect(Self.scan.findings(in: HarnessBranchScan.code(code)).count == 1, "\(code)")
    }

    @Test(arguments: [
        #"// the "codex" path"#,
        "/* session.harness == \"codex\" */",
        "let session = machine.claude",
        "if session.harness == other.harness { return }",
        "if previous.harness != acknowledgment.harness { return }",
        "guard WireGuards.same(session.harness, binding.harness.rawValue) else { return }",
        "if session.harness == nil { return }",
        "let binding = ComposerBinding(harness: session.harness, harnessSessionID: id)",
        "let label = RemiHarnessDisplay.name(session.harness)",
        #"Text("This \(RemiHarnessDisplay.name(session.harness)) session")"#,
        #"if tool == "new-agent" || tools.contains("new-agent") { return }"#,
        "if session.harness.localizedCaseInsensitiveContains(query) { return }",
        "let parts = [session.name, session.harness]",
        #"let text = "Ask codex or Claude about it""#,
    ]) func anythingElseIsNot(_ code: String) {
        #expect(Self.scan.findings(in: HarnessBranchScan.code(code)) == [], "\(code)")
    }
}
