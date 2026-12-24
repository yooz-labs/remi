import Foundation
import Testing
@testable import RemiKit

/// The profile status, settings and guide models (#1789) against the golden fixtures of the daemon.
struct ProfileStatusCodecTests {
    private typealias Fixtures = FixtureConformanceTests

    private static func reply(_ name: String, _ changes: [String: Any?] = [:]) throws -> ProfileStatusReply {
        let data = try Fixtures.edited(name, changes)
        let type = try JSONDecoder().decode(Envelope.self, from: data).type
        return try #require(ProfileStatusReply.decode(type: type, from: data))
    }

    private static func status(_ name: String, _ changes: [String: Any?] = [:]) throws -> ProfileStatusResponseMessage {
        guard case .status(let message) = try reply(name, changes) else { throw CocoaError(.coderReadCorrupt) }
        return message
    }

    private static func object(_ value: some Encodable) throws -> NSDictionary {
        try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? NSDictionary)
    }

    private static func object(fixture name: String) throws -> NSDictionary {
        try #require(JSONSerialization.jsonObject(with: Fixtures.fixture(name)) as? NSDictionary)
    }

    /// One harness row with these fields, read as the daemon would send it.
    private static func harness(_ fields: [String: Any]) throws -> ProfileStatusHarness {
        let row: [String: Any] = ["harness": "claude", "expects": "subscription"].merging(fields) { $1 }
        let entry: [String: Any] = ["id": "work", "label": "Work", "isDefault": false, "selectable": true, "harnesses": [row]]
        return try #require(try status("profile_status_response", ["profiles": [entry]]).profiles.first?.harnesses.first)
    }

    /// A new `profile_*` fixture fails here until this app reads it. Usage is another capability.
    @Test func everyProfileFixtureRoundTrips() throws {
        let names = try FileManager.default.contentsOfDirectory(atPath: Fixtures.fixtures.path)
            .filter { $0.hasPrefix("profile_") && !$0.hasPrefix("profile_usage_") && $0.hasSuffix(".json") }
            .map { String($0.dropLast(5)) }
        #expect(names.count >= 13)
        let requests: [String: ProfileStatusRequest] = [
            "profile_status_request": .status,
            "profile_check_request": .check(profileID: "work"),
            "profile_settings_request": .settings(profileID: "work"),
            "profile_guide_request": .guide(.add(id: "work", label: "Work", harnesses: ["claude"], expects: .subscription)),
        ]
        for name in names {
            let golden = try Self.object(fixture: name)
            if let request = requests[name] {
                let message = ProfileStatusRequestMessage(request, id: try #require(golden["id"] as? String),
                                                          timestamp: try #require(golden["timestamp"] as? String))
                #expect(try Self.object(message) == golden, "\(name)")
                continue
            }
            switch try Self.reply(name) {
            case .status(let message): #expect(try Self.object(message) == golden, "\(name)")
            case .settings(let message): #expect(try Self.object(message) == golden, "\(name)")
            case .guide(let message): #expect(try Self.object(message) == golden, "\(name)")
            case .unreadable: Issue.record("\(name) cannot be read")
            }
        }
    }

    @Test func eachLoginAndReasonInTheFixturesHasItsOwnValue() throws {
        let rows = try ["profile_status_response", "profile_status_response_states", "profile_status_response_unknown_expects"]
            .flatMap { try Self.status($0).profiles.flatMap(\.harnesses) }
        #expect(Set(rows.compactMap(\.login.name)) == Set(ProfileLogin.allCases.map(\.rawValue)))
        #expect(Set(rows.compactMap { $0.reason?.name }) == Set(ProfileLoginReason.allCases.map(\.rawValue)))

        let states = try Self.status("profile_status_response_states").profiles
        func signIn(_ id: String, _ row: Int) -> ProfileSignIn? { states.first { $0.id == id }?.harnesses[row].signIn }
        #expect(signIn("work", 0) == .signedIn)
        #expect(signIn("work", 1) == .signedOut)
        #expect(signIn("helper", 0) == .notOwnLogin(.apiKeyHelper))
        #expect(signIn("helper", 1) == .unknown(.harnessMissing))
        #expect(signIn("slow", 0) == .unknown(.timeout))
        #expect(signIn("custom", 0) == .unknown(.notChecked))
        #expect(signIn("custom", 1) == .unknown(.error))
        #expect(states.first { $0.id == "helper" }?.selectable == false)
        #expect(states.first { $0.id == "work" }?.harnesses[0].checkedDate == Date(timeIntervalSince1970: 1_767_225_600))
        #expect(try Self.status("profile_status_response_unknown_expects").profiles[1].harnesses[0].checkedDate == nil)
    }

    @Test(arguments: [
        (["login": "future"], .unknown(nil)),
        (["login": 1], .unknown(nil)),
        (["login": "SIGNED_IN"], .unknown(nil)),
        (["login": "unknown", "reason": "future"], .unknown(nil)),
        (["login": "future", "reason": "timeout"], .unknown(.timeout)),
        (["login": "not_own_login", "source": "future"], .unknown(nil)),
        (["login": "not_own_login"], .unknown(nil)),
        (["login": "signed_in", "source": "future"], .unknown(nil)),
        (["login": "signed_in", "source": 7], .unknown(nil)),
        (["login": "signed_out", "source": "future", "reason": "error"], .unknown(.error)),
        (["login": "signed_in", "source": "other"], .signedIn),
        (["login": "signed_in", "expects": "future"], .unknown(nil)),
        (["login": "signed_out", "expects": "gateway_key", "reason": "not_checked"], .unknown(.notChecked)),
        (["login": "signed_in", "expects": 7], .unknown(nil)),
        (["login": "signed_in", "expects": "api_key"], .signedIn),
        (["login": "not_own_login", "source": "ANTHROPIC_API_KEY"], .notOwnLogin(.anthropicAPIKey)),
        (["login": "not_own_login", "source": "/login managed key"], .notOwnLogin(.managedKey)),
    ] as [([String: any Sendable], ProfileSignIn)])
    func aNameThisAppDoesNotKnowIsUnknown(_ fields: [String: any Sendable], _ expected: ProfileSignIn) throws {
        let row = try Self.harness(fields)
        #expect(row.signIn == expected)
        if fields["expects"] as? String == "gateway_key" { #expect(row.expects.known == nil) }
        // What was sent is kept, so a later version of the app can read it.
        if let name = fields["login"] as? String { #expect(row.login.name == name) }
    }

    /// The wire has no revision of a profile, so only check times of the same harnesses order two rows.
    @Test func onlyNewerChecksOutliveALaterRow() throws {
        func row(_ label: String, _ harnesses: [[String: Any]]) throws -> ProfileStatusEntry {
            let entry: [String: Any] = ["id": "work", "label": label, "isDefault": false, "selectable": true, "harnesses": harnesses]
            return try #require(try Self.status("profile_status_response", ["profiles": [entry]]).profiles.first)
        }
        func harness(_ name: String, _ minute: Int?, expects: String = "subscription") -> [String: Any] {
            var row: [String: Any] = ["harness": name, "expects": expects, "login": "signed_in"]
            if let minute { row["checkedAt"] = "2026-01-01T00:0\(minute):00.000Z" }
            return row
        }
        let later = try row("Office", [harness("claude", 2), harness("codex", 2)])
        let kept = later.keepingNewerCheck(of: try row("Work", [harness("claude", 3), harness("codex", 2)]))
        #expect(kept.label == "Office")
        #expect(kept.checkTimes == ["claude": "2026-01-01T00:03:00.000Z", "codex": "2026-01-01T00:02:00.000Z"])
        for earlier in [
            [harness("claude", 1), harness("codex", 1)], [harness("claude", 2), harness("codex", 2)],
            [harness("claude", 3), harness("codex", 1)], [harness("claude", 3), harness("codex", nil)],
            [harness("claude", 3)], [harness("claude", 3), harness("codex", 3, expects: "api_key")],
            [harness("claude", 3), harness("other", 3)], [],
        ] {
            #expect(later.keepingNewerCheck(of: try row("Work", earlier)) == later, "\(earlier)")
        }
        // The later row was sent with no result: its profile changed during the check.
        let changed = try row("Office", [])
        #expect(changed.keepingNewerCheck(of: later) == changed)
        #expect(later.keepingNewerCheck(of: nil) == later)
    }

    /// The names are the ones of `protocol.ts`, all of them.
    @Test func theNamesAreTheSharedOnes() throws {
        let source = try String(contentsOf: Fixtures.fixtures.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("src/protocol.ts"), encoding: .utf8)
        func names(_ type: String) throws -> Set<String> {
            let start = try #require(source.range(of: "export type \(type) =")).upperBound
            let union = source[start...].prefix { $0 != ";" }
            return Set(union.matches(of: /'([^']+)'/).map { String($0.1) })
        }
        #expect(try names("ProfileLoginState") == Set(ProfileLogin.allCases.map(\.rawValue)))
        #expect(try names("ProfileLoginSource") == Set(ProfileLoginSource.allCases.map(\.rawValue)))
        #expect(try names("ProfileLoginReason") == Set(ProfileLoginReason.allCases.map(\.rawValue)))
        #expect(try names("ProfileStatusRefusal") == Set(ProfileStatusRefusal.allCases.map(\.rawValue)))
        #expect(try names("ProfileGuideRefusal") == Set(ProfileGuideRefusal.allCases.map(\.rawValue)))
    }

    @Test func settingsKeepEachField() throws {
        guard case .settings(let settings) = try Self.reply("profile_settings_response_rules") else {
            Issue.record("Unreadable")
            return
        }
        #expect(settings.args == ["--add-dir=<path>"])
        #expect((settings.envCount, settings.folderCount) == (1, 2))
        #expect(settings.rules?.claude?.allow == ["Read(<path>)", "Bash(npm run test)"])
        #expect(settings.rules?.claude?.hookCounts == ["PreToolUse": 2, "Stop": 1])
        #expect(settings.rules?.codex?.sandboxMode == "workspace-write")
        #expect(settings.rulesError == nil)
        guard case .settings(let unread) = try Self.reply("profile_settings_response_rules_error",
            ["rulesTruncated": true, "rulesError": ["claude": "invalid", "codex": "future"]]) else {
            Issue.record("Unreadable")
            return
        }
        #expect(unread.rulesError?.claude?.known == .invalid)
        #expect(unread.rulesError?.codex != nil)
        #expect(unread.rulesError?.codex?.known == nil)
        #expect(unread.rulesTruncated == true)
    }

    @Test func guidesCarryOnlyTheirOwnFields() throws {
        func sent(_ guide: ProfileGuide) throws -> [String: Any] {
            var object = try #require(try Self.object(ProfileStatusRequestMessage(.guide(guide))) as? [String: Any])
            for key in ["type", "id", "timestamp"] { object[key] = nil }
            return object
        }
        #expect(try sent(.list) as NSDictionary == ["action": "list"])
        #expect(try sent(.login(id: "work")) as NSDictionary == ["action": "login", "profileId": "work"])
        #expect(try sent(.remove(id: "work")) as NSDictionary == ["action": "remove", "profileId": "work"])
        #expect(try sent(.rename(id: "work", label: "Lab")) as NSDictionary
            == ["action": "rename", "profileId": "work", "label": "Lab"])
        #expect(try sent(.add(id: "lab", label: "Lab", harnesses: ["claude"], expects: .apiKey, directory: "~/.claude-lab"))
            as NSDictionary == ["action": "add", "profileId": "lab", "label": "Lab", "harnesses": ["claude"],
                                "expects": "api_key", "directory": "~/.claude-lab"])
    }

    @Test func aRefusalIsNeverReadAsNone() throws {
        #expect(try Self.status("profile_status_response_refused").refused?.known == .profilesInvalid)
        for value in ["future", 7] as [Any] {
            let refused = try #require(try Self.status("profile_status_response", ["refused": value]).refused)
            #expect(refused.known == nil)
            #expect(refused.text == "The machine refused this request.")
        }
        #expect(try Self.reply("profile_status_response", ["refused": NSNull()]) == .unreadable(requestID: "fixture-request-id"))
        guard case .guide(let guide) = try Self.reply("profile_guide_response_refused", ["refused": "label_email"]) else {
            Issue.record("Unreadable")
            return
        }
        #expect(guide.refused?.text == "Use a name such as Work, not an email address.")
        // Each defined refusal has its own words.
        let words = ProfileGuideRefusal.allCases.map { OpenWireName($0).text }
        #expect(Set(words).count == words.count)
    }

    @Test func anAnswerOutOfShapeIsUnreadableAsAWhole() throws {
        func entry(_ id: String, _ label: String = "Work", _ harnesses: [String] = []) -> [String: Any] {
            ["id": id, "label": label, "isDefault": false, "selectable": true,
             "harnesses": harnesses.map { ["harness": $0, "expects": "subscription", "login": "signed_in"] }]
        }
        let unreadable = ProfileStatusReply.unreadable(requestID: "fixture-request-id")
        for profiles: Any in [
            "none", [["id": "work"]], [entry("work"), entry("work")], [entry("")], [entry("work", "")],
            [entry(String(repeating: "a", count: 129))], [entry("work", String(repeating: "a", count: 1025))],
            [entry("work", "Work", ["claude", "claude"])],
            [["id": "work", "label": "Work", "isDefault": false, "selectable": true, "harnesses": [["harness": "claude"]]]],
        ] {
            #expect(try Self.reply("profile_status_response", ["profiles": profiles]) == unreadable, "\(profiles)")
        }
        #expect(try Self.reply("profile_settings_response", ["envCount": -1]) == unreadable)
        let rules: [String: Any] = ["allow": [String](), "ask": [String](), "deny": [String](), "hookCounts": ["Stop": -1]]
        #expect(try Self.reply("profile_settings_response", ["rules": ["claude": rules]]) == unreadable)
        #expect(try Self.reply("profile_settings_response", ["args": [String(repeating: "a", count: 262_144)]]) == unreadable)
        #expect(try Self.reply("profile_guide_response", ["steps": nil]) == unreadable)
        // Without a request id it can answer nothing.
        let nameless = try Fixtures.edited("profile_status_response", ["requestId": nil])
        #expect(ProfileStatusReply.decode(type: "profile_status_response", from: nameless) == nil)
    }

    @Test func machineTextIsShownBoundedAndVisible() throws {
        guard case .status(let message) = try Self.reply("profile_status_response", ["profiles": [
            ["id": "work", "label": "Wo\u{202E}rk\n\u{7}", "isDefault": false, "selectable": true, "harnesses": []],
            ["id": "long", "label": String(repeating: "a", count: 200), "isDefault": false, "selectable": true, "harnesses": []],
        ]]) else {
            Issue.record("Unreadable")
            return
        }
        #expect(message.profiles[0].shownLabel == "Wo\\u202Erk\\u000A\\u0007")
        #expect(message.profiles[1].shownLabel == String(repeating: "a", count: 128) + "...")
        #expect(HubText.oneLine("a\tb") == "a\\u0009b")
        #expect(HubText.oneLine("\u{1F600}\u{1F600}", limit: 1) == "\u{1F600}...")
    }

    @Test func copyIsTheCommandAsSentOrNothing() throws {
        let long = "remi profile add work --claude-dir '/" + String(repeating: "a", count: 9000) + "'"
        guard case .guide(let guide) = try Self.reply("profile_guide_response", ["steps": [
            ["text": "Sign in.", "command": "remi profile login work --harness claude"],
            ["text": "Long.", "command": long],
            ["text": "Two lines.", "command": "remi profile ls\nrm -rf x"],
            ["text": "Hidden.", "command": "remi profile ls \u{202E}"],
            ["text": "No command."],
        ]]) else {
            Issue.record("Unreadable")
            return
        }
        let steps = try #require(guide.steps)
        #expect(steps.map(\.copyText) == ["remi profile login work --harness claude", long, nil, nil, nil])
        #expect(steps[1].shownCommand == long)
        #expect(steps[2].shownCommand == "remi profile ls\\u000Arm -rf x")
        #expect(steps[4].shownCommand == nil)
    }
}
