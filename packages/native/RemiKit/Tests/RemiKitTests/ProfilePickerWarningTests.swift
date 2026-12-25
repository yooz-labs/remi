import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Picker sign-in warnings in the new-session sheet (#1789, ADR 0051 A5):
/// only a CURRENT `signed_out` or `not_own_login` for the selected agent disables Create;
/// old, failed or unknown results leave Create enabled; opening the sheet always asks for a fresh
/// status list; failed guide requests can be retried; and guides show only the selected agent.
@MainActor
struct ProfilePickerWarningTests {
    private static let studio = MachineEndpoint(host: "192.0.2.40", port: 28100)
    private static let key = Data(repeating: 7, count: 32)

    private func makeBench(capabilities: [String] = ["session_profiles", "profile_status"]) throws -> (MachineStore, () -> [[String: Any]], UUID) {
        let store = MachineStore(endpoints: [Self.studio], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        var sent: [[String: Any]] = []
        store.profileFrameSender = { data in
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { sent.append(obj) }
            return .handedOff
        }
        store.ownedSuppressConnectionStart = true
        store.start()
        let generation = try #require(store.connectionGenerations[Self.studio])
        store.ownedObserveParentHello(Self.studio, key: Self.key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil,
            "capabilities": capabilities,
            "harnesses": ["claude", "codex"],
            "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: Self.key), "name": "Studio",
                        "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude", "codex"], "capabilities": []],
        ])
        store.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: helloData), authorityPublicKey: Self.key),
                      from: Self.studio, generation: generation)
        return (store, { sent }, generation)
    }

    private func answerLookup(store: MachineStore, requestID: String, generation: UUID) throws {
        let lookup = try FixtureConformanceTests.edited("session_profiles_response", [
            "requestId": requestID,
            "profiles": [
                ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex"]],
                ["id": "work", "label": "Work", "harnesses": ["claude", "codex"]],
                ["id": "helper", "label": "Helper", "harnesses": ["claude", "codex"]],
                ["id": "slow", "label": "Slow", "harnesses": ["claude"]],
            ],
            "default": ["id": "work", "source": "folder"],
        ])
        store.receive(.sessionProfiles(try JSONDecoder().decode(SessionProfilesResponseMessage.self, from: lookup)),
                      from: Self.studio, generation: generation)
    }

    @Test func currentFailureDisablesCreateWhileStaleFailedOrUnknownLeavesCreateOn() throws {
        let (store, frames, generation) = try makeBench()
        defer { store.stop() }
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [store.machines[0].id: []],
            preferredMachineID: store.machines[0].id,
            preferredRepository: "/Users/test/repo",
            store: store
        )

        let lookupID = try #require(frames().first { $0["type"] as? String == "session_profiles_request" }?["id"] as? String)
        try answerLookup(store: store, requestID: lookupID, generation: generation)
        #expect(draft.selectedProfileID == "work")
        #expect(draft.canCreate)

        let statusID = try #require(frames().first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let states = try FixtureConformanceTests.edited("profile_status_response_states", ["requestId": statusID])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: states))),
                      from: Self.studio, generation: generation)

        #expect(draft.profileSignInIssue == nil)
        #expect(draft.canCreate)

        // Opening the sheet with a list NEVER disables Create: shows the note and offers Check (round 2 point 1).
        draft.harness = "codex"
        #expect(draft.profileSignInIssue?.kind == .signedOut)
        #expect(draft.profileSignInIssue?.blocksCreate == false)
        #expect(draft.canCreate, "A list never disables Create")

        // First guide request fails -> clears key so retry works (point 5).
        let failedGuideID = try #require(frames().last { $0["type"] as? String == "profile_guide_request" }?["id"] as? String)
        store.receive(.error(ErrorMessage(type: "error", id: "e1", timestamp: "2026-01-01T00:00:00.000Z", code: "INTERNAL", message: "dropped", details: ["requestId": .string(failedGuideID)])),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInGuideFailed)
        #expect(draft.profileSignInGuideSteps.isEmpty)

        draft.retryProfileSignInGuide()
        let secondGuideID = try #require(frames().last { $0["type"] as? String == "profile_guide_request" }?["id"] as? String)
        #expect(secondGuideID != failedGuideID)
        let dualAgentGuide = try FixtureConformanceTests.edited("profile_guide_response", [
            "requestId": secondGuideID,
            "steps": [
                ["text": "Sign in to Claude Code in your terminal.", "command": "remi profile login 'work' --harness 'claude'"],
                ["text": "Sign in to Codex in your terminal.", "command": "remi profile login 'work' --harness 'codex'"],
            ],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: dualAgentGuide))),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInGuideSteps.count == 1)
        #expect(draft.profileSignInGuideSteps.first?.copyText == "remi profile login 'work' --harness 'codex'")

        // A Check during the hub's pause (same check time -> isEarlierResult) also keeps Create ON.
        draft.checkSelectedProfile()
        let pausedCheckID = try #require(frames().last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        let pausedReply = try FixtureConformanceTests.edited("profile_status_response", [
            "requestId": pausedCheckID,
            "profiles": [[
                "id": "work", "label": "Work", "isDefault": true, "selectable": true,
                "harnesses": [
                    ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:00:00.000Z"],
                    ["harness": "codex", "expects": "subscription", "login": "signed_out", "checkedAt": "2026-01-01T00:00:00.000Z"],
                ],
            ]],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: pausedReply))),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInIssue?.blocksCreate == false)
        #expect(draft.canCreate, "A paused earlier result must not disable Create")

        // A fresh Check (`!isEarlierResult`) confirming signed_out DOES disable Create.
        draft.checkSelectedProfile()
        let freshOutID = try #require(frames().last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        let freshOutReply = try FixtureConformanceTests.edited("profile_status_response", [
            "requestId": freshOutID,
            "profiles": [[
                "id": "work", "label": "Work", "isDefault": true, "selectable": true,
                "harnesses": [
                    ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:02:00.000Z"],
                    ["harness": "codex", "expects": "subscription", "login": "signed_out", "checkedAt": "2026-01-01T00:02:00.000Z"],
                ],
            ]],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: freshOutReply))),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInIssue?.blocksCreate == true)
        #expect(!draft.canCreate)

        // If a later Check fails at the transport level, status is no longer fresh -> note stays, Create turns back ON.
        draft.checkSelectedProfile()
        let failedCheckID = try #require(frames().last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        store.receive(.error(ErrorMessage(type: "error", id: "e2", timestamp: "2026-01-01T00:00:00.000Z", code: "INTERNAL", message: "dropped", details: ["requestId": .string(failedCheckID)])),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInIssue?.blocksCreate == false)
        #expect(draft.canCreate, "A failed check must not keep Create disabled")

        // A passing Check clears the issue cleanly.
        draft.checkSelectedProfile()
        let checkID = try #require(frames().last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        let passed = try FixtureConformanceTests.edited("profile_status_response", [
            "requestId": checkID,
            "profiles": [[
                "id": "work", "label": "Work", "isDefault": true, "selectable": true,
                "harnesses": [
                    ["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:05:00.000Z"],
                    ["harness": "codex", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:05:00.000Z"],
                ],
            ]],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: passed))),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInIssue == nil)
        #expect(draft.canCreate)

        // List-only not_own_login shows plain words and keeps Create ON until a fresh Check confirms it.
        draft.harness = "claude"
        draft.selectProfile("helper")
        #expect(draft.profileSignInIssue?.kind == .notOwnLogin(.apiKeyHelper))
        #expect(draft.profileSignInIssue?.reasonText.contains("Uses an API key from Claude's settings, not this account") == true)
        #expect(draft.canCreate)
        draft.checkSelectedProfile()
        let helperCheckID = try #require(frames().last { $0["type"] as? String == "profile_check_request" }?["id"] as? String)
        let helperReply = try FixtureConformanceTests.edited("profile_status_response", [
            "requestId": helperCheckID,
            "profiles": [[
                "id": "helper", "label": "Helper", "isDefault": false, "selectable": true,
                "harnesses": [
                    ["harness": "claude", "expects": "subscription", "login": "not_own_login", "source": "apiKeyHelper", "checkedAt": "2026-01-01T00:06:00.000Z"],
                ],
            ]],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: helperReply))),
                      from: Self.studio, generation: generation)
        #expect(!draft.canCreate)

        // Unknown and built-in default keep Create enabled.
        draft.selectProfile("slow")
        #expect(draft.profileSignInIssue == nil && draft.canCreate)
        draft.selectProfile("default")
        #expect(draft.profileSignInIssue == nil && draft.canCreate)
    }

    @Test func cachedOldSignedOutNeverDisablesCreateAndSheetAsksForFreshList() throws {
        // Point 2: opening the sheet asks for a fresh list even when a disk cache exists,
        // and the cached signed-out result leaves Create enabled while the fresh list is in flight.
        let cache = ProfileStatusCache(directory: FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-picker-cache-\(UUID())", isDirectory: true))
        defer { try? FileManager.default.removeItem(at: cache.directory) }

        let (firstStore, firstFrames, firstGen) = try makeBench()
        firstStore.restoreProfileStatus(from: cache)
        _ = firstStore.requestProfileStatus(machineID: firstStore.machines[0].id) { _ in }
        let firstStatusID = try #require(firstFrames().last { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let states = try FixtureConformanceTests.edited("profile_status_response_states", ["requestId": firstStatusID])
        firstStore.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: states))),
                           from: Self.studio, generation: firstGen)
        let savedProfiles = firstStore.persistableProfiles
        firstStore.stop()

        // Relaunch with cached signed_out for codex on `work`.
        let secondStore = MachineStore(profiles: savedProfiles, identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        defer { secondStore.stop() }
        var sent: [[String: Any]] = []
        secondStore.profileFrameSender = { data in
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { sent.append(obj) }
            return .handedOff
        }
        secondStore.ownedSuppressConnectionStart = true
        secondStore.start()
        secondStore.restoreProfileStatus(from: cache)
        let endpoint = secondStore.machines[0].endpoint
        let secondGen = try #require(secondStore.connectionGenerations[endpoint])
        secondStore.ownedObserveParentHello(endpoint, key: Self.key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil,
            "capabilities": ["session_profiles", "profile_status"],
            "harnesses": ["claude", "codex"],
            "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: Self.key), "name": "Studio",
                        "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude", "codex"], "capabilities": []],
        ])
        secondStore.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: helloData), authorityPublicKey: Self.key),
                            from: endpoint, generation: secondGen)

        let draft = NewSessionDraft(
            machines: secondStore.machines,
            recentRepositoriesByMachine: [secondStore.machines[0].id: []],
            preferredMachineID: secondStore.machines[0].id,
            preferredRepository: "/Users/test/repo",
            store: secondStore
        )
        let lookupID = try #require(sent.first { $0["type"] as? String == "session_profiles_request" }?["id"] as? String)
        let lookup = try FixtureConformanceTests.edited("session_profiles_response", [
            "requestId": lookupID,
            "profiles": [
                ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex"]],
                ["id": "work", "label": "Work", "harnesses": ["claude", "codex"]],
            ],
            "default": ["id": "work", "source": "folder"],
        ])
        secondStore.receive(.sessionProfiles(try JSONDecoder().decode(SessionProfilesResponseMessage.self, from: lookup)),
                            from: endpoint, generation: secondGen)

        // Even with cache populated, opening the sheet asked for a fresh list!
        #expect(sent.contains { $0["type"] as? String == "profile_status_request" })
        // Cached codex signed_out shows the stale note, but Create stays ON until a fresh result arrives.
        draft.harness = "codex"
        #expect(draft.profileSignInIssue?.isCurrent == false)
        #expect(draft.profileSignInIssue?.reasonText.contains("when last checked") == true)
        #expect(draft.canCreate)
    }

    @Test func hubWithoutProfileStatusLeavesCreateEnabled() throws {
        let (store, frames, generation) = try makeBench(capabilities: ["session_profiles"])
        defer { store.stop() }
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [store.machines[0].id: []],
            preferredMachineID: store.machines[0].id,
            preferredRepository: "/Users/test/repo",
            store: store
        )
        let lookupID = try #require(frames().first { $0["type"] as? String == "session_profiles_request" }?["id"] as? String)
        try answerLookup(store: store, requestID: lookupID, generation: generation)
        #expect(draft.profileSignInIssue == nil)
        #expect(draft.canCreate)
        #expect(frames().filter { $0["type"] as? String == "profile_status_request" }.isEmpty)
    }

    #if os(macOS)
    @Test func pickerWarningRendersReasonCommandAndCheckButton() async throws {
        let (store, frames, generation) = try makeBench()
        defer { store.stop() }
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [store.machines[0].id: []],
            preferredMachineID: store.machines[0].id,
            preferredRepository: "/Users/test/repo",
            store: store
        )
        let lookupID = try #require(frames().first { $0["type"] as? String == "session_profiles_request" }?["id"] as? String)
        try answerLookup(store: store, requestID: lookupID, generation: generation)
        let statusID = try #require(frames().first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let states = try FixtureConformanceTests.edited("profile_status_response_states", ["requestId": statusID])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: states))),
                      from: Self.studio, generation: generation)
        draft.harness = "codex"
        let loginReq = try #require(frames().last { $0["type"] as? String == "profile_guide_request" }?["id"] as? String)
        let loginReply = try FixtureConformanceTests.edited("profile_guide_response", [
            "requestId": loginReq,
            "steps": [["text": "Sign in to Codex in your terminal.", "command": "remi profile login 'work' --harness 'codex'"]],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: loginReply))),
                      from: Self.studio, generation: generation)

        for look in ProfilePictures.Look.allCases {
            let surface = ProfileRenderSurface(
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    RemiNewSessionProfileRows(draft: draft)
                }
                .padding(RemiTheme.Spacing.m),
                width: ProfilePictures.Width.phone.points,
                colorScheme: look.colorScheme
            )
            defer { surface.close() }
            try await surface.settle()
            try ProfilePictures.write(surface, name: "picker-warning-phone-\(look.rawValue)")
            #expect(surface.shows("Not signed in when last checked. Check again or try creating."))
            #expect(surface.shows("remi profile login 'work' --harness 'codex'"))
            #expect(surface.element("Check") != nil)
        }
    }
    #endif
}
