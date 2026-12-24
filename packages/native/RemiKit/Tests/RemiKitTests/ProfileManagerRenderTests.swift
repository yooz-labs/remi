#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Renders the Profiles list, Profile detail (sign-in, inline Check, clickable sessions, read-only
/// settings with rules and errors), offline contrast, and Copy button behavior in light and dark (#1789).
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

    private static func sampleSessions(count: Int) -> [RemiSessionSummary] {
        let badge = RemiSessionProfileBadge(evidence: SessionProfileEvidence(
            capable: true,
            sharesNondefault: true,
            profile: SessionProfileRef(id: "work", label: "Work")
        ))
        return (1...count).map { index in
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
    }

    @Test(arguments: scenes) func profileListDrawsEverySection(_ scene: Scene) async throws {
        let now = Date()
        let (store, model) = try Self.makeSeededModel(now: now)
        defer { store.stop() }
        let view = ProfileRenderSurface(
            RemiProfileListContent(
                model: model,
                selectedProfileID: "work",
                previewNow: now,
                onSelect: { _ in }
            )
            .padding(RemiTheme.Spacing.m),
            width: scene.width.points,
            colorScheme: scene.look.colorScheme
        )
        defer { view.close() }
        try await view.settle()
        try ProfilePictures.write(view, name: "list-\(scene.width.rawValue)-\(scene.look.rawValue)")
        #expect(view.shows("Add a profile"), "\(scene)")
        #expect(view.shows("How a new session picks a profile"), "\(scene)")
        #expect(view.shows("Command, remi profile ls"), "\(scene)")
    }

    @Test(arguments: scenes) func profileDetailWithRulesAndSessionsDrawsCleanly(_ scene: Scene) async throws {
        let now = Date()
        let (store, model) = try Self.makeSeededModel(now: now, settingsFixture: "profile_settings_response_rules")
        defer { store.stop() }
        let entry = try #require(model.entry(for: "work"))
        let sessions = Self.sampleSessions(count: 8)
        var opened: [String] = []
        let view = ProfileRenderSurface(
            RemiProfileDetailView(
                model: model,
                entry: entry,
                sessions: sessions,
                onOpenSession: { opened.append($0.id) },
                now: now
            ),
            width: scene.width.points,
            colorScheme: scene.look.colorScheme
        )
        defer { view.close() }
        try await view.settle()
        try ProfilePictures.write(view, name: "detail-\(scene.width.rawValue)-\(scene.look.rawValue)")
        #expect(view.shows("Claude Code, Signed in, checked 12 minutes ago"), "\(scene)")
        #expect(view.shows("Codex, Not signed in, checked 12 minutes ago"), "\(scene)")
        #expect(view.element("Check") != nil, "\(scene)")
        #expect(view.shows("and 3 more"), "\(scene)")
        #expect(!view.shows("Per-profile remi settings are planned"), "\(scene)")
        if scene.width == .phone && scene.look == .light {
            try await view.press("Open session Session 1")
            #expect(opened == ["s1"])
        }
    }

    @Test func offlineRowsMaintainReadableContrastInLightAndDark() async throws {
        // Point 1 & 9: offline rows say "Offline" + "when last checked", and keep >= 4.5:1 contrast.
        let now = Date()
        for look in ProfilePictures.Look.allCases {
            let (offlineStore, offlineModel) = try Self.makeSeededModel(now: now, offline: true)
            defer { offlineStore.stop() }
            let offlineView = ProfileRenderSurface(
                RemiProfileListContent(
                    model: offlineModel,
                    selectedProfileID: nil,
                    previewNow: now,
                    onSelect: { _ in }
                )
                .padding(RemiTheme.Spacing.m),
                width: ProfilePictures.Width.phone.points,
                colorScheme: look.colorScheme
            )
            defer { offlineView.close() }
            try await offlineView.settle()
            try ProfilePictures.write(offlineView, name: "list-phone-offline-\(look.rawValue)")
            #expect(offlineView.shows("Offline"), "\(look)")
            #expect(offlineView.shows("Claude Code, Signed in when last checked, 12 minutes ago"), "\(look)")
            #expect(!offlineView.shows("Add a profile"), "\(look)")

            let bitmap = try offlineView.bitmap()
            let rowElement = try #require(offlineView.elements.first {
                $0.text.contains("Claude Code, Signed in when last checked, 12 minutes ago")
            })
            let ratio = try offlineView.contrast(bitmap, in: rowElement.frame, inset: 1)
            #expect(ratio >= 4.5, "Offline row contrast \(ratio) below 4.5:1 in \(look)")
        }
    }

    @Test func rulesErrorAndRealCopyButtonAndInvisibleCharGuardWork() async throws {
        // Points c & 11: plain settings-file errors, real Copy button press, and U+034F Copy suppression.
        let now = Date()
        let (errStore, errModel) = try Self.makeSeededModel(now: now, settingsFixture: "profile_settings_response_rules_error")
        defer { errStore.stop() }
        let entry = try #require(errModel.entry(for: "work"))
        let errView = ProfileRenderSurface(
            RemiProfileDetailView(model: errModel, entry: entry, now: now),
            width: ProfilePictures.Width.phone.points,
            colorScheme: .dark
        )
        defer { errView.close() }
        try await errView.settle()
        try ProfilePictures.write(errView, name: "detail-phone-rules-error-dark")
        #expect(errView.shows("The settings file has an error"))
        #expect(errView.shows("There is no settings file"))

        // Real Copy button press on a clean command, and suppressed Copy on U+034F.
        var copied: [String] = []
        let pasteboard = RemiCommandPasteboard { copied.append($0) }
        let cleanStep = ProfileGuideStep(text: "Add profile.", command: "remi profile add 'lab' --label 'Lab' --claude")
        let poisonedStep = ProfileGuideStep(text: "Poisoned command.", command: "remi profile add 'lab' --label 'L\u{034F}ab'")

        for look in ProfilePictures.Look.allCases {
            let guideView = ProfileRenderSurface(
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                    RemiProfileCommandStep(cleanStep, number: 1)
                    RemiProfileCommandStep(poisonedStep, number: 2)
                }
                .padding(RemiTheme.Spacing.m)
                .environment(\.remiCommandPasteboard, pasteboard),
                width: ProfilePictures.Width.phone.points,
                colorScheme: look.colorScheme
            )
            defer { guideView.close() }
            try await guideView.settle()
            try ProfilePictures.write(guideView, name: "guide-phone-\(look.rawValue)")
            let copyButtons = guideView.elements.filter { $0.text == "Copy command" && $0.role == NSAccessibility.Role.button.rawValue }
            #expect(copyButtons.count == 1, "Only the clean command offers Copy in \(look)")
            #expect(guideView.shows("hidden characters"), "\(look)")
            if look == .light {
                try await guideView.press("Copy command")
                #expect(copied == ["remi profile add 'lab' --label 'Lab' --claude"])
            }
        }
    }
}
#endif
