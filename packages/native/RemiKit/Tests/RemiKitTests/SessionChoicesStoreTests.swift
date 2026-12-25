import Foundation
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

        // Connection drops: form says so, keeps everything entered, Start is off.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        draft.profileRouteChanged()
        #expect(draft.isConnectionLost)
        #expect(!draft.canCreate)
        #expect(draft.repository == "/src/remi")
        #expect(draft.createsWorktree)
        #expect(draft.branch == "feature/empty-list")
        #expect(draft.base == "develop")
        #expect(draft.harness == "codex")
        #expect(draft.choiceSelection == .defaultChoice)
        #expect(!draft.createInProfile())

        // Reconnect with "lab" still offered: asks again and keeps "lab" (does NOT silently switch to "work").
        let gen2 = try admit(store)
        draft.profileRouteChanged()
        let reconnectLookup1 = try #require(log.ofType("session_profiles_request").last?["id"] as? String)
        #expect(reconnectLookup1 != lookupID)
        try answerProfiles(store, requestID: reconnectLookup1, generation: gen2)
        #expect(draft.selectedProfileID == "lab")
        #expect(draft.canCreate)
        let reconnectChoice = try #require(log.ofType("session_choices_request").last)
        #expect(reconnectChoice["profileId"] as? String == "lab")
        #expect(reconnectChoice["id"] as? String != choiceID)

        // Connection drops again, then comes back WITHOUT "lab": person must pick again (never silent switch!).
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: gen2)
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
}
