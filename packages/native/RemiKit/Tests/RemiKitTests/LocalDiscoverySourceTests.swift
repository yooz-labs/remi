import Foundation
import Testing
@testable import RemiKit

#if os(macOS)
private actor DiscoverySourceRecorder {
    var verifiedHub = false
    var receivedSessions = false
    func receive(_ event: RemiInboundEvent, expectedKey: Data) {
        if case .hello(let hello, let key) = event {
            verifiedHub = key == expectedKey && hello.sessionId == nil
                && hello.machine?.id == (try? MachineIdentityVerifier.machineID(forPublicKey: expectedKey))
        }
        if case .sessions = event { receivedSessions = true }
    }
}

struct LocalDiscoverySourceTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_LOCAL_DISCOVERY_SOURCE_TEST"] == "1",
        "Starts an owned source hub and inert source session; never uses existing owner services."))
    @MainActor func actualSourceHubDiscoveryAuthenticatesSavedFullKey() async throws {
        let identity = ClientIdentity()
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Integration/local-discovery-fixture.ts")
        let fixture = Process(), input = Pipe(), output = Pipe()
        let directory = try OwnedRecoveryFixture.configure(fixture, script: script)
        fixture.standardInput = input; fixture.standardOutput = output; fixture.standardError = FileHandle.standardError
        try fixture.run()
        func stopFixture() async {
            try? input.fileHandleForWriting.close()
            if fixture.isRunning { fixture.terminate() }
            await OwnedBlockingWork.waitUntilExit(fixture)
            try? FileManager.default.removeItem(at: directory)
        }
        var discovery: LocalMachineDiscovery?
        var store: MachineStore?
        do {
            let client = try JSONSerialization.data(withJSONObject: ["publicKey": identity.publicKeyBase64])
            try input.fileHandleForWriting.write(contentsOf: client + Data([10]))
            var line = Data()
            for try await byte in output.fileHandleForReading.bytes {
                if byte == 10 { break }; line.append(byte)
            }
            let metadata = try #require(JSONSerialization.jsonObject(with: line) as? [String: Any])
            let encodedKey = try #require(metadata["publicKey"] as? String)
            let key = try #require(Data(base64Encoded: encodedKey))
            let hubPort = try #require(metadata["hubPort"] as? Int)
            let childPort = try #require(metadata["sessionPort"] as? Int)
            #expect(metadata["collisions"] as? Int == 0)
            let sourceTargets = try #require(metadata["observedTargets"] as? [String])
            #expect(!sourceTargets.isEmpty && sourceTargets.allSatisfy { $0.hasSuffix(".local") },
                Comment(rawValue: "Owned SRV targets: \(sourceTargets)"))
            let saved = MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key),
                routes: [MachineEndpoint(host: "192.0.2.1", port: hubPort)],
                connectionPreference: .localOnly, machinePublicKey: RelayCrypto.b64(key))
            let target = try #require(LocalDiscoveryTarget(profile: saved, lifetime: UUID(), policyRevision: 1))
            let activeDiscovery = LocalMachineDiscovery()
            discovery = activeDiscovery
            var candidates: [LocalDiscoveryCandidate] = []
            var finished: LocalDiscoveryOutcome?
            activeDiscovery.start(targets: [target]) {
                if case .candidates(let value) = $0 { candidates = value }
                if case .finished(let value) = $0 { finished = value }
            }
            let deadline = ContinuousClock.now.advanced(by: .seconds(7))
            while candidates.isEmpty, finished == nil, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(candidates.allSatisfy { $0.port == hubPort && $0.port != childPort })
            #expect(!candidates.isEmpty, Comment(rawValue: "Owned tuples: \(activeDiscovery.ownedDiscoveryObservation); retained=\(activeDiscovery.retainedServiceCount), outcome=\(String(describing: finished))"))
            let endpoint = try #require(candidates.first?.endpoint)
            let recorder = DiscoverySourceRecorder()
            let connection = RemiConnection(configuration: .init(url: try #require(endpoint.webSocketURL),
                clientVersion: "owned-discovery", clientId: "owned-discovery", expectedServerFingerprint: target.fingerprint,
                expectedServerPublicKey: key.base64EncodedString(), expectedMachineID: target.machineID), identity: identity,
                stateHandler: { _ in }, eventHandler: { event in Task { await recorder.receive(event, expectedKey: key) } })
            await connection.start()
            let authDeadline = ContinuousClock.now.advanced(by: .seconds(8))
            while !(await recorder.verifiedHub), ContinuousClock.now < authDeadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(await recorder.verifiedHub)
            if await recorder.verifiedHub {
                try await connection.send(SessionListRequestMessage(id: UUID().uuidString, timestamp: Date().ISO8601Format(), includeExternal: false))
                let listDeadline = ContinuousClock.now.advanced(by: .seconds(3))
                while !(await recorder.receivedSessions), ContinuousClock.now < listDeadline {
                    try await Task.sleep(for: .milliseconds(20))
                }
                #expect(await recorder.receivedSessions)
            }
            await connection.stop()

            // The actual Store must discover and promote a quarantined real socket,
            // retaining its original configured address and stable navigation ID.
            let activeStore = MachineStore(profiles: [saved], identity: identity, clientVersion: "owned-recovery", clientId: "owned-recovery")
            store = activeStore
            let before = activeStore.persistableProfiles
            let navigationID = try #require(activeStore.machines.first?.id)
            activeStore.start()
            let recoveryDeadline = ContinuousClock.now.advanced(by: .seconds(20))
            while (activeStore.machines.first?.status != .connected || activeStore.machines.first?.hasLoadedSessions != true), ContinuousClock.now < recoveryDeadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(activeStore.machines.first?.status == .connected,
                Comment(rawValue: "Owned recovery: \(activeStore.ownedRecoveryCoordinator?.ownedScheduleEvents ?? []); starts=\(activeStore.ownedRecoveryCoordinator?.ownedStarts ?? []); stops=\(activeStore.ownedTerminalRootIDs)"))
            let active = try #require(activeStore.machines.first?.endpoint)
            #expect(active.port == hubPort && active.host != "192.0.2.1")
            #expect(activeStore.machines.first?.id == navigationID)
            #expect(activeStore.persistableProfiles == before)
            let generation = try #require(activeStore.connectionGenerations[active])
            #expect(activeStore.ownedConnectionID(active) == activeStore.ownedRecoveryCoordinator?.ownedAdmittedConnections[generation])
            #expect(activeStore.ownedRecoveryCoordinator?.ownedStarts.allSatisfy { $0.1 == .local } == true)
            #expect(activeStore.machines.first?.hasLoadedSessions == true)
            activeStore.stop()
            activeDiscovery.cancel()
            await stopFixture()
        } catch {
            store?.stop()
            discovery?.cancel()
            await stopFixture()
            throw error
        }
    }
}
#endif
