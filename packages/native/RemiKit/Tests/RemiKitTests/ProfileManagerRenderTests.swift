#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Renders the Profiles list, Profile detail (sign-in, Check, read-only settings with rules and
/// unreadable rulesError) and Guide steps at phone, iPad and Mac widths in light, dark and AX5 (#1789).
@MainActor @Suite(.serialized)
struct ProfileManagerRenderTests {
    struct Scene: CustomTestStringConvertible, Sendable {
        let width: ProfilePictures.Width
        let look: ProfilePictures.Look
        var testDescription: String { "\(width.rawValue) \(look.rawValue)" }
    }

    nonisolated static let scenes = ProfilePictures.Width.allCases.flatMap { width in
        ProfilePictures.Look.allCases.map { Scene(width: width, look: $0) }
    }

    private static let studio = MachineEndpoint(host: "192.0.2.40", port: 28100)
    private static let key = Data(repeating: 7, count: 32)

    private static func makeSeededModel(
        now: Date,
        offline: Bool = false,
        settingsFixture: String = "profile_settings_response_rules"
    ) throws -> (MachineStore, RemiProfileManagerModel) {
        let store = MachineStore(endpoints: [studio], identity: ClientIdentity(), clientVersion: "test", clientId: "render")
        var sentFrames: [[String: Any]] = []
        store.profileFrameSender = { data in
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { sentFrames.append(object) }
            return .handedOff
        }
        store.ownedSuppressConnectionStart = true
        store.start()
        let generation = try #require(store.connectionGenerations[studio])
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
        let model = RemiProfileManagerModel(store: store, machineID: machineID)
        model.load()

        let listReq = try #require(sentFrames.first { $0["type"] as? String == "profile_status_request" }?["id"] as? String)
        let time = WireTimestamp.string(from: now.addingTimeInterval(-12 * 60))
        let rawStates = try FixtureConformanceTests.fixture("profile_status_response_states")
        var statesObj = try #require(try JSONSerialization.jsonObject(with: rawStates) as? [String: Any])
        statesObj["requestId"] = listReq
        statesObj["profiles"] = (statesObj["profiles"] as? [[String: Any]])?.map { profile in
            var profile = profile
            profile["harnesses"] = (profile["harnesses"] as? [[String: Any]])?.map { harness in
                var harness = harness
                harness["checkedAt"] = time
                return harness
            }
            return profile
        }
        let statesData = try JSONSerialization.data(withJSONObject: statesObj)
        store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_status_response", from: statesData))),
                      from: studio, generation: generation)

        if let guideReq = sentFrames.first(where: { $0["type"] as? String == "profile_guide_request" })?["id"] as? String {
            let listGuide = try FixtureConformanceTests.edited("profile_guide_response", [
                "requestId": guideReq,
                "steps": [["text": "List configured profiles and sign-in state.", "command": "remi profile ls"]],
            ])
            store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: listGuide))),
                          from: studio, generation: generation)
        }

        model.openDetail(for: "work")
        if let settingsReq = sentFrames.last(where: { $0["type"] as? String == "profile_settings_request" })?["id"] as? String {
            let settingsData = try FixtureConformanceTests.edited(settingsFixture, ["requestId": settingsReq])
            store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_settings_response", from: settingsData))),
                          from: studio, generation: generation)
        }
        if let loginReq = sentFrames.last(where: { $0["type"] as? String == "profile_guide_request" && $0["action"] as? String == "login" })?["id"] as? String {
            let loginGuide = try FixtureConformanceTests.edited("profile_guide_response", [
                "requestId": loginReq,
                "steps": [["text": "Sign in to Codex in your terminal.", "command": "remi profile login 'work' --harness 'codex'"]],
            ])
            store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: "profile_guide_response", from: loginGuide))),
                          from: studio, generation: generation)
        }

        if offline {
            store.receive(.retrying(attempt: 1, delaySeconds: 1), from: studio, generation: generation)
        }
        return (store, model)
    }

    @Test(arguments: scenes) func profileListDrawsEverySection(_ scene: Scene) async throws {
        let now = Date()
        let (store, model) = try Self.makeSeededModel(now: now)
        defer { store.stop() }
        let view = ProfileRenderSurface(
            RemiProfileListContent(model: model, selectedProfileID: "work", onSelect: { _ in }, fixedNow: now)
                .padding(RemiTheme.Spacing.m),
            width: scene.width.points,
            colorScheme: scene.look.colorScheme,
            typeSize: scene.look.typeSize
        )
        defer { view.close() }
        try await view.settle()
        try ProfilePictures.write(view, name: "list-\(scene.width.rawValue)-\(scene.look.rawValue)")
        #expect(view.shows("Add a profile"), "\(scene)")
        #expect(view.shows("How a new session picks a profile"), "\(scene)")
        #expect(view.shows("Command, remi profile ls"), "\(scene)")
    }

    @Test(arguments: scenes) func profileDetailWithRulesDrawsCleanly(_ scene: Scene) async throws {
        let now = Date()
        let (store, model) = try Self.makeSeededModel(now: now, settingsFixture: "profile_settings_response_rules")
        defer { store.stop() }
        let view = ProfileRenderSurface(
            RemiProfileDetailView(model: model, profileID: "work", sessionCount: 2, fixedNow: now, initiallyExpandedRules: true)
                .padding(RemiTheme.Spacing.m),
            width: scene.width.points,
            colorScheme: scene.look.colorScheme,
            typeSize: scene.look.typeSize
        )
        defer { view.close() }
        try await view.settle()
        try ProfilePictures.write(view, name: "detail-\(scene.width.rawValue)-\(scene.look.rawValue)")
        #expect(view.shows("Claude Code, Signed in, checked 12 minutes ago"), "\(scene)")
        #expect(view.shows("Codex, Not signed in, checked 12 minutes ago"), "\(scene)")
        #expect(view.shows("Check"), "\(scene)")
        #expect(view.shows("2 sessions on this profile."), "\(scene)")
        #expect(view.shows("Per-profile remi settings are planned (#1157) and not built."), "\(scene)")
    }

    @Test func offlineListAndRulesErrorAndGuideStepsDrawCleanly() async throws {
        let now = Date()
        // Offline list
        let (offlineStore, offlineModel) = try Self.makeSeededModel(now: now, offline: true)
        defer { offlineStore.stop() }
        let offlineView = ProfileRenderSurface(
            RemiProfileListContent(model: offlineModel, selectedProfileID: nil, onSelect: nil, fixedNow: now)
                .padding(RemiTheme.Spacing.m),
            width: ProfilePictures.Width.phone.points,
            colorScheme: .light,
            typeSize: .large
        )
        defer { offlineView.close() }
        try await offlineView.settle()
        try ProfilePictures.write(offlineView, name: "list-phone-offline")
        #expect(offlineView.shows("Last known,"))
        #expect(!offlineView.shows("Add a profile"))

        // Unreadable rulesError detail in dark mode
        let (errStore, errModel) = try Self.makeSeededModel(now: now, settingsFixture: "profile_settings_response_rules_error")
        defer { errStore.stop() }
        let errView = ProfileRenderSurface(
            RemiProfileDetailView(model: errModel, profileID: "work", sessionCount: 0, fixedNow: now)
                .padding(RemiTheme.Spacing.m),
            width: ProfilePictures.Width.phone.points,
            colorScheme: .dark,
            typeSize: .large
        )
        defer { errView.close() }
        try await errView.settle()
        try ProfilePictures.write(errView, name: "detail-phone-rules-error-dark")
        #expect(errView.shows("Could not read Claude Code's settings in this profile (invalid)."))
        #expect(errView.shows("Could not read Codex's settings in this profile (missing)."))

        // Guide steps with long command at AX5 (phone width)
        let steps = try JSONDecoder().decode(
            ProfileGuideResponseMessage.self,
            from: FixtureConformanceTests.fixture("profile_guide_response")
        ).steps ?? []
        let guideModel = RemiProfileGuideModel(store: errStore, machineID: errStore.machines[0].id, kind: .add, phase: .steps(steps), found: .ready("Work is ready on Studio."))
        let guideView = ProfileRenderSurface(
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                    RemiProfileCommandStep(step, number: index + 1)
                }
            }
            .padding(RemiTheme.Spacing.m),
            width: ProfilePictures.Width.phone.points,
            colorScheme: .light,
            typeSize: .accessibility5
        )
        defer { guideView.close() }
        try await guideView.settle()
        try ProfilePictures.write(guideView, name: "guide-phone-largest")
        #expect(guideModel.offersCheckNow)
        #expect(guideView.shows("Command, remi profile add work --label Work --claude"))
        #expect(guideView.element("Copy command") != nil)
    }
}
#endif
