import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Presentation, privacy, guide readiness, layout decisions and source guards for the profile manager (#1789).
struct ProfileManagerPresentationTests {
    static let now = Date(timeIntervalSince1970: 1_767_225_600 + 12 * 60)

    static func entries(_ fixture: String) throws -> [ProfileStatusEntry] {
        try JSONDecoder().decode(ProfileStatusResponseMessage.self, from: FixtureConformanceTests.fixture(fixture)).profiles
    }

    static func agent(_ object: [String: Any], machine: String = "Studio", isCurrent: Bool = true) throws -> RemiProfileAgentPresentation {
        let data = try JSONSerialization.data(withJSONObject: object)
        return RemiProfileAgentPresentation(
            harness: try JSONDecoder().decode(ProfileStatusHarness.self, from: data),
            machineName: machine,
            now: now,
            isCurrent: isCurrent
        )
    }

    @Test func everyLoginAndReasonOfTheFixturesHasItsOwnPlainTextAndSymbol() throws {
        let harnesses = try Self.entries("profile_status_response_states").flatMap(\.harnesses)
        let shown = harnesses.map { RemiProfileAgentPresentation(harness: $0, machineName: "Studio", now: Self.now) }
        let table = Dictionary(shown.map { ("\($0.harness) \($0.kind)", $0) }) { first, _ in first }
        #expect(Set(shown.map(\.kind)) == [.signedIn, .signedOut, .notOwnLogin, .harnessMissing, .timedOut, .notChecked, .checkFailed])
        let expected: [(String, RemiProfileSignInKind, String)] = [
            ("claude", .signedIn, "Signed in"),
            ("codex", .signedOut, "Not signed in"),
            ("claude", .notOwnLogin, "Uses an API key from Claude's settings, not this account"),
            ("codex", .harnessMissing, "Not installed on Studio"),
            ("claude", .timedOut, "Check timed out"),
            ("codex", .checkFailed, "Could not check sign-in"),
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

    @Test func staleStatusSaysWhenLastCheckedInRowAndSpokenLabel() throws {
        // Point 1: a state that is not current on this connection says "when last checked" with check age.
        let threeHoursEarlier = WireTimestamp.string(from: Self.now.addingTimeInterval(-3 * 3_600))
        let stale = try Self.agent(
            ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": threeHoursEarlier],
            isCurrent: false
        )
        #expect(!stale.isCurrent)
        #expect(stale.text == "Signed in when last checked")
        #expect(stale.age?.short == "3 hr")
        #expect(stale.accessibilityLabel == "Claude Code, Signed in when last checked, 3 hours ago")

        let current = try Self.agent(
            ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": threeHoursEarlier],
            isCurrent: true
        )
        #expect(current.text == "Signed in")
        #expect(current.accessibilityLabel == "Claude Code, Signed in, checked 3 hours ago")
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
        let gateway = try #require(try Self.entries("profile_status_response_unknown_expects").last?.harnesses.first)
        let line = RemiProfileAgentPresentation(harness: gateway, machineName: "Studio", now: Self.now)
        #expect(line.expectation == nil)
        #expect(line.age == nil, "No check time, no age")
        #expect(!line.kind.needsAction, "No sign-in prompt for a profile this app cannot judge")
        #expect(try Self.agent(["harness": "codex", "expects": "api_key", "login": "signed_in"]).expectation == "Expects an API key")
    }

    @Test func eachAgentLineReadsAsOneSentenceWithCompactAge() throws {
        let line = try Self.agent(["harness": "codex", "expects": "subscription", "login": "signed_out",
                                   "checkedAt": "2026-01-01T00:00:00.000Z"])
        #expect(line.age?.short == "12 min")
        #expect(line.inlineText == "Codex · Not signed in")
        #expect(line.accessibilityLabel == "Codex, Not signed in, checked 12 minutes ago")
        #expect(line.kind.needsAction)
        let checking = RemiProfileAgentPresentation(
            harness: try #require(try Self.entries("profile_status_response_states")[1].harnesses.first),
            machineName: "Studio", now: Self.now, checking: true
        )
        #expect(checking.accessibilityLabel == "Claude Code, Checking…")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(30), now: Self.now)?.spoken == "just now")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(30), now: Self.now)?.short == "now")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(-3_600), now: Self.now)?.spoken == "1 hour ago")
        #expect(RemiProfileAge.since(Self.now.addingTimeInterval(-3 * 86_400), now: Self.now)?.short == "3 d")
    }

    @Test func idAppearsOnlyWhenDifferentIgnoringCaseAndEmailLabelsFallBackToID() throws {
        // Design point b: id appears only when it differs from name without regard to case.
        let sameCase = ProfileStatusEntry(id: "work", label: "Work", isDefault: true, selectable: true, harnesses: [])
        let sameRow = RemiProfileRowPresentation(entry: sameCase, machineName: "Studio", now: Self.now)
        #expect(sameRow.idLine == nil)

        let different = ProfileStatusEntry(id: "work", label: "Work account", isDefault: false, selectable: true, harnesses: [])
        let diffRow = RemiProfileRowPresentation(entry: different, machineName: "Studio", now: Self.now)
        #expect(diffRow.idLine == "work")

        // Point 4: email-shaped label is replaced by the id before display or speaking.
        let emailEntry = ProfileStatusEntry(id: "corp", label: "alice@example.com", isDefault: false, selectable: true, harnesses: [])
        #expect(emailEntry.shownLabel == "corp")
        let emailRow = RemiProfileRowPresentation(entry: emailEntry, machineName: "Studio", now: Self.now)
        #expect(emailRow.label == "corp")
        #expect(!emailRow.accessibilityLabel.contains("alice@example.com"))

        // Plain notes
        let rows = try Self.entries("profile_status_response_states")
            .map { RemiProfileRowPresentation(entry: $0, machineName: "Studio", now: Self.now) }
        #expect(rows[0].label == "Default sign-in")
        #expect(rows[0].notes == ["The account you use without Remi profiles"])
        #expect(rows[2].notes == ["Start sessions from this machine only"])
    }

    @Test func layoutDecisionsFollowAccessibilitySizeAndPlatformRules() {
        // Point 8 & 9: test layout decisions directly without relying on macOS Dynamic Type scaling.
        #expect(!RemiProfileAgentLayout.usesStackedLayout(isAccessibilitySize: false, fitsOnOneLine: true))
        #expect(RemiProfileAgentLayout.usesStackedLayout(isAccessibilitySize: false, fitsOnOneLine: false))
        #expect(RemiProfileAgentLayout.usesStackedLayout(isAccessibilitySize: true, fitsOnOneLine: true))

        #expect(RemiProfileFilterChipLayout.labelText(title: "Work", isAccessibilitySize: false) == "Work")
        #expect(RemiProfileFilterChipLayout.labelText(title: "Work", isAccessibilitySize: true) == "Profile: Work")
        #expect(RemiProfileFilterChipLayout.minimumControlHeight(isAccessibilitySize: false, isPhoneOrPad: true) == 44)
        #expect(RemiProfileFilterChipLayout.clearTargetSize(isAccessibilitySize: false, isPhoneOrPad: true) == 44)
        #expect(RemiProfileFilterChipLayout.minimumControlHeight(isAccessibilitySize: true, isPhoneOrPad: false) == 44)
        #expect(RemiProfileFilterChipLayout.clearTargetSize(isAccessibilitySize: true, isPhoneOrPad: false) == 44)
    }

    @Test func sessionsOnProfileShowAtMostFiveAndOverflowCount() {
        // Point 12: detail lists up to 5 sessions by name and then "and 3 more".
        let badge = RemiSessionProfileBadge(evidence: SessionProfileEvidence(
            capable: true,
            sharesNondefault: true,
            profile: SessionProfileRef(id: "work", label: "Work")
        ))
        let sessions = (1...8).map { index in
            RemiSessionSummary(
                id: "s\(index)",
                machineID: "m1",
                machineName: "Studio",
                name: "Session \(index)",
                harness: "claude",
                project: "remi",
                status: .idle,
                profileBadge: badge
            )
        }
        let presentation = RemiProfileSessionListPresentation(sessions: sessions, profileID: "work")
        #expect(presentation.totalCount == 8)
        #expect(presentation.visible.count == 5)
        #expect(presentation.overflowCount == 3)
        #expect(presentation.overflowText == "and 3 more")
    }

    @Test func settingsUsePlainWordsWithNoBracketedErrorsOrPlannedNote() throws {
        func decodeSettings(_ name: String) throws -> ProfileSettingsResponseMessage {
            try JSONDecoder().decode(ProfileSettingsResponseMessage.self, from: FixtureConformanceTests.fixture(name))
        }

        let basic = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response"), machineName: "Studio")
        #expect(basic.defaultHarness == "Claude Code")
        #expect(basic.environmentText == "1 environment variable")
        #expect(basic.foldersText == "2 folders on Studio")
        #expect(basic.visibilityText == "Shown on devices")
        #expect(basic.selectabilityText == "Devices can start sessions")

        let builtIn = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response_default"), machineName: "Studio")
        #expect(builtIn.defaultHarness == "None")
        #expect(builtIn.environmentText == "None")
        #expect(builtIn.foldersText == "None")

        let unreadable = RemiProfileSettingsPresentation(settings: try decodeSettings("profile_settings_response_rules_error"), machineName: "Studio")
        #expect(unreadable.claudeRulesError == "The settings file has an error")
        #expect(unreadable.codexRulesError == "There is no settings file")
        #expect(unreadable.selectabilityText == "Start sessions from this machine only")

        let unknownData = try FixtureConformanceTests.edited("profile_settings_response", [
            "harnesses": [["harness": "claude", "expects": "gateway_key"]],
            "rulesTruncated": true,
        ])
        let unknown = RemiProfileSettingsPresentation(
            settings: try JSONDecoder().decode(ProfileSettingsResponseMessage.self, from: unknownData),
            machineName: "Studio"
        )
        #expect(unknown.harnesses.first?.expectation == nil)
        #expect(unknown.rulesTruncatedNote == "Showing the first rules only.")
    }

    @Test @MainActor func guideReadyRequiresCurrentSignedInResultForEveryAgent() throws {
        // Point 6: empty harnesses, earlier result, or non-current result never reports ready.
        let empty = ProfileStatusEntry(id: "work", label: "Work", isDefault: false, selectable: true, harnesses: [])
        let emptyResult = RemiProfileGuideModel.found(empty, kind: .add, newLabel: "", machineName: "Studio")
        if case .ready = emptyResult { Issue.record("Empty harnesses must not be ready") }

        let signedInHarness = try JSONDecoder().decode(
            ProfileStatusHarness.self,
            from: JSONSerialization.data(withJSONObject: [
                "harness": "claude", "expects": "subscription", "login": "signed_in",
                "checkedAt": WireTimestamp.string(from: Self.now.addingTimeInterval(-120)),
            ])
        )
        let valid = ProfileStatusEntry(id: "work", label: "Work", isDefault: false, selectable: true, harnesses: [signedInHarness])

        let earlier = RemiProfileGuideModel.found(
            valid, kind: .signIn(id: "work", label: "Work"), newLabel: "", machineName: "Studio",
            fromFreshCheck: true, isEarlierResult: true, now: Self.now
        )
        if case .partly(let text) = earlier {
            #expect(text.contains("2 minutes ago"))
        } else {
            Issue.record("Earlier result must report age instead of fresh ready")
        }

        let fromList = RemiProfileGuideModel.found(
            valid, kind: .add, newLabel: "", machineName: "Studio",
            fromFreshCheck: false, isEarlierResult: false, now: Self.now
        )
        if case .ready = fromList { Issue.record("A list must never report ready") }

        let fresh = RemiProfileGuideModel.found(
            valid, kind: .signIn(id: "work", label: "Work"), newLabel: "", machineName: "Studio",
            fromFreshCheck: true, isEarlierResult: false, now: Self.now
        )
        #expect(fresh == .ready("Work is ready on Studio."))
    }

    @Test @MainActor func signInCommandRefreshesWhenAgentNeedingActionChanges() throws {
        // Round 2 decision 7: sign-in commands belong to the agent that needs action right now.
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
        let manager = RemiProfileManagerModel(store: store, machineID: machineID)
        manager.load()

        let listReq = try #require(sentFrames.first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let initialRow: [[String: Any]] = [[
            "id": "work", "label": "Work", "isDefault": false, "selectable": true,
            "harnesses": [
                ["harness": "claude", "expects": "subscription", "login": "signed_out", "checkedAt": "2026-01-01T00:00:00.000Z"],
                ["harness": "codex", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:00:00.000Z"],
            ],
        ]]
        let initialList = try FixtureConformanceTests.edited("profile_status_response", ["requestId": listReq, "profiles": initialRow])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: initialList))),
                      from: studio, generation: generation)

        manager.openDetail(for: "work")
        let firstLoginReq = try #require(sentFrames.last { $0["type"] as? String == "profile_guide_request" && $0["action"] as? String == "login" }?["id"] as? String)
        let dualSteps: [[String: Any]] = [
            ["text": "Sign in to Claude Code.", "command": "remi profile login 'work' --harness 'claude'"],
            ["text": "Sign in to Codex.", "command": "remi profile login 'work' --harness 'codex'"],
        ]
        let firstLoginReply = try FixtureConformanceTests.edited("profile_guide_response", ["requestId": firstLoginReq, "steps": dualSteps])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: firstLoginReply))),
                      from: studio, generation: generation)
        #expect(manager.loginGuidesByProfile["work"]?.compactMap(\.copyText) == ["remi profile login 'work' --harness 'claude'"])

        // Now Claude signs in and Codex signs out; Check must replace Claude's command with Codex's.
        manager.check(profileID: "work")
        let checkID = try #require(sentFrames.last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        let swappedRow: [[String: Any]] = [[
            "id": "work", "label": "Work", "isDefault": false, "selectable": true,
            "harnesses": [
                ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:02:00.000Z"],
                ["harness": "codex", "expects": "subscription", "login": "signed_out", "checkedAt": "2026-01-01T00:02:00.000Z"],
            ],
        ]]
        let swappedReply = try FixtureConformanceTests.edited("profile_status_response", ["requestId": checkID, "profiles": swappedRow])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: swappedReply))),
                      from: studio, generation: generation)
        #expect(manager.loginGuidesByProfile["work"] == nil, "Stale Claude command clears at once")

        let secondLoginReq = try #require(sentFrames.last { $0["type"] as? String == "profile_guide_request" && $0["action"] as? String == "login" }?["id"] as? String)
        #expect(secondLoginReq != firstLoginReq)
        let secondLoginReply = try FixtureConformanceTests.edited("profile_guide_response", ["requestId": secondLoginReq, "steps": dualSteps])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: secondLoginReply))),
                      from: studio, generation: generation)
        #expect(manager.loginGuidesByProfile["work"]?.compactMap(\.copyText) == ["remi profile login 'work' --harness 'codex'"])
    }

    @Test func invisibleFormatAndControlScalarsSuppressCopy() {
        // Point 11: U+034F (default-ignorable), U+200B (format), U+202E (bidi), newline (control) suppress Copy.
        let clean = ProfileGuideStep(text: "Add", command: "remi profile add 'lab' --label 'Lab' --claude")
        #expect(clean.copyText == "remi profile add 'lab' --label 'Lab' --claude")

        for scalar in ["\u{034F}", "\u{200B}", "\u{202E}", "\n", "\u{001B}"] {
            let poisoned = ProfileGuideStep(text: "Add", command: "remi profile add 'lab' --label 'L\(scalar)ab'")
            #expect(poisoned.copyText == nil, "Expected nil copyText for \(scalar.unicodeScalars.map(\.value))")
        }
    }

    @Test @MainActor func managerCheckFollowsHubAndForgetClearsOpenManagerState() throws {
        // Points 4 & 10: no invented 15s lockout; route change, removal, and Forget purge manager state.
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
        let manager = RemiProfileManagerModel(store: store, machineID: machineID)
        manager.load()
        let listReq = try #require(sentFrames.first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let statesData = try FixtureConformanceTests.edited("profile_status_response_states", ["requestId": listReq])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: statesData))),
                      from: studio, generation: generation)

        // Earlier result reports the age without imposing a hardcoded client lockout.
        manager.openDetail(for: "work")
        manager.check(profileID: "work")
        let checkID = try #require(sentFrames.last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        let sameRow: [[String: Any]] = [[
            "id": "work", "label": "Work", "isDefault": true, "selectable": true,
            "harnesses": [
                ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:00:00.000Z"],
                ["harness": "codex", "expects": "subscription", "login": "signed_out", "checkedAt": "2026-01-01T00:00:00.000Z"],
            ],
        ]]
        let earlierReply = try FixtureConformanceTests.edited("profile_status_response", ["requestId": checkID, "profiles": sameRow])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: earlierReply))),
                      from: studio, generation: generation)
        if case .earlierResult? = manager.checkNotesByProfile["work"] {
            #expect(manager.canCheck("work"), "Check follows the hub without a fixed client lockout")
        } else {
            Issue.record("Expected earlierResult note")
        }

        // Route change (going offline) clears connection-scoped check notes.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: studio, generation: generation)
        manager.reconcileStoreState()
        #expect(manager.checkNotesByProfile.isEmpty)
        #expect(!manager.isCurrent("work"))

        // Forget clears everything retained by the open manager.
        manager.activeGuide = .signIn(id: "work", label: "Work")
        #expect(store.removeMachine(studio))
        manager.reconcileStoreState()
        #expect(manager.selectedProfileID == nil)
        #expect(manager.activeGuide == nil)
        #expect(manager.loginGuidesByProfile.isEmpty)
        #expect(manager.settingsErrors.isEmpty)
        #expect(manager.listGuideSteps.isEmpty)
    }

    @Test @MainActor func guideRefusalsKeepFormValues() throws {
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

        let guide = RemiProfileGuideModel(store: store, machineID: machineID, kind: .add)
        guide.label = "person@example.invalid"
        guide.submit()
        let firstID = try #require(sentFrames.last?["id"] as? String)
        let emailRefusal = try FixtureConformanceTests.edited("profile_guide_response_refused", [
            "requestId": firstID, "refused": "label_email",
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: emailRefusal))),
                      from: studio, generation: generation)
        #expect(guide.phase == .refused("Use a name such as Work, not an email address."))
        #expect(guide.label == "person@example.invalid")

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
    }

    @Test func newProfileFilesExecuteNoProcessWriteNoConfigAndSettingsAreReadOnly() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/RemiUI", isDirectory: true)
        let files = [
            "RemiProfileManagerModel.swift",
            "RemiProfileManagerViews.swift",
            "RemiProfileDetailView.swift",
            "RemiProfileFilterChip.swift",
            "RemiProfileGuideViews.swift",
        ]
        let forbiddenExecutionAndWrites = [
            "Process(", "NSTask", "posix_spawn", "popen(", "/bin/sh", "/bin/zsh",
            "config.toml", ".write(to:", "FileManager.default.createFile",
            "Per-profile remi settings are planned",
        ]
        for name in files {
            let source = try String(contentsOf: root.appendingPathComponent(name), encoding: .utf8)
            for token in forbiddenExecutionAndWrites {
                #expect(!source.contains(token), "\(name) must not contain \(token)")
            }
            let stripped = source.replacingOccurrences(of: ".system(", with: "")
            #expect(!stripped.contains("system("), "\(name) must not invoke C system()")
        }

        // Settings view must remain strictly read-only (no editable controls).
        let detailSource = try String(contentsOf: root.appendingPathComponent("RemiProfileDetailView.swift"), encoding: .utf8)
        let start = try #require(detailSource.range(of: "public struct RemiProfileSettingsView: View"))
        let end = try #require(detailSource.range(of: "struct RemiProfileDetailHost: View"))
        let settingsViewSlice = String(detailSource[start.lowerBound..<end.lowerBound])
        for editable in ["TextField(", "SecureField(", "TextEditor(", "Toggle(", "Picker(", "Slider(", "Stepper("] {
            #expect(!settingsViewSlice.contains(editable), "RemiProfileSettingsView must not contain \(editable)")
        }
    }
}
