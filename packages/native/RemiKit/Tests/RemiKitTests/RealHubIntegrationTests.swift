import Foundation
import Testing
@testable import RemiKit

#if os(macOS)

private actor RealHubRecorder {
    var states: [RemiConnectionState] = []
    var events: [RemiInboundEvent] = []
    var authenticatedKey: Data?

    func record(_ state: RemiConnectionState) { states.append(state) }
    func record(_ event: RemiInboundEvent) {
        events.append(event)
        if case .hello(_, let key) = event { authenticatedKey = key }
    }

    func isWaiting(for fingerprint: String) -> Bool {
        states.contains(.awaitingLocalApproval(fingerprint: fingerprint))
    }

    var connected: Bool {
        states.contains { if case .connected = $0 { true } else { false } }
    }
    var authenticatedHello: Bool { connected && authenticatedKey != nil }

    var errorCodes: [String] {
        events.compactMap { if case .error(let error, _, _) = $0 { error.code } else { nil } }
    }

    var receivedSessionList: Bool {
        events.contains { if case .sessions = $0 { true } else { false } }
    }
}

struct RealHubIntegrationTests {
    /// Opt-in because it launches no stand-in server: the source daemon must already be running.
    /// Run with REMI_E2E_URL, REMI_E2E_HOME and REMI_REPO_ROOT set.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_E2E_URL"] != nil &&
        ProcessInfo.processInfo.environment["REMI_E2E_HOME"] != nil &&
        ProcessInfo.processInfo.environment["REMI_REPO_ROOT"] != nil,
        "Requires an owned source hub; see RealHubIntegrationTests.swift."))
    func authenticatesAndListsSessionsFromRealSourceHub() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let urlString = environment["REMI_E2E_URL"],
              let url = URL(string: urlString),
              let remiHome = environment["REMI_E2E_HOME"],
              let repositoryRoot = environment["REMI_REPO_ROOT"]
        else { return }

        let identity = ClientIdentity()
        let recorder = RealHubRecorder()
        let connection = RemiConnection(
            configuration: RemiConnectionConfiguration(
                url: url,
                clientVersion: "native-e2e",
                clientId: "native-e2e-\(UUID().uuidString.lowercased())"
            ),
            identity: identity,
            stateHandler: { state in Task { await recorder.record(state) } },
            eventHandler: { event in Task { await recorder.record(event) } }
        )

        await connection.start()
        try await waitUntil { await recorder.isWaiting(for: identity.fingerprint) }
        try await authorize(
            fingerprint: identity.fingerprint,
            remiHome: remiHome,
            repositoryRoot: repositoryRoot
        )
        await connection.retryAfterApproval()
        try await waitUntil { await recorder.connected }

        try await connection.send(SessionListRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            includeExternal: false
        ))
        try await waitUntil { await recorder.receivedSessionList }
        // The initial Hello is refused until the signed response succeeds (#1242).
        // That handshake response must not become a stale warning after connection.
        #expect(await !recorder.errorCodes.contains("AUTH_REQUIRED"))
        try await connection.send(UnknownClientMessage(
            id: UUID().uuidString.lowercased(), type: "owned-unknown-message"
        ))
        try await waitUntil { await recorder.errorCodes.contains("INVALID_MESSAGE") }
        #expect(await recorder.errorCodes.contains("INVALID_MESSAGE"))
        await connection.stop()
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_E2E_URL"] != nil &&
        ProcessInfo.processInfo.environment["REMI_E2E_HOME"] != nil &&
        ProcessInfo.processInfo.environment["REMI_REPO_ROOT"] != nil,
        "Requires an owned source hub; see RealHubIntegrationTests.swift."))
    @MainActor func savedFullPinReconnectsThroughTheRealDirectHandshake() async throws {
        let environment = ProcessInfo.processInfo.environment
        let urlString = try #require(environment["REMI_E2E_URL"])
        let url = try #require(URL(string: urlString))
        let remiHome = try #require(environment["REMI_E2E_HOME"])
        let root = try #require(environment["REMI_REPO_ROOT"])
        let identity = ClientIdentity()
        let recorder = RealHubRecorder()
        let initial = RemiConnection(configuration: .init(url: url, clientVersion: "native-pin-test", clientId: "native-pin-test"),
            identity: identity, stateHandler: { state in Task { await recorder.record(state) } },
            eventHandler: { event in Task { await recorder.record(event) } })
        await initial.start()
        try await waitUntil { await recorder.isWaiting(for: identity.fingerprint) }
        try await authorize(fingerprint: identity.fingerprint, remiHome: remiHome, repositoryRoot: root)
        await initial.retryAfterApproval()
        try await waitUntil { await recorder.authenticatedHello }
        let authenticatedKey = await recorder.authenticatedKey
        let key = try #require(authenticatedKey)
        await initial.stop()

        let defaultsKey = "remi.saved-pin.real-hub.\(UUID())"
        defer { UserDefaults.standard.removeObject(forKey: defaultsKey) }
        let saved = MachineConfigurationStore(key: defaultsKey)
        let endpoint = MachineEndpoint(host: try #require(url.host), port: try #require(url.port))
        saved.saveProfiles([MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key),
            routes: [endpoint], connectionPreference: .localOnly, machinePublicKey: RelayCrypto.b64(key))])
        let restored = MachineStore(profiles: try saved.loadProfilesValidated(), identity: identity,
            clientVersion: "native-pin-test", clientId: "native-pin-test")
        #expect(restored.machines.first?.endpoint.expectedPublicKey == key.base64EncodedString())
        restored.start()
        defer { restored.stop() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while restored.machines.first?.status != .connected, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(restored.machines.first?.status == .connected)
        #expect(restored.persistableProfiles.first?.machinePublicKey == RelayCrypto.b64(key))
    }

    @Test @MainActor func thisMacSettingsUseSignedHubAndPreserveUnrelatedBytes() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-swift-local-hub-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700])
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/local-hub-probe-fixture.ts")
        let process = try await OwnedFixtureProcess(executablePath: "/usr/bin/env",
            arguments: ["bun", fixture.path, "--settings"], currentDirectoryURL: directory,
            environment: [
                "HOME": directory.path,
                "TMPDIR": directory.path,
                "PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin",
            ], ownedDirectory: directory)
        let identity = ClientIdentity()
        let store = MachineStore(endpoints: [], identity: identity, clientVersion: "MH2B", clientId: "owned-mh2b")
        func command(_ line: String, confirms field: String) async throws {
            try await process.writeLine(line)
            let receipt = try await process.readJSONObject(timeout: .seconds(8), maxBytes: 1024)
            try #require(receipt[field] as? Bool == true, Comment(rawValue: field))
        }

        do {
            let hello = try await process.readJSONObject(timeout: .seconds(15), maxBytes: 1024)
            let port = try #require(hello["port"] as? Int)
            try #require(LocalHubProbe.developmentPorts.contains(port))
            let responder = try #require(await LocalHubProbe.scan(ports: [port]))
            try #require(responder.fingerprint == hello["fingerprint"] as? String)
            try #require(store.addThisMac(responder))
            try await waitForSettings {
                store.machines.first?.status == .waitingForApproval(fingerprint: identity.fingerprint)
            }
            try await command("approve \(identity.fingerprint)", confirms: "approved")
            store.retryApproval(for: try #require(store.machines.first).endpoint)
            try await waitForSettings { store.localHubConfigRoute(responder) != nil }

            let key = "awake.question_hold_minutes"
            func state() -> LocalHubConfigState { store.localHubConfig(responder) }
            func row() -> HubConfigSetting? { state().snapshot?.settings.first { $0.key == key } }

            store.selectLocalHubConfig(responder)
            try await waitForSettings { state().snapshot != nil }
            #expect(state().snapshot?.canWrite == false)
            #expect(row()?.writable == false)
            #expect(row()?.value == .integer(45))
            print("MH2B signed scratch hub: read; scope absent; configured row loaded")

            try await command("grant-settings \(identity.fingerprint)", confirms: "granted")
            store.refreshLocalHubConfig(responder)
            try await waitForSettings { state().snapshot?.canWrite == true }
            store.editLocalHubConfig(.set(key: key, value: .integer(63)),
                revision: try #require(state().snapshot).revision, responder: responder)
            try await waitForSettings { row()?.value == .integer(63) && !state().isBusy }

            try await command("hand-edit", confirms: "edited")
            let stale = try #require(state().snapshot).revision
            store.editLocalHubConfig(.reset(key: key), revision: stale, responder: responder)
            try await waitForSettings { state().snapshot != nil && state().snapshot?.revision != stale && !state().isBusy }
            #expect(state().notice?.key == key)
            #expect(state().notice?.message.contains("changed since it was read") == true)
            #expect(row()?.value == .integer(63))

            try await command("pause-hub", confirms: "paused")
            store.editLocalHubConfig(.reset(key: key), revision: try #require(state().snapshot).revision, responder: responder)
            try await waitForSettings { state().notice?.message.contains("before trying again") == true }
            try await command("resume-hub", confirms: "resumed")
            try await waitForSettings { state().snapshot != nil && !state().isBusy }
            #expect(row()?.value == .integer(63))
            #expect(state().notice != nil)

            store.editLocalHubConfig(.reset(key: key), revision: try #require(state().snapshot).revision, responder: responder)
            try await waitForSettings { row()?.value == .integer(30) && !state().isBusy }
            #expect(row()?.setInFile == false)
            try await command("check-reset", confirms: "bytesPreserved")
            print("MH2B signed scratch hub: granted write; hand-edit conflict and reread; dry-run timeout without write; reset; unrelated bytes preserved")

            // The scratch hub runs no session, so its signed status reports Level 1 idle. Pin that
            // known state first, so the check after the loss proves a change and not a constant.
            try await waitForSettings { store.localHubLevel1(responder) == .idle }
            try await command("stop-hub", confirms: "stopped")
            try await waitForSettings { store.localHubConfigRoute(responder) == nil }
            #expect(state().snapshot == nil)
            #expect(!state().isBusy)
            #expect(store.localHubLevel1(responder) == .unknown)
            print("MH2B signed scratch hub: Level 1 idle while connected; settings and Level 1 cleared to unknown on disconnect")
        } catch {
            store.stop()
            _ = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(8), termTimeout: .seconds(3))
            throw error
        }
        store.stop()
        let code = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(8), termTimeout: .seconds(3))
        #expect(code == 0)
    }

    @MainActor
    private func waitForSettings(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(12))
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        try #require(condition(), "Owned settings hub condition timed out")
    }

    private struct UnknownClientMessage: Encodable, Sendable {
        let id: String
        let type: String
    }

    private func waitUntil(
        timeout: Duration = .seconds(10),
        condition: @escaping @Sendable () async -> Bool
    ) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: timeout)
        while clock.now < deadline {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        Issue.record("Timed out waiting for real hub state")
    }

    private func authorize(
        fingerprint: String,
        remiHome: String,
        repositoryRoot: String
    ) async throws {
        let status = try await OwnedBlockingWork.runIO {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            process.arguments = [
                "bun", "run", "packages/daemon/src/cli.ts",
                "authorize", fingerprint, "--label", "native-e2e",
            ]
            process.currentDirectoryURL = URL(fileURLWithPath: repositoryRoot)
            var environment = ProcessInfo.processInfo.environment
            environment["REMI_HOME"] = remiHome
            process.environment = environment
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus
        }
        #expect(status == 0)
    }
}
#endif
