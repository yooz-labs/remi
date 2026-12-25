#if os(macOS)
import AppKit
import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Renders the calm two-group new-session form, model picker (efforts, >8 models, signed out,
/// lost connection), legacy fallback and session details model line on macOS in light and dark,
/// checking accessibility elements, real button clicks and double-tap protection.
@MainActor @Suite(.serialized)
struct SessionChoicesRenderTests {
    private static let studio = MachineEndpoint(host: "192.0.2.60", port: 28300)
    private static let key = Data(repeating: 11, count: 32)
    private static let fixedNow = Date(timeIntervalSince1970: 1_800_000_000)

    private struct Bench {
        let store: MachineStore
        let draft: NewSessionDraft
        let generation: UUID
        let frames: () -> [[String: Any]]
    }

    private func makeBench(
        capabilities: [String] = ["workspaces", "session_profiles", "profile_status", "profile_usage", "session_controls"],
        models: [[String: Any]]? = [
            ["id": "gpt-6.2-sol", "label": "gpt-6.2-sol", "efforts": ["low", "medium", "high"], "defaultEffort": "medium", "isDefault": true],
            ["id": "gpt-6.1-terra", "label": "gpt-6.1-terra", "efforts": ["low", "high"], "defaultEffort": "low", "isDefault": false],
            ["id": "gpt-6-luna", "label": "GPT-6 Luna", "efforts": ["low", "medium", "high"], "defaultEffort": "medium", "isDefault": false],
        ],
        choicesFixture: String = "session_choices_response",
        harness: String = "codex"
    ) throws -> Bench {
        let store = MachineStore(
            endpoints: [Self.studio],
            identity: ClientIdentity(),
            clientVersion: "test",
            clientId: "render-session-controls"
        )
        var sent: [[String: Any]] = []
        store.profileFrameSender = { data in
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { sent.append(obj) }
            return .handedOff
        }
        store.ownedSuppressConnectionStart = true
        store.profileUsageNow = { Self.fixedNow }
        store.start()
        let generation = try #require(store.connectionGenerations[Self.studio])
        store.ownedObserveParentHello(Self.studio, key: Self.key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil,
            "sessionId": nil,
            "capabilities": capabilities,
            "harnesses": ["claude", "codex", "agy"],
            "machine": [
                "id": try MachineIdentityVerifier.machineID(forPublicKey: Self.key),
                "name": "Studio",
                "platform": "darwin",
                "remiVersion": "0.9.9",
                "harnesses": ["claude", "codex", "agy"],
                "capabilities": [],
            ],
        ])
        store.receive(
            .hello(try JSONDecoder().decode(HelloAckMessage.self, from: helloData), authorityPublicKey: Self.key),
            from: Self.studio,
            generation: generation
        )
        let machineID = store.machines[0].id
        let recent = [
            RecentRepository(repository: "/Users/test/atlas-web", name: "atlas-web", lastUsedAt: "2026-12-24T12:00:00.000Z"),
            RecentRepository(repository: "/Users/test/atlas-api", name: "atlas-api", lastUsedAt: "2026-12-24T11:00:00.000Z"),
        ]
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [machineID: recent],
            preferredMachineID: machineID,
            preferredRepository: "/Users/test/atlas-web",
            store: store
        )
        draft.harness = harness
        draft.createsWorktree = true
        draft.branch = "feature/empty-list"

        if let lookupID = sent.last(where: { $0["type"] as? String == "session_profiles_request" })?["id"] as? String {
            let lookupData = try FixtureConformanceTests.edited("session_profiles_response", [
                "requestId": lookupID,
                "profiles": [
                    ["id": "work", "label": "Work", "harnesses": ["claude", "codex"]],
                    ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex", "agy"]],
                    ["id": "lab", "label": "Lab", "harnesses": ["claude", "codex"]],
                ],
                "default": ["id": harness == "agy" ? "default" : "work", "source": "folder"],
            ])
            store.receive(
                .sessionProfiles(try JSONDecoder().decode(SessionProfilesResponseMessage.self, from: lookupData)),
                from: Self.studio,
                generation: generation
            )
        }

        if let usageReqID = sent.last(where: { $0["type"] as? String == "profile_usage_request" })?["id"] as? String {
            let usageData = try FixtureConformanceTests.edited("profile_usage_response", [
                "requestId": usageReqID,
                "profiles": [
                    [
                        "id": "work",
                        "label": "Work",
                        "billing": "subscription",
                        "thresholds": ["warn": 80, "offer": 95],
                        "windows": [[
                            "id": "codex:primary",
                            "lengthMinutes": 300,
                            "usedPercent": 62,
                            "resetsAt": 1_800_003_600,
                            "source": "codex",
                            "observedAt": 1_799_999_820_000,
                        ]],
                    ],
                ],
            ])
            if let usageEvent = RemiInboundEvent.decodeProfileUsage(type: "profile_usage_response", from: usageData) {
                store.receive(usageEvent, from: Self.studio, generation: generation)
            }
        }

        if let choice = sent.last(where: { $0["type"] as? String == "session_choices_request" }),
           let choiceID = choice["id"] as? String {
            var edits: [String: Any?] = [
                "requestId": choiceID,
                "profileId": choice["profileId"],
                "harness": harness,
            ]
            if let models, choicesFixture == "session_choices_response" {
                edits["models"] = models
            }
            let choiceData = try FixtureConformanceTests.edited(choicesFixture, edits)
            let decoded = try #require(SessionChoicesResponseMessage.decode(from: choiceData))
            store.receive(.sessionChoices(decoded), from: Self.studio, generation: generation)
        }

        return Bench(store: store, draft: draft, generation: generation, frames: { sent })
    }

    private func saveShot(_ view: RenderedView, name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["REMI_DELIVERY_RENDER_DIR"], !dir.isEmpty else { return }
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let png = try #require(view.bitmap().representation(using: .png, properties: [:]))
        try png.write(to: url.appendingPathComponent("\(name).png"))
    }

    @Test func macFormStatesAndDoubleTapGuard() async throws {
        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"

            // 1. Default state.
            let defaultBench = try makeBench()
            defer { defaultBench.store.stop() }
            let defaultView = RenderedView(
                RemiNewSessionSheet(
                    draft: defaultBench.draft,
                    fixedNow: Self.fixedNow,
                    onCreate: { _, _, _, _, _ in },
                    onDismiss: {}
                ),
                size: CGSize(width: 520, height: 580),
                scheme: scheme
            )
            defer { defaultView.close() }
            try await defaultView.settle()
            try saveShot(defaultView, name: "mac-form-default-\(suffix)")
            #expect(defaultView.shows("Where"))
            #expect(defaultView.shows("Agent"))
            #expect(!defaultView.shows("Launch summary"))
            let start = try #require(defaultView.element("Start"))
            #expect(start.isEnabled)
            // Verify VoiceOver element count (1 element per interactive row) and exact spoken values.
            let folderRows = defaultView.elements.filter { $0.role == NSAccessibility.Role.button.rawValue && $0.text == "Folder" }
            #expect(folderRows.count == 1)
            #expect(folderRows.first?.value == "atlas-web")
            let profileRows = defaultView.elements.filter { $0.role == NSAccessibility.Role.button.rawValue && $0.text == "Profile" }
            #expect(profileRows.count == 1)
            let profileRow = try #require(profileRows.first)
            #expect(profileRow.value == "Work, 62% of the 5-hour limit used")
            let modelRows = defaultView.elements.filter { $0.role == NSAccessibility.Role.button.rawValue && $0.text == "Model" }
            #expect(modelRows.count == 1)
            let modelRow = try #require(modelRows.first)
            #expect(modelRow.value == "Default")

            // Double-tap Start synchronously before a redraw: only one create_session_request is sent.
            try defaultView.pressNow("Start")
            start.press()
            #expect(defaultBench.frames().filter { $0["type"] as? String == "create_session_request" }.count == 1)

            // 2. Chosen model with non-default effort.
            let chosenBench = try makeBench()
            defer { chosenBench.store.stop() }
            chosenBench.draft.selectModelChoice(.init(model: "gpt-6-luna", effort: "high"))
            let chosenView = RenderedView(
                RemiNewSessionSheet(
                    draft: chosenBench.draft,
                    fixedNow: Self.fixedNow,
                    onCreate: { _, _, _, _, _ in },
                    onDismiss: {}
                ),
                size: CGSize(width: 520, height: 580),
                scheme: scheme
            )
            defer { chosenView.close() }
            try await chosenView.settle()
            try saveShot(chosenView, name: "mac-form-chosen-\(suffix)")
            let chosenModelRow = try #require(chosenView.element("Model"))
            #expect(chosenModelRow.value == "GPT-6 Luna · High")

            // 3. Signed-out state: exact web sentence, Start stays enabled.
            let signedOutBench = try makeBench(models: nil, choicesFixture: "session_choices_response_signed_out")
            defer { signedOutBench.store.stop() }
            let signedOutView = RenderedView(
                RemiNewSessionSheet(
                    draft: signedOutBench.draft,
                    fixedNow: Self.fixedNow,
                    onCreate: { _, _, _, _, _ in },
                    onDismiss: {}
                ),
                size: CGSize(width: 520, height: 580),
                scheme: scheme
            )
            defer { signedOutView.close() }
            try await signedOutView.settle()
            try saveShot(signedOutView, name: "mac-form-signed-out-\(suffix)")
            let signedOutModel = try #require(signedOutView.element("Model"))
            #expect(signedOutModel.value.contains("This profile is signed out. Sign in on Studio."))
            #expect(try #require(signedOutView.element("Start")).isEnabled)

            // 4. Lost connection: says so, keeps entered fields, Start is disabled.
            let lostBench = try makeBench()
            defer { lostBench.store.stop() }
            lostBench.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: lostBench.generation)
            lostBench.draft.profileRouteChanged()
            let lostView = RenderedView(
                RemiNewSessionSheet(
                    draft: lostBench.draft,
                    fixedNow: Self.fixedNow,
                    onCreate: { _, _, _, _, _ in },
                    onDismiss: {}
                ),
                size: CGSize(width: 520, height: 600),
                scheme: scheme
            )
            defer { lostView.close() }
            try await lostView.settle()
            try saveShot(lostView, name: "mac-form-lost-\(suffix)")
            #expect(lostView.shows("The connection to Studio was lost."))
            #expect(lostView.shows("Work"))
            #expect(!lostView.shows("Model (optional)"))
            let lostStart = try #require(lostView.element("Start"))
            #expect(!lostStart.isEnabled)
        }
    }

    @Test func formKeepsOnlyWhereAndAgentSectionsOnDisconnectAndRefusal() async throws {
        // Disconnect state: notices stay outside the grouped Form.
        let lostBench = try makeBench()
        defer { lostBench.store.stop() }
        lostBench.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: lostBench.generation)
        lostBench.draft.profileRouteChanged()
        let lostView = RenderedView(
            RemiNewSessionSheet(
                draft: lostBench.draft,
                fixedNow: Self.fixedNow,
                onCreate: { _, _, _, _, _ in },
                onDismiss: {}
            ),
            size: CGSize(width: 520, height: 600),
            scheme: .light
        )
        defer { lostView.close() }
        try await lostView.settle()
        #expect(lostView.shows("The connection to Studio was lost."))
        #expect(lostView.shows("Where"))
        #expect(lostView.shows("Agent"))

        // Refusal state: refusal banner stays outside the grouped Form.
        let refusedBench = try makeBench()
        defer { refusedBench.store.stop() }
        refusedBench.draft.profileCreateMessage = SessionChoicesCopy.choiceRefusal
        refusedBench.draft.profileCreateResultRevision += 1
        let refusedView = RenderedView(
            RemiNewSessionSheet(
                draft: refusedBench.draft,
                fixedNow: Self.fixedNow,
                onCreate: { _, _, _, _, _ in },
                onDismiss: {}
            ),
            size: CGSize(width: 520, height: 600),
            scheme: .light
        )
        defer { refusedView.close() }
        try await refusedView.settle()
        #expect(refusedView.shows(SessionChoicesCopy.choiceRefusal))
        #expect(refusedView.shows("Where"))
        #expect(refusedView.shows("Agent"))
    }

    @Test func macModelPickerEffortsManyModelsAndLegacyFallback() async throws {
        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"

            // Picker with efforts.
            let bench = try makeBench()
            defer { bench.store.stop() }
            bench.draft.selectModelChoice(.init(model: "gpt-6-luna", effort: "high"))
            let picker = RenderedView(
                RemiNewSessionModelPicker(draft: bench.draft, machineLabel: "Studio"),
                size: CGSize(width: 340, height: 380),
                scheme: scheme
            )
            defer { picker.close() }
            try await picker.settle()
            try saveShot(picker, name: "mac-picker-efforts-\(suffix)")
            #expect(picker.shows("Default, The model this profile starts with"))
            #expect(picker.shows("gpt-6.2-sol, Default model"))
            #expect(picker.shows("GPT-6 Luna"))
            #expect(picker.element("High") != nil)
            try await picker.press("Low")
            #expect(bench.draft.choiceSelection == .init(model: "gpt-6-luna", effort: "low"))

            // Picker with > 8 models shows search field and keeps chosen model and Effort reachable.
            let twentyModels: [[String: Any]] = (1...20).map { idx in
                [
                    "id": "model-\(idx)",
                    "label": "Model \(idx)",
                    "efforts": ["low", "high"],
                    "defaultEffort": "low",
                    "isDefault": idx == 1,
                ]
            }
            let manyBench = try makeBench(models: twentyModels)
            defer { manyBench.store.stop() }
            manyBench.draft.selectModelChoice(.init(model: "model-15", effort: "high"))
            let manyView = RenderedView(
                RemiNewSessionModelPicker(draft: manyBench.draft, machineLabel: "Studio"),
                size: CGSize(width: 340, height: 460),
                scheme: scheme
            )
            defer { manyView.close() }
            try await manyView.settle()
            try saveShot(manyView, name: "mac-picker-many-\(suffix)")
            #expect(manyView.shows("Search models") || manyView.elements.contains { $0.role == NSAccessibility.Role.textField.rawValue })
            #expect(manyView.shows("Model 15"))
            let lowEffort = try #require(manyView.element("Low"))
            let highEffort = try #require(manyView.element("High"))
            let bounds = manyView.onScreen(CGRect(origin: .zero, size: manyView.size))
            #expect(lowEffort.frame.minY >= bounds.minY - 2 && lowEffort.frame.maxY <= bounds.maxY + 2)
            #expect(highEffort.frame.minY >= bounds.minY - 2 && highEffort.frame.maxY <= bounds.maxY + 2)
            try await manyView.press("Low")
            #expect(manyBench.draft.choiceSelection == .init(model: "model-15", effort: "low"))
        }

        // Search excluding the selected model still keeps chosen model + Effort reachable,
        // including at largest accessibility text size.
        let twentyModels: [[String: Any]] = (1...20).map { idx in
            [
                "id": "model-\(idx)",
                "label": "Model \(idx)",
                "efforts": ["low", "high"],
                "defaultEffort": "low",
                "isDefault": idx == 1,
            ]
        }
        let searchBench = try makeBench(models: twentyModels)
        defer { searchBench.store.stop() }
        searchBench.draft.selectModelChoice(.init(model: "model-15", effort: "high"))
        let searchView = RenderedView(
            RemiNewSessionModelPicker(draft: searchBench.draft, machineLabel: "Studio")
                .environment(\.dynamicTypeSize, .accessibility5),
            size: CGSize(width: 380, height: 640),
            scheme: .light
        )
        defer { searchView.close() }
        try await searchView.settle()
        try searchView.type(intoPrompt: SessionChoicesCopy.searchPlaceholder, text: "zzz-no-match")
        try await searchView.settle()
        #expect(searchView.shows(SessionChoicesCopy.noMatchingModels))
        let chosenRow = try #require(searchView.element("Model 15"))
        let axLow = try #require(searchView.element("Low"))
        let axHigh = try #require(searchView.element("High"))
        let axBounds = searchView.onScreen(CGRect(origin: .zero, size: searchView.size))
        #expect(chosenRow.frame.minY >= axBounds.minY - 2 && chosenRow.frame.maxY <= axBounds.maxY + 2)
        #expect(axLow.frame.minY >= axBounds.minY - 2 && axLow.frame.maxY <= axBounds.maxY + 2)
        #expect(axHigh.frame.minY >= axBounds.minY - 2 && axHigh.frame.maxY <= axBounds.maxY + 2)
        try await searchView.press("Low")
        #expect(searchBench.draft.choiceSelection == .init(model: "model-15", effort: "low"))

        // Hub without session_controls keeps exact "Model (optional)" field, distinct from
        // "Base (optional)", and sends the typed model via legacy create args.
        let legacyBench = try makeBench(capabilities: ["workspaces", "session_profiles"])
        defer { legacyBench.store.stop() }
        let legacyView = RenderedView(
            RemiNewSessionSheet(
                draft: legacyBench.draft,
                fixedNow: Self.fixedNow,
                onCreate: { _, _, _, _, _ in },
                onDismiss: {}
            ),
            size: CGSize(width: 520, height: 540),
            scheme: .light
        )
        defer { legacyView.close() }
        try await legacyView.settle()
        #expect(legacyBench.draft.showsLegacyModelField)
        #expect(legacyView.element("Model") == nil)
        let exactModelField = try #require(
            legacyView.element("Model (optional)", role: .textField)
                ?? legacyView.elements.first {
                    $0.role == NSAccessibility.Role.textField.rawValue && $0.text == "Model (optional)"
                }
        )
        #expect(exactModelField.text == "Model (optional)")
        try legacyView.type(intoPrompt: "Model (optional)", text: "o3")
        try await legacyView.settle()
        #expect(legacyBench.draft.model == "o3")
        try await legacyView.press("Start")
        let legacyCreate = try #require(legacyBench.frames().last { $0["type"] as? String == "create_session_request" })
        #expect(legacyCreate["args"] as? [String] == ["--model", "o3"])
        #expect(legacyCreate["model"] == nil)
        #expect(legacyCreate["effort"] == nil)
    }

    @Test func claudeEffortAndAtomicAntigravityChoice() async throws {
        let cases: [(String, String, String, String?, [String])] = [
            ("claude", "sonnet", "Claude Sonnet", "high", ["low", "high"]),
            ("agy", "gemini-4-neon-high", "Gemini Neon (High)", nil, []),
        ]
        for (harness, id, label, effort, efforts) in cases {
            let bench = try makeBench(models: [
                ["id": id, "label": label, "efforts": efforts, "defaultEffort": NSNull(), "isDefault": false],
            ], harness: harness)
            defer { bench.store.stop() }
            #expect(bench.draft.choiceSelection == .defaultChoice)

            for scheme in [ColorScheme.light, .dark] {
                let theme = scheme == .dark ? "dark" : "light"
                bench.draft.selectModelChoice(.defaultChoice)
                let picker = RenderedView(
                    RemiNewSessionModelPicker(draft: bench.draft, machineLabel: "Studio"),
                    size: CGSize(width: 360, height: 400),
                    scheme: scheme
                )
                defer { picker.close() }
                try await picker.settle()
                try saveShot(picker, name: "mac-\(harness)-default-\(theme)")
                try await picker.press(label)
                if effort != nil { try await picker.press("High") }
                #expect(bench.draft.choiceSelection == .init(model: id, effort: effort))
                #expect((picker.element("High") != nil) == (effort != nil))
                try saveShot(picker, name: "mac-\(harness)-selected-\(theme)")
            }
        }
    }

    @Test func sessionDetailsModelHeaderFormatsAndEscapes() async throws {
        let reported = SessionControls(model: .init(id: "claude-sonnet-5-6"), effort: "high")
        let escaped = SessionControls(model: .init(id: "bad", label: "Model\u{202E}X\nline"), effort: "low")
        #expect(RemiSessionModelHeader.displayText(for: reported) == "claude-sonnet-5-6 · High")
        #expect(RemiSessionModelHeader.displayText(for: nil) == "Model unreported")
        #expect(RemiSessionModelHeader.displayText(for: escaped) == "Model\\u202EX\\u000Aline · Low")
        #expect(RemiSessionModelHeader.accessibilityLabel(for: reported) == "Model claude-sonnet-5-6 · High")
        #expect(RemiSessionModelHeader.accessibilityLabel(for: nil) == "Model unreported")

        for scheme in [ColorScheme.light, .dark] {
            let suffix = scheme == .dark ? "dark" : "light"
            let badge = try #require(RemiSessionProfileBadge(evidence: SessionProfileEvidence(
                capable: true,
                sharesNondefault: true,
                profile: SessionProfileRef(id: "work", label: "Work", state: .current)
            )))
            let detail = RenderedView(
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    Text("Fix empty list").font(.headline)
                    RemiSessionProfileHeader(badge: badge).foregroundStyle(.secondary)
                    RemiSessionModelHeader(controls: reported).foregroundStyle(.secondary)
                    Divider()
                    Text("Older session").font(.headline)
                    RemiSessionProfileHeader(badge: badge).foregroundStyle(.secondary)
                    RemiSessionModelHeader(controls: nil).foregroundStyle(.secondary)
                }
                .padding(RemiTheme.Spacing.m)
                .frame(maxWidth: .infinity, alignment: .leading),
                size: CGSize(width: 420, height: 220),
                scheme: scheme
            )
            defer { detail.close() }
            try await detail.settle()
            try saveShot(detail, name: "mac-session-details-\(suffix)")
            #expect(detail.shows("Model claude-sonnet-5-6 · High"))
            #expect(detail.shows("Model unreported"))
        }
    }
}
#endif
