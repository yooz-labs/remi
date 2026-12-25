import Foundation
import RemiUI
import Testing
@testable import RemiKit

#if os(macOS)
@MainActor
private final class DeliveryRelayProbe {
    var helloCount = 0
    var lists = 0
    var errorSessions: Set<String> = []
    var attached: Set<String> = []
    var generations: [UUID] = []
    func receive(_ event: RemiInboundEvent) {
        switch event {
        case .hello: helloCount += 1
        case .sessions: lists += 1
        case .structuredChatAdmission(let generation, _): generations.append(generation)
        case .composerAttachment(let session, let attachment, _): if attachment != nil { attached.insert(session) }
        case .error(let error, _):
            if case .string(let session)? = error.details?["sessionId"] { errorSessions.insert(session) }
        default: break
        }
    }
}

@MainActor
struct DeliveryRelaySourceTests {
    private enum Failure: Error { case deadline(String) }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_DELIVERY_RELAY_TESTS"] == "1",
        "Owned real Worker/HubRelay gate; run separately from native callback deadline tests."))
    func codexCensusIsReadOnlyAndNeverReachesRelayIngress() async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-relay-fixture.ts")
        let identity = ClientIdentity()
        let own = try OwnedRecoveryFixture.prepareDirectory()
        let log = own.appendingPathComponent("codex-source-relay.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        defer { try? errors.close() }
        let process = try await OwnedRecoveryFixture.launch(script: script, arguments: [identity.publicKeyBase64, "codex"],
            environment: ["TMPDIR": "/private/tmp"],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"],
            directory: own, standardError: errors, removeDirectoryOnStop: false)
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(45))
            if !Task.isCancelled, process.isRunning { process.terminateGroup() }
        }
        defer { watchdog.cancel() }
        func stop() async {
            _ = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(8), termTimeout: .seconds(4))
            #expect(!process.isRunning)
        }
        do {
            try await checkCodexCensus(process, identity: identity)
            await stop()
            try FileManager.default.removeItem(at: own)
        } catch {
            await stop()
            print("Owned Codex relay fixture log at \(log.path)")
            throw error
        }
    }

    private func checkCodexCensus(_ process: OwnedFixtureProcess, identity: ClientIdentity) async throws {
        let ready = try await process.readJSONObject()
        let pin = try RelayMachinePin(relayURL: #require(ready["relayURL"] as? String),
            machinePublicKey: #require(ready["machinePublicKey"] as? String))
        let url = try #require(pin.clientURL)
        let endpoint = MachineEndpoint(host: try #require(url.host), port: try #require(url.port), relayPin: pin)
        let store = MachineStore(endpoints: [endpoint], identity: identity,
            clientVersion: "owned-relay-codex", clientId: UUID().uuidString)
        defer { store.stop() }
        store.start()
        try await until("verified relay census") { store.machines.first?.activeSessions.count == 4 }
        let machine = try #require(store.machines.first)
        let codex = machine.activeSessions.filter { $0.harness == "codex" }
        #expect(Set(codex.map(\.acceptsTypedChat)) == [nil, true, false])
        for row in codex {
            #expect(!store.nativeChatAvailable(machineID: machine.id, session: row))
            let inputs = store.paneAvailabilityInputs(machineID: machine.id, sessionID: row.sessionId)
            let panes = RemiPaneAvailability(ack: inputs.ack, isConnected: inputs.isConnected,
                terminalBlock: inputs.terminalBlock, filesBlock: inputs.filesBlock)
            #expect(!panes.terminal.isAvailable)
            #expect(await !store.sendChat(machineID: machine.id, sessionId: row.sessionId, content: "owned unsent relay draft"))
        }
        let agy = try #require(machine.activeSessions.first { $0.harness == "agy" })
        #expect(agy.acceptsTypedChat == false)
        #expect(agy.chatMode == .readOnly)
        #expect(store.composerReadiness(machineID: machine.id, session: agy)
            == .readOnly(chatMode: .readOnly, routeMode: .relay))
        #expect(!store.nativeChatAvailable(machineID: machine.id, session: agy))
        let agyInputs = store.paneAvailabilityInputs(machineID: machine.id, sessionID: agy.sessionId)
        let agyPanes = RemiPaneAvailability(ack: agyInputs.ack, isConnected: agyInputs.isConnected,
            terminalBlock: agyInputs.terminalBlock, filesBlock: agyInputs.filesBlock)
        #expect(!agyPanes.terminal.isAvailable)
        #expect(agyPanes.terminalUnavailableReason(isLiveSession: true) == RemiPaneAvailability.TerminalMenuReason.relay)
        #expect(await !store.sendChat(machineID: machine.id, sessionId: agy.sessionId, content: "owned relay agy PTY draft"))
        #expect(store.outgoingHistory.isEmpty)
        try await process.writeLine("stats")
        let stats = try await process.readJSONObject()
        #expect(stats["inputs"] as? [String] == [])
        print("C0-NATIVE encrypted Worker/HubRelay: three Codex writer shapes, Terminal unavailable, \((stats["inputs"] as? [String])?.count ?? -1) legacy inputs; agy PTY read_only")
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_DELIVERY_RELAY_TESTS"] == "1",
        "Owned real Worker/HubRelay gate; run separately from native callback deadline tests."))
    func staleChatOriginCannotSealOrRetireAReplacementRelay() async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-relay-fixture.ts")
        let identity = ClientIdentity()
        let own = try OwnedRecoveryFixture.prepareDirectory()
        let log = own.appendingPathComponent("source-relay.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        let process = try await OwnedRecoveryFixture.launch(script: script, arguments: [identity.publicKeyBase64],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"],
            directory: own, standardError: errors, removeDirectoryOnStop: false)
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(45))
            if !Task.isCancelled, process.isRunning { process.terminateGroup() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        func stop() async {
            await connection?.stop()
            _ = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(8), termTimeout: .seconds(4))
            #expect(!process.isRunning, "Owned workerd fixture did not stop before its cleanup deadline")
            try? errors.close()
        }
        do {
            func line() async throws -> [String: Any] {
                try await process.readJSONObject()
            }
            let ready = try await line()
            #expect(ready["kind"] as? String == "ready")
            let pin = try RelayMachinePin(relayURL: #require(ready["relayURL"] as? String),
                machinePublicKey: #require(ready["machinePublicKey"] as? String))
            let probe = DeliveryRelayProbe()
            let active = RemiConnection(configuration: .init(url: try #require(pin.clientURL),
                clientVersion: "owned-delivery-relay", clientId: "owned-delivery-relay", relayPin: pin),
                identity: identity, stateHandler: { _ in },
                eventHandler: { event in Task { @MainActor in probe.receive(event) } })
            connection = active
            await active.start()
            try await until("original relay hello") { probe.helloCount == 1 }
            let oldOrigin = try #require(await active.chatOrigin())
            try await process.writeLine("restart")
            #expect(try await line()["kind"] as? String == "restarted")
            try await until("replacement relay hello") { probe.helloCount == 2 }
            let replacement = try #require(await active.chatOrigin())
            #expect(replacement != oldOrigin)
            // An older session, whose own greeting lets the app send to it, so that only the origin differs.
            let sessionID = try #require(ready["olderSession"] as? String)
            try await until("the replacement's admission") { probe.generations.count == 2 }
            #expect(await active.attachRelayStructuredChat(sessionID: sessionID, generation: probe.generations[1]))
            try await until("the older session's greeting") { probe.attached.contains(sessionID) }
            let stale = UserInputMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
                sessionId: sessionID, content: "must never reach relay ingress", claudeSessionId: nil)
            #expect(await active.sendChat(stale, origin: oldOrigin) == .notInvoked)
            #expect(await active.chatOrigin() == replacement)
            let current = UserInputMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
                sessionId: sessionID, content: "owned inert input to an absent session", claudeSessionId: nil)
            #expect(await active.sendChat(current, origin: replacement) == .handedOff)
            // The real hub refuses its absent child after admitting the frame. The replacement
            // must still decrypt the response and a later census, with no sequence gap or reset.
            try await until("current input reaches real relay") { probe.errorSessions.contains(current.sessionId) }
            let beforeLists = probe.lists
            try await active.send(SessionListRequestMessage(id: UUID().uuidString.lowercased(),
                timestamp: Date().ISO8601Format(), includeExternal: false))
            try await until("replacement relay remains usable") { probe.lists > beforeLists }
            #expect(await active.chatOrigin() == replacement)
            #expect(probe.helloCount == 2)
            try await process.writeLine("stats")
            let stats = try await line()
            #expect(stats["inputs"] as? [String] == [current.id])
            print("Owned relay stale-origin control: one current ingress, no stale ingress, unchanged replacement socket; log \(log.path)")
            await stop()
        } catch { await stop(); throw error }
    }

    private func until(_ label: String, _ condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(12))
        while ContinuousClock.now < deadline {
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw Failure.deadline(label)
    }
}
#endif
