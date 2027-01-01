import Foundation
import Testing
@testable import RemiKit
@testable import RemiPush
@testable import RemiUI
#if os(macOS)
import SwiftUI
#endif

@Suite struct SessionControlsUpdateProtocolTests {
    private static let vectorsURL = FixtureConformanceTests.fixtures
        .deletingLastPathComponent()
        .appendingPathComponent("session-controls/update-vectors.json")

    @Test func goldenUpdateVectorsConformTwoSided() throws {
        let data = try Data(contentsOf: Self.vectorsURL)
        let root = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let positive = try #require(root["positive"] as? [[String: Any]])
        let negative = try #require(root["negative"] as? [[String: Any]])
        #expect(positive.count == 7)
        #expect(negative.count == 10)

        for entry in positive {
            let name = try #require(entry["name"] as? String)
            let raw = try #require(entry["raw"] as? String)
            let expected = try #require(entry["expected"] as? [String: Any])
            let expectedType = try #require(expected["type"] as? String)
            let rawData = Data(raw.utf8)

            if expectedType == SessionControlsUpdateRequest.messageType {
                let decoded = try SessionControlsUpdateRequest.decode(rawData)
                #expect(decoded.id == expected["id"] as? String, "\(name)")
                #expect(decoded.timestamp == expected["timestamp"] as? String, "\(name)")
                #expect(decoded.sessionId == expected["sessionId"] as? String, "\(name)")
                #expect(decoded.model == expected["model"] as? String, "\(name)")
                if let rawEffort = expected["effort"] {
                    if rawEffort is NSNull {
                        #expect(decoded.effort == .clear, "\(name)")
                    } else {
                        #expect(decoded.effort == .set(try #require(rawEffort as? String)), "\(name)")
                    }
                } else {
                    #expect(decoded.effort == .unchanged, "\(name)")
                }

                // Round-trip encode preserves exact wire semantics including explicit JSON null for effort.
                let encoded = try decoded.encode()
                let reparsed = try SessionControlsUpdateRequest.decode(encoded)
                #expect(reparsed == decoded, "\(name) round-trip")
                if decoded.effort == .clear {
                    let encodedText = String(decoding: encoded, as: UTF8.self)
                    #expect(encodedText.contains(#""effort":null"#), "\(name) must encode explicit null effort")
                }
            } else if expectedType == SessionControlsUpdateResult.messageType {
                let decoded = try SessionControlsUpdateResult.decode(rawData)
                #expect(decoded.id == expected["id"] as? String, "\(name)")
                #expect(decoded.timestamp == expected["timestamp"] as? String, "\(name)")
                #expect(decoded.requestId == expected["requestId"] as? String, "\(name)")
                #expect(decoded.sessionId == expected["sessionId"] as? String, "\(name)")
                #expect(decoded.outcome.rawValue == expected["outcome"] as? String, "\(name)")
                #expect(decoded.code?.rawValue == expected["code"] as? String, "\(name)")
                #expect(decoded.reason == expected["reason"] as? String, "\(name)")
                #expect(decoded.appliedOn?.rawValue == expected["appliedOn"] as? String, "\(name)")
                if let expectedControls = expected["controls"] as? [String: Any],
                   let expectedModel = expectedControls["model"] as? [String: Any] {
                    #expect(decoded.controls?.model.id == expectedModel["id"] as? String, "\(name)")
                    #expect(decoded.controls?.model.label == expectedModel["label"] as? String, "\(name)")
                    #expect(decoded.controls?.effort == expectedControls["effort"] as? String, "\(name)")
                } else {
                    #expect(decoded.controls == nil, "\(name)")
                }
                let encoded = try decoded.encode()
                let reparsed = try SessionControlsUpdateResult.decode(encoded)
                #expect(reparsed == decoded, "\(name) round-trip")
            } else {
                Issue.record("Unexpected vector type \(expectedType) in \(name)")
            }
        }

        for entry in negative {
            let name = try #require(entry["name"] as? String)
            let raw = try #require(entry["raw"] as? String)
            let rawData = Data(raw.utf8)
            if name.hasPrefix("request_") {
                #expect(throws: WireFrameError.self, "Expected negative request vector \(name) to fail") {
                    _ = try SessionControlsUpdateRequest.decode(rawData)
                }
            } else if name.hasPrefix("result_") {
                #expect(throws: WireFrameError.self, "Expected negative result vector \(name) to fail") {
                    _ = try SessionControlsUpdateResult.decode(rawData)
                }
            } else {
                Issue.record("Unexpected negative vector prefix \(name)")
            }
        }
    }

    @Test func protocolGoldenFixturesAndISOTimestampBounds() throws {
        let reqFixture = try FixtureConformanceTests.fixture("session_controls_update_request")
        let decodedReq = try SessionControlsUpdateRequest.decode(reqFixture)
        #expect(decodedReq.sessionId == "fixture-session-id")

        let resFixture = try FixtureConformanceTests.fixture("session_controls_update_result")
        let decodedRes = try SessionControlsUpdateResult.decode(resFixture)
        #expect(decodedRes.requestId == "fixture-request-id")
        #expect(decodedRes.sessionId == "fixture-session-id")

        // CONFIG_ISO_TIME allows 0 to 3 fractional digits and literal Z only.
        for valid in [
            "2026-12-31T00:00:00Z",
            "2026-12-31T00:00:00.1Z",
            "2026-12-31T00:00:00.12Z",
            "2026-12-31T00:00:00.123Z",
        ] {
            #expect(SessionControlsWire.isConfigISOTime(valid), "\(valid)")
        }
        for invalid in [
            "2026-12-31T00:00:00.1234Z",
            "2026-12-31T00:00:00+00:00",
            "2026-12-31T00:00:00.Z",
            "2026-12-31 00:00:00Z",
            "not-a-timestamp",
        ] {
            #expect(!SessionControlsWire.isConfigISOTime(invalid), "\(invalid)")
        }
    }
}

@MainActor @Suite(.serialized)
struct SessionControlsUpdateStoreTests {
    private let session = "00112233-4455-7677-8899-aabbccddeeff"
    private let models = [
        SessionModelChoice(id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", isDefault: true),
        SessionModelChoice(id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: false),
        SessionModelChoice(id: "haiku", label: "Haiku", efforts: [], defaultEffort: nil, isDefault: false),
    ]

    private func makeAck(
        sessionID: String?,
        mode: String?,
        caps: [String],
        harness: String = "claude",
        harnessSessionID: String? = "conv-1",
        controls: [String: Any]? = nil
    ) throws -> HelloAckMessage {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack")) as? [String: Any])
        payload["sessionId"] = sessionID
        payload["capabilities"] = caps
        payload["composerModelSelection"] = mode
        payload["machine"] = nil
        payload["attachState"] = sessionID == nil ? nil : "attached"
        payload["harness"] = sessionID == nil ? nil : harness
        payload["harnessSessionId"] = sessionID == nil ? nil : harnessSessionID
        payload["composer"] = sessionID == nil ? nil : ["input": true, "attachments": false]
        payload["controls"] = controls
        return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    private func makeRelayStore(
        hubCaps: [String] = [
            "unified_composer", "session_controls", "session_controls_update", "session_actions_relay",
        ],
        hubMode: String? = "relay",
        childCaps: [String] = ["unified_composer", "session_controls_update"],
        childMode: String? = "thread",
        harness: String = "claude",
        controls: [String: Any]? = ["model": ["id": "opus", "label": "Opus"], "effort": "high"]
    ) throws -> (MachineStore, MachineEndpoint, UUID, UUID, MachineSessionKey) {
        let key = ClientIdentity().publicKeyRaw
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(key))
        let endpoint = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "P3", clientId: "fixture")
        store.ownedSuppressConnectionStart = true
        store.start()
        let generation = try #require(store.connectionGenerations[endpoint])
        let hub = try makeAck(sessionID: nil, mode: hubMode, caps: hubCaps)
        let child = try makeAck(sessionID: session, mode: childMode, caps: childCaps, harness: harness, controls: controls)
        let socket = UUID()
        store.receive(.hello(hub, authorityPublicKey: key), from: endpoint, generation: generation)
        let machineID = try #require(store.machines.first?.id)
        store.machines[0].sessions = [DiscoverableSession(
            sessionId: session, name: "Session", projectPath: "/fixture", status: "idle",
            lastActivity: nil, source: "daemon", lastMessage: nil, harness: harness, canAttach: true,
            wsPort: nil, claudeSessionId: nil, transcriptPath: nil, canResume: false,
            machineId: machineID, harnessSessionId: "conv-1",
            controls: child.controls
        )]
        store.receive(.composerAdmission(socket: socket, hub: HubSupportAck(hub)), from: endpoint, generation: generation)
        store.receive(.composerAttachment(sessionID: session, ComposerAttachment(child), socket: socket),
                      from: endpoint, generation: generation)
        store.receive(.sessionControls(sessionID: session, controls: child.controls), from: endpoint, generation: generation)
        let keyRef = MachineSessionKey(machineID: machineID, sessionID: session)
        store.routeBySession[keyRef] = endpoint
        return (store, endpoint, generation, socket, keyRef)
    }

    @Test func dualRelayAndDirectCapabilityGatesForThreadMode() throws {
        // Relay blocked when hub lacks session_controls_update, session_actions_relay, session_controls, or relay mode.
        let blockedRelayConfigs: [([String], String?, [String], String?)] = [
            (["unified_composer", "session_controls", "session_actions_relay"], "relay", ["unified_composer", "session_controls_update"], "thread"),
            (["unified_composer", "session_controls", "session_controls_update"], "relay", ["unified_composer", "session_controls_update"], "thread"),
            (["unified_composer", "session_controls_update", "session_actions_relay"], "relay", ["unified_composer", "session_controls_update"], "thread"),
            (["unified_composer", "session_controls", "session_controls_update", "session_actions_relay"], nil, ["unified_composer", "session_controls_update"], "thread"),
            (["unified_composer", "session_controls", "session_controls_update", "session_actions_relay"], "relay", ["unified_composer"], "thread"),
        ]
        for (hubCaps, hubMode, childCaps, childMode) in blockedRelayConfigs {
            let (store, _, _, _, key) = try makeRelayStore(
                hubCaps: hubCaps, hubMode: hubMode, childCaps: childCaps, childMode: childMode
            )
            defer { store.stop() }
            #expect(store.composerModelTarget(machineID: key.machineID, sessionID: key.sessionID) == nil)
        }

        // Relay enabled when BOTH hub and session advertise required capabilities.
        let (store, _, _, _, key) = try makeRelayStore()
        defer { store.stop() }
        let target = try #require(store.composerModelTarget(machineID: key.machineID, sessionID: key.sessionID))
        #expect(target.mode == .thread)

        // Direct: enabled when session advertises session_controls_update + thread; read-only without it.
        let childCapable = try makeAck(sessionID: session, mode: "thread", caps: ["unified_composer", "session_controls_update"])
        let childLegacy = try makeAck(sessionID: session, mode: "thread", caps: ["unified_composer"])
        var direct = ComposerPaths(route: .direct, hub: nil)
        direct.note(HubSupportAck(childCapable), for: session)
        #expect(direct.modelSelection(for: session, attachment: ComposerAttachment(childCapable)) == .thread)
        #expect(direct.modelSelection(for: session, attachment: ComposerAttachment(childLegacy)) == nil)
    }

    @Test func threadUpdateFlowImmediateNextTurnUncertainRefusalAndBenignHelloRefresh() throws {
        let (store, endpoint, generation, socket, key) = try makeRelayStore()
        defer { store.stop() }
        let target = try #require(store.composerModelTarget(machineID: key.machineID, sessionID: key.sessionID))
        var sent: [SessionControlsUpdateRequest] = []
        store.sessionControlsUpdateSender = { request, _ in
            sent.append(request)
            return .handedOff
        }

        // 1. Model change from Opus (high) -> Sonnet reconciles effort to high (supported by Sonnet).
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "sonnet", effort: nil), models: models
        )
        #expect(sent.count == 1)
        let first = try #require(sent.last)
        #expect(first.model == "sonnet")
        #expect(first.effort == .set("high"))
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID)?.isPending == true)

        // Benign hello_ack refresh for same session & binding must preserve ComposerModelTarget and in-flight update.
        let refreshedChild = try makeAck(
            sessionID: session, mode: "thread", caps: ["unified_composer", "session_controls_update"],
            controls: ["model": ["id": "opus", "label": "Opus"], "effort": "high"]
        )
        store.receive(.composerAttachment(sessionID: session, ComposerAttachment(refreshedChild), socket: socket),
                      from: endpoint, generation: generation)
        #expect(store.composerModelTarget(machineID: key.machineID, sessionID: key.sessionID) == target)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID)?.isPending == true)

        // Immediate accepted result updates authoritative controls immediately and clears pending state.
        let immediateResult = SessionControlsUpdateResult(
            id: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(),
            requestId: first.id,
            sessionId: session,
            outcome: .accepted,
            appliedOn: .immediate,
            controls: SessionControls(model: .init(id: "sonnet", label: "Sonnet"), effort: "high")
        )
        store.receive(.sessionControlsUpdateResult(immediateResult, socket: socket), from: endpoint, generation: generation)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID) == nil)
        #expect(store.sessionControls(machineID: key.machineID, sessionID: key.sessionID) == immediateResult.controls)
        #expect(store.drafts[key].modelChoiceNotice == nil)

        // 2. Empty-efforts model (Haiku) succeeds and encodes explicit `"effort": null`, plus next_turn behavior.
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "haiku", effort: nil), models: models
        )
        #expect(sent.count == 2)
        let second = try #require(sent.last)
        #expect(second.model == "haiku")
        #expect(second.effort == .clear)
        let secondJSON = String(decoding: try second.encode(), as: UTF8.self)
        #expect(secondJSON.contains(#""effort":null"#))
        #expect(store.drafts[key].modelChoiceNotice == nil)

        let nextTurnResult = SessionControlsUpdateResult(
            id: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(),
            requestId: second.id,
            sessionId: session,
            outcome: .accepted,
            appliedOn: .nextTurn,
            controls: SessionControls(model: .init(id: "haiku", label: "Haiku"), effort: nil)
        )
        store.receive(.sessionControlsUpdateResult(nextTurnResult, socket: socket), from: endpoint, generation: generation)
        // Authoritative running-turn controls stay on Sonnet/high until daemon confirms the change.
        #expect(store.sessionControls(machineID: key.machineID, sessionID: key.sessionID)?.model.id == "sonnet")
        let nextState = try #require(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID))
        #expect(nextState.isNextTurn)
        #expect(nextState.selection == ComposerModelSelection(model: "haiku", effort: nil))

        // Unchanged periodic census keeps nextTurn visible; changed census clears nextTurn.
        store.receive(.sessionControls(sessionID: session, controls: immediateResult.controls), from: endpoint, generation: generation)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID)?.isNextTurn == true)
        store.receive(.sessionControls(sessionID: session, controls: nextTurnResult.controls), from: endpoint, generation: generation)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID) == nil)
        #expect(store.sessionControls(machineID: key.machineID, sessionID: key.sessionID)?.model.id == "haiku")

        // 3. Uncertain outcome clears pending spinner, never auto-replays, and sets notice.
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "opus", effort: nil), models: models
        )
        #expect(sent.count == 3)
        let third = try #require(sent.last)
        #expect(third.model == "opus")
        #expect(third.effort == .set("high")) // defaultEffort from Haiku (nil)
        let uncertainResult = SessionControlsUpdateResult(
            id: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(),
            requestId: third.id,
            sessionId: session,
            outcome: .uncertain,
            code: .failed,
            reason: "Connection dropped"
        )
        store.receive(.sessionControlsUpdateResult(uncertainResult, socket: socket), from: endpoint, generation: generation)
        #expect(sent.count == 3) // zero replay
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID) == nil)
        #expect(store.drafts[key].modelChoiceNotice == "Could not confirm model change. Check the session's current settings.")

        // 4. Refusal reverts optimistic state and displays server reason.
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "sonnet", effort: "low"), models: models
        )
        #expect(sent.count == 4)
        let fourth = try #require(sent.last)
        let refusedResult = SessionControlsUpdateResult(
            id: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(),
            requestId: fourth.id,
            sessionId: session,
            outcome: .refused,
            code: .busy,
            reason: "Too many model update requests."
        )
        store.receive(.sessionControlsUpdateResult(refusedResult, socket: socket), from: endpoint, generation: generation)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID) == nil)
        #expect(store.sessionControls(machineID: key.machineID, sessionID: key.sessionID)?.model.id == "haiku")
        #expect(store.drafts[key].modelChoiceNotice == "Too many model update requests.")
    }

    @Test func emptyEffortsModelSelectionWorksInStageComposerModelAndMessageModeNeverSendsUpdate() throws {
        // Thread stageComposerModel accepts empty efforts without error.
        let (threadStore, _, _, _, threadKey) = try makeRelayStore()
        defer { threadStore.stop() }
        let threadTarget = try #require(threadStore.composerModelTarget(machineID: threadKey.machineID, sessionID: threadKey.sessionID))
        threadStore.stageComposerModel(
            machineID: threadKey.machineID, sessionID: threadKey.sessionID, target: threadTarget,
            selection: SessionChoiceSelection(model: "haiku", effort: nil), models: models
        )
        #expect(threadStore.drafts[threadKey].modelChoice?.selection == ComposerModelSelection(model: "haiku", effort: nil))
        #expect(threadStore.drafts[threadKey].modelChoiceNotice == nil)

        // Message mode (agy) attaches model to composer_submit_request and never sends session_controls_update_request.
        let (msgStore, _, _, _, msgKey) = try makeRelayStore(
            hubCaps: ["unified_composer", "session_controls"],
            childCaps: ["unified_composer"],
            childMode: "message",
            harness: "agy",
            controls: ["model": ["id": "haiku", "label": "Haiku"]]
        )
        defer { msgStore.stop() }
        let msgTarget = try #require(msgStore.composerModelTarget(machineID: msgKey.machineID, sessionID: msgKey.sessionID))
        #expect(msgTarget.mode == .message)
        var updateSent = false
        msgStore.sessionControlsUpdateSender = { _, _ in
            updateSent = true
            return .handedOff
        }
        msgStore.updateSessionControls(
            machineID: msgKey.machineID, sessionID: msgKey.sessionID, target: msgTarget,
            selection: SessionChoiceSelection(model: "haiku", effort: nil), models: models
        )
        #expect(!updateSent)
        msgStore.stageComposerModel(
            machineID: msgKey.machineID, sessionID: msgKey.sessionID, target: msgTarget,
            selection: SessionChoiceSelection(model: "haiku", effort: nil), models: models
        )
        #expect(msgStore.drafts[msgKey].modelChoice?.selection == ComposerModelSelection(model: "haiku", effort: nil))
    }

    @Test func timeoutDisconnectAndErrorFrameSettleWithoutReplay() async throws {
        let (store, endpoint, generation, socket, key) = try makeRelayStore()
        defer { store.stop() }
        store.sessionControlsUpdateTimeout = .milliseconds(30)
        let target = try #require(store.composerModelTarget(machineID: key.machineID, sessionID: key.sessionID))
        var sent: [SessionControlsUpdateRequest] = []
        store.sessionControlsUpdateSender = { request, _ in
            sent.append(request)
            return .handedOff
        }

        // 1. Timeout clears pending state as uncertain with zero replay.
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "sonnet", effort: "low"), models: models
        )
        #expect(sent.count == 1)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID)?.isPending == true)
        try await Task.sleep(for: .milliseconds(80))
        #expect(sent.count == 1)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID) == nil)
        #expect(store.drafts[key].modelChoiceNotice == "Could not confirm model change. Check the session's current settings.")

        // 2. Error frame with matching requestId settles pending update cleanly.
        store.sessionControlsUpdateTimeout = .seconds(15)
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "haiku", effort: nil), models: models
        )
        #expect(sent.count == 2)
        let second = try #require(sent.last)
        let errorFrame = try JSONDecoder().decode(ErrorMessage.self, from: FixtureConformanceTests.edited("error", [
            "code": "REQUEST_REFUSED",
            "message": "Session is busy.",
            "details": ["requestId": second.id, "sessionId": session],
        ]))
        store.receive(.error(errorFrame, boardOrigin: socket), from: endpoint, generation: generation)
        #expect(store.sessionControlsUpdateState(machineID: key.machineID, sessionID: key.sessionID) == nil)
        #expect(store.drafts[key].modelChoiceNotice == "Session is busy.")

        // 3. Transport loss retires pending update as uncertain with zero replay.
        store.updateSessionControls(
            machineID: key.machineID, sessionID: key.sessionID, target: target,
            selection: SessionChoiceSelection(model: "sonnet", effort: "high"), models: models
        )
        #expect(sent.count == 3)
        store.loseComposerTransport(endpoint)
        #expect(sent.count == 3)
        #expect(store.pendingSessionControlsUpdates.isEmpty)
        #expect(store.sessionControlsUpdates[key] == nil)
        #expect(store.drafts[key].modelChoiceNotice == "Could not confirm model change. Check the session's current settings.")
    }

    @Test func connectionRejectsUnadmittedOrRetiredControlsUpdateWithoutWriting() async throws {
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: 28445)
        let url = try #require(endpoint.webSocketURL)
        let connection = RemiConnection(
            configuration: RemiConnectionConfiguration(url: url, clientVersion: "P3", clientId: "fixture"),
            identity: ClientIdentity(),
            stateHandler: { _ in },
            eventHandler: { _ in }
        )
        let request = SessionControlsUpdateRequest(
            id: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(),
            sessionId: session,
            model: "sonnet",
            effort: .set("high")
        )
        let target = SessionControlsUpdateTarget(
            endpoint: endpoint,
            socket: UUID(),
            binding: ComposerBinding(harness: "claude", harnessSessionID: "conv-1")
        )
        let permit = StructuredChatSendPermit()
        let result = await connection.sendSessionControlsUpdate(request, target: target, permit: permit)
        guard case .notInvoked = result else {
            Issue.record("Expected unadmitted connection to return .notInvoked without writing")
            return
        }
    }

    #if os(macOS)
    @Test func threadPickerHidesDefaultOptionShowsModeCopyAndHidesEmptyEfforts() async throws {
        let idlePicker = RemiComposerModelPicker(
            profileLabel: "Default profile",
            usage: nil,
            choices: .listed(models),
            selected: ComposerModelSelection(model: "haiku", effort: nil),
            mode: .thread,
            isWorking: false,
            appliedNextTurn: false,
            isUpdating: false,
            notice: nil,
            close: {},
            newSession: {}
        ) { _, _ in }
        let idleView = RenderedView(idlePicker, size: CGSize(width: 390, height: 430))
        defer { idleView.close() }
        try await idleView.settle()
        #expect(idleView.shows("Updates this session"))
        #expect(idleView.element("Use session model, Send without a model choice") == nil)
        #expect(!idleView.shows("Effort"))
        #expect(idleView.shows("Haiku"))

        let workingPicker = RemiComposerModelPicker(
            profileLabel: "Default profile",
            usage: nil,
            choices: .listed(models),
            selected: ComposerModelSelection(model: "opus", effort: "high"),
            mode: .thread,
            isWorking: true,
            appliedNextTurn: true,
            isUpdating: false,
            notice: "Too many model update requests.",
            close: {},
            newSession: {}
        ) { _, _ in }
        let workingView = RenderedView(workingPicker, size: CGSize(width: 390, height: 430))
        defer { workingView.close() }
        try await workingView.settle()
        #expect(workingView.shows("Applies to next turn"))
        #expect(workingView.shows("Too many model update requests."))
        #expect(workingView.shows("Effort"))
    }
    #endif
}
