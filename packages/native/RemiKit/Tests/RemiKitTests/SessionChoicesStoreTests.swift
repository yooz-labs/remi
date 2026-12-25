import Foundation
import Network
import Testing
@testable import RemiKit

/// Verifies every status, choice, wire frame, reset, connection lifecycle and reporting rule of
/// `session_controls` (ADR 0056) through the real `MachineStore`, `NewSessionDraft` and shared fixtures.
@MainActor
struct SessionChoicesStoreTests {
    private static let studio = MachineEndpoint(host: "192.0.2.50", port: 28200)
    private static let laptop = MachineEndpoint(host: "192.0.2.51", port: 28201)
    private static let key = Data(repeating: 9, count: 32)
    private static let laptopKey = Data(repeating: 10, count: 32)

    private final class SentFrames {
        var all: [[String: Any]] = []
        var result: RemiConnection.ChatSendResult = .handedOff

        func ofType(_ type: String) -> [[String: Any]] {
            all.filter { $0["type"] as? String == type }
        }
    }

    private func makeStore(_ endpoints: [MachineEndpoint] = [Self.studio]) -> (MachineStore, SentFrames) {
        let store = MachineStore(
            endpoints: endpoints,
            identity: ClientIdentity(),
            clientVersion: "test",
            clientId: "session-choices-test"
        )
        let log = SentFrames()
        store.profileFrameSender = { data in
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                log.all.append(obj)
            }
            return log.result
        }
        store.ownedSuppressConnectionStart = true
        store.start()
        return (store, log)
    }

    @discardableResult
    private func admit(
        _ store: MachineStore,
        _ endpoint: MachineEndpoint = Self.studio,
        capabilities: [String] = ["workspaces", "session_profiles", "session_controls"],
        harnesses: [String] = ["claude", "codex", "agy"],
        name: String = "Studio",
        authorityKey: Data = Self.key
    ) throws -> UUID {
        let generation = try #require(store.connectionGenerations[endpoint])
        store.ownedObserveParentHello(endpoint, key: authorityKey)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil,
            "sessionId": nil,
            "capabilities": capabilities,
            "harnesses": harnesses,
            "machine": [
                "id": try MachineIdentityVerifier.machineID(forPublicKey: authorityKey),
                "name": name,
                "platform": "darwin",
                "remiVersion": "0.9.9",
                "harnesses": harnesses,
                "capabilities": [],
            ],
        ])
        store.receive(
            .hello(try JSONDecoder().decode(HelloAckMessage.self, from: helloData), authorityPublicKey: authorityKey),
            from: endpoint,
            generation: generation
        )
        return generation
    }

    private func answerProfiles(
        _ store: MachineStore,
        requestID: String,
        generation: UUID,
        endpoint: MachineEndpoint = Self.studio,
        profiles: [[String: Any]] = [
            ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex", "agy"]],
            ["id": "work", "label": "Work", "harnesses": ["claude", "codex", "agy"]],
            ["id": "lab", "label": "Lab", "harnesses": ["claude", "codex"]],
        ],
        defaultProfile: [String: Any]? = ["id": "work", "source": "folder"]
    ) throws {
        var edits: [String: Any?] = ["requestId": requestID, "profiles": profiles]
        if let defaultProfile {
            edits["default"] = defaultProfile
        } else {
            edits["default"] = nil
        }
        let data = try FixtureConformanceTests.edited("session_profiles_response", edits)
        store.receive(
            .sessionProfiles(try JSONDecoder().decode(SessionProfilesResponseMessage.self, from: data)),
            from: endpoint,
            generation: generation
        )
    }

    private func choicesReply(
        fixture: String = "session_choices_response",
        requestID: String,
        profileID: String = "work",
        harness: String = "codex",
        models: [[String: Any]]? = nil
    ) throws -> SessionChoicesResponseMessage {
        var edits: [String: Any?] = [
            "requestId": requestID,
            "profileId": profileID,
            "harness": harness,
        ]
        if let models { edits["models"] = models }
        let data = try FixtureConformanceTests.edited(fixture, edits)
        return try #require(SessionChoicesResponseMessage.decode(from: data))
    }

    private func createReply(
        requestID: String,
        success: Bool,
        error: String? = nil,
        code: String? = nil
    ) throws -> CreateSessionResponseMessage {
        var edits: [String: Any?] = [
            "requestId": requestID,
            "success": success,
            "error": error,
            "code": code,
        ]
        if !success { edits["sessionId"] = nil }
        let fixture = code == SessionChoicesCopy.choiceUnavailableCode
            ? "create_session_response_choice_unavailable"
            : "create_session_response"
        let data = try FixtureConformanceTests.edited(fixture, edits)
        return try JSONDecoder().decode(CreateSessionResponseMessage.self, from: data)
    }

    @Test func everyStatusAndWebCopy() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: generation)

        // Loading state for (codex, work).
        let firstChoiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        #expect(draft.currentChoices == .loading(requestID: firstChoiceID))
        #expect(draft.modelStatusMessage(machineLabel: "Studio") == "Asking for the models...")
        #expect(!draft.showsLegacyModelField)
        #expect(draft.canCreate, "Starting with the default is always possible while loading")

        // Signed out.
        store.receive(
            .sessionChoices(try choicesReply(fixture: "session_choices_response_signed_out", requestID: firstChoiceID)),
            from: Self.studio,
            generation: generation
        )
        #expect(draft.currentChoices == .signedOut)
        #expect(draft.modelStatusMessage(machineLabel: "Studio") == "This profile is signed out. Sign in on Studio.")
        #expect(draft.canCreate, "Starting with the default stays possible on signed_out")

        // Unavailable on another profile.
        draft.selectProfile("lab")
        let labChoiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(fixture: "session_choices_response_unavailable", requestID: labChoiceID, profileID: "lab")),
            from: Self.studio,
            generation: generation
        )
        #expect(draft.currentChoices == .unavailable)
        #expect(draft.modelStatusMessage(machineLabel: "Studio")
            == "The models could not be read. You can start with the default.")
        #expect(draft.canCreate)

        // Unreadable frame settles as unavailable without closing the connection.
        draft.selectProfile("default")
        let defaultChoiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(.sessionChoicesUnreadable(requestID: defaultChoiceID), from: Self.studio, generation: generation)
        #expect(draft.currentChoices == .unavailable)
        #expect(store.machines[0].status == .connected)

        // not_offered shows today's legacy text field and sends --model via args.
        draft.harness = "agy"
        let agyChoiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                fixture: "session_choices_response_not_offered",
                requestID: agyChoiceID,
                profileID: "default",
                harness: "agy"
            )),
            from: Self.studio,
            generation: generation
        )
        #expect(draft.currentChoices == .notOffered)
        #expect(draft.showsLegacyModelField)
        draft.model = "gemini-2.5-pro"
        #expect(draft.createInProfile())
        let agyCreate = try #require(log.ofType("create_session_request").last)
        #expect(agyCreate["args"] as? [String] == ["--model", "gemini-2.5-pro"])
        #expect(agyCreate["model"] == nil)
        #expect(agyCreate["effort"] == nil)
    }

    @Test func eachChoiceSendsExactCreateFieldsAndHandlesChoiceUnavailable() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: generation)
        let choiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                requestID: choiceID,
                models: [
                    [
                        "id": "gpt-6.2-sol",
                        "label": "GPT-6.2 Sol",
                        "efforts": ["low", "medium", "high"],
                        "defaultEffort": "medium",
                        "isDefault": true,
                    ],
                    [
                        "id": "gpt-6-luna",
                        "label": "GPT-6 Luna",
                        "efforts": ["low", "medium", "high"],
                        "defaultEffort": "medium",
                        "isDefault": false,
                    ],
                ]
            )),
            from: Self.studio,
            generation: generation
        )

        // 1. Default sends neither model nor effort (even if legacy text field had text).
        draft.model = "ignored-legacy-text"
        #expect(draft.modelRowValue == "Default")
        #expect(draft.createInProfile())
        let defaultCreate = try #require(log.ofType("create_session_request").last)
        let defaultCreateID = try #require(defaultCreate["id"] as? String)
        #expect(defaultCreate["model"] == nil)
        #expect(defaultCreate["effort"] == nil)
        #expect(defaultCreate["args"] == nil)
        store.receive(.createSessionResponse(try createReply(requestID: defaultCreateID, success: false, error: "Stop")),
                      from: Self.studio, generation: generation)

        // 2. Chosen model with default effort sends model only, omits effort.
        draft.selectModelChoice(.init(model: "gpt-6-luna", effort: nil))
        #expect(draft.effectiveEffort == "medium")
        #expect(draft.modelRowValue == "GPT-6 Luna · Medium")
        #expect(draft.createInProfile())
        let modelOnly = try #require(log.ofType("create_session_request").last)
        let modelOnlyID = try #require(modelOnly["id"] as? String)
        #expect(modelOnly["model"] as? String == "gpt-6-luna")
        #expect(modelOnly["effort"] == nil)
        store.receive(.createSessionResponse(try createReply(requestID: modelOnlyID, success: false, error: "Stop")),
                      from: Self.studio, generation: generation)

        // 3. Chosen model with non-default effort sends both model and effort.
        draft.selectModelChoice(.init(model: "gpt-6-luna", effort: "high"))
        #expect(draft.modelRowValue == "GPT-6 Luna · High")
        #expect(draft.createInProfile())
        let withEffort = try #require(log.ofType("create_session_request").last)
        let withEffortID = try #require(withEffort["id"] as? String)
        #expect(withEffort["model"] as? String == "gpt-6-luna")
        #expect(withEffort["effort"] as? String == "high")

        // 4. CHOICE_UNAVAILABLE resets to Default, shows exact web copy, clears cache and re-asks.
        let choiceCountBefore = log.ofType("session_choices_request").count
        store.receive(
            .createSessionResponse(try createReply(
                requestID: withEffortID,
                success: false,
                error: "Choice unavailable",
                code: SessionChoicesCopy.choiceUnavailableCode
            )),
            from: Self.studio,
            generation: generation
        )
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.profileCreateMessage == "That model is no longer offered. Pick another one.")
        #expect(log.ofType("session_choices_request").count == choiceCountBefore + 1)
    }

    @Test func oneQuestionPerPairAndResetsOnProfileOrAgentChange() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: generation)

        let req1 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(.sessionChoices(try choicesReply(requestID: req1, profileID: "work", harness: "codex")),
                      from: Self.studio, generation: generation)
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        #expect(draft.choiceSelection == .init(model: "fixture-model", effort: "xhigh"))

        // Re-selecting the same profile keeps the selection and sends no new request.
        draft.selectProfile("work")
        #expect(draft.choiceSelection == .init(model: "fixture-model", effort: "xhigh"))
        #expect(log.ofType("session_choices_request").count == 1)

        // Switching to another profile resets model/effort (C-2) and asks once for the new pair.
        draft.selectProfile("lab")
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(log.ofType("session_choices_request").count == 2)
        let req2 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(.sessionChoices(try choicesReply(requestID: req2, profileID: "lab", harness: "codex")),
                      from: Self.studio, generation: generation)

        // Switching back to (codex, work) reuses the cached answer: still 2 requests total.
        draft.selectProfile("work")
        #expect(log.ofType("session_choices_request").count == 2)
        #expect(draft.listedModels.first?.id == "fixture-model")

        // Switching agent resets model/effort and asks once for (claude, work).
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        draft.harness = "claude"
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(log.ofType("session_choices_request").count == 3)

        // Switching back to codex reuses (codex, work) without a 4th request.
        draft.harness = "codex"
        #expect(log.ofType("session_choices_request").count == 3)
    }

    @Test func hubWithoutCapabilitySendsNoChoicesFrameAndKeepsLegacyTextField() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store, capabilities: ["workspaces", "session_profiles"])
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: generation)

        #expect(!draft.supportsSessionControls)
        #expect(draft.showsLegacyModelField)
        #expect(log.ofType("session_choices_request").isEmpty)
        draft.model = "o3"
        #expect(draft.createInProfile())
        let create = try #require(log.ofType("create_session_request").last)
        #expect(create["args"] as? [String] == ["--model", "o3"])
        #expect(create["model"] == nil)
        #expect(create["effort"] == nil)
    }

    @Test func lostConnectionKeepsEnteredFieldsDisablesStartAndReconnectReconcilesProfile() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.createsWorktree = true
        draft.branch = "feature/empty-list"
        draft.base = "develop"
        draft.harness = "codex"
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: generation)
        draft.selectProfile("lab")
        let choiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(.sessionChoices(try choicesReply(requestID: choiceID, profileID: "lab", harness: "codex")),
                      from: Self.studio, generation: generation)
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        #expect(draft.canCreate)

        // Connection drops: form says so, keeps everything entered, retains model/effort, Start is off.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        draft.profileRouteChanged()
        #expect(draft.isConnectionLost)
        #expect(!draft.canCreate)
        #expect(draft.repository == "/src/remi")
        #expect(draft.createsWorktree)
        #expect(draft.branch == "feature/empty-list")
        #expect(draft.base == "develop")
        #expect(draft.harness == "codex")
        #expect(draft.isReconcilingRetainedChoice)
        #expect(draft.modelRowValue == "Fixture model · Xhigh")
        #expect(!draft.createInProfile())

        // Reconnect with "lab" still offered: asks again and keeps "lab", keeping Start disabled
        // until the fresh catalog confirms BOTH model and effort.
        let gen2 = try admit(store)
        draft.profileRouteChanged()
        let reconnectLookup1 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        #expect(reconnectLookup1 != lookupID)
        try answerProfiles(store, requestID: reconnectLookup1, generation: gen2)
        #expect(draft.selectedProfileID == "lab")
        #expect(!draft.canCreate, "Start must stay off while retained model/effort is verified")
        let reconnectChoice = try #require(log.ofType("session_choices_request").last)
        let reconnectChoiceID = try #require(reconnectChoice["id"] as? String)
        #expect(reconnectChoice["profileId"] as? String == "lab")
        #expect(reconnectChoiceID != choiceID)

        // Fresh catalog confirms BOTH model and effort -> restored, Start enabled.
        store.receive(
            .sessionChoices(try choicesReply(requestID: reconnectChoiceID, profileID: "lab", harness: "codex")),
            from: Self.studio,
            generation: gen2
        )
        #expect(!draft.isReconcilingRetainedChoice)
        #expect(draft.choiceSelection == .init(model: "fixture-model", effort: "xhigh"))
        #expect(draft.choiceResetReason == nil)
        #expect(draft.choiceResetDisplayMessage(machineLabel: "Studio") == nil)
        #expect(draft.canCreate)

        // Drop again, reconnect with model still present but chosen effort ("xhigh") disappeared:
        // resets to Default, shows reset notice, and keeps Start off until confirmed or re-chosen.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen2)
        draft.profileRouteChanged()
        let gen2b = try admit(store)
        draft.profileRouteChanged()
        let reconnectLookupEffort = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: reconnectLookupEffort, generation: gen2b)
        #expect(!draft.canCreate)
        let reconnectChoiceEffortID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                requestID: reconnectChoiceEffortID,
                profileID: "lab",
                harness: "codex",
                models: [[
                    "id": "fixture-model",
                    "label": "Fixture model",
                    "efforts": ["low"],
                    "defaultEffort": "low",
                    "isDefault": true,
                ]]
            )),
            from: Self.studio,
            generation: gen2b
        )
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.choiceResetNeedsConfirmation)
        #expect(draft.choiceResetReason == .effortRemoved)
        #expect(draft.choiceResetDisplayMessage(machineLabel: "Studio") == SessionChoicesCopy.effortReset)
        #expect(!draft.canCreate)
        draft.acknowledgeChoiceReset()
        #expect(draft.canCreate)

        // Choose a model, drop again, and reconnect WITHOUT that model: resets and blocks Start until acknowledged.
        draft.selectModelChoice(.init(model: "fixture-model", effort: "low"))
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen2b)
        draft.profileRouteChanged()
        let gen2c = try admit(store)
        draft.profileRouteChanged()
        let reconnectLookupMissingModel = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: reconnectLookupMissingModel, generation: gen2c)
        #expect(!draft.canCreate)
        let reconnectChoiceMissingID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                requestID: reconnectChoiceMissingID,
                profileID: "lab",
                harness: "codex",
                models: [[
                    "id": "other-model",
                    "label": "Other model",
                    "efforts": ["low"],
                    "defaultEffort": "low",
                    "isDefault": true,
                ]]
            )),
            from: Self.studio,
            generation: gen2c
        )
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.choiceResetNeedsConfirmation)
        #expect(draft.choiceResetReason == .modelRemoved)
        #expect(draft.choiceResetDisplayMessage(machineLabel: "Studio") == SessionChoicesCopy.choiceRefusal)
        #expect(!draft.canCreate)
        draft.selectModelChoice(.init(model: "other-model", effort: "low"))
        #expect(!draft.choiceResetNeedsConfirmation)
        #expect(draft.choiceResetReason == nil)
        #expect(draft.canCreate)

        // Connection drops again, then comes back WITHOUT "lab": person must pick again (never silent switch!).
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen2c)
        draft.profileRouteChanged()
        let gen3 = try admit(store)
        draft.profileRouteChanged()
        let reconnectLookup2 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(
            store,
            requestID: reconnectLookup2,
            generation: gen3,
            profiles: [
                ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex"]],
                ["id": "work", "label": "Work", "harnesses": ["claude", "codex"]],
            ],
            defaultProfile: ["id": "work", "source": "folder"]
        )
        #expect(draft.selectedProfileID == nil)
        #expect(!draft.canCreate)
        #expect(draft.profileBlocker == AccountProfileCopy.chooseRequired)
        // Legacy hub (no session_profiles): lost connection disables Start and keeps entered fields.
        let (legacyLostStore, _) = makeStore()
        defer { legacyLostStore.stop() }
        let legacyGen = try admit(legacyLostStore, capabilities: ["workspaces"])
        let legacyLostDraft = NewSessionDraft(
            machines: legacyLostStore.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/legacy",
            store: legacyLostStore
        )
        legacyLostDraft.createsWorktree = true
        legacyLostDraft.branch = "feature/offline"
        #expect(legacyLostDraft.canCreate)
        legacyLostStore.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: legacyGen)
        #expect(legacyLostDraft.isConnectionLost)
        #expect(!legacyLostDraft.canCreate)
        #expect(legacyLostDraft.repository == "/src/legacy")
        #expect(legacyLostDraft.branch == "feature/offline")
    }

    @Test func lateAnswersFromEarlierPairOrSocketChangeNothing() async throws {
        let (store, log) = makeStore([Self.studio, Self.laptop])
        defer { store.stop() }
        store.sessionChoicesTimeout = .milliseconds(80)
        let studioGen = try admit(store, Self.studio, name: "Studio", authorityKey: Self.key)
        let laptopGen = try admit(store, Self.laptop, name: "Laptop", authorityKey: Self.laptopKey)
        let studioID = try #require(store.machine(withIdentifier: Self.studio.id)?.id)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredMachineID: studioID,
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: studioGen)
        let choiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)

        // Wrong machine/socket ignored.
        store.receive(
            .sessionChoices(try choicesReply(requestID: choiceID, profileID: "work", harness: "codex")),
            from: Self.laptop,
            generation: laptopGen
        )
        #expect(draft.currentChoices == .loading(requestID: choiceID))

        // Wrong harness or wrong profileId for the same requestId ignored.
        store.receive(
            .sessionChoices(try choicesReply(requestID: choiceID, profileID: "lab", harness: "codex")),
            from: Self.studio,
            generation: studioGen
        )
        store.receive(
            .sessionChoices(try choicesReply(requestID: choiceID, profileID: "work", harness: "claude")),
            from: Self.studio,
            generation: studioGen
        )
        #expect(draft.currentChoices == .loading(requestID: choiceID))

        // Timeout settles as unavailable; a late reply after timeout changes nothing.
        try await Task.sleep(for: .milliseconds(140))
        #expect(draft.currentChoices == .unavailable)
        store.receive(
            .sessionChoices(try choicesReply(requestID: choiceID, profileID: "work", harness: "codex")),
            from: Self.studio,
            generation: studioGen
        )
        #expect(draft.currentChoices == .unavailable)

        // Error frame with matching requestId settles as unavailable without global latestError.
        draft.selectProfile("lab")
        let labChoiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .error(ErrorMessage(
                type: "error",
                id: "err-1",
                timestamp: "2026-01-01T00:00:00.000Z",
                code: "RATE_LIMITED",
                message: "Too many requests",
                details: ["requestId": .string(labChoiceID)]
            )),
            from: Self.studio,
            generation: studioGen
        )
        #expect(draft.currentChoices == .unavailable)
        #expect(store.latestError == nil)

        // Reconnect: a late reply from the old admission changes nothing.
        draft.selectProfile("default")
        let oldReqID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        let newGen = try admit(store, Self.studio, name: "Studio")
        draft.profileRouteChanged()
        let newLookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: newLookupID, generation: newGen)
        let newChoiceID = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(requestID: oldReqID, profileID: "default", harness: "codex")),
            from: Self.studio,
            generation: studioGen
        )
        #expect(draft.currentChoices == .loading(requestID: newChoiceID))
    }

    @Test func twoTapsOnStartStartOneSessionOnProfileAndLegacyPaths() throws {
        // Profile-capable hub: two taps before redraw start one session.
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        let lookupID = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookupID, generation: generation)
        #expect(draft.createInProfile())
        #expect(!draft.createInProfile())
        #expect(log.ofType("create_session_request").count == 1)

        // Fast success before sheet dismissal must still block a queued second Start tap/Return.
        let firstCreateID = try #require(log.ofType("create_session_request").last?["id"] as? String)
        store.receive(
            .createSessionResponse(try createReply(requestID: firstCreateID, success: true)),
            from: Self.studio,
            generation: generation
        )
        #expect(draft.profileCreated)
        #expect(!draft.canCreate)
        #expect(!draft.createInProfile())
        #expect(log.ofType("create_session_request").count == 1)

        // Legacy hub (no session_profiles): two taps before dismissal claim one submission.
        let (legacyStore, _) = makeStore()
        defer { legacyStore.stop() }
        try admit(legacyStore, capabilities: ["workspaces"])
        let legacyDraft = NewSessionDraft(
            machines: legacyStore.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: legacyStore
        )
        #expect(!legacyDraft.usesProfiles)
        #expect(legacyDraft.claimLegacySubmission() != nil)
        #expect(legacyDraft.claimLegacySubmission() == nil)
        #expect(!legacyDraft.canCreate)
    }

    @Test func sessionControlsTrackHelloAckRelayChildAndDaemonRows() throws {
        let (store, _) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let machineID = try #require(store.machines.first?.id)
        let sessionID = "fixture-session-id"

        // 1. Live list row reports controls.
        let listData = try FixtureConformanceTests.fixture("session_list_response_controls")
        store.receive(
            .sessions(try JSONDecoder().decode(SessionListResponse.self, from: listData)),
            from: Self.studio,
            generation: generation
        )
        #expect(store.sessionControls(machineID: machineID, sessionID: sessionID)
            == SessionControls(model: .init(id: "fixture-model"), effort: nil))

        // 2. Relay child hello_ack updates controls immediately.
        let updated = SessionControls(model: .init(id: "gpt-6-luna", label: "GPT-6 Luna"), effort: "high")
        store.receive(.sessionControls(sessionID: sessionID, controls: updated), from: Self.studio, generation: generation)
        #expect(store.sessionControls(machineID: machineID, sessionID: sessionID) == updated)

        // 3. Transcript-only row without controls keeps live controls.
        let transcriptRow = SessionListResponse(
            type: "session_list_response",
            id: "list-2",
            timestamp: "2026-01-01T00:00:00.000Z",
            sessions: [
                DiscoverableSession(
                    sessionId: sessionID,
                    name: "s",
                    projectPath: "/src/remi",
                    status: "idle",
                    lastActivity: nil,
                    source: "transcript",
                    lastMessage: nil,
                    harness: "codex",
                    canAttach: false,
                    wsPort: nil,
                    claudeSessionId: nil,
                    transcriptPath: nil,
                    canResume: true,
                    machineId: nil,
                    controls: nil
                ),
            ],
            requestId: "req-2",
            daemonPorts: nil,
            machine: nil
        )
        store.receive(.sessions(transcriptRow), from: Self.studio, generation: generation)
        #expect(store.sessionControls(machineID: machineID, sessionID: sessionID) == updated)

        // 4. Daemon row omitting controls clears the report (app-server disconnected).
        let clearedRow = SessionListResponse(
            type: "session_list_response",
            id: "list-3",
            timestamp: "2026-01-01T00:00:01.000Z",
            sessions: [
                DiscoverableSession(
                    sessionId: sessionID,
                    name: "s",
                    projectPath: "/src/remi",
                    status: "idle",
                    lastActivity: nil,
                    source: "daemon",
                    lastMessage: nil,
                    harness: "codex",
                    canAttach: true,
                    wsPort: 28201,
                    claudeSessionId: nil,
                    transcriptPath: nil,
                    canResume: false,
                    machineId: nil,
                    controls: nil
                ),
            ],
            requestId: "req-3",
            daemonPorts: nil,
            machine: nil
        )
        store.receive(.sessions(clearedRow), from: Self.studio, generation: generation)
        #expect(store.sessionControls(machineID: machineID, sessionID: sessionID) == nil)
    }

    @Test func usageBriefFormatsUnexpiredWindowForMatchingAgent() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let json = """
        {
          "id": "work",
          "label": "Work",
          "billing": "subscription",
          "thresholds": { "warn": 80, "offer": 95 },
          "windows": [
            {
              "id": "codex:primary",
              "lengthMinutes": 300,
              "usedPercent": 62,
              "resetsAt": 1800003600,
              "source": "codex",
              "observedAt": 1799999820000
            },
            {
              "id": "claude:expired",
              "lengthMinutes": 300,
              "usedPercent": 90,
              "resetsAt": 1799999000,
              "source": "claude",
              "observedAt": 1799998000000
            }
          ]
        }
        """
        let row = try JSONDecoder().decode(ProfileUsageRow.self, from: Data(json.utf8))
        let codexBrief = try #require(ProfileUsageBrief(row: row, harness: "codex", now: now, timeZone: TimeZone(secondsFromGMT: 0)!))
        #expect(codexBrief.summary == "62% of the 5-hour limit used")
        #expect(codexBrief.checkedAge == "Checked 3 min ago")
        #expect(codexBrief.fraction == 0.62)
        #expect(!codexBrief.isAtWarningThreshold)
        #expect(ProfileUsageBrief(row: row, harness: "claude", now: now) == nil, "Expired window is omitted")
        #expect(ProfileUsageBrief(row: row, harness: "agy", now: now) == nil)
    }

    @Test func legacyTypedModelClearsWhenEffectiveProfileChanges() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/work-repo",
            store: store
        )
        draft.harness = "agy"
        let lookup1 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(
            store,
            requestID: lookup1,
            generation: generation,
            profiles: [
                ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex", "agy"]],
                ["id": "work", "label": "Work", "harnesses": ["claude", "codex", "agy"]],
                ["id": "lab", "label": "Lab", "harnesses": ["claude", "codex", "agy"]],
            ],
            defaultProfile: ["id": "work", "source": "folder"]
        )
        let choice1 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                fixture: "session_choices_response_not_offered",
                requestID: choice1,
                profileID: "work",
                harness: "agy"
            )),
            from: Self.studio,
            generation: generation
        )
        #expect(draft.showsLegacyModelField)
        draft.model = "gemini-2.5-pro"

        // Explicit profile switch clears the typed legacy model string.
        draft.selectProfile("lab")
        #expect(draft.model.isEmpty)

        // Changing folders to a directory mapped to a different profile also clears typed legacy model.
        let choice2 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                fixture: "session_choices_response_not_offered",
                requestID: choice2,
                profileID: "lab",
                harness: "agy"
            )),
            from: Self.studio,
            generation: generation
        )
        draft.model = "gemini-2.5-flash"
        draft.repository = "/src/default-repo"
        draft.commitDestination()
        let lookup2 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(
            store,
            requestID: lookup2,
            generation: generation,
            profiles: [
                ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex", "agy"]],
                ["id": "work", "label": "Work", "harnesses": ["claude", "codex", "agy"]],
                ["id": "lab", "label": "Lab", "harnesses": ["claude", "codex", "agy"]],
            ],
            defaultProfile: ["id": "work", "source": "folder"]
        )
        #expect(draft.selectedProfileID == "work")
        #expect(draft.model.isEmpty)
    }

    @Test func folderChangeKeepsRouteChoicesCacheAndResetsSelectionToDefault() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let generation = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/repo-a",
            store: store
        )
        draft.harness = "codex"
        let lookup1 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup1, generation: generation, defaultProfile: ["id": "work", "source": "folder"])
        let choice1 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(requestID: choice1, profileID: "work", harness: "codex")),
            from: Self.studio,
            generation: generation
        )
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        #expect(log.ofType("session_choices_request").count == 1)

        // Change folder to another path resolving to the SAME profile on the SAME route:
        // per-route catalog cache is reused (still 1 request) AND active selection resets to Default.
        draft.repository = "/src/repo-b"
        draft.commitDestination()
        let lookup2 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup2, generation: generation, defaultProfile: ["id": "work", "source": "folder"])
        #expect(log.ofType("session_choices_request").count == 1)
        #expect(draft.selectedProfileID == "work")
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.modelRowValue == SessionChoicesCopy.defaultTitle)

        // Change folder to a path resolving to a DIFFERENT profile: active selection stays Default and asks once for lab.
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        draft.repository = "/src/repo-c"
        draft.commitDestination()
        let lookup3 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup3, generation: generation, defaultProfile: ["id": "lab", "source": "folder"])
        #expect(draft.selectedProfileID == "lab")
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(log.ofType("session_choices_request").count == 2)
    }

    @Test func disconnectThenDowngradeWithoutSessionControlsClearsRetainedChoiceAndUnblocksStart() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let gen1 = try admit(store, capabilities: ["workspaces", "session_profiles", "session_controls"])
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookup1 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup1, generation: gen1)
        draft.selectProfile("lab")
        let choice1 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(requestID: choice1, profileID: "lab", harness: "codex")),
            from: Self.studio,
            generation: gen1
        )
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        #expect(draft.canCreate)

        // Disconnect puts draft in `.idle` with retained profile and retained choice.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen1)
        draft.profileRouteChanged()
        #expect(draft.profileLookup == .idle)
        #expect(draft.isReconcilingRetainedChoice)
        #expect(!draft.canCreate)

        // Reconnect to a hub supporting `session_profiles` WITHOUT `session_controls`:
        // `.idle` reconnect path must clear retained choice so legacy Model field works and Start is enabled.
        let gen2 = try admit(store, capabilities: ["workspaces", "session_profiles"])
        draft.profileRouteChanged()
        let lookup2 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup2, generation: gen2)
        #expect(draft.selectedProfileID == "lab")
        #expect(draft.showsLegacyModelField)
        #expect(!draft.isReconcilingRetainedChoice)
        #expect(!draft.choiceResetNeedsConfirmation)
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.canCreate)
        #expect(draft.createInProfile())
        let create = try #require(log.ofType("create_session_request").last)
        #expect(create["profile"] as? String == "lab")
        #expect(create["model"] == nil)
        #expect(create["effort"] == nil)
    }

    @Test func reconnectSignedOutOrUnavailableShowsActualStatusInsteadOfRemovedModel() throws {
        let (store, log) = makeStore()
        defer { store.stop() }
        let gen1 = try admit(store)
        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        let lookup1 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup1, generation: gen1)
        let choice1 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(requestID: choice1, profileID: "work", harness: "codex")),
            from: Self.studio,
            generation: gen1
        )
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))

        // 1. Reconnect returns `signed_out`: preserves reset confirmation, reports signed-out status.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen1)
        draft.profileRouteChanged()
        let gen2 = try admit(store)
        draft.profileRouteChanged()
        let lookup2 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup2, generation: gen2)
        let choice2 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(
                fixture: "session_choices_response_signed_out",
                requestID: choice2,
                profileID: "work",
                harness: "codex"
            )),
            from: Self.studio,
            generation: gen2
        )
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.choiceResetNeedsConfirmation)
        #expect(!draft.canCreate)
        #expect(draft.choiceResetReason == .signedOut)
        let signedOutMsg = draft.choiceResetDisplayMessage(machineLabel: "Studio")
        #expect(signedOutMsg == SessionChoicesCopy.signedOut(machineLabel: "Studio"))
        #expect(signedOutMsg != SessionChoicesCopy.choiceRefusal)
        draft.acknowledgeChoiceReset()
        #expect(draft.canCreate)

        // 2. Reconnect returns unreadable / `unavailable`: preserves reset confirmation, reports unavailable status.
        let gen3 = try admit(store)
        draft.profileRouteChanged()
        let lookup3 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup3, generation: gen3)
        let choice3 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(
            .sessionChoices(try choicesReply(requestID: choice3, profileID: "work", harness: "codex")),
            from: Self.studio,
            generation: gen3
        )
        draft.selectModelChoice(.init(model: "fixture-model", effort: "xhigh"))
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen3)
        draft.profileRouteChanged()
        let gen4 = try admit(store)
        draft.profileRouteChanged()
        let lookup4 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        try answerProfiles(store, requestID: lookup4, generation: gen4)
        let choice4 = try #require(log.ofType("session_choices_request").last?["id"] as? String)
        store.receive(.sessionChoicesUnreadable(requestID: choice4), from: Self.studio, generation: gen4)
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(draft.choiceResetNeedsConfirmation)
        #expect(!draft.canCreate)
        #expect(draft.choiceResetReason == .unavailable)
        let unavailableMsg = draft.choiceResetDisplayMessage(machineLabel: "Studio")
        #expect(unavailableMsg == SessionChoicesCopy.unavailable)
        #expect(unavailableMsg != SessionChoicesCopy.choiceRefusal)
        draft.acknowledgeChoiceReset()
        #expect(draft.canCreate)
    }

    @Test func malformedChoicesFixtureThroughRealRemiConnectionSettlesUnavailableAndKeepsSocketAlive() async throws {
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil,
            "sessionId": nil,
            "capabilities": ["workspaces", "session_profiles", "session_controls"],
            "harnesses": ["claude", "codex"],
        ])
        let peer = try OwnedChoicesPeer(hello: helloData)
        peer.start()
        defer { peer.stop() }
        let port = try await peer.waitForPort()
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let store = MachineStore(
            endpoints: [endpoint],
            identity: ClientIdentity(),
            clientVersion: "owned",
            clientId: "malformed-choices-test"
        )
        store.start()
        defer { store.stop() }

        try await eventually(.seconds(10)) { store.sessionControlsSupport(machineID: endpoint.id).route != nil }
        let generationBefore = try #require(store.connectionGenerations[endpoint])

        // First choices response is a malformed shared fixture (unknown status + models);
        // second choices response on the same socket is valid.
        peer.enqueueChoicesReply { requestID, profileID, harness in
            try FixtureConformanceTests.edited("session_choices_response", [
                "requestId": requestID,
                "profileId": profileID,
                "harness": harness,
                "status": "future_status",
            ])
        }
        peer.enqueueChoicesReply { requestID, profileID, harness in
            try FixtureConformanceTests.edited("session_choices_response", [
                "requestId": requestID,
                "profileId": profileID,
                "harness": harness,
            ])
        }

        let draft = NewSessionDraft(
            machines: store.machines,
            recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi",
            store: store
        )
        draft.harness = "codex"
        try await eventually(.seconds(10)) { draft.currentChoices == .unavailable }
        #expect(store.machines[0].status == .connected)
        #expect(store.connectionGenerations[endpoint] == generationBefore)

        // Switching to another profile uses the exact same live socket and decodes the valid fixture.
        draft.selectProfile("lab")
        try await eventually(.seconds(10)) {
            if case .listed(let models) = draft.currentChoices, models.first?.id == "fixture-model" { return true }
            return false
        }
        #expect(store.connectionGenerations[endpoint] == generationBefore)
    }

    @Test func revocableRouteAdmissionAndSessionControlsEnforcedAtFinalConnectionWrite() async throws {
        // 1. Socket without session_controls refuses choice-bearing create at final write boundary.
        let noControlsHello = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil,
            "sessionId": nil,
            "capabilities": ["workspaces", "session_profiles"],
            "harnesses": ["claude", "codex"],
        ])
        let legacyPeer = try OwnedChoicesPeer(hello: noControlsHello)
        legacyPeer.start()
        defer { legacyPeer.stop() }
        let legacyPort = try await legacyPeer.waitForPort()
        let legacyEndpoint = MachineEndpoint(host: "127.0.0.1", port: Int(legacyPort))
        let legacyStore = MachineStore(
            endpoints: [legacyEndpoint],
            identity: ClientIdentity(),
            clientVersion: "owned",
            clientId: "controls-gate-test"
        )
        legacyStore.start()
        defer { legacyStore.stop() }
        try await eventually(.seconds(10)) { legacyStore.accountProfileSupport(machineID: legacyEndpoint.id).route != nil }
        let legacyConnection = try #require(legacyStore.connections[legacyEndpoint])
        let legacyOrigin = try #require(await legacyConnection.chatOrigin())
        let activeToken = try #require(legacyStore.profileAdmissions[legacyEndpoint]?.token)
        let choiceCreate = CreateSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            directory: "/src/remi",
            harness: "codex",
            profile: "work",
            model: "gpt-6-luna",
            effort: "high"
        )
        let controlsRequiredGate = RemiConnection.ProfileSendGate(
            admissionToken: activeToken,
            requiresSessionControls: true
        )
        #expect(await legacyConnection.sendOnce(choiceCreate, origin: legacyOrigin, profileGate: controlsRequiredGate) == .notInvoked)
        try await Task.sleep(for: .milliseconds(80))
        #expect(legacyPeer.receivedCreateCount() == 0)

        // 2. Revoked admission token refuses write on an open, otherwise-valid session_controls socket
        //    (e.g., when Automatic switches routes while the old socket is still open).
        let controlsHello = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil,
            "sessionId": nil,
            "capabilities": ["workspaces", "session_profiles", "session_controls"],
            "harnesses": ["claude", "codex"],
        ])
        let peer = try OwnedChoicesPeer(hello: controlsHello)
        peer.start()
        defer { peer.stop() }
        let port = try await peer.waitForPort()
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let store = MachineStore(
            endpoints: [endpoint],
            identity: ClientIdentity(),
            clientVersion: "owned",
            clientId: "revoked-admission-test"
        )
        store.start()
        defer { store.stop() }
        try await eventually(.seconds(10)) { store.sessionControlsSupport(machineID: endpoint.id).route != nil }
        let connection = try #require(store.connections[endpoint])
        let origin = try #require(await connection.chatOrigin())
        let token = try #require(store.profileAdmissions[endpoint]?.token)
        let gate = RemiConnection.ProfileSendGate(admissionToken: token, requiresSessionControls: true)

        // Revoke the admission (as routeDidConnect / disconnect / re-admission does) while the socket stays open.
        store.profileAdmissions[endpoint] = nil
        #expect(!token.isActive)
        #expect(await connection.sendOnce(choiceCreate, origin: origin, profileGate: gate) == .notInvoked)
        try await Task.sleep(for: .milliseconds(80))
        #expect(peer.receivedCreateCount() == 0)
    }

    private func eventually(_ limit: Duration = .seconds(5), _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: limit)
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(15))
        }
        try #require(condition(), "Condition did not settle within \(limit)")
    }
}

/// Owned loopback WebSocket peer for `RemiConnection` session-controls tests.
private final class OwnedChoicesPeer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "owned-choices-peer")
    private let listener: NWListener
    private let hello: Data
    private let lock = NSLock()
    private var port: UInt16?
    private var connections: [NWConnection] = []
    private var choicesQueue: [(String, String, String) throws -> Data] = []
    private var createCount = 0

    init(hello: Data) throws {
        self.hello = hello
        let websocket = NWProtocolWebSocket.Options()
        websocket.setClientRequestHandler(queue) { _, _ in NWProtocolWebSocket.Response(status: .accept, subprotocol: nil) }
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
        listener = try NWListener(using: parameters)
    }

    func enqueueChoicesReply(_ builder: @escaping (String, String, String) throws -> Data) {
        lock.lock()
        choicesQueue.append(builder)
        lock.unlock()
    }

    func receivedCreateCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return createCount
    }

    func start() {
        listener.stateUpdateHandler = { [weak self] state in
            guard let self, case .ready = state else { return }
            self.lock.lock(); self.port = self.listener.port?.rawValue; self.lock.unlock()
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { connection.cancel(); return }
            self.lock.lock(); self.connections.append(connection); self.lock.unlock()
            connection.start(queue: self.queue)
            self.receive(on: connection)
        }
        listener.start(queue: queue)
    }

    private func currentPort() -> UInt16? {
        lock.lock()
        defer { lock.unlock() }
        return port
    }

    func waitForPort() async throws -> UInt16 {
        let deadline = ContinuousClock.now.advanced(by: .seconds(30))
        while ContinuousClock.now < deadline {
            if let p = currentPort() { return p }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw CancellationError()
    }

    func stop() {
        listener.cancel()
        lock.lock(); let open = connections; connections = []; lock.unlock()
        for connection in open { connection.cancel() }
    }

    private func receive(on connection: NWConnection) {
        connection.receiveMessage { [weak self, weak connection] data, _, _, error in
            guard let self, let connection, error == nil, let data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let type = obj["type"] as? String else { return }
            let requestID = obj["id"] as? String ?? ""
            switch type {
            case "hello":
                self.send(self.hello, on: connection)
            case "session_list_request":
                self.reply(["type": "session_list_response", "requestId": requestID, "sessions": []], on: connection)
            case "session_profiles_request":
                if let golden = try? FixtureConformanceTests.edited("session_profiles_response", [
                    "requestId": requestID,
                    "profiles": [
                        ["id": "work", "label": "Work", "harnesses": ["claude", "codex"]],
                        ["id": "lab", "label": "Lab", "harnesses": ["claude", "codex"]],
                    ],
                    "default": ["id": "work", "source": "folder"],
                ]) {
                    self.send(golden, on: connection)
                }
            case "session_choices_request":
                let profileID = obj["profileId"] as? String ?? "work"
                let harness = obj["harness"] as? String ?? "codex"
                self.lock.lock()
                let builder = self.choicesQueue.isEmpty ? nil : self.choicesQueue.removeFirst()
                self.lock.unlock()
                if let builder, let payload = try? builder(requestID, profileID, harness) {
                    self.send(payload, on: connection)
                }
            case "create_session_request":
                self.lock.lock(); self.createCount += 1; self.lock.unlock()
            default:
                break
            }
            self.receive(on: connection)
        }
    }

    private func reply(_ fields: [String: Any], on connection: NWConnection) {
        var frame = fields
        frame["id"] = UUID().uuidString.lowercased()
        frame["timestamp"] = "2026-12-25T00:00:00.000Z"
        if let data = try? JSONSerialization.data(withJSONObject: frame) { send(data, on: connection) }
    }

    private func send(_ data: Data, on connection: NWConnection) {
        let context = NWConnection.ContentContext(
            identifier: "owned-choices-text",
            metadata: [NWProtocolWebSocket.Metadata(opcode: .text)]
        )
        connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }
}
