import Foundation
import Testing
@testable import RemiKit

@MainActor
struct LocalHubProbeTests {
    @Test func portRangesAreDisjointAndDebugUsesOwnedPorts() {
        #expect(LocalHubProbe.productionPorts == 18765...18784)
        #expect(LocalHubProbe.developmentPorts == 18790...18799)
        #if DEBUG
        #expect(LocalHubProbe.ports == 18790...18799)
        #else
        #expect(LocalHubProbe.ports == 18765...18784)
        #endif
    }

    @Test func onlyAuthenticatedLowercaseSixteenHexFingerprintsCanBeAdded() {
        let valid = "0123456789abcdef"
        #expect(LocalHubResponder(port: 18790, authRequired: true, fingerprint: valid).canAdd)
        for fingerprint in ["0123456789ABCDEF", "0123456789abcdeF", "0123456789abcdeg", "0123456789abcde-",
                            "0123456789abcde", "0123456789abcdef0", "", "0123456789abcd\u{00e9}"] {
            #expect(!LocalHubResponder(port: 18790, authRequired: true, fingerprint: fingerprint).canAdd,
                    "\(fingerprint) must not be addable")
        }
        #expect(!LocalHubResponder(port: 18790, authRequired: true, fingerprint: nil).canAdd)
        #expect(!LocalHubResponder(port: 18790, authRequired: false, fingerprint: valid).canAdd)
    }

    #if os(macOS)
    @Test func sourceDiscoveryIsReadOnlyAndExplicitAddReceivesApprovedHubFacts() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-swift-local-hub-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700])
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/local-hub-probe-fixture.ts")
        let process = try await OwnedFixtureProcess(executablePath: "/usr/bin/env",
            arguments: ["bun", fixture.path], currentDirectoryURL: directory,
            environment: [
                "HOME": directory.path,
                "TMPDIR": directory.path,
                "PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin",
            ], ownedDirectory: directory)
        let app = ClientIdentity()
        let store = MachineStore(endpoints: [], identity: app, clientVersion: "MH1", clientId: "owned-mh1")
        do {
            let hello = try await process.readJSONObject(timeout: .seconds(15), maxBytes: 1024)
            let port = try #require(hello["port"] as? Int)
            let boundary = try #require(hello["boundaryPort"] as? Int)
            let fingerprint = try #require(hello["fingerprint"] as? String)
            try #require(LocalHubProbe.developmentPorts.contains(port))
            try #require(LocalHubProbe.developmentPorts.contains(boundary))
            let first = try #require(await LocalHubProbe.scan(ports: [port, boundary]))
            #expect(first.port == port)
            #expect(first.fingerprint == fingerprint)
            #expect(first.authRequired)
            #expect(store.machines.isEmpty)
            #expect(try await command("pending", on: process)["count"] as? Int == 0)
            #expect(await LocalHubProbe.scan(ports: [boundary]) == nil)

            let boundaryReceipt = try await command("mode match", on: process)
            #expect(boundaryReceipt["redirectsFollowed"] as? Int == 0)
            #expect(boundaryReceipt["unexpectedRequests"] as? Int == 0)
            #expect(await LocalHubProbe.scan(ports: [boundary, port])?.port == min(port, boundary))
            _ = try await command("mode off", on: process)
            let authOff = try #require(await LocalHubProbe.scan(ports: [boundary]))
            #expect(!authOff.authRequired && authOff.fingerprint == nil)
            #expect(!store.addThisMac(authOff))
            _ = try await command("mode missing", on: process)
            let missing = try #require(await LocalHubProbe.scan(ports: [boundary]))
            #expect(missing.authRequired && missing.fingerprint == nil)
            #expect(!store.addThisMac(missing))

            #expect(store.addThisMac(first))
            try await wait {
                store.machines.first?.status == .waitingForApproval(fingerprint: app.fingerprint)
            }
            #expect(try await command("pending", on: process)["count"] as? Int == 1)
            #expect(try await command("approve \(app.fingerprint)", on: process)["approved"] as? Bool == true)
            let machine = try #require(store.machines.first)
            store.retryApproval(for: machine.endpoint)
            try await wait {
                guard case .saved(_, .connected, .hub(.supported, let facts)) = store.localHubMatch(first) else { return false }
                return facts?.hubVersion?.isEmpty == false
            }

            #expect(try await command("stop-hub", on: process)["stopped"] as? Bool == true)
            _ = try await command("mode slow", on: process)
            let start = ContinuousClock.now
            #expect(await LocalHubProbe.scan(ports: [port, boundary]) == nil)
            #expect(start.duration(to: .now) < .seconds(2))
            try await wait {
                if case .saved(_, _, .hub) = store.localHubMatch(first) { return false }
                return true
            }
        } catch {
            store.stop()
            await stop(process)
            throw error
        }
        store.stop()
        await stop(process)
    }

    private func command(_ value: String, on process: OwnedFixtureProcess) async throws -> [String: Any] {
        try await process.writeLine(value)
        return try await process.readJSONObject(timeout: .seconds(8), maxBytes: 1024)
    }

    private func stop(_ process: OwnedFixtureProcess) async {
        let code = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(8), termTimeout: .seconds(3))
        #expect(code == 0)
    }

    private func wait(_ condition: () -> Bool) async throws {
        let end = ContinuousClock.now.advanced(by: .seconds(8))
        while !condition(), ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(25)) }
        try #require(condition(), "Owned hub condition did not finish before its deadline")
    }
    #endif

    #if DEBUG
    @Test func movedPinKeepsTheProfileAndAddressMismatchRequiresForgetThenAdd() throws {
        let key = ClientIdentity()
        let original = MachineEndpoint(host: "127.0.0.1", port: 18791, expectedFingerprint: key.fingerprint)
        let profile = MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key.publicKeyRaw),
            routes: [original], machinePublicKey: RelayCrypto.b64(key.publicKeyRaw))
        let store = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "MH1", clientId: "owned-mh1")
        let before = try #require(store.machines.first?.routes)
        store.ownedSuppressConnectionStart = true
        defer { store.stop() }
        let moved = LocalHubResponder(port: 18792, authRequired: true, fingerprint: key.fingerprint)
        #expect(store.localHubMatch(moved) == .moved(machineID: original.id, allowsLocalConnection: true))
        store.setConnectionPreference(.relayOnly, for: original)
        #expect(store.localHubMatch(moved) == .moved(machineID: original.id, allowsLocalConnection: false))
        #expect(!store.connectToMovedLocalHub(moved))
        store.setConnectionPreference(.automatic, for: original)

        let different = LocalHubResponder(port: original.port, authRequired: true, fingerprint: ClientIdentity().fingerprint)
        #expect(store.localHubMatch(different) == .changed(machineID: original.id, savedFingerprint: key.fingerprint))
        #expect(!store.addThisMac(different))
        #expect(store.machines.first?.routes == before)
        #expect(store.connectToMovedLocalHub(moved))
        #expect(store.machines.count == 1)
        #expect(store.machines.first?.id == original.id)
        #expect(store.machines.first?.endpoint.expectedFingerprint == key.fingerprint)
        #expect(store.machines.first?.endpoint.port == moved.port)
        let reopened = MachineStore(profiles: store.persistableProfiles,
            identity: ClientIdentity(), clientVersion: "MH1", clientId: "reopened-mh1")
        #expect(reopened.machines.first?.id == original.id)
        #expect(reopened.machines.first?.endpoint.port == moved.port)
        #expect(reopened.machines.first?.endpoint.expectedPublicKey == key.publicKeyBase64)
        #expect(store.removeMachine(original))
        #expect(store.localHubMatch(different) == .unsaved)
        #expect(store.addThisMac(different))
        #expect(store.machines.first?.endpoint.expectedFingerprint == different.fingerprint)
    }

    @Test func localFactsRequireTheCurrentSignedRootSocketAndSessionlessHubHello() throws {
        let signer = ClientIdentity()
        let local = MachineEndpoint(host: "127.0.0.1", port: 18799, expectedFingerprint: signer.fingerprint)
        // Connection start is suppressed; these real Store objects exercise the callback fences.
        let remote = MachineEndpoint(host: "192.0.2.10", port: 18799)
        let store = MachineStore(endpoints: [local, remote], identity: ClientIdentity(), clientVersion: "MH1", clientId: "owned-mh1")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let hint = LocalHubResponder(port: local.port, authRequired: true, fingerprint: signer.fingerprint)
        let generation = try #require(store.connectionGenerations[local])
        let remoteGeneration = try #require(store.connectionGenerations[remote])
        let status = try JSONDecoder().decode(LocalHubStatus.self, from: FixtureConformanceTests.fixture("hub_status"))
        let hub = try ack(sessionID: nil)
        let bootingStandalone = try ack(sessionID: nil, harness: "claude")
        let standalone = try ack(sessionID: "active", harness: "claude")

        store.ownedObserveParentHello(local, key: signer.publicKeyRaw)
        let epoch = try #require(store.ownedParentEpoch(local))
        store.receive(.connected(sessionId: nil), from: local, generation: generation)
        store.receive(.hello(hub, authorityPublicKey: signer.publicKeyRaw), from: local, generation: generation, callbackEpoch: epoch)
        store.receive(.hubStatus(status), from: local, generation: UUID(), callbackEpoch: epoch)
        store.receive(.hubStatus(status), from: local, generation: generation, callbackEpoch: UUID())
        #expect(store.localHubMatch(hint) == .saved(machineID: local.id, status: .connected,
            admission: .hub(support: .supported, facts: nil)))

        store.ownedObserveParentHello(remote, key: signer.publicKeyRaw)
        let remoteEpoch = try #require(store.ownedParentEpoch(remote))
        store.receive(.connected(sessionId: nil), from: remote, generation: remoteGeneration)
        store.receive(.hello(hub, authorityPublicKey: signer.publicKeyRaw), from: remote,
            generation: remoteGeneration, callbackEpoch: remoteEpoch)
        store.receive(.hubStatus(status), from: remote, generation: remoteGeneration, callbackEpoch: remoteEpoch)
        #expect(store.helloAcksByEndpoint[remote]?.localHubStatus == nil)
        #expect(store.helloAcksByEndpoint[local]?.localHubStatus == nil)

        store.receive(.hubStatus(status), from: local, generation: generation, callbackEpoch: epoch)
        #expect(store.localHubMatch(hint) == .saved(machineID: local.id, status: .connected,
            admission: .hub(support: .supported, facts: status)))
        store.ownedResetParentHello(local)
        #expect(store.localHubMatch(hint) == .saved(machineID: local.id, status: .connected, admission: nil))
        store.receive(.connecting(attempt: 2), from: local, generation: generation)
        #expect(store.helloAcksByEndpoint[local] == nil)

        store.ownedObserveParentHello(local, key: signer.publicKeyRaw)
        let newEpoch = try #require(store.ownedParentEpoch(local))
        store.receive(.connected(sessionId: nil), from: local, generation: generation)
        for hello in [bootingStandalone, standalone] {
            store.receive(.hello(hello, authorityPublicKey: signer.publicKeyRaw), from: local,
                generation: generation, callbackEpoch: newEpoch)
            store.receive(.hubStatus(status), from: local, generation: generation, callbackEpoch: newEpoch)
            #expect(store.localHubMatch(hint) == .saved(machineID: local.id, status: .connected, admission: .standalone))
            #expect(store.helloAcksByEndpoint[local]?.localHubStatus == nil)
        }
        store.receive(.hello(hub, authorityPublicKey: signer.publicKeyRaw), from: local,
            generation: generation, callbackEpoch: newEpoch)
        store.receive(.hubStatus(status), from: local, generation: generation, callbackEpoch: epoch)
        #expect(store.helloAcksByEndpoint[local]?.localHubStatus == nil)
        store.receive(.hubStatus(status), from: local, generation: generation, callbackEpoch: newEpoch)
        #expect(store.helloAcksByEndpoint[local]?.localHubStatus == status)
        store.ownedReplaceConnectionGeneration(local)
        #expect(store.localHubMatch(hint) == .saved(machineID: local.id, status: .connected, admission: nil))
    }

    @Test func debugBuildsRefuseProductionPortsForAddAndMove() throws {
        let key = ClientIdentity()
        let production = LocalHubProbe.productionPorts.lowerBound
        let fresh = MachineStore(endpoints: [], identity: ClientIdentity(), clientVersion: "MH1", clientId: "owned-mh1")
        fresh.ownedSuppressConnectionStart = true
        defer { fresh.stop() }
        let real = LocalHubResponder(port: production, authRequired: true, fingerprint: key.fingerprint)
        #expect(real.canAdd)
        #expect(!fresh.addThisMac(real))
        #expect(fresh.machines.isEmpty)

        let original = MachineEndpoint(host: "127.0.0.1", port: 18791, expectedFingerprint: key.fingerprint)
        let profile = MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key.publicKeyRaw),
            routes: [original], machinePublicKey: RelayCrypto.b64(key.publicKeyRaw))
        let saved = MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "MH1", clientId: "owned-mh1")
        saved.ownedSuppressConnectionStart = true
        defer { saved.stop() }
        let before = try #require(saved.machines.first?.routes)
        let active = try #require(saved.machines.first?.endpoint)
        #expect(saved.localHubMatch(real) == .moved(machineID: original.id, allowsLocalConnection: true))
        #expect(!saved.connectToMovedLocalHub(real))
        #expect(saved.machines.first?.routes == before)
        #expect(saved.machines.first?.endpoint == active)
    }

    @Test func movedLocalRouteNeverJoinsASecureProfileOrRepeats() {
        let local = MachineEndpoint(host: "127.0.0.1", port: 18792, expectedFingerprint: ClientIdentity().fingerprint)
        let secureRoute = MachineEndpoint(host: "127.0.0.1", port: 18793, secure: true)
        var secure = MachineState(endpoint: secureRoute, displayName: secureRoute.displayAddress)
        secure.secureProfile = SecureDirectProfileIdentity(id: UUID(), incarnation: 1)
        let securePreferred = secure.preferNewLocalRoute(local)
        #expect(!securePreferred)
        #expect(secure.routes == [secureRoute])

        let current = MachineEndpoint(host: "127.0.0.1", port: 18791)
        var legacy = MachineState(endpoint: current, displayName: current.displayAddress)
        let first = legacy.preferNewLocalRoute(local)
        let repeated = legacy.preferNewLocalRoute(local)
        #expect(first)
        #expect(!repeated)
        #expect(legacy.routes.map(\.id) == [local.id, current.id])
        #expect(legacy.id == current.id)
    }

    private func ack(sessionID: String?, harness: String? = nil) throws -> HelloAckMessage {
        var frame = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack_legacy")) as? [String: Any])
        for field in ["harnessSessionId", "claudeSessionId", "attachState"] { frame[field] = nil }
        frame["sessionId"] = sessionID
        frame["harness"] = harness
        return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: frame))
    }
    #endif
}
