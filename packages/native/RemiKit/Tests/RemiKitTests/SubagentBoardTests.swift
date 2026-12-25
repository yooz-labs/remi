import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// The Board's delegated workers (M2, `subagent_board`): decoding against the real golden
/// fixtures, the store's latch and request state driven through `MachineStore.receive`, and the
/// one display model both roots build. No socket: the store's DEBUG socket stand-in records the
/// request frames, the same pattern as `profileFrameSender`.
@MainActor
struct SubagentBoardTests {
    private static let endpoint = MachineEndpoint(host: "192.0.2.31", port: 28031)
    private static let authority = Data(repeating: 7, count: 32)

    private func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder().decode(type, from: FixtureConformanceTests.fixture(name))
    }

    /// A fixture with some of its top-level fields changed.
    private func decode<T: Decodable>(_ type: T.Type, _ name: String, _ change: (inout [String: Any]) -> Void) throws -> T {
        var payload = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture(name)) as? [String: Any])
        change(&payload)
        return try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: payload))
    }

    // MARK: decoding

    @Test func sessionRowsDecodeTheDelegationFields() throws {
        let list = try decode(SessionListResponse.self, "session_list_response_subagent")
        #expect(list.sessions.map(\.parentSessionId) == [nil, "fixture-parent-session-id", nil, nil])
        #expect(list.sessions.map(\.humanActive) == [nil, false, true, nil])
        #expect(list.sessions.map(\.isDelegatedWorker) == [false, true, true, false])
        // A legacy list has neither field.
        let legacy = try decode(SessionListResponse.self, "session_list_response")
        #expect(legacy.sessions.allSatisfy { !$0.isDelegatedWorker })
    }

    @Test func helloAckDecodesTheDelegationFields() throws {
        let ack = try decode(HelloAckMessage.self, "hello_ack_subagent")
        #expect(ack.parentSessionId == "fixture-parent-session-id")
        #expect(ack.humanActive == true)
        let legacy = try decode(HelloAckMessage.self, "hello_ack_legacy")
        #expect(legacy.parentSessionId == nil && legacy.humanActive == nil)
    }

    @Test func pushedMessagesDecode() throws {
        let state = try decode(SubagentSessionStateMessage.self, "subagent_session_state")
        #expect(state.parentSessionId == "fixture-parent-session-id" && state.humanActive == false)
        #expect(!state.clearsDelegation)
        #expect(try decode(SubagentSessionStateMessage.self, "subagent_session_state_cleared").clearsDelegation)

        let applied = try decode(SubagentControlResultMessage.self, "subagent_control_result")
        #expect(applied.knownOutcome == .applied && applied.humanActive == true)
        let refused = try decode(SubagentControlResultMessage.self, "subagent_control_result_refused")
        #expect(refused.knownOutcome == .refused && refused.humanActive == nil)
        // An outcome this app does not know is never read as success.
        let unknown = try decode(SubagentControlResultMessage.self, "subagent_control_result") { $0["outcome"] = "maybe" }
        #expect(unknown.knownOutcome == .uncertain)

        let attention = try decode(SubagentAttentionMessage.self, "subagent_attention")
        #expect(attention.knownReason == .permission && attention.eventId == "fixture-event-id")
        #expect(try decode(SubagentAttentionMessage.self, "subagent_attention") { $0["reason"] = "other" }.knownReason == nil)
    }

    @Test func controlRequestEncodesTheFixtureShape() throws {
        let request = SubagentControlRequestMessage(
            id: "fixture-request-id", timestamp: "2026-01-01T00:00:00.000Z",
            sessionId: "fixture-session-id", action: .takeOver)
        let sent = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? NSDictionary)
        let golden = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("subagent_control_request")) as? NSDictionary)
        #expect(sent == golden)
    }

    @Test func transcriptSenderDecodes() throws {
        let agent = try decode(TranscriptContentMessage.self, "transcript_content_agent")
        #expect(agent.sender == "agent" && agent.isFromDelegatingAgent)
        let legacy = try decode(TranscriptContentMessage.self, "transcript_content")
        #expect(legacy.sender == nil && !legacy.isFromDelegatingAgent)
    }

    @Test func helloOptsIntoTheBoardWire() {
        #expect(RemiConnection.helloCapabilities(advertiseNativeImages: false)
            == [HubCapability.chatAcceptance, .subagentBoard, .sessionControls, .sessionContextUsage].map(\.rawValue))
        #expect(RemiConnection.helloCapabilities(advertiseNativeImages: true).contains(HubCapability.subagentBoard.rawValue))
        #expect(SubagentBoard.capability == HubCapability.subagentBoard.rawValue)
    }

    // MARK: store fixtures

    /// A machine whose one daemon is attached to `attachedSession`, admitted with a signed Hello
    /// that lists `capabilities`, and whose list is the subagent fixture.
    private func admittedStore(
        attachedSession: String = "worker-visible-parent",
        capabilities: [String] = ["subagent_board"],
        signed: Bool = true
    ) throws -> (MachineStore, UUID) {
        let store = MachineStore(endpoints: [Self.endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        let generation = try #require(store.connectionGenerations[Self.endpoint])
        let ack = try decode(HelloAckMessage.self, "hello_ack_subagent") {
            $0["sessionId"] = attachedSession
            $0["capabilities"] = capabilities
            $0["attachState"] = "attached"
            $0.removeValue(forKey: "parentSessionId")
            $0.removeValue(forKey: "humanActive")
        }
        let key = signed ? Self.authority : nil
        store.ownedObserveParentHello(Self.endpoint, key: key)
        store.receive(.hello(ack, authorityPublicKey: key), from: Self.endpoint, generation: generation)
        store.receive(.sessions(try decode(SessionListResponse.self, "session_list_response_subagent")),
                      from: Self.endpoint, generation: generation)
        store.ownedSubagentSocket = UUID()
        return (store, generation)
    }

    private func machine(_ store: MachineStore) throws -> MachineState {
        try #require(store.machines.first)
    }

    private func row(_ store: MachineStore, _ id: String) throws -> DiscoverableSession {
        try #require(try machine(store).sessions.first { $0.sessionId == id })
    }

    private func availability(_ store: MachineStore, _ id: String = "worker-visible-parent") throws -> SubagentControlAvailability {
        store.subagentControlAvailability(machineID: try machine(store).id, sessionID: id)
    }

    /// The summary each root builds (`PhoneLiveRootView.allSessions`, `MacLiveRootView.sessionSummaries`).
    private func rootSummary(_ store: MachineStore, _ id: String) throws -> RemiSessionSummary {
        let machine = try machine(store)
        let session = try row(store, id)
        return RemiSessionSummary(
            id: session.sessionId, machineID: machine.id, machineName: machine.displayName,
            name: session.name ?? session.sessionId, harness: session.harness ?? "claude",
            project: "project", status: .idle, isLive: session.source == "daemon",
            acceptsTypedChat: session.acceptsChat,
            subagent: RemiSubagentPresentation(store: store, machine: machine, session: session),
            subagentAttention: RemiSubagentAttentionPresentation(store: store, machine: machine, session: session))
    }

    private func result(_ requestID: String, outcome: String, humanActive: Bool?,
                        session: String = "worker-visible-parent") throws -> SubagentControlResultMessage {
        try decode(SubagentControlResultMessage.self, "subagent_control_result") {
            $0["requestId"] = requestID
            $0["sessionId"] = session
            $0["outcome"] = outcome
            if let humanActive { $0["humanActive"] = humanActive } else { $0.removeValue(forKey: "humanActive") }
        }
    }

    private func state(_ session: String, parent: String?, humanActive: Bool?) throws -> SubagentSessionStateMessage {
        try decode(SubagentSessionStateMessage.self, "subagent_session_state") {
            $0["sessionId"] = session
            if let parent { $0["parentSessionId"] = parent } else { $0.removeValue(forKey: "parentSessionId") }
            if let humanActive { $0["humanActive"] = humanActive } else { $0.removeValue(forKey: "humanActive") }
        }
    }

    // MARK: badge

    @Test func aWorkerNamesItsVisibleParentOrFallsBack() throws {
        let (store, _) = try admittedStore()
        defer { store.stop() }
        let visible = try #require(try rootSummary(store, "worker-visible-parent").subagent)
        #expect(visible.badgeText == "Delegated by fixture-host/fixture-project/main")
        #expect(visible.parentSessionID == "fixture-parent-session-id")
        #expect(visible.holderText == "Agent driving")
        let hidden = try #require(try rootSummary(store, "worker-hidden-parent").subagent)
        #expect(hidden.badgeText == RemiSubagentPresentation.fallbackBadge)
        #expect(hidden.parentSessionID == nil)
        #expect(hidden.holderText == "You have it")
        #expect(try rootSummary(store, "ordinary-session").subagent == nil)
        #expect(try rootSummary(store, "fixture-parent-session-id").subagent == nil)
        // The worker stays a normal openable live tile with its composer.
        #expect(try rootSummary(store, "worker-visible-parent").hasComposer)
    }

    @Test func aParentNameIsEscaped() {
        let badge = RemiSubagentPresentation(parentName: "lead\u{202E}txt", humanActive: false)
        #expect(!badge.badgeText.contains("\u{202E}"))
    }

    // MARK: control availability

    @Test func onlyTheSignedAttachedRouteOffersTheControl() throws {
        let (store, _) = try admittedStore()
        defer { store.stop() }
        #expect(try availability(store) == .available(.takeOver))
        // Attached to the visible worker, so the hidden-parent worker's control is read-only.
        #expect(try availability(store, "worker-hidden-parent") == .readOnly(.handBack, reason: SubagentControlCopy.notAttached))
        #expect(try availability(store, "ordinary-session") == .notDelegated)
    }

    @Test func anOlderOrUnsignedDaemonIsReadOnly() throws {
        let (older, _) = try admittedStore(capabilities: [])
        defer { older.stop() }
        #expect(try availability(older) == .readOnly(.takeOver, reason: SubagentControlCopy.olderDaemon))
        let (unsigned, _) = try admittedStore(signed: false)
        defer { unsigned.stop() }
        #expect(try availability(unsigned) == .readOnly(.takeOver, reason: SubagentControlCopy.unsigned))
    }

    @Test func anOfflineMachineIsReadOnly() throws {
        let (store, _) = try admittedStore()
        store.stop()
        if case .readOnly(.takeOver, let reason) = try availability(store) {
            #expect(reason == SubagentControlCopy.offline)
        } else {
            Issue.record("expected a read-only control while offline")
        }
    }

    // MARK: take over and hand back

    @Test func takeOverThenHandBack() async throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let socket = try #require(store.ownedSubagentSocket)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        let takeOver = try #require(store.ownedSubagentRequests.last)
        #expect(takeOver.action == .takeOver && takeOver.sessionId == "worker-visible-parent")
        #expect(try availability(store) == .pending(.takeOver))
        #expect(try rootSummary(store, "worker-visible-parent").subagent?.controlEnabled == false)
        // Disabled while pending: a second tap sends nothing.
        #expect(!(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver)))
        #expect(store.ownedSubagentRequests.count == 1)

        store.receive(.subagentControlResult(try result(takeOver.id, outcome: "applied", humanActive: true), chatOrigin: socket),
                      from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == true)
        #expect(try availability(store) == .available(.handBack))

        // A refused hand back leaves the latch and says so, without blocking.
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .handBack))
        let handBack = try #require(store.ownedSubagentRequests.last)
        store.receive(.subagentControlResult(try result(handBack.id, outcome: "refused", humanActive: nil), chatOrigin: socket),
                      from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == true)
        #expect(store.subagentControlNotice(machineID: machineID, sessionID: "worker-visible-parent") == SubagentControlCopy.refused)
        #expect(try rootSummary(store, "worker-visible-parent").subagent?.notice == SubagentControlCopy.refused)
        #expect(try availability(store) == .available(.handBack))
        #expect(store.ownedSubagentRefreshes.isEmpty)
    }

    @Test func aStaleActionSendsNothing() async throws {
        let (store, _) = try admittedStore()
        defer { store.stop() }
        // The person saw Hand back, but the worker is no longer held: nothing goes out.
        #expect(!(await store.requestSubagentControl(machineID: try machine(store).id, sessionID: "worker-visible-parent", action: .handBack)))
        #expect(store.ownedSubagentRequests.isEmpty)
    }

    @Test func uncertainReadsAgainAndNeverRetries() async throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let socket = try #require(store.ownedSubagentSocket)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        let request = try #require(store.ownedSubagentRequests.last)
        store.receive(.subagentControlResult(try result(request.id, outcome: "uncertain", humanActive: nil), chatOrigin: socket),
                      from: Self.endpoint, generation: generation)
        let key = store.sessionKey(machineID: machineID, sessionID: "worker-visible-parent")
        #expect(store.ownedSubagentRefreshes == [key])
        #expect(store.ownedSubagentRequests.count == 1)
        #expect(store.subagentControlNotice(machineID: machineID, sessionID: "worker-visible-parent") == SubagentControlCopy.uncertain)
        #expect(try row(store, "worker-visible-parent").humanActive == false)
        #expect(try availability(store) == .available(.takeOver))
    }

    @Test func aTimeoutReadsAgainAndNeverRetries() async throws {
        let (store, _) = try admittedStore()
        defer { store.stop() }
        store.subagentControlTimeout = .milliseconds(30)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        try await Task.sleep(for: .milliseconds(300))
        // No longer pending (the unreachable test address may have taken the machine offline).
        let after = try availability(store)
        #expect(after.action == .takeOver)
        #expect(after != .pending(.takeOver))
        #expect(store.ownedSubagentRefreshes.count == 1)
        #expect(store.ownedSubagentRequests.count == 1)
    }

    /// The worker's ack again on the same route, as a daemon readiness refresh or a new socket sends it.
    private func workerAck(attachState: String? = "attached", session: String = "worker-visible-parent") throws -> HelloAckMessage {
        try decode(HelloAckMessage.self, "hello_ack_subagent") {
            $0["sessionId"] = session
            $0["capabilities"] = ["subagent_board"]
            $0["humanActive"] = false
            if let attachState { $0["attachState"] = attachState } else { $0.removeValue(forKey: "attachState") }
        }
    }

    @Test func aReadinessRefreshKeepsTheRequestInFlight() async throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let socket = try #require(store.ownedSubagentSocket)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        let request = try #require(store.ownedSubagentRequests.last)
        // Another hello_ack on the same socket while the request is queued at the daemon.
        store.ownedObserveParentHello(Self.endpoint, key: Self.authority)
        store.receive(.hello(try workerAck(), authorityPublicKey: Self.authority), from: Self.endpoint, generation: generation)
        #expect(try availability(store) == .pending(.takeOver))
        #expect(store.ownedSubagentRefreshes.isEmpty)
        // The control stays disabled, and the valid result still applies.
        #expect(!(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver)))
        store.receive(.subagentControlResult(try result(request.id, outcome: "applied", humanActive: true), chatOrigin: socket),
                      from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == true)
        #expect(try availability(store) == .available(.handBack))
    }

    @Test func aGenuineReconnectLosesTheRequest() async throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let socket = try #require(store.ownedSubagentSocket)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        let request = try #require(store.ownedSubagentRequests.last)
        // The socket closed and the connection dials again.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.endpoint, generation: generation)
        #expect(store.ownedSubagentRefreshes.count == 1)
        #expect(try availability(store) != .pending(.takeOver))
        // A new socket is admitted; the old socket's late result settles nothing.
        store.receive(.connected(sessionId: "worker-visible-parent"), from: Self.endpoint, generation: generation)
        store.ownedObserveParentHello(Self.endpoint, key: Self.authority)
        store.receive(.hello(try workerAck(), authorityPublicKey: Self.authority), from: Self.endpoint, generation: generation)
        store.receive(.subagentControlResult(try result(request.id, outcome: "applied", humanActive: true), chatOrigin: socket),
                      from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == false)
        #expect(try availability(store) == .available(.takeOver))
    }

    @Test func onlyACurrentAttachmentOffersTheControl() throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        #expect(try availability(store) == .available(.takeOver))
        let hello = { (ack: HelloAckMessage) in
            store.ownedObserveParentHello(Self.endpoint, key: Self.authority)
            store.receive(.hello(ack, authorityPublicKey: Self.authority), from: Self.endpoint, generation: generation)
        }
        // A query ack and a queued attach name the worker without attaching it.
        hello(try workerAck(attachState: nil))
        #expect(try availability(store) == .readOnly(.takeOver, reason: SubagentControlCopy.notAttached))
        hello(try workerAck(attachState: "queued"))
        #expect(try availability(store) == .readOnly(.takeOver, reason: SubagentControlCopy.notAttached))
        hello(try workerAck())
        #expect(try availability(store) == .available(.takeOver))
        // The route now attaches another session.
        hello(try workerAck(session: "ordinary-session"))
        #expect(try availability(store) == .readOnly(.takeOver, reason: SubagentControlCopy.notAttached))
        hello(try workerAck())
        #expect(try availability(store) == .available(.takeOver))
        // The session ends under the socket.
        let ended = try decode(ErrorMessage.self, "error") {
            $0["code"] = "SESSION_ENDED"
            $0["message"] = "Session ended"
        }
        store.receive(.error(ended), from: Self.endpoint, generation: generation)
        #expect(try availability(store) == .readOnly(.takeOver, reason: SubagentControlCopy.notAttached))
        // A session_update that reports the session ended does the same.
        hello(try workerAck())
        #expect(try availability(store) == .available(.takeOver))
        let update = try decode(SessionUpdateMessage.self, "session_update") {
            var session = $0["session"] as? [String: Any] ?? [:]
            session["id"] = "worker-visible-parent"
            session["endedAt"] = "2026-12-15T23:00:00.000Z"
            $0["session"] = session
        }
        store.receive(.sessionUpdate(update), from: Self.endpoint, generation: generation)
        #expect(try availability(store) == .readOnly(.takeOver, reason: SubagentControlCopy.notAttached))
        // Another client detached the session: the daemon tells this socket, which stays open.
        hello(try workerAck())
        #expect(try availability(store) == .available(.takeOver))
        let failed = try decode(DetachSessionAckMessage.self, "detach_session_ack") {
            $0["sessionId"] = "worker-visible-parent"
            $0["success"] = false
        }
        store.receive(.detachSessionAck(failed), from: Self.endpoint, generation: generation)
        #expect(try availability(store) == .available(.takeOver))
        let detached = try decode(DetachSessionAckMessage.self, "detach_session_ack") {
            $0["sessionId"] = "worker-visible-parent"
        }
        store.receive(.detachSessionAck(detached), from: Self.endpoint, generation: generation)
        #expect(try availability(store) == .readOnly(.takeOver, reason: SubagentControlCopy.notAttached))
    }

    @Test func resultsFromAnotherSocketOrGenerationAreIgnored() async throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let socket = try #require(store.ownedSubagentSocket)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        let request = try #require(store.ownedSubagentRequests.last)
        let applied = try result(request.id, outcome: "applied", humanActive: true)
        store.receive(.subagentControlResult(applied, chatOrigin: UUID()), from: Self.endpoint, generation: generation)
        store.receive(.subagentControlResult(applied, chatOrigin: nil), from: Self.endpoint, generation: generation)
        store.receive(.subagentControlResult(applied, chatOrigin: socket), from: Self.endpoint, generation: UUID())
        #expect(try availability(store) == .pending(.takeOver))
        #expect(try row(store, "worker-visible-parent").humanActive == false)
        // A pushed state from an older generation changes nothing either.
        store.receive(.subagentSessionState(try state("worker-visible-parent", parent: nil, humanActive: nil)),
                      from: Self.endpoint, generation: UUID())
        #expect(try row(store, "worker-visible-parent").isDelegatedWorker)
    }

    @Test func aLateResultNeverOverwritesNewerState() async throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let socket = try #require(store.ownedSubagentSocket)
        let machineID = try machine(store).id
        #expect(await store.requestSubagentControl(machineID: machineID, sessionID: "worker-visible-parent", action: .takeOver))
        let request = try #require(store.ownedSubagentRequests.last)
        // The daemon pushed the takeover, then someone handed the worker back, before the result.
        for humanActive in [true, false] {
            store.receive(.subagentSessionState(try state("worker-visible-parent", parent: "fixture-parent-session-id",
                                                          humanActive: humanActive)),
                          from: Self.endpoint, generation: generation)
        }
        store.receive(.subagentControlResult(try result(request.id, outcome: "applied", humanActive: true), chatOrigin: socket),
                      from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == false)
        #expect(try availability(store) == .available(.takeOver))
    }

    // MARK: cleared state

    @Test func aClearedStateRemovesTheBadgeAndControl() throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let cleared = try decode(SubagentSessionStateMessage.self, "subagent_session_state_cleared") {
            $0["sessionId"] = "worker-visible-parent"
        }
        store.receive(.subagentSessionState(cleared), from: Self.endpoint, generation: generation)
        #expect(!(try row(store, "worker-visible-parent").isDelegatedWorker))
        #expect(try rootSummary(store, "worker-visible-parent").subagent == nil)
        #expect(try availability(store) == .notDelegated)
        // A bind arrives again by push.
        store.receive(.subagentSessionState(try state("worker-visible-parent", parent: "fixture-parent-session-id", humanActive: true)),
                      from: Self.endpoint, generation: generation)
        #expect(try availability(store) == .available(.handBack))
    }

    @Test func aCompleteSnapshotClearsStaleFields() throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        // The worker's own daemon lists it without the fields: the delegation ended.
        var list = try decode(SessionListResponse.self, "session_list_response_subagent")
        list = try decode(SessionListResponse.self, "session_list_response_subagent") { payload in
            var sessions = payload["sessions"] as? [[String: Any]] ?? []
            sessions[1].removeValue(forKey: "parentSessionId")
            sessions[1].removeValue(forKey: "humanActive")
            // A non-daemon entry for the hidden-parent worker keeps what is known.
            sessions[2]["source"] = "transcript"
            sessions[2].removeValue(forKey: "humanActive")
            payload["sessions"] = sessions
        }
        store.receive(.sessions(list), from: Self.endpoint, generation: generation)
        #expect(!(try row(store, "worker-visible-parent").isDelegatedWorker))
        #expect(try row(store, "worker-hidden-parent").humanActive == true)
        // A list from that route that no longer names the worker as a daemon session clears it.
        store.receive(.sessions(try decode(SessionListResponse.self, "session_list_response_subagent") { payload in
            payload["sessions"] = []
        }), from: Self.endpoint, generation: generation)
        #expect(!(try row(store, "worker-hidden-parent").isDelegatedWorker))
    }

    @Test func aSessionAckStatesTheDelegation() throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let ack = try decode(HelloAckMessage.self, "hello_ack_subagent") {
            $0["sessionId"] = "worker-visible-parent"
            $0["capabilities"] = ["subagent_board"]
        }
        store.ownedObserveParentHello(Self.endpoint, key: Self.authority)
        store.receive(.hello(ack, authorityPublicKey: Self.authority), from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == true)
        // An ack from a daemon without the capability says nothing about delegation.
        let legacy = try decode(HelloAckMessage.self, "hello_ack_subagent") {
            $0["sessionId"] = "worker-visible-parent"
            $0.removeValue(forKey: "parentSessionId")
            $0.removeValue(forKey: "humanActive")
        }
        store.receive(.hello(legacy, authorityPublicKey: Self.authority), from: Self.endpoint, generation: generation)
        #expect(try row(store, "worker-visible-parent").humanActive == true)
    }

    // MARK: attention

    @Test func attentionShowsOncePerEvent() throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let machineID = try machine(store).id
        let attention = try decode(SubagentAttentionMessage.self, "subagent_attention") {
            $0["sessionId"] = "worker-visible-parent"
        }
        store.receive(.subagentAttention(attention), from: Self.endpoint, generation: generation)
        let shown = try #require(try rootSummary(store, "fixture-parent-session-id").subagentAttention)
        #expect(shown.text == "fixture-host/fixture-project/main asks for permission")
        #expect(shown.workerSessionID == "worker-visible-parent")
        store.acknowledgeSubagentAttention(machineID: machineID, sessionID: "fixture-parent-session-id")
        #expect(try rootSummary(store, "fixture-parent-session-id").subagentAttention == nil)
        // The same event again is not shown again.
        store.receive(.subagentAttention(attention), from: Self.endpoint, generation: generation)
        #expect(store.subagentAttention(machineID: machineID, sessionID: "fixture-parent-session-id") == nil)
        // A new event is.
        let next = try decode(SubagentAttentionMessage.self, "subagent_attention") {
            $0["eventId"] = "fixture-event-2"
            $0["reason"] = "completed"
        }
        store.receive(.subagentAttention(next), from: Self.endpoint, generation: generation)
        #expect(store.subagentAttention(machineID: machineID, sessionID: "fixture-parent-session-id")?.reason == .completed)
    }

    @Test func theAttentionLogIsBounded() {
        var log = SubagentAttentionEventLog()
        var inserted = 0
        for index in 0..<(SubagentAttentionEventLog.limit + 10) where log.insert("e\(index)") { inserted += 1 }
        #expect(inserted == SubagentAttentionEventLog.limit + 10)
        #expect(log.count == SubagentAttentionEventLog.limit)
        let repeated = log.insert("e\(SubagentAttentionEventLog.limit + 9)")
        #expect(!repeated)
        // The oldest were forgotten first.
        let forgotten = log.insert("e0")
        #expect(forgotten)
    }

    // MARK: transcript attribution

    @Test func anAgentRowIsAttributedInTheSharedModel() throws {
        let delivered = try decode(TranscriptContentMessage.self, "transcript_content_agent")
        #expect(RemiTranscriptEntry(transcript: delivered) == .delegated(
            id: "remi-agent-fixture-entry", text: "Run the failing test again",
            attribution: RemiInputAttribution(submittedOnly: false)))
        let plain = RemiInputAttribution(submittedOnly: false)
        #expect(plain.label == "agent" && plain.accessibilityLabel == "Sent by the delegating agent")

        // Typed into a Claude PTY only: submitted, not confirmed.
        let sent = try decode(TranscriptContentMessage.self, "transcript_content_agent") { payload in
            var message = payload["message"] as? [String: Any] ?? [:]
            message["state"] = "sent"
            payload["message"] = message
        }
        guard case .delegated(_, _, let attribution)? = RemiTranscriptEntry(transcript: sent) else {
            Issue.record("expected an attributed row"); return
        }
        #expect(attribution.submittedOnly)
        #expect(attribution.label == "agent · submitted")
        #expect(attribution.accessibilityLabel == "Submitted by the delegating agent; not yet confirmed")
    }

    @Test func noSenderRendersAsBefore() throws {
        let human = try decode(TranscriptContentMessage.self, "transcript_content_agent") {
            $0.removeValue(forKey: "sender")
            $0["entryUuid"] = "human-entry"
        }
        #expect(RemiTranscriptEntry(transcript: human) == .user(id: "human-entry", text: "Run the failing test again"))
        let marked = try decode(TranscriptContentMessage.self, "transcript_content_agent") {
            $0["sender"] = "human"
            $0["entryUuid"] = "human-entry"
        }
        #expect(RemiTranscriptEntry(transcript: marked) == .user(id: "human-entry", text: "Run the failing test again"))
    }

    /// Identical parent and human text stays two entries, and an agent row replayed on load is one,
    /// in the conversation and in the tile feed, which both read the same display model.
    @Test func identityIsTheEntryNotTheText() throws {
        let (store, generation) = try admittedStore()
        defer { store.stop() }
        let agent = try decode(TranscriptContentMessage.self, "transcript_content_agent") {
            $0["sessionId"] = "worker-visible-parent"
        }
        let human = try decode(TranscriptContentMessage.self, "transcript_content_agent") {
            $0["sessionId"] = "worker-visible-parent"
            $0["entryUuid"] = "human-entry"
            $0.removeValue(forKey: "sender")
        }
        for message in [agent, human, agent] {
            store.receive(.transcript(message), from: Self.endpoint, generation: generation)
        }
        let key = store.sessionKey(machineID: try machine(store).id, sessionID: "worker-visible-parent")
        let rows = (store.transcriptsBySession[key]?.entries ?? []).compactMap(RemiTranscriptEntry.init(transcript:))
        let agentRow = RemiTranscriptEntry.delegated(
            id: "remi-agent-fixture-entry", text: "Run the failing test again",
            attribution: RemiInputAttribution(submittedOnly: false))
        let humanRow = RemiTranscriptEntry.user(id: "human-entry", text: "Run the failing test again")
        #expect(rows == [agentRow, humanRow] || rows == [humanRow, agentRow])
        // The tile feed is a suffix of the same entries and keeps the attribution through escaping.
        let feed = RemiBoardOrder.feed(rows, size: .regular).map { $0.escapedForDisplay }
        let feedIDs = feed.map { $0.id }.sorted()
        #expect(feedIDs == ["human-entry", "remi-agent-fixture-entry"])
        let feedHasAgentRow = feed.contains(agentRow)
        #expect(feedHasAgentRow)
    }
}
