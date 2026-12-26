import CryptoKit
import Darwin
import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

@MainActor
@Suite(.serialized)
struct LosslessReconnectTests {
    private final class SendRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var sessionIDs: [String] = []

        func record(_ sessionID: String) {
            lock.lock()
            sessionIDs.append(sessionID)
            lock.unlock()
        }

        var recorded: [String] {
            lock.lock()
            defer { lock.unlock() }
            return sessionIDs
        }
    }

    private func listener() throws -> (Int32, Int) {
        let descriptor = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw CocoaError(.fileReadUnknown) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, Darwin.listen(descriptor, 8) == 0 else {
            Darwin.close(descriptor)
            throw CocoaError(.fileReadUnknown)
        }
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(descriptor, $0, &size)
            }
        }
        return (descriptor, Int(UInt16(bigEndian: address.sin_port)))
    }

    private func entry(
        sessionID: String,
        id: String,
        text: String,
        role: String = "assistant",
        createdAt: Date = Date()
    ) throws -> TranscriptContentMessage {
        var payload = try #require(
            try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("transcript_content")) as? [String: Any]
        )
        payload["sessionId"] = sessionID
        payload["entryUuid"] = id
        payload["role"] = role
        payload["content"] = text
        if var message = payload["message"] as? [String: Any] {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            message["createdAt"] = formatter.string(from: createdAt)
            payload["message"] = message
        }
        return try JSONDecoder().decode(
            TranscriptContentMessage.self,
            from: JSONSerialization.data(withJSONObject: payload)
        )
    }

    private func complete(sessionID: String, store: MachineStore, machineID: String) throws -> TranscriptLoadCompleteMessage {
        var payload = try #require(
            try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("transcript_load_complete")) as? [String: Any]
        )
        payload["sessionId"] = sessionID
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        payload["requestId"] = try #require(store.transcriptLoadTimers[key]?.requestID)
        return try JSONDecoder().decode(
            TranscriptLoadCompleteMessage.self,
            from: JSONSerialization.data(withJSONObject: payload)
        )
    }

    private func listResponse(
        ids: [String],
        source: String = "daemon",
        ports: [Int] = [],
        machine: [String: Any]? = nil
    ) throws -> SessionListResponse {
        var payload = try #require(
            try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("session_list_response")) as? [String: Any]
        )
        let template = try #require((payload["sessions"] as? [[String: Any]])?.first)
        payload["sessions"] = ids.enumerated().map { index, id -> [String: Any] in
            var item = template
            item["sessionId"] = id
            item["source"] = source
            item["projectPath"] = String(format: "/tmp/session-%04d", index)
            return item
        }
        payload["daemonPorts"] = ports
        if let machine { payload["machine"] = machine }
        return try JSONDecoder().decode(
            SessionListResponse.self,
            from: JSONSerialization.data(withJSONObject: payload)
        )
    }

    private func helloAck(
        capabilities: [String]? = nil,
        attachState: String? = "attached",
        machine: [String: Any]? = nil
    ) throws -> HelloAckMessage {
        var payload = try #require(
            try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("hello_ack_legacy")) as? [String: Any]
        )
        if let capabilities {
            payload["protocolVersion"] = 1
            payload["capabilities"] = capabilities
        }
        if let attachState { payload["attachState"] = attachState }
        if let machine { payload["machine"] = machine }
        return try JSONDecoder().decode(
            HelloAckMessage.self,
            from: JSONSerialization.data(withJSONObject: payload)
        )
    }

    private func questionMessage(sessionID: String, questionID: String) throws -> QuestionMessage {
        var payload = try #require(
            try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("question")) as? [String: Any]
        )
        payload["sessionId"] = sessionID
        var question = try #require(payload["question"] as? [String: Any])
        question["id"] = questionID
        payload["question"] = question
        return try JSONDecoder().decode(
            QuestionMessage.self,
            from: JSONSerialization.data(withJSONObject: payload)
        )
    }

    private func questionSnapshot(sessionID: String, questionIDs: [String]) throws -> QuestionSnapshotMessage {
        let object: [String: Any] = [
            "type": "question_snapshot",
            "id": UUID().uuidString.lowercased(),
            "timestamp": "2026-12-10T12:00:00Z",
            "sessionId": sessionID,
            "questionIds": questionIDs,
        ]
        return try JSONDecoder().decode(
            QuestionSnapshotMessage.self,
            from: JSONSerialization.data(withJSONObject: object)
        )
    }

    private func sessionViews(sessionID: String, agents: [(id: String, type: String, active: Bool)]) throws -> SessionViewsMessage {
        let object: [String: Any] = [
            "type": "session_views",
            "id": UUID().uuidString.lowercased(),
            "timestamp": "2026-12-10T12:00:00Z",
            "sessionId": sessionID,
            "subagents": agents.map { [
                "agentId": $0.id,
                "agentType": $0.type,
                "active": $0.active,
            ] },
        ]
        return try JSONDecoder().decode(
            SessionViewsMessage.self,
            from: JSONSerialization.data(withJSONObject: object)
        )
    }

    private func errorMessage(details: [String: Any]) throws -> ErrorMessage {
        var payload = try #require(
            try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("error")) as? [String: Any]
        )
        payload["details"] = details
        return try JSONDecoder().decode(
            ErrorMessage.self,
            from: JSONSerialization.data(withJSONObject: payload)
        )
    }

    private func waitForRecorder(_ recorder: SendRecorder, count: Int) async {
        for _ in 0..<200 where recorder.recorded.count < count {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    private func waitUntil(
        timeout: Duration = .seconds(2),
        _ condition: @MainActor () -> Bool
    ) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while !condition(), ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        return condition()
    }

    @Test func retireForegroundCancelsTimersSettlesPendingAnswersAndPreservesTranscripts() async throws {
        let socket = try listener()
        defer { Darwin.close(socket.0) }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let pin = try RelayMachinePin(relayURL: "wss://127.0.0.1:\(socket.1)", machinePublicKey: RelayCrypto.b64(key))
        let relay = MachineEndpoint(host: "127.0.0.1", port: socket.1, relayPin: pin)
        let profile = MachineRouteProfile(
            machineID: machineID,
            routes: [relay],
            connectionPreference: .relayOnly,
            machinePublicKey: RelayCrypto.b64(key)
        )
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedTranscriptSend = { _ in }
        store.transcriptLoadTimeoutOverride = .milliseconds(120)
        store.start()
        defer { store.stop() }

        let root = try #require(store.machines.first?.endpoint)
        let generation = try #require(store.connectionGenerations[root])
        let sid = "session-retire-test"
        store.receive(.connected(sessionId: nil), from: root, generation: generation)
        store.receive(.hello(try helloAck(), authorityPublicKey: key), from: root, generation: generation)
        store.receive(.sessions(try listResponse(ids: [sid])), from: root, generation: generation)

        let storeMachineID = try #require(store.machines.first?.id)
        let sessionKey = MachineSessionKey(machineID: storeMachineID, sessionID: sid)

        store.loadTranscript(machineID: storeMachineID, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "first")), from: root, generation: generation)
        store.receive(.transcript(try entry(sessionID: sid, id: "u2", text: "second")), from: root, generation: generation)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: storeMachineID)), from: root, generation: generation)
        #expect(store.transcriptsBySession[sessionKey]?.map(\.entryUuid) == ["u1", "u2"])

        let question = try questionMessage(sessionID: sid, questionID: "q-retire")
        store.receive(.question(question), from: root, generation: generation)
        store.answer(machineID: storeMachineID, sessionId: sid, questionId: "q-retire", answer: "yes")
        #expect(store.ownedPendingAnswerCount == 1)

        // Start a second load and stage partial replay, then suspend before completion.
        store.loadTranscript(machineID: storeMachineID, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "u3", text: "partial-staged")), from: root, generation: generation)
        #expect(store.isLoadingTranscript(machineID: storeMachineID, sessionID: sid))
        #expect(store.hasStagedTranscript(for: sessionKey))
        #expect(store.ownedTranscriptLoadTimerCount == 1)
        #expect(store.ownedTranscriptKeyByRequestCount == 1)
        #expect(store.ownedTranscriptLoadStartedOnCount == 1)

        store.suspendForegroundConnections()

        #expect(store.ownedPendingAnswerCount == 0)
        #expect(store.latestOperationError == "Answer delivery is uncertain. Check the session before trying again.")
        #expect(store.ownedTranscriptLoadTimerCount == 0)
        #expect(store.ownedTranscriptKeyByRequestCount == 0)
        #expect(!store.isLoadingTranscript(machineID: storeMachineID, sessionID: sid))
        #expect(!store.hasStagedTranscript(for: sessionKey))
        #expect(store.ownedTranscriptLoadStartedOnCount == 0)
        #expect(store.ownedTranscriptLoadedOnCount == 0)
        #expect(store.routeBySession.isEmpty)
        #expect(store.transcriptRouteGenerations.isEmpty)
        #expect(store.transcriptsBySession[sessionKey]?.map(\.entryUuid) == ["u1", "u2"])

        // Cancelled timer must not fire later and publish staged entries.
        try await Task.sleep(for: .milliseconds(220))
        #expect(store.transcriptsBySession[sessionKey]?.map(\.entryUuid) == ["u1", "u2"])
    }

    @Test func retireForegroundInvalidatesDirectAuthoritiesFencesChildrenAndDeferred() async throws {
        let hub = try listener()
        let childA = try listener()
        let childB = try listener()
        defer {
            Darwin.close(hub.0)
            Darwin.close(childA.0)
            Darwin.close(childB.0)
        }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let initialRoot = MachineEndpoint(host: "127.0.0.1", port: hub.1)
        let profile = MachineRouteProfile(machineID: machineID, routes: [initialRoot], machinePublicKey: RelayCrypto.b64(key))
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        defer { store.stop() }

        let root = try #require(store.machines.first?.endpoint)
        let generation = try #require(store.connectionGenerations[root])
        let descriptor: [String: Any] = [
            "id": machineID,
            "name": "Direct Hub",
            "platform": "darwin",
            "remiVersion": "0.9.0",
            "harnesses": ["claude"],
            "capabilities": [],
        ]
        store.ownedObserveParentHello(root, key: key)
        store.receive(.connected(sessionId: nil), from: root, generation: generation)
        store.receive(.hello(try helloAck(machine: descriptor), authorityPublicKey: key), from: root, generation: generation)
        store.receive(.sessions(try listResponse(ids: [], ports: [childA.1], machine: descriptor)), from: root, generation: generation)

        let childEndpointA = root.sessionChild(port: childA.1)
        let fence = try #require(store.ownedChildSigningFence(for: childEndpointA))
        #expect(try fence.withSigning { true })
        #expect(store.ownedDirectParentAuthorityCount == 1)
        #expect(store.ownedDirectParentHelloFenceCount == 1)
        #expect(store.ownedDirectChildOwnerCount == 1)

        // Put parent fence back into waiting so childB enters deferredDirectChildren.
        store.ownedResetParentHello(root)
        store.receive(.sessions(try listResponse(ids: [], ports: [childB.1], machine: descriptor)), from: root, generation: generation)
        #expect(store.ownedDeferredDirectChildrenCount == 1)

        await store.suspendForegroundConnectionsAndDrain()

        #expect(store.ownedDirectParentAuthorityCount == 0)
        #expect(store.ownedDirectParentHelloFenceCount == 0)
        #expect(store.ownedDirectChildOwnerCount == 0)
        #expect(store.ownedDeferredDirectChildrenCount == 0)
        #expect(store.latestOperationError == nil)
        #expect(throws: RelayFailure.self) {
            _ = try fence.withSigning { true }
        }
    }

    @Test func interruptedReplayDoesNotScrambleAndEmptyLiveSessionMarksLoaded() async throws {
        let fixture = try SessionAddressingTests().twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let sid = fixture.sessionID
        let recorder = SendRecorder()
        store.ownedTranscriptSend = { recorder.record($0.sessionId) }
        store.transcriptLoadTimeoutOverride = .milliseconds(60)
        let route = fixture.routes[0]
        let firstGeneration = try #require(store.connectionGenerations[route])
        store.receive(.sessions(try listResponse(ids: [sid, "empty-live"])), from: route, generation: firstGeneration)

        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "one")), from: route, generation: firstGeneration)
        store.receive(.transcript(try entry(sessionID: sid, id: "u2", text: "two")), from: route, generation: firstGeneration)
        store.receive(.transcript(try entry(sessionID: sid, id: "u3", text: "three")), from: route, generation: firstGeneration)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: firstGeneration)
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == ["u1", "u2", "u3"])

        // 1. Timed-out incomplete replay after [u1, u2] must NOT scramble [u1, u2, u3] to [u3, u1, u2].
        store.ownedReplaceConnectionGeneration(route)
        let secondGeneration = try #require(store.connectionGenerations[route])
        store.receive(.sessions(try listResponse(ids: [sid, "empty-live"])), from: route, generation: secondGeneration)
        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "one-updated")), from: route, generation: secondGeneration)
        store.receive(.transcript(try entry(sessionID: sid, id: "u2", text: "two-updated")), from: route, generation: secondGeneration)

        let timedOut = await waitUntil { !store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid) }
        #expect(timedOut)
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == ["u1", "u2", "u3"])
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["one-updated", "two-updated", "three"])

        // Incomplete load must NOT mark transcriptLoadedOn, so retry runs on the same healthy generation.
        let retryReq = try #require(store.loadTranscript(machineID: fixture.ids.a, sessionId: sid))
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "one-err")), from: route, generation: secondGeneration)
        store.receive(.error(try errorMessage(details: ["requestId": retryReq])), from: route, generation: secondGeneration)
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == ["u1", "u2", "u3"])
        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid), "incomplete load leaves transcriptLoadedOn unset")

        // 2. Completed replay with [u1, u2, u3, u4] renders [u1, u2, u3, u4] without duplicates.
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "one-final")), from: route, generation: secondGeneration)
        store.receive(.transcript(try entry(sessionID: sid, id: "u2", text: "two-final")), from: route, generation: secondGeneration)
        store.receive(.transcript(try entry(sessionID: sid, id: "u3", text: "three-final")), from: route, generation: secondGeneration)
        store.receive(.transcript(try entry(sessionID: sid, id: "u4", text: "four-final")), from: route, generation: secondGeneration)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: secondGeneration)
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == ["u1", "u2", "u3", "u4"])
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["one-final", "two-final", "three-final", "four-final"])
        #expect(!store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))

        await waitForRecorder(recorder, count: 4)

        // 3. Completed replay with staged == nil sets transcriptLoadedOn for an empty live session.
        let emptyKey = MachineSessionKey(machineID: fixture.ids.a, sessionID: "empty-live")
        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: "empty-live"))
        await waitForRecorder(recorder, count: 5)
        store.receive(.transcriptComplete(try complete(sessionID: "empty-live", store: store, machineID: fixture.ids.a)), from: route, generation: secondGeneration)
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "empty-live"))
        #expect(store.transcriptsBySession[emptyKey] == nil)
        #expect(!store.ensureTranscript(machineID: fixture.ids.a, sessionId: "empty-live"))
        // Trigger an explicit reload on `sid` and wait for it so any async send tasks flush without fixed sleep.
        _ = store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        await waitForRecorder(recorder, count: 6)
        #expect(recorder.recorded.filter { $0 == "empty-live" }.count == 1)
    }

    @Test func completedReplayCorrectsOrderWhenLiveEntryArrivedAheadOfReplay() throws {
        let fixture = try SessionAddressingTests().twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let route = fixture.routes[0]
        let generation = try #require(store.connectionGenerations[route])
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)

        // Live entry u3 arrives before transcript_load_request starts.
        store.receive(.transcript(try entry(sessionID: sid, id: "u3", text: "live-three")), from: route, generation: generation)
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == ["u3"])

        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        for (id, text) in [("u1", "one"), ("u2", "two"), ("u3", "three"), ("u4", "four")] {
            store.receive(.transcript(try entry(sessionID: sid, id: id, text: text)), from: route, generation: generation)
        }
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: generation)

        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == ["u1", "u2", "u3", "u4"])
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["one", "two", "three", "four"])
    }

    @Test func orderedTranscriptUpdateInPlacePreservesOrderAndAppendsUnseen() throws {
        let m1 = try entry(sessionID: "s", id: "u1", text: "v1")
        let m2 = try entry(sessionID: "s", id: "u2", text: "v2")
        let m3 = try entry(sessionID: "s", id: "u3", text: "v3")
        let m1Updated = try entry(sessionID: "s", id: "u1", text: "v1-edit")
        let m4 = try entry(sessionID: "s", id: "u4", text: "v4")

        let transcript = RemiOrderedTranscript()
        transcript.apply(m1)
        transcript.apply(m2)
        transcript.apply(m3)
        transcript.updateInPlace(m1Updated)
        transcript.updateInPlace(m4)

        #expect(transcript.map(\.entryUuid) == ["u1", "u2", "u3", "u4"])
        #expect(transcript.map(\.content) == ["v1-edit", "v2", "v3", "v4"])
    }

    @Test func reconnectDialsLastHealthyPermittedRouteImmediatelyAndResetsOnPolicyChange() throws {
        let localSocket = try listener()
        let tailscaleSocket = try listener()
        defer {
            Darwin.close(localSocket.0)
            Darwin.close(tailscaleSocket.0)
        }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let local = MachineEndpoint(host: "127.0.0.1", port: localSocket.1)
        let tailscale = MachineEndpoint(host: "100.64.0.10", port: tailscaleSocket.1)
        let profile = MachineRouteProfile(
            machineID: machineID,
            routes: [local, tailscale],
            connectionPreference: .automatic,
            machinePublicKey: RelayCrypto.b64(key)
        )
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        defer { store.stop() }

        // Initial start dials routes[0] (local).
        #expect(store.ownedDialedEndpoints.first?.id == local.id)
        let pinnedLocal = try #require(store.machines.first?.endpoint)
        #expect(pinnedLocal.id == local.id)
        let localGeneration = try #require(store.connectionGenerations[pinnedLocal])

        // Suppose local is unreachable and recovery promotes configured Tailscale route.
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: pinnedLocal, generation: localGeneration)
        let target = try #require(store.recoveryTargets().first)
        let connection = RemiConnection(
            configuration: .init(url: try #require(tailscale.webSocketURL), clientVersion: "test", clientId: "test"),
            identity: ClientIdentity(),
            stateHandler: { _ in },
            eventHandler: { _ in }
        )
        let tailscaleGeneration = UUID()
        _ = try store.admitRecovery(
            target: target,
            endpoint: tailscale,
            discovered: false,
            connection: connection,
            generation: tailscaleGeneration,
            hello: try helloAck(),
            key: key
        )
        #expect(store.machines.first?.lastHealthyRouteID == tailscale.id)
        #expect(store.machines.first?.endpoint.id == tailscale.id)
        #expect(store.machines.first?.needsRouteRecovery == true, ".automatic still permits upgrading back to .local")

        // Background suspension + foreground restart dials lastHealthyRouteID (tailscale) first, not routes[0] (local).
        store.suspendForegroundConnections()
        #expect(store.machines.first?.lastHealthyRouteID == tailscale.id)
        let countBeforeRestart = store.ownedDialedEndpoints.count
        store.start()
        #expect(store.ownedDialedEndpoints.count > countBeforeRestart)
        #expect(store.ownedDialedEndpoints[countBeforeRestart].id == tailscale.id)
        #expect(store.machines.first?.endpoint.id == tailscale.id)

        // Changing connectionPreference clears lastHealthyRouteID and dials the newly permitted route.
        store.setConnectionPreference(.localOnly, for: tailscale)
        #expect(store.machines.first?.lastHealthyRouteID == nil)
        #expect(store.ownedDialedEndpoints.last?.id == local.id)
    }

    @Test func foregroundRecoveryActivatedIgnoresConnectedAndTerminalMachines() throws {
        let tailSocket = try listener()
        defer { Darwin.close(tailSocket.0) }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let tailscale = MachineEndpoint(host: "100.64.0.12", port: tailSocket.1)
        let profile = MachineRouteProfile(
            machineID: machineID,
            routes: [tailscale],
            connectionPreference: .automatic,
            machinePublicKey: RelayCrypto.b64(key)
        )
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        defer { store.stop() }

        let pinnedTailscale = try #require(store.machines.first?.endpoint)
        let generation = try #require(store.connectionGenerations[pinnedTailscale])
        store.receive(.hello(try helloAck(), authorityPublicKey: key), from: pinnedTailscale, generation: generation)
        #expect(store.machines.first?.status == .connected)

        let coordinator = try #require(store.ownedRecoveryCoordinator)
        let connectedEpoch = coordinator.ownedEpoch
        store.foregroundRecoveryActivated()
        #expect(coordinator.ownedEpoch == connectedEpoch, "connected machine must not trigger recovery episode")

        store.receive(.awaitingLocalApproval(fingerprint: "owned-approval"), from: pinnedTailscale, generation: generation)
        let approvalEpoch = coordinator.ownedEpoch
        store.foregroundRecoveryActivated()
        #expect(coordinator.ownedEpoch == approvalEpoch, "terminal approval state must not trigger recovery episode")

        store.receive(.rejected(reason: "Wrong key"), from: pinnedTailscale, generation: generation)
        let rejectedEpoch = coordinator.ownedEpoch
        store.foregroundRecoveryActivated()
        #expect(coordinator.ownedEpoch == rejectedEpoch, "terminal rejected state must not trigger recovery episode")
    }

    @Test func warmActiveTranscriptsPrioritizesOpenSessionAndSubagentBeyondWarmLimit() async throws {
        let fixture = try SessionAddressingTests().twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let recorder = SendRecorder()
        store.ownedTranscriptSend = { recorder.record($0.sessionId) }

        let route = fixture.routes[0]
        // Replace generation so the initial socket's async .connecting state cannot race .hello.
        store.ownedReplaceConnectionGeneration(route)
        let generation = try #require(store.connectionGenerations[route])
        store.receive(.hello(try helloAck(), authorityPublicKey: nil), from: route, generation: generation)
        let total = MachineStore.warmTranscriptLimit + 6
        let ids = (0..<total).map { "warm-\($0)" }
        store.receive(.sessions(try listResponse(ids: ids)), from: route, generation: generation)

        // Simulate PhoneLiveRootView updating open destination via PhoneShellState.
        var shell = PhoneShellState()
        shell.selectSession(machineKey: fixture.ids.a, sessionID: "warm-28")
        if case .session(let openRoute) = shell.destination {
            store.prioritizeTranscript(machineID: openRoute.machineKey, sessionID: openRoute.sessionID)
        } else {
            Issue.record("Expected session destination")
        }

        store.warmActiveTranscripts()
        await waitForRecorder(recorder, count: MachineStore.warmTranscriptLimit)
        await Task.yield()

        #expect(recorder.recorded.count == MachineStore.warmTranscriptLimit)
        #expect(recorder.recorded.first == "warm-28")
        #expect(store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "warm-28"))
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "warm-23"))

        // Reconnect and prioritize a subagent conversation view on warm-28 as well.
        store.ownedReplaceConnectionGeneration(route)
        let nextGeneration = try #require(store.connectionGenerations[route])
        store.receive(.hello(try helloAck(), authorityPublicKey: nil), from: route, generation: nextGeneration)
        store.receive(.sessions(try listResponse(ids: ids)), from: route, generation: nextGeneration)
        store.receive(
            .sessionViews(try sessionViews(sessionID: "warm-28", agents: [(id: "agent-open", type: "explore", active: true)])),
            from: route,
            generation: nextGeneration
        )
        shell.openFromNotification(
            route: PhoneSessionRoute(machineKey: fixture.ids.a, sessionID: "warm-28", conversationID: "agent-open"),
            questionID: nil
        )
        if case .session(let openRoute) = shell.destination {
            store.prioritizeTranscript(
                machineID: openRoute.machineKey,
                sessionID: openRoute.sessionID,
                conversationID: openRoute.conversationID
            )
        }

        let beforeSubagentBatch = recorder.recorded.count
        store.warmActiveTranscripts()
        await waitForRecorder(recorder, count: beforeSubagentBatch + MachineStore.warmTranscriptLimit)
        await Task.yield()

        let secondBatch = Array(recorder.recorded.dropFirst(beforeSubagentBatch))
        #expect(secondBatch.count == MachineStore.warmTranscriptLimit)
        #expect(secondBatch.prefix(2) == ["agent-open", "warm-28"])
        #expect(store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "agent-open"))
        #expect(store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "warm-28"))

        // After transcriptComplete, repeated warmActiveTranscripts() on the same generation
        // must NOT re-request non-live prioritized subagent targets.
        store.receive(.transcriptComplete(try complete(sessionID: "agent-open", store: store, machineID: fixture.ids.a)), from: route, generation: nextGeneration)
        store.receive(.transcriptComplete(try complete(sessionID: "warm-28", store: store, machineID: fixture.ids.a)), from: route, generation: nextGeneration)
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "agent-open"))
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "warm-28"))

        let beforePostComplete = recorder.recorded.count
        store.warmActiveTranscripts()
        // The 7 remaining unloaded live sessions (warm-22..warm-27, warm-29) fire below;
        // waiting for them proves any prioritized re-send would also have fired.
        await waitForRecorder(recorder, count: beforePostComplete + 7)
        let postCompleteBatch = Array(recorder.recorded.dropFirst(beforePostComplete))
        #expect(postCompleteBatch.count == 7)
        #expect(!postCompleteBatch.contains("agent-open"))
        #expect(!postCompleteBatch.contains("warm-28"))
        #expect(recorder.recorded.filter { $0 == "agent-open" }.count == 1)
        #expect(recorder.recorded.filter { $0 == "warm-28" }.count == 2)

        // Navigating away clears priority so default round-robin order resumes.
        shell.select(.board)
        store.clearPrioritizedTranscript()
        store.ownedReplaceConnectionGeneration(route)
        let thirdGeneration = try #require(store.connectionGenerations[route])
        store.receive(.hello(try helloAck(), authorityPublicKey: nil), from: route, generation: thirdGeneration)
        store.receive(.sessions(try listResponse(ids: ids)), from: route, generation: thirdGeneration)
        let beforeThirdBatch = recorder.recorded.count
        store.warmActiveTranscripts()
        await waitForRecorder(recorder, count: beforeThirdBatch + MachineStore.warmTranscriptLimit)
        let thirdBatch = Array(recorder.recorded.dropFirst(beforeThirdBatch))
        #expect(thirdBatch.first == "warm-0")
        #expect(!thirdBatch.contains("warm-28"))
    }

    @Test func loadTranscriptAndRetireProfileConnectionsSettleInFlightStagingAndTimers() throws {
        let localSocket = try listener()
        let tailscaleSocket = try listener()
        defer {
            Darwin.close(localSocket.0)
            Darwin.close(tailscaleSocket.0)
        }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let local = MachineEndpoint(host: "127.0.0.1", port: localSocket.1)
        let tailscale = MachineEndpoint(host: "100.64.0.18", port: tailscaleSocket.1)
        let profile = MachineRouteProfile(
            machineID: machineID,
            routes: [local, tailscale],
            connectionPreference: .automatic,
            machinePublicKey: RelayCrypto.b64(key)
        )
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedTranscriptSend = { _ in }
        store.start()
        defer { store.stop() }

        let root = try #require(store.machines.first?.endpoint)
        let gen = try #require(store.connectionGenerations[root])
        let sid = "session-retire-profile"
        store.receive(.connected(sessionId: nil), from: root, generation: gen)
        store.receive(.hello(try helloAck(), authorityPublicKey: key), from: root, generation: gen)
        store.receive(.sessions(try listResponse(ids: [sid])), from: root, generation: gen)

        let storeMachineID = try #require(store.machines.first?.id)
        let sessionKey = MachineSessionKey(machineID: storeMachineID, sessionID: sid)
        store.loadTranscript(machineID: storeMachineID, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "v1")), from: root, generation: gen)
        store.receive(.transcript(try entry(sessionID: sid, id: "u2", text: "v2")), from: root, generation: gen)
        store.receive(.transcript(try entry(sessionID: sid, id: "u3", text: "v3")), from: root, generation: gen)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: storeMachineID)), from: root, generation: gen)
        #expect(store.transcriptsBySession[sessionKey]?.map(\.entryUuid) == ["u1", "u2", "u3"])

        // Starting a new load while an earlier load has staged entries must reconcile staged entries
        // cleanly and clear transcriptStaging before the new request begins.
        store.loadTranscript(machineID: storeMachineID, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "u1", text: "v1-staged")), from: root, generation: gen)
        #expect(store.hasStagedTranscript(for: sessionKey))
        let secondReq = try #require(store.loadTranscript(machineID: storeMachineID, sessionId: sid))
        #expect(!store.hasStagedTranscript(for: sessionKey))
        #expect(store.isLoadingTranscript(machineID: storeMachineID, sessionID: sid))
        #expect(store.ownedTranscriptLoadTimerCount == 1)
        #expect(store.ownedTranscriptKeyByRequestCount == 1)
        #expect(store.transcriptsBySession[sessionKey]?.map(\.entryUuid) == ["u1", "u2", "u3"])
        #expect(store.transcriptsBySession[sessionKey]?.map(\.content) == ["v1-staged", "v2", "v3"])

        // Stage another prefix under secondReq, then retire profile connections via policy change.
        store.receive(.transcript(try entry(sessionID: sid, id: "u2", text: "v2-staged")), from: root, generation: gen)
        #expect(store.hasStagedTranscript(for: sessionKey))
        _ = secondReq
        store.setConnectionPreference(.tailscaleOnly, for: root)

        #expect(store.ownedTranscriptLoadTimerCount == 0)
        #expect(store.ownedTranscriptKeyByRequestCount == 0)
        #expect(!store.isLoadingTranscript(machineID: storeMachineID, sessionID: sid))
        #expect(!store.hasStagedTranscript(for: sessionKey))
        #expect(store.ownedTranscriptLoadStartedOnCount == 0)
        #expect(store.ownedTranscriptLoadedOnCount == 0)
        #expect(store.transcriptsBySession[sessionKey]?.map(\.entryUuid) == ["u1", "u2", "u3"])
        #expect(store.transcriptsBySession[sessionKey]?.map(\.content) == ["v1-staged", "v2-staged", "v3"])
    }

    @Test func prioritizeTranscriptIsolatesIdenticalSessionIDAcrossMachines() async throws {
        let fixture = try SessionAddressingTests().twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let recorder = SendRecorder()
        store.ownedTranscriptSend = { recorder.record($0.sessionId) }

        let routeA = fixture.routes[0]
        let routeB = fixture.routes[1]
        store.ownedReplaceConnectionGeneration(routeA)
        store.ownedReplaceConnectionGeneration(routeB)
        let genA = try #require(store.connectionGenerations[routeA])
        let genB = try #require(store.connectionGenerations[routeB])
        store.receive(.hello(try helloAck(), authorityPublicKey: nil), from: routeA, generation: genA)
        store.receive(.hello(try helloAck(), authorityPublicKey: nil), from: routeB, generation: genB)

        let total = MachineStore.warmTranscriptLimit + 6
        let sharedIDs = (0..<total).map { "shared-\($0)" }
        store.receive(.sessions(try listResponse(ids: sharedIDs)), from: routeA, generation: genA)
        store.receive(.sessions(try listResponse(ids: sharedIDs)), from: routeB, generation: genB)

        store.prioritizeTranscript(machineID: fixture.ids.b, sessionID: "shared-28")
        store.warmActiveTranscripts()
        await waitForRecorder(recorder, count: MachineStore.warmTranscriptLimit)
        await Task.yield()

        #expect(store.isLoadingTranscript(machineID: fixture.ids.b, sessionID: "shared-28"))
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: "shared-28"))
        #expect(recorder.recorded.filter { $0 == "shared-28" }.count == 1)
    }

    @Test func consolidateRouteClearsOrIgnoresDisallowedLastHealthyRouteID() throws {
        let localSocket = try listener()
        let tailscaleSocket = try listener()
        defer {
            Darwin.close(localSocket.0)
            Darwin.close(tailscaleSocket.0)
        }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let descriptor: [String: Any] = [
            "id": machineID,
            "name": "Consolidated Hub",
            "platform": "darwin",
            "remiVersion": "0.9.0",
            "harnesses": ["claude"],
            "capabilities": [],
        ]

        // 1. Target has lastHealthyRouteID = local with .automatic; source consolidates with .tailscaleOnly,
        // so target's policy narrows and consolidateRoute clears the now-disallowed local lastHealthyRouteID.
        do {
            let local = MachineEndpoint(host: "127.0.0.1", port: localSocket.1)
            let tailscale = MachineEndpoint(host: "100.64.0.21", port: tailscaleSocket.1)
            let profileA = MachineRouteProfile(
                machineID: machineID,
                routes: [local],
                connectionPreference: .automatic,
                machinePublicKey: RelayCrypto.b64(key)
            )
            let profileB = MachineRouteProfile(
                machineID: machineID,
                routes: [tailscale],
                connectionPreference: .tailscaleOnly,
                machinePublicKey: RelayCrypto.b64(key)
            )
            let store = MachineStore(profiles: [profileA, profileB], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
            store.start()
            defer { store.stop() }

            let routeA = store.machines[0].endpoint
            let routeB = store.machines[1].endpoint
            let genA = try #require(store.connectionGenerations[routeA])
            let genB = try #require(store.connectionGenerations[routeB])
            store.receive(.hello(try helloAck(), authorityPublicKey: key), from: routeA, generation: genA)
            #expect(store.machines[0].lastHealthyRouteID == local.id)

            // Sessions message carrying machine descriptor triggers consolidateRoute before routeDidConnect on routeB.
            store.receive(.sessions(try listResponse(ids: [], machine: descriptor)), from: routeB, generation: genB)
            #expect(store.machines.count == 1)
            #expect(store.machines[0].connectionPreference == .tailscaleOnly)
            #expect(store.machines[0].lastHealthyRouteID == nil)
        }

        // 2. Target has .localOnly; source connects on tailscale (lastHealthyRouteID = tailscale) and consolidates.
        // Target must NOT inherit source's disallowed tailscale lastHealthyRouteID.
        do {
            let local = MachineEndpoint(host: "127.0.0.1", port: localSocket.1)
            let tailscale = MachineEndpoint(host: "100.64.0.22", port: tailscaleSocket.1)
            let profileA = MachineRouteProfile(
                machineID: machineID,
                routes: [local],
                connectionPreference: .localOnly,
                machinePublicKey: RelayCrypto.b64(key)
            )
            let profileB = MachineRouteProfile(
                machineID: machineID,
                routes: [tailscale],
                connectionPreference: .automatic,
                machinePublicKey: RelayCrypto.b64(key)
            )
            let store = MachineStore(profiles: [profileA, profileB], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
            store.start()
            defer { store.stop() }

            let routeB = store.machines[1].endpoint
            let genB = try #require(store.connectionGenerations[routeB])
            store.receive(.hello(try helloAck(), authorityPublicKey: key), from: routeB, generation: genB)
            #expect(store.machines[1].lastHealthyRouteID == tailscale.id)

            store.receive(.sessions(try listResponse(ids: [], machine: descriptor)), from: routeB, generation: genB)
            #expect(store.machines.count == 1)
            #expect(store.machines[0].connectionPreference == .localOnly)
            #expect(store.machines[0].lastHealthyRouteID == nil)
        }
    }

    @Test func reconnectReconcilesSessionViewsQuestionSnapshotAndOutgoing() async throws {
        let socket = try listener()
        defer { Darwin.close(socket.0) }
        let key = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: socket.1)
        let profile = MachineRouteProfile(machineID: machineID, routes: [endpoint], machinePublicKey: RelayCrypto.b64(key))
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedTranscriptSend = { _ in }
        store.start()
        defer { store.stop() }

        let root = try #require(store.machines.first?.endpoint)
        let firstGen = try #require(store.connectionGenerations[root])
        let sid = "session-reconcile"
        store.receive(.connected(sessionId: nil), from: root, generation: firstGen)
        store.receive(.hello(try helloAck(capabilities: [HubCapability.chatAcceptance.rawValue]), authorityPublicKey: key), from: root, generation: firstGen)
        store.receive(.sessions(try listResponse(ids: [sid])), from: root, generation: firstGen)

        let storeMachineID = try #require(store.machines.first?.id)
        let sessionKey = MachineSessionKey(machineID: storeMachineID, sessionID: sid)
        store.receive(
            .sessionViews(try sessionViews(sessionID: sid, agents: [
                (id: "sub-1", type: "research", active: true),
                (id: "sub-2", type: "stale", active: false),
            ])),
            from: root,
            generation: firstGen
        )
        #expect(store.sessionViewsBySession[sessionKey]?.map(\.agentId) == ["sub-1", "sub-2"])

        let q1 = try questionMessage(sessionID: sid, questionID: "q-resolved-offline")
        store.receive(.question(q1), from: root, generation: firstGen)
        store.receive(.questionSnapshot(try questionSnapshot(sessionID: sid, questionIDs: ["q-resolved-offline"])), from: root, generation: firstGen)
        #expect(store.machines.first?.currentQuestionSnapshot(for: sid)?.questionIDs == ["q-resolved-offline"])

        let origin = OutgoingOrigin(endpoint: root, connection: firstGen, socket: UUID())
        #expect(store.trackOutgoing(key: sessionKey, id: "msg-accepted", content: "confirm me", origin: origin))
        let groupID = try #require(store.outgoingMessages(machineID: storeMachineID, sessionID: sid).first?.groupID)
        #expect(store.recordOutgoingSendResult(.handedOff, groupID: groupID, messageID: "msg-accepted", origin: origin))
        let acceptJSON: [String: Any] = [
            "type": "user_input_result",
            "id": UUID().uuidString.lowercased(),
            "timestamp": "2026-12-10T12:00:00Z",
            "sessionId": sid,
            "messageId": "msg-accepted",
            "outcome": "accepted",
        ]
        let acceptMessage = try JSONDecoder().decode(
            UserInputResultMessage.self,
            from: JSONSerialization.data(withJSONObject: acceptJSON)
        )
        store.receive(.userInputResult(acceptMessage, chatOrigin: origin.socket), from: root, generation: firstGen)

        #expect(store.trackOutgoing(key: sessionKey, id: "msg-inflight", content: "in flight at suspend", origin: origin))
        #expect(store.recordOutgoingSendResult(.handedOff, groupID: groupID, messageID: "msg-inflight", origin: origin))

        // Suspend foreground: in-flight outgoing becomes uncertain, accepted stays until transcript shows it, snapshot fails closed.
        store.suspendForegroundConnections()
        #expect(store.machines.first?.currentQuestionSnapshot(for: sid) == nil)
        let suspendedOutgoing = store.outgoingMessages(machineID: storeMachineID, sessionID: sid)
        #expect(suspendedOutgoing.first(where: { $0.id == "msg-inflight" })?.delivery == .uncertain)
        #expect(suspendedOutgoing.first(where: { $0.id == "msg-accepted" })?.delivery == .accepted)

        // Foreground reconnect: sessionViews updates, questionSnapshot reconciles resolved question, transcript retires accepted row.
        store.start()
        let secondGen = try #require(store.connectionGenerations[root])
        store.receive(.connected(sessionId: nil), from: root, generation: secondGen)
        store.receive(.hello(try helloAck(capabilities: [HubCapability.chatAcceptance.rawValue]), authorityPublicKey: key), from: root, generation: secondGen)
        store.receive(.sessions(try listResponse(ids: [sid])), from: root, generation: secondGen)
        store.receive(
            .sessionViews(try sessionViews(sessionID: sid, agents: [(id: "sub-1", type: "research", active: true)])),
            from: root,
            generation: secondGen
        )
        store.receive(.questionSnapshot(try questionSnapshot(sessionID: sid, questionIDs: [])), from: root, generation: secondGen)

        store.loadTranscript(machineID: storeMachineID, sessionId: sid)
        store.receive(
            .transcript(try entry(sessionID: sid, id: "user-u1", text: "confirm me", role: "user")),
            from: root,
            generation: secondGen
        )
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: storeMachineID)), from: root, generation: secondGen)

        #expect(store.sessionViewsBySession[sessionKey]?.map(\.agentId) == ["sub-1"])
        #expect(store.machines.first?.questions.isEmpty == true)
        #expect(store.machines.first?.currentQuestionSnapshot(for: sid)?.questionIDs == [])
        let reconnectedOutgoing = store.outgoingMessages(machineID: storeMachineID, sessionID: sid)
        #expect(reconnectedOutgoing.map(\.id) == ["msg-inflight"])
        #expect(reconnectedOutgoing.first?.delivery == .uncertain)
    }
}
