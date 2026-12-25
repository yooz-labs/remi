import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

#if os(macOS)
/// End-to-end tests against the production hub from source and the fake Codex app-server,
/// both direct and over the encrypted Worker relay (ADR 0056).
@MainActor @Suite(.serialized)
struct SessionChoicesSourceTests {
    nonisolated static let relayRuns = ProcessInfo.processInfo.environment["REMI_DELIVERY_RELAY_TESTS"] == "1"

    private func runEndToEnd(mode: String) async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-swift-session-controls-\(mode)-\(UUID())")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: directory) }

        let firstIdentity = ClientIdentity()
        let secondIdentity = ClientIdentity()
        let fixture = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Integration/session-controls-fixture.ts")
        let environment = ProcessInfo.processInfo.environment
        let args = mode == "relay"
            ? ["bun", fixture.path, "relay", firstIdentity.publicKeyBase64, secondIdentity.publicKeyBase64]
            : ["bun", fixture.path, "direct"]
        let process = try await OwnedFixtureProcess(
            executablePath: "/usr/bin/env",
            arguments: args,
            currentDirectoryURL: directory,
            environment: [
                "HOME": directory.path,
                "TMPDIR": environment["TMPDIR"] ?? directory.deletingLastPathComponent().path,
                "PATH": environment["PATH"] ?? "/usr/bin:/bin",
            ],
            ownedDirectory: directory,
            removeDirectoryOnStop: false
        )

        func command(_ line: String) async throws -> [String: Any] {
            try await process.writeLine(line)
            return try await process.readJSONObject(timeout: .seconds(35))
        }

        func stop() async -> Int32? {
            await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(20), termTimeout: .seconds(5))
        }

        var stores: [MachineStore] = []
        do {
            let ready = try await process.readJSONObject(timeout: .seconds(90))
            let port = try #require(ready["port"] as? Int)
            try #require(port >= 18_790)
            let workDir = try #require(ready["directory"] as? String)
            let endpoint: MachineEndpoint
            if mode == "relay" {
                let relayURL = try #require(ready["relayURL"] as? String)
                let machineKey = try #require(ready["machinePublicKey"] as? String)
                endpoint = MachineEndpoint(
                    host: "relay-\(port)",
                    port: port,
                    relayPin: try RelayMachinePin(relayURL: relayURL, machinePublicKey: machineKey)
                )
            } else {
                endpoint = MachineEndpoint(host: "127.0.0.1", port: port)
            }

            func connect(_ identity: ClientIdentity, label: String) async throws -> MachineStore {
                let store = MachineStore(
                    endpoints: [endpoint],
                    identity: identity,
                    clientVersion: "owned-session-controls",
                    clientId: label
                )
                stores.append(store)
                store.start()
                if mode == "direct" {
                    try await wait("approval prompt") {
                        store.machines[0].status == .waitingForApproval(fingerprint: identity.fingerprint)
                    }
                    _ = try await command("approve \(identity.fingerprint)")
                    store.retryApproval(for: store.machines[0].endpoint)
                }
                let id = store.machines[0].id
                try await wait("session_controls capability") {
                    store.sessionControlsSupport(machineID: id).route != nil
                }
                return store
            }

            let first = try await connect(firstIdentity, label: "sc-\(mode)-first")
            let machineID = first.machines[0].id

            // 1. Open draft, list models from the real hub + fake Codex app-server.
            let draft = NewSessionDraft(
                machines: first.machines,
                recentRepositoriesByMachine: [:],
                preferredMachineID: machineID,
                preferredRepository: workDir,
                store: first
            )
            draft.harness = "codex"
            try await wait("profile lookup ready") {
                if case .ready = draft.profileLookup { return true }
                return false
            }
            draft.selectProfile("work")
            try await wait("model choices listed") {
                if case .listed(let models) = draft.currentChoices, models.count == 2 { return true }
                return false
            }
            #expect(draft.listedModels.map(\.id) == ["gpt-6.2-sol", "gpt-6-luna"])
            #expect(draft.listedModels.first?.isDefault == true)

            // 2. Choose GPT-6 Luna at High effort and start the session.
            draft.selectModelChoice(.init(model: "gpt-6-luna", effort: "high"))
            #expect(draft.launchChoice == .init(model: "gpt-6-luna", effort: "high"))
            #expect(draft.createInProfile())
            try await wait("session created (msg=\(String(describing: draft.profileCreateMessage)))") {
                draft.profileCreated || draft.profileCreateMessage != nil
            }
            #expect(draft.profileCreateMessage == nil)
            #expect(draft.profileCreated)

            // 3. Verify the spawned codex CLI received `--model=gpt-6-luna` and the app-server got `effort: high`.
            let bound = try await command("bind-thread")
            let argv = try #require(bound["argv"] as? [String])
            let hasModelArg = argv.contains("--model=gpt-6-luna")
                || (argv.firstIndex(of: "--model").map { $0 + 1 < argv.count && argv[$0 + 1] == "gpt-6-luna" } ?? false)
            #expect(hasModelArg, "Expected codex argv to carry gpt-6-luna, got \(argv)")
            let updates = try #require(bound["effortUpdates"] as? [[String: Any]])
            #expect(updates.contains { $0["effort"] as? String == "high" })

            // 4. Live session details show the configured model & effort.
            try await wait("first client sees initial controls") {
                guard let session = first.machines[0].sessions.first(where: { $0.source == "daemon" }) else { return false }
                let controls = first.sessionControls(machineID: machineID, sessionID: session.sessionId)
                return controls?.model.id == "gpt-6-luna" && controls?.effort == "high"
            }
            let sessionID = try #require(first.machines[0].sessions.first(where: { $0.source == "daemon" })?.sessionId)
            #expect(RemiSessionModelHeader.displayText(for: first.sessionControls(machineID: machineID, sessionID: sessionID))
                == "gpt-6-luna · High")

            // 5. A change in the terminal updates the details on the already-open client.
            _ = try await command("terminal-change gpt-6.2-sol low")
            try await wait("terminal change reaches first client") {
                let controls = first.sessionControls(machineID: machineID, sessionID: sessionID)
                return controls?.model.id == "gpt-6.2-sol" && controls?.effort == "low"
            }
            #expect(RemiSessionModelHeader.displayText(for: first.sessionControls(machineID: machineID, sessionID: sessionID))
                == "gpt-6.2-sol · Low")

            // 6. A fresh client opening the session through the production route receives the updated
            //    controls on the first admitted session hello_ack (not only from the broadcast row).
            let second = try await connect(secondIdentity, label: "sc-\(mode)-second")
            let secondMachineID = second.machines[0].id
            try await wait("second client lists session") {
                second.machines[0].sessions.contains { $0.sessionId == sessionID && $0.source == "daemon" }
            }
            second.prepareComposer(machineID: secondMachineID, sessionID: sessionID)
            second.ensureTranscript(machineID: secondMachineID, sessionId: sessionID)
            try await wait("second client admits first session hello_ack") {
                second.firstAdmittedSessionHelloControls(machineID: secondMachineID, sessionID: sessionID) != nil
            }
            let firstHelloControls = try #require(
                second.firstAdmittedSessionHelloControls(machineID: secondMachineID, sessionID: sessionID)
            )
            #expect(firstHelloControls?.model.id == "gpt-6.2-sol")
            #expect(firstHelloControls?.effort == "low")
            let liveControls = second.sessionControls(machineID: secondMachineID, sessionID: sessionID)
            #expect(liveControls?.model.id == "gpt-6.2-sol")
            #expect(liveControls?.effort == "low")
            #expect(RemiSessionModelHeader.displayText(for: liveControls) == "gpt-6.2-sol · Low")
        } catch {
            stores.forEach { $0.stop() }
            _ = await stop()
            throw error
        }
        stores.forEach { $0.stop() }
        #expect(await stop() == 0)
    }

    @Test func directHubListChooseStartAndTerminalChange() async throws {
        try await runEndToEnd(mode: "direct")
    }

    @Test(.enabled(if: Self.relayRuns))
    func relayHubListChooseStartAndTerminalChange() async throws {
        try await runEndToEnd(mode: "relay")
    }

    /// Reproduces the Automatic Relay -> Direct route switch race while a choice-bearing create is
    /// waiting inside `RemiConnection`'s relay write queue with the old relay socket still open:
    /// revoking the route admission must prevent any write on the retired relay socket.
    @Test(.enabled(if: Self.relayRuns))
    func automaticSwitchToDirectBlocksQueuedRelayCreateWrite() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-swift-session-controls-race-\(UUID())")
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: directory) }

        let clientIdentity = ClientIdentity()
        let fixture = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Integration/session-controls-fixture.ts")
        let environment = ProcessInfo.processInfo.environment
        let process = try await OwnedFixtureProcess(
            executablePath: "/usr/bin/env",
            arguments: ["bun", fixture.path, "relay", clientIdentity.publicKeyBase64],
            currentDirectoryURL: directory,
            environment: [
                "HOME": directory.path,
                "TMPDIR": environment["TMPDIR"] ?? directory.deletingLastPathComponent().path,
                "PATH": environment["PATH"] ?? "/usr/bin:/bin",
            ],
            ownedDirectory: directory,
            removeDirectoryOnStop: false
        )

        func stop() async -> Int32? {
            await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(20), termTimeout: .seconds(5))
        }

        var store: MachineStore?
        do {
            let ready = try await process.readJSONObject(timeout: .seconds(90))
            let port = try #require(ready["port"] as? Int)
            let workDir = try #require(ready["directory"] as? String)
            let relayURL = try #require(ready["relayURL"] as? String)
            let machineKey = try #require(ready["machinePublicKey"] as? String)
            let relayEndpoint = MachineEndpoint(
                host: "relay-\(port)",
                port: port,
                relayPin: try RelayMachinePin(relayURL: relayURL, machinePublicKey: machineKey)
            )
            let directEndpoint = MachineEndpoint(host: "127.0.0.1", port: port)

            let s = MachineStore(
                endpoints: [relayEndpoint],
                identity: clientIdentity,
                clientVersion: "owned-session-controls-race",
                clientId: "sc-race"
            )
            store = s
            s.machines[0].connectionPreference = .automatic
            s.start()

            let machineID = s.machines[0].id
            try await wait("relay session_controls admitted") {
                s.sessionControlsSupport(machineID: machineID).route?.endpoint == relayEndpoint
            }
            let relayRoute = try #require(s.sessionControlsSupport(machineID: machineID).route)
            let relayConnection = try #require(s.connections[relayEndpoint])
            let relayOrigin = try #require(await relayConnection.chatOrigin())
            defer { Task { await relayConnection.stop() } }

            // Pause the create_session_request write right inside deliver's relay send queue.
            final class WriteGate: @unchecked Sendable {
                private let lock = NSLock()
                private var entered = false
                private var released = false
                private var releaseCont: CheckedContinuation<Void, Never>?

                private func markEntered() -> Bool {
                    lock.lock()
                    defer { lock.unlock() }
                    entered = true
                    return released
                }

                private func storeContinuation(_ cont: CheckedContinuation<Void, Never>) -> Bool {
                    lock.lock()
                    defer { lock.unlock() }
                    if released { return true }
                    releaseCont = cont
                    return false
                }

                var hasEntered: Bool {
                    lock.lock()
                    defer { lock.unlock() }
                    return entered
                }

                func pause() async {
                    if markEntered() { return }
                    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                        if storeContinuation(cont) { cont.resume() }
                    }
                }

                func release() {
                    lock.lock()
                    released = true
                    let cont = releaseCont
                    releaseCont = nil
                    lock.unlock()
                    cont?.resume()
                }
            }

            let gate = WriteGate()
            defer { gate.release() }
            await relayConnection.ownedSetBeforeRelayWrite { data in
                if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   obj["type"] as? String == "create_session_request" {
                    await gate.pause()
                }
            }

            var createOutcome: AccountProfileCreateOutcome?
            let submission = NewSessionDraft.Submission(
                endpoint: relayEndpoint,
                directory: workDir,
                harness: "codex",
                arguments: [],
                workspace: nil,
                model: "gpt-6-luna",
                effort: "high"
            )
            let requestID = s.createSessionInProfile(submission, profileID: "work", route: relayRoute) { outcome in
                createOutcome = outcome
            }
            #expect(requestID != nil)

            // Wait (bounded) until the relay write is paused inside deliver, then switch Automatic
            // to Direct while keeping the old relay socket open and admitted so only the atomic
            // revocable admission lock prevents sealing and writing on the retired relay socket.
            try await wait("relay write pauses in deliver", seconds: 15) { gate.hasEntered }
            // Keep relayConnection alive and open during routeDidConnect (simulating the window
            // before async connection.stop() executes on the relay actor).
            _ = s.connections.removeValue(forKey: relayEndpoint)
            s.machines[0].addRoute(directEndpoint)
            s.routeDidConnect(directEndpoint, machineIndex: 0)
            #expect(!relayRoute.admissionToken.isActive)
            #expect(await relayConnection.chatOrigin() == relayOrigin, "Old relay socket must still be open")

            // Unpause the relay write; withActiveLock must reject before seal/socket.send even
            // though the old relay socket is still open and admitted.
            gate.release()
            try await wait("queued relay create settles without sending", seconds: 15) { createOutcome != nil }
            #expect(createOutcome == .routeChanged)
            #expect(!s.profileCreateIsUncertain(machineID: machineID))
            #expect(await relayConnection.chatOrigin() == relayOrigin, "Rejection must come from revoked admission, not socket close")
            await relayConnection.stop()
        } catch {
            store?.stop()
            _ = await stop()
            throw error
        }
        store?.stop()
        #expect(await stop() == 0)
    }

    private func wait(_ label: String, seconds: Int = 35, _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        try #require(condition(), "Timed out waiting for: \(label)")
    }
}
#endif
