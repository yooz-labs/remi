import Foundation
import SwiftUI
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

    @Test func settingsRenderEveryFieldOfTheFixturesAndNoneForEmpty() throws {
        func decodeSettings(_ name: String) throws -> ProfileSettingsResponseMessage {
            try JSONDecoder().decode(ProfileSettingsResponseMessage.self, from: FixtureConformanceTests.fixture(name))
        }

        let basic = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response"), machineName: "Studio")
        #expect(!basic.isBuiltInDefault)
        #expect(basic.defaultHarness == "Claude Code")
        #expect(basic.harnesses.map { ($0.agent, $0.expectation) }.count == 2)
        #expect(basic.harnesses[0].expectation == "Expects a subscription")
        #expect(basic.harnesses[1].expectation == "Expects an API key")
        #expect(basic.arguments == ["--model", "sonnet"])
        #expect(basic.environmentText == "1 environment variable, set at the machine")
        #expect(basic.foldersText == "Default for 2 folders on Studio")
        #expect(basic.machineDefaultText == "This machine's default")
        #expect(basic.visibilityText == "Devices can see this profile")
        #expect(basic.selectabilityText == "Devices can start sessions in it")

        let builtIn = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response_default"), machineName: "Studio")
        #expect(builtIn.isBuiltInDefault)
        #expect(builtIn.defaultHarness == "None")
        #expect(builtIn.arguments.isEmpty)
        #expect(builtIn.environmentText == "None")
        #expect(builtIn.foldersText == "None")

        let rules = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response_rules"), machineName: "Studio")
        #expect(rules.arguments == ["--add-dir=a path on Studio"])
        let claude = try #require(rules.claudeRules)
        #expect(claude.allow == ["Read(a path on Studio)", "Bash(npm run test)"])
        #expect(claude.ask == ["Bash(cat a path on Studio)"])
        #expect(claude.deny == ["Edit(a path on Studio)"])
        #expect(claude.hookCounts == [.init(event: "PreToolUse", count: 2), .init(event: "Stop", count: 1)])
        let codex = try #require(rules.codexRules)
        #expect(codex.approvalPolicy == "on-request")
        #expect(codex.sandboxMode == "workspace-write")
        #expect(codex.modelProvider == "openai")
        #expect(rules.rulesNote == "Project and managed settings on Studio can add to these.")

        let unreadable = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response_rules_error"), machineName: "Studio")
        #expect(unreadable.defaultHarness == "None")
        #expect(unreadable.arguments.isEmpty)
        #expect(unreadable.environmentText == "None")
        #expect(unreadable.foldersText == "None")
        #expect(unreadable.selectabilityText == RemiProfileRowPresentation.notSelectableNote)
        #expect(unreadable.claudeRulesError == "Could not read Claude Code's settings in this profile (invalid).")
        #expect(unreadable.codexRulesError == "Could not read Codex's settings in this profile (missing).")

        // Unknown expectation never claims subscription or API key (ADR 0051 A8).
        let unknownData = try FixtureConformanceTests.edited("profile_settings_response", [
            "harnesses": [["harness": "claude", "expects": "gateway_key"]],
            "rulesTruncated": true,
        ])
        let unknown = RemiProfileSettingsPresentation(
            settings: try JSONDecoder().decode(ProfileSettingsResponseMessage.self, from: unknownData),
            machineName: "Studio"
        )
        #expect(unknown.harnesses.first?.expectation == nil)
        #expect(unknown.rulesTruncatedNote == "Some rules were left out to keep the answer small.")
    }

    @Test @MainActor func guideRefusalsKeepFormValuesAndCopyPlacesExactCommand() throws {
        let studio = MachineEndpoint(host: "192.0.2.40", port: 28100)
        let store = MachineStore(endpoints: [studio], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        var sentFrames: [[String: Any]] = []
        store.profileFrameSender = { data in
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { sentFrames.append(object) }
            return .handedOff
        }
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let generation = try #require(store.connectionGenerations[studio])
        let key = Data(repeating: 7, count: 32)
        store.ownedObserveParentHello(studio, key: key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil,
            "capabilities": ["session_profiles", "profile_status"],
            "harnesses": ["claude", "codex"],
            "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                        "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude", "codex"], "capabilities": []],
        ])
        store.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: helloData), authorityPublicKey: key),
                      from: studio, generation: generation)
        let machineID = store.machines[0].id

        // Email-shaped label refusal keeps form values.
        let guide = RemiProfileGuideModel(store: store, machineID: machineID, kind: .add)
        guide.label = "person@example.invalid"
        #expect(guide.suggestedID == "person-example-invalid")
        #expect(guide.canContinue)
        guide.submit()
        let firstID = try #require(sentFrames.last?["id"] as? String)
        let emailRefusal = try FixtureConformanceTests.edited("profile_guide_response_refused", [
            "requestId": firstID, "refused": "label_email",
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: emailRefusal))),
                      from: studio, generation: generation)
        #expect(guide.phase == .refused("Use a name such as Work, not an email address."))
        #expect(guide.label == "person@example.invalid")
        #expect(guide.effectiveID == "person-example-invalid")

        // Taken id refusal keeps form values.
        guide.label = "Work"
        guide.id = "work"
        guide.submit()
        let secondID = try #require(sentFrames.last?["id"] as? String)
        let takenRefusal = try FixtureConformanceTests.edited("profile_guide_response_refused", [
            "requestId": secondID, "refused": "id_taken",
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: takenRefusal))),
                      from: studio, generation: generation)
        #expect(guide.phase == .refused("That id is taken."))
        #expect(guide.label == "Work" && guide.id == "work")

        // Copy puts exact command text on the pasteboard.
        var copied: [String] = []
        let pasteboard = RemiCommandPasteboard { copied.append($0) }
        let step = ProfileGuideStep(text: "Add profile", command: "remi profile add 'lab' --label 'Lab' --claude")
        let exact = try #require(step.copyText)
        pasteboard.copy(exact)
        #expect(copied == ["remi profile add 'lab' --label 'Lab' --claude"])
    }

    @Test @MainActor func managerCheckHandlesCheckingEarlierResultAndOffline() throws {
        let studio = MachineEndpoint(host: "192.0.2.40", port: 28100)
        let store = MachineStore(endpoints: [studio], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        var sentFrames: [[String: Any]] = []
        store.profileFrameSender = { data in
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { sentFrames.append(object) }
            return .handedOff
        }
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let generation = try #require(store.connectionGenerations[studio])
        let key = Data(repeating: 7, count: 32)
        store.ownedObserveParentHello(studio, key: key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil,
            "capabilities": ["session_profiles", "profile_status"],
            "harnesses": ["claude"],
            "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                        "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []],
        ])
        store.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: helloData), authorityPublicKey: key),
                      from: studio, generation: generation)
        let machineID = store.machines[0].id
        let manager = RemiProfileManagerModel(store: store, machineID: machineID)
        manager.load()
        let listReq = try #require(sentFrames.first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let statesData = try FixtureConformanceTests.edited("profile_status_response_states", ["requestId": listReq])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: statesData))),
                      from: studio, generation: generation)
        #expect(manager.entries.first?.id == "default")
        #expect(manager.entries.count == 5)

        // First check runs one profile_check_request and reports Checking… until answered.
        manager.check(profileID: "work")
        #expect(manager.isChecking("work"))
        #expect(!manager.canCheck("work"))
        let checkIDs = sentFrames.filter { $0["type"] as? String == "profile_check_request" }.compactMap { $0["id"] as? String }
        #expect(checkIDs.count == 1)
        let row: [[String: Any]] = [[
            "id": "work", "label": "Work", "isDefault": true, "selectable": true,
            "harnesses": [
                ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:05:00.000Z"],
                ["harness": "codex", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:05:00.000Z"],
            ],
        ]]
        let checkReply = try FixtureConformanceTests.edited("profile_status_response", ["requestId": checkIDs[0], "profiles": row])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: checkReply))),
                      from: studio, generation: generation)
        #expect(!manager.isChecking("work"))
        #expect(manager.checkNotesByProfile["work"] == nil)
        #expect(manager.canCheck("work"))

        // Second check inside interval returns same check times -> earlierResult and temporary cooldown.
        manager.check(profileID: "work")
        let secondCheckID = try #require(sentFrames.filter { $0["type"] as? String == "profile_check_request" }.compactMap { $0["id"] as? String }.last)
        let earlierReply = try FixtureConformanceTests.edited("profile_status_response", ["requestId": secondCheckID, "profiles": row])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: earlierReply))),
                      from: studio, generation: generation)
        if case .earlierResult? = manager.checkNotesByProfile["work"] {
            #expect(!manager.canCheck("work"))
        } else {
            Issue.record("Expected earlierResult note")
        }

        // Going offline keeps last-known entries and turns off Check.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: studio, generation: generation)
        #expect(manager.capability == .offline)
        #expect(manager.entries.count == 5)
        #expect(!manager.canCheck("work"))
    }

    @Test func newProfileFilesExecuteNoProcessWriteNoConfigAndSettingsAreReadOnly() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/RemiUI", isDirectory: true)
        let files = ["RemiProfileManagerViews.swift", "RemiProfileGuideViews.swift"]
        let forbiddenExecutionAndWrites = [
            "Process(", "NSTask", "posix_spawn", "popen(", "/bin/sh", "/bin/zsh",
            ".write(to:", "createFile(", "FileHandle(", "config.toml", "settings.json",
        ]
        for file in files {
            let text = try String(contentsOf: root.appendingPathComponent(file), encoding: .utf8)
            for token in forbiddenExecutionAndWrites {
                #expect(!text.contains(token), "\(file) must not reference \(token)")
            }
            #expect(text.range(of: #"(?<![.])\bsystem\("#, options: .regularExpression) == nil,
                    "\(file) must not call libc system(")
        }
        // Settings view section must contain no editable SwiftUI controls.
        let managerText = try String(contentsOf: root.appendingPathComponent("RemiProfileManagerViews.swift"), encoding: .utf8)
        let settingsStart = try #require(managerText.range(of: "public struct RemiProfileSettingsView"))
        let settingsEnd = try #require(managerText.range(of: "// MARK: - Profile manager model"))
        let settingsSource = String(managerText[settingsStart.lowerBound..<settingsEnd.lowerBound])
        for control in ["TextField(", "SecureField(", "Toggle(", "Picker(", "Slider(", "Stepper(", "TextEditor(", "DatePicker("] {
            #expect(!settingsSource.contains(control), "RemiProfileSettingsView must not contain editable control \(control)")
        }
    }
}
