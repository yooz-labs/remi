import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// The sign-in presentation of the profile manager (#1789, ADR 0051 A2, A14), fed by the golden fixtures:
/// each `login` value and each `reason` has its own words and its own symbol, and nothing this app does not
/// know is ever shown as signed in.
struct ProfileManagerPresentationTests {
    static let now = Date(timeIntervalSince1970: 1_767_225_600 + 12 * 60)

    static func entries(_ fixture: String) throws -> [ProfileStatusEntry] {
        try JSONDecoder().decode(ProfileStatusResponseMessage.self, from: FixtureConformanceTests.fixture(fixture)).profiles
    }

    static func agent(_ object: [String: Any], machine: String = "Studio") throws -> RemiProfileAgentPresentation {
        let data = try JSONSerialization.data(withJSONObject: object)
        return RemiProfileAgentPresentation(harness: try JSONDecoder().decode(ProfileStatusHarness.self, from: data),
                                            machineName: machine, now: now)
    }

    @Test func everyLoginAndReasonOfTheFixturesHasItsOwnTextAndSymbol() throws {
        let harnesses = try Self.entries("profile_status_response_states").flatMap(\.harnesses)
        let shown = harnesses.map { RemiProfileAgentPresentation(harness: $0, machineName: "Studio", now: Self.now) }
        let table = Dictionary(shown.map { ("\($0.harness) \($0.kind)", $0) }) { first, _ in first }
        #expect(Set(shown.map(\.kind)) == [.signedIn, .signedOut, .notOwnLogin, .harnessMissing, .timedOut, .notChecked, .checkFailed])
        let expected: [(String, RemiProfileSignInKind, String)] = [
            ("claude", .signedIn, "Signed in"),
            ("codex", .signedOut, "Not signed in"),
            ("claude", .notOwnLogin, "Another credential would be used: apiKeyHelper"),
            ("codex", .harnessMissing, "Codex is not installed on Studio"),
            ("claude", .timedOut, "The check timed out"),
            ("codex", .checkFailed, "Could not check the sign-in"),
            // `gateway_key` is not an expectation this app knows: whatever the login says, it is not checked.
            ("claude", .notChecked, "Not checked"),
        ]
        for (harness, kind, text) in expected {
            let line = try #require(table["\(harness) \(kind)"], "\(harness) \(kind)")
            #expect(line.text == text)
        }
        let kinds = RemiProfileSignInKind.allCases
        #expect(Set(kinds.map(\.symbol)).count == kinds.count, "Each state has a symbol of its own")
        let texts = try kinds.filter { $0 != .checking }.map { kind -> String in
            let object: [String: Any] = switch kind {
            case .signedIn: ["harness": "claude", "expects": "subscription", "login": "signed_in"]
            case .signedOut: ["harness": "claude", "expects": "subscription", "login": "signed_out"]
            case .notOwnLogin: ["harness": "claude", "expects": "subscription", "login": "not_own_login", "source": "ANTHROPIC_API_KEY"]
            case .notChecked: ["harness": "claude", "expects": "subscription", "login": "unknown", "reason": "not_checked"]
            case .harnessMissing: ["harness": "claude", "expects": "subscription", "login": "unknown", "reason": "harness_missing"]
            case .timedOut: ["harness": "claude", "expects": "subscription", "login": "unknown", "reason": "timeout"]
            case .checkFailed: ["harness": "claude", "expects": "subscription", "login": "unknown", "reason": "error"]
            case .checking: [:]
            }
            let line = try Self.agent(object)
            #expect(line.kind == kind)
            return line.text
        }
        #expect(Set(texts).count == texts.count, "Each state has words of its own")
    }

    @Test func whatThisAppDoesNotKnowIsNeverSignedIn() throws {
        let unknown: [[String: Any]] = [
            ["harness": "claude", "expects": "gateway_key", "login": "signed_in"],
            ["harness": "claude", "expects": "subscription", "login": "signed_in_elsewhere"],
            ["harness": "claude", "expects": "subscription", "login": "not_own_login", "source": "keychain_v2"],
            ["harness": "claude", "expects": "subscription", "login": "signed_in", "source": "keychain_v2"],
            ["harness": "claude", "expects": 7, "login": "signed_in"],
            ["harness": "claude", "expects": "subscription", "login": "unknown", "reason": "a_new_reason"],
            ["harness": "claude", "expects": "subscription", "login": "unknown"],
        ]
        for object in unknown {
            let line = try Self.agent(object)
            #expect(line.kind == .notChecked, "\(object)")
            #expect(line.text == "Not checked", "\(object)")
            #expect(!line.text.contains("Signed in"))
        }
        // An expectation this app does not know is never described (ADR 0051 A8).
        let gateway = try #require(try Self.entries("profile_status_response_unknown_expects").last?.harnesses.first)
        let line = RemiProfileAgentPresentation(harness: gateway, machineName: "Studio", now: Self.now)
        #expect(line.expectation == nil)
        #expect(line.age == nil, "No check time, no age")
        #expect(!line.kind.needsAction, "No sign-in prompt for a profile this app cannot judge")
        #expect(try Self.agent(["harness": "codex", "expects": "api_key", "login": "signed_in"]).expectation == "Expects an API key")
    }

    @Test func eachAgentLineReadsAsOneSentenceWithItsAge() throws {
        let line = try Self.agent(["harness": "codex", "expects": "subscription", "login": "signed_out",
                                   "checkedAt": "2026-01-01T00:00:00.000Z"])
        #expect(line.age?.short == "12 min ago")
        #expect(line.accessibilityLabel == "Codex, Not signed in, checked 12 minutes ago")
        #expect(line.kind.needsAction)
        let checking = RemiProfileAgentPresentation(harness: try #require(try Self.entries("profile_status_response_states")[1].harnesses.first),
                                                    machineName: "Studio", now: Self.now, checking: true)
        #expect(checking.accessibilityLabel == "Claude Code, Checking…")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(30), now: Self.now)?.spoken == "just now",
                "A machine clock ahead of this device reads as just now")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(-3_600), now: Self.now)?.spoken == "1 hour ago")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(-3 * 86_400), now: Self.now)?.short == "3 d ago")
    }

    @Test func rowsNameTheDefaultAndWhatOnlyTheMachineMayDo() throws {
        let rows = try Self.entries("profile_status_response_states")
            .map { RemiProfileRowPresentation(entry: $0, machineName: "Studio", now: Self.now) }
        #expect(rows[0].label == "Default sign-in")
        #expect(rows[0].idLine == nil)
        #expect(rows[0].notes == [RemiProfileRowPresentation.builtInNote])
        #expect(rows[1].notes == [RemiProfileRowPresentation.machineDefaultNote])
        #expect(rows[2].notes == [RemiProfileRowPresentation.notSelectableNote])
        #expect(rows[2].accessibilityLabel == "Profile Helper, id helper, Only the machine can start sessions in this profile")
        let hostile = ProfileStatusEntry(id: "x", label: "Work\u{202E}\nnext", isDefault: false, selectable: true, harnesses: [])
        let row = RemiProfileRowPresentation(entry: hostile, machineName: "Studio", now: Self.now)
        #expect(!row.label.contains("\n") && !row.label.contains("\u{202E}"))
        #expect(row.notes == [RemiProfileRowPresentation.changedDuringCheckNote])
    }
}
