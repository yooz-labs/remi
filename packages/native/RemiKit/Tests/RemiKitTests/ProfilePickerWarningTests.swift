import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Picker sign-in warnings in the new-session sheet (#1789, ADR 0051 A5):
/// known `signed_out` or `not_own_login` shows the reason and hub command and disables Create until
/// Check passes; `unknown` leaves Create enabled.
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

    @Test func signedOutAndNotOwnLoginDisableCreateUntilCheckPassesWhileUnknownStaysEnabled() throws {
        let (store, frames, generation) = try makeBench()
        defer { store.stop() }
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [store.machines[0].id: []],
            preferredMachineID: store.machines[0].id,
            preferredRepository: "/Users/test/repo",
            store: store
        )

        // Lookup arrives -> preselects "work" (folder mapping). Status is not loaded yet -> Create stays enabled.
        let lookupID = try #require(frames().first { $0["type"] as? String == "session_profiles_request" }?["id"] as? String)
        try answerLookup(store: store, requestID: lookupID, generation: generation)
        #expect(draft.selectedProfileID == "work")
        #expect(draft.canCreate)

        // Profile status arrives: work has claude=signed_in, codex=signed_out; helper has claude=not_own_login; slow has claude=unknown(timeout).
        let statusID = try #require(frames().first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let states = try FixtureConformanceTests.edited("profile_status_response_states", ["requestId": statusID])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: states))),
                      from: Self.studio, generation: generation)

        // Claude on work is signed_in -> Create enabled.
        #expect(draft.profileSignInIssue == nil)
        #expect(draft.canCreate)

        // Switch harness to codex on work -> known signed_out -> Create disabled + login guide requested.
        draft.harness = "codex"
        #expect(draft.profileSignInIssue == .signedOut)
        #expect(!draft.canCreate)
        let loginReq = try #require(frames().last { $0["type"] as? String == "profile_guide_request" && $0["action"] as? String == "login" }?["id"] as? String)
        let loginReply = try FixtureConformanceTests.edited("profile_guide_response", [
            "requestId": loginReq,
            "steps": [["text": "Sign in to Codex in your terminal.", "command": "remi profile login 'work' --harness 'codex'"]],
        ])
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: loginReply))),
                      from: Self.studio, generation: generation)
        #expect(draft.profileSignInGuideSteps.first?.copyText == "remi profile login 'work' --harness 'codex'")

        // Check passes -> Create re-enabled.
        draft.checkSelectedProfile()
        #expect(draft.isCheckingSelectedProfile)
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
        #expect(!draft.isCheckingSelectedProfile)
        #expect(draft.profileSignInIssue == nil)
        #expect(draft.canCreate)

        // Switch to claude + helper (not_own_login: apiKeyHelper) -> Create disabled.
        draft.harness = "claude"
        draft.selectProfile("helper")
        #expect(draft.profileSignInIssue == .notOwnLogin(.apiKeyHelper))
        #expect(draft.profileSignInIssue?.reasonText.contains("apiKeyHelper") == true)
        #expect(!draft.canCreate)

        // Switch to slow (unknown: timeout) -> Create stays enabled!
        draft.selectProfile("slow")
        #expect(draft.profileSignInIssue == nil)
        #expect(draft.canCreate)

        // Switch to built-in default -> Create stays enabled.
        draft.selectProfile("default")
        #expect(draft.profileSignInIssue == nil)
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

        for look in [ProfilePictures.Look.light, .dark] {
            let surface = ProfileRenderSurface(
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    RemiNewSessionProfileRows(draft: draft)
                }
                .padding(RemiTheme.Spacing.m),
                width: ProfilePictures.Width.phone.points,
                colorScheme: look.colorScheme,
                typeSize: look.typeSize
            )
            defer { surface.close() }
            try await surface.settle()
            try ProfilePictures.write(surface, name: "picker-warning-phone-\(look.rawValue)")
            #expect(surface.shows("This profile is not signed in."))
            #expect(surface.shows("Command, remi profile login 'work' --harness 'codex'"))
            #expect(surface.element("Check") != nil)
        }
    }
    #endif
}
