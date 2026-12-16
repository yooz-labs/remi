import Foundation
import Testing
@testable import RemiKit

#if os(macOS)
@MainActor
struct RelaySourceIntegrationTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_RELAY_REFERENCE_ROOT"] != nil,
        "Requires a source composite containing relay 8fb5b88b and develop 1d800273; see docs/native-relay-x2.md."))
    func pairsResumesAndAnswersThroughSourceHubAndRealWorker() async throws {
        let reference = try #require(ProcessInfo.processInfo.environment["REMI_RELAY_REFERENCE_ROOT"])
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Integration/relay-fixture.ts")
        let process = try await OwnedFixtureProcess(
            executablePath: "/usr/bin/env",
            arguments: ["bun", script.path, reference],
            currentDirectoryURL: FileManager.default.temporaryDirectory,
            environment: ProcessInfo.processInfo.environment
        )
        let offer = try await next(from: process)
        #expect(offer["kind"] as? String == "offer")
        let token = try #require(offer["token"] as? String)
        let directory = try #require(offer["directory"] as? String)
        let identity = ClientIdentity()
        let endpoint = try MachineEndpoint.pairingOverRelay(token)
        let store = MachineStore(endpoints: [], identity: identity, clientVersion: "native-x2-test", clientId: "owned-swift-device")
        store.addMachine(endpoint)
        do {
            let comparison = try await next(from: process)
            #expect(comparison["kind"] as? String == "compare")
            let expected = try #require(comparison["fingerprint"] as? String)
            try await until("Swift confirmation fingerprint") {
                store.machines.first?.status == .waitingForRelayConfirmation(fingerprint: expected)
            }
            #expect(store.persistableEndpoints.isEmpty)
            try await send(["kind": "confirm", "fingerprint": expected], to: process)
            try await until("paired source hello and session list") {
                store.machines.first?.status == .connected && store.machines.first?.hasLoadedSessions == true
            }
            #expect(store.persistableEndpoints.count == 1)
            let persisted = try JSONEncoder().encode(store.persistableEndpoints)
            #expect(!String(decoding: persisted, as: UTF8.self).contains(RelayCrypto.b64(try #require(endpoint.relayPairingSecret))))
            let restored = try JSONDecoder().decode([MachineEndpoint].self, from: persisted)
            #expect(restored.first?.relayPairingSecret == nil)
            store.stop()
            // Start a fresh connection with the persisted public authority, no ticket or old keys.
            let resumed = MachineStore(endpoints: restored, identity: identity,
                clientVersion: "native-x2-test", clientId: "owned-swift-resume")
            resumed.start()
            do {
                try await until("fresh resumed source hello") {
                    resumed.machines.first?.status == .connected && resumed.machines.first?.hasLoadedSessions == true
                }
                let saved = try #require(restored.first)
                // R2 admits one socket per device key. Stop the Store before the transport probe.
                resumed.stop()
                let probe = RelayConnectionProbe()
                let connection = RemiConnection(configuration: RemiConnectionConfiguration(
                    url: try #require(saved.webSocketURL), clientVersion: "native-x2-test",
                    clientId: "owned-swift-probe", relayPin: saved.relayPin), identity: identity,
                    readyHandler: { try await broadcastBeforeHello(process: process, probe: probe) },
                    stateHandler: { state in Task { @MainActor in probe.states.append(state) } }, eventHandler: { event in
                        Task { @MainActor in probe.receive(event) }
                    })
                await connection.start()
                do {
                    try await until("standalone native connection hello") { probe.helloCount == 1 }
                    try await until("buffered source census after verified hello") { probe.censusCount > 0 }
                    #expect(!probe.censusBeforeHello)
                    // Retire the ordering-control peer before the independent
                    // existing orderly-restart control below.
                    try await send(["kind": "end-broadcast-control"], to: process)
                    let retired = try await next(from: process)
                    #expect(retired["kind"] as? String == "end-broadcast-control")
                    do {
                        try await connection.send(HelloMessage(id: "owned-oversize", timestamp: "owned",
                            clientVersion: String(repeating: "x", count: RelayCrypto.maxPlaintext + 1), clientId: "owned"))
                        Issue.record("Oversize local send was accepted")
                    } catch { #expect(error as? RelayFailure == .oversize) }
                    try await connection.send(SessionListRequestMessage(id: "owned-after-refusal", timestamp: "owned", includeExternal: true))
                    try await until("valid request after local refusal") { probe.sessionCount == 1 }
                    try await send(["kind": "restart"], to: process)
                    let restart = try await next(from: process)
                    #expect(restart["kind"] as? String == "restarted")
                    try await until("authenticated peer BYE and fresh worker resume") {
                        probe.cleanEndCount >= 1 && probe.helloCount == 2
                    }
                    #expect(probe.uncleanEndCount == 0)
                    await connection.stop()
                } catch {
                    Issue.record("Owned relay probe: hello=\(probe.helloCount), census=\(probe.censusCount), clean=\(probe.cleanEndCount), unclean=\(probe.uncleanEndCount), states=\(probe.states)")
                    await connection.stop(); throw error
                }
                resumed.start()
                try await Task.sleep(for: .milliseconds(25))
                try await until("Store resumes after transport probe") {
                    resumed.machines.first?.status == .connected && resumed.machines.first?.hasLoadedSessions == true
                }
                resumed.createSession(on: saved, directory: directory, harness: "claude")
                try await until("actual source child session") { resumed.machines.first?.activeSessions.count == 1 }
                try await send(["kind": "question"], to: process)
                let session = try #require(resumed.machines.first?.activeSessions.first)
                // Joining is semantic through the hub, never a dial of the advertised child port.
                let machineID = try #require(resumed.machines.first?.id)
                resumed.loadTranscript(machineID: machineID, sessionId: session.sessionId)
                try await until("actual held permission card") { !(resumed.machines.first?.questions.isEmpty ?? true) }
                let card = try #require(resumed.machines.first?.questions.first)
                #expect(card.sessionId == session.sessionId)
                let negativeOption = card.question.options.first { $0.isNo }
                let no = try #require(negativeOption)
                resumed.answer(machineID: machineID, sessionId: card.sessionId, questionId: card.question.id,
                    answer: no.value, claudeSessionId: card.claudeSessionId)
                let effect = try await next(from: process)
                #expect(effect["kind"] as? String == "effect")
                let body = try #require(effect["body"] as? [String: Any])
                let hookOutput = try #require(body["hookSpecificOutput"] as? [String: Any])
                let decision = try #require(hookOutput["decision"] as? [String: Any])
                #expect(decision["behavior"] as? String == "deny")
                try await until("correlated delivered answer and resolved card") {
                    resumed.latestOperationNotice == "Answer delivered." && resumed.machines.first?.questions.isEmpty == true
                }
                resumed.stop()
            } catch { resumed.stop(); throw error }
            await cleanupFixture(process)
            #expect(process.terminationStatus == 0)
        } catch {
            Issue.record("Source interop state: \(String(describing: store.machines.first?.status)); saved count: \(store.persistableEndpoints.count); error code: \(store.latestError?.code ?? "none")")
            store.stop(); await cleanupFixture(process); throw error
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_RELAY_REFERENCE_ROOT"] != nil,
        "Requires the source relay composite; see docs/native-relay-x2.md."))
    func survivesSourceHeartbeatWindowWithoutReconnect() async throws {
        let reference = try #require(ProcessInfo.processInfo.environment["REMI_RELAY_REFERENCE_ROOT"])
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Integration/relay-fixture.ts")
        let process = try await OwnedFixtureProcess(
            executablePath: "/usr/bin/env",
            arguments: ["bun", script.path, reference],
            currentDirectoryURL: FileManager.default.temporaryDirectory,
            environment: ProcessInfo.processInfo.environment
        )
        do {
            let offer = try await next(from: process)
            let token = try #require(offer["token"] as? String)
            let identity = ClientIdentity()
            let endpoint = try MachineEndpoint.pairingOverRelay(token)
            let store = MachineStore(
                endpoints: [],
                identity: identity,
                clientVersion: "native-x2-heartbeat",
                clientId: "owned-swift-heartbeat-pair"
            )
            store.addMachine(endpoint)
            let comparison = try await next(from: process)
            let fingerprint = try #require(comparison["fingerprint"] as? String)
            try await until("Swift heartbeat confirmation fingerprint") {
                store.machines.first?.status == .waitingForRelayConfirmation(fingerprint: fingerprint)
            }
            try await send(["kind": "confirm", "fingerprint": fingerprint], to: process)
            try await until("paired heartbeat source connection") {
                store.machines.first?.status == .connected && store.machines.first?.hasLoadedSessions == true
            }
            let saved = try #require(store.persistableEndpoints.first)
            store.stop()

            let probe = RelayConnectionProbe()
            let connection = RemiConnection(
                configuration: RemiConnectionConfiguration(
                    url: try #require(saved.webSocketURL),
                    clientVersion: "native-x2-heartbeat",
                    clientId: "owned-swift-heartbeat-probe",
                    relayPin: saved.relayPin
                ),
                identity: identity,
                stateHandler: { _ in },
                eventHandler: { event in Task { @MainActor in probe.receive(event) } }
            )
            await connection.start()
            do {
                try await until("standalone heartbeat connection hello") { probe.helloCount == 1 }
                try await Task.sleep(for: .seconds(95))
                #expect(probe.helloCount == 1, "The daemon must not reap and reconnect a responsive client")
                try await connection.send(SessionListRequestMessage(
                    id: "owned-after-heartbeat-window",
                    timestamp: "owned",
                    includeExternal: true
                ))
                try await until("request after daemon heartbeat window") { probe.sessionCount == 1 }
                await connection.stop()
            } catch {
                await connection.stop()
                throw error
            }
            await cleanupFixture(process)
            #expect(process.terminationStatus == 0)
        } catch {
            await cleanupFixture(process)
            throw error
        }
    }

    private func until(_ label: String, condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(25))
        while ContinuousClock.now < deadline {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        Issue.record("Timed out: \(label)")
        throw CocoaError(.fileReadUnknown)
    }

    private func send(_ message: [String: String], to process: OwnedFixtureProcess) async throws {
        try await process.writeJSONLine(message)
    }

    private func broadcastBeforeHello(process: OwnedFixtureProcess, probe: RelayConnectionProbe) async throws {
        // Only the first READY owns this IPC read. The existing restart control
        // owns the output pipe during reconnect and must not race another reader.
        guard !probe.broadcastInjected else { return }
        probe.broadcastInjected = true
        try await send(["kind": "broadcast-before-hello"], to: process)
        let receipt = try await next(from: process)
        try #require(receipt["kind"] as? String == "broadcast-before-hello")
    }

    private func cleanupFixture(_ process: OwnedFixtureProcess) async {
        let stopData = try? JSONSerialization.data(withJSONObject: ["kind": "stop"]) + Data([10])
        _ = await process.stop(gracefulData: stopData, graceTimeout: .seconds(10), termTimeout: .seconds(10))
        #expect(!process.isRunning, "Owned source fixture cleanup exceeded its bound")
    }

    private func next(from process: OwnedFixtureProcess) async throws -> [String: Any] {
        try await process.readJSONObject(timeout: .seconds(35), maxBytes: 4096)
    }
}

@MainActor
private final class RelayConnectionProbe {
    var states: [RemiConnectionState] = []
    var helloCount = 0
    var sessionCount = 0
    var cleanEndCount = 0
    var uncleanEndCount = 0
    var censusCount = 0
    var censusBeforeHello = false
    var broadcastInjected = false
    func receive(_ event: RemiInboundEvent) {
        switch event {
        case .hello: helloCount += 1
        case .sessions: sessionCount += 1
        case .relayStreamEnded(let clean):
            if clean { cleanEndCount += 1 } else { uncleanEndCount += 1 }
        case .hubStatus(let message):
            if message.hubVersion?.isEmpty == false { censusCount += 1 }
            if helloCount == 0 { censusBeforeHello = true }
        default: break
        }
    }
}
#endif
