import Dispatch
import Foundation
import RemiUI
import Testing
@testable import RemiKit

#if os(macOS)
private actor DeliverySendGate {
    var entered = false
    var released = false
    func hold() async throws {
        entered = true
        while !released { try await Task.sleep(for: .milliseconds(5)) }
    }
    func release() { released = true }
}

private actor DeliveryImageObservation {
    var admitted = false
    var sessions = false
    func receive(_ event: RemiInboundEvent) {
        if case .hello = event { admitted = true }
        if case .sessions = event { sessions = true }
    }
}

private struct DeliveryUncheckedBox<Value>: @unchecked Sendable {
    let value: Value
}

@Suite(.serialized)
struct DeliverySourceTests {
    private enum Failure: Error { case deadline(String), afterInvocation }

    private static func configureProcess(_ process: Process, script: URL, arguments: [String],
                                         bunExecutable: String?) throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-swift-recovery-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let bin = directory.appendingPathComponent("bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        for name in ["claude", "codex"] {
            try Data("#!/bin/sh\nexit 88\n".utf8).write(to: bin.appendingPathComponent(name))
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bin.appendingPathComponent(name).path)
        }
        let inherited = (ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin")
            .split(separator: ":").filter { $0.hasPrefix("/") }.joined(separator: ":")
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = [bunExecutable ?? "bun", script.path] + arguments
        process.currentDirectoryURL = directory
        process.environment = ["HOME": directory.path, "REMI_HOME": directory.appendingPathComponent("state").path,
            "PATH": bin.path + ":" + inherited, "TMPDIR": FileManager.default.temporaryDirectory.path]
        return directory
    }

    @Test func realSourceSocketCannotAuthorizeImageBeginOnUnqualifiedRoute() async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-source-fixture.ts")
        let identity = ClientIdentity()
        let peer = Process()
        let own = try Self.configureProcess(peer, script: script,
            arguments: ["image", identity.publicIdentity.publicKey],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let output = Pipe(), input = Pipe()
        // A peer that already exited must not kill the test runner with SIGPIPE.
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("image-source.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        peer.standardOutput = output; peer.standardInput = input; peer.standardError = errors
        try peer.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled, peer.isRunning { peer.terminate() }
        }
        defer { watchdog.cancel() }
        var connection: RemiConnection?
        func stop() async {
            await connection?.stop()
            if peer.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(4))
            while peer.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if peer.isRunning { peer.terminate() }
            let end = ContinuousClock.now.advanced(by: .seconds(2))
            while peer.isRunning, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(20)) }
            #expect(!peer.isRunning)
            try? errors.close()
        }
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(from: output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let session = try #require(ready["sessionId"] as? String)
            let publicKey = try #require(ready["publicKey"] as? String)
            let machineKey = try #require(Data(base64Encoded: publicKey))
            let observations = DeliveryImageObservation()
            let client = RemiConnection(configuration: .init(url: try #require(URL(string: "ws://127.0.0.1:\(port)/ws")),
                clientVersion: "owned", clientId: "owned", expectedServerPublicKey: publicKey), identity: identity,
                stateHandler: { _ in }, eventHandler: { event in Task { await observations.receive(event) } })
            connection = client
            await client.start()
            try await until("source hello") { await observations.admitted }
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-31T00:00:00.000Z", sessionId: session)
            let binding = AttachedBinding(harness: .claude, harnessSessionId: "owned-source-binding")
            let begin = ImageUploadBegin(header: header, binding: binding, mediaType: .png, byteLength: 3,
                                         digest: WireGuards.encodeBase64URL(Data(repeating: 1, count: 32)))
            #expect(await client.imageBeginAuthority(for: begin, machineKey: machineKey) == nil)
            try await client.send(SessionListRequestMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format()))
            try await until("source sessions") { await observations.sessions }
            let stats = try await Self.readStats(writingTo: DeliveryUncheckedBox(value: input.fileHandleForWriting),
                                                  readingFrom: DeliveryUncheckedBox(value: output.fileHandleForReading))
            #expect(stats["images"] as? Int == 0)
            await stop()
        } catch {
            await stop()
            throw error
        }
    }

    @Test(arguments: ["refuse", "allow", "partial", "agy-pty", "codex-terminal", "codex-legacy", "codex-hello"])
    func actualSourceInputFollowsNativeChatPolicy(_ mode: String) async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-source-fixture.ts")
        let identity = ClientIdentity()
        let own = try OwnedRecoveryFixture.prepareDirectory()
        let log = own.appendingPathComponent("source.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        let peer = try await OwnedRecoveryFixture.launch(script: script,
            arguments: [mode, identity.publicIdentity.publicKey],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"],
            directory: own, standardError: errors, removeDirectoryOnStop: false)
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled, peer.isRunning { peer.terminateGroup() }
        }
        defer { watchdog.cancel() }
        func stop() async {
            _ = await peer.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(4))
            #expect(!peer.isRunning, "Owned delivery fixture cleanup deadline")
            try? errors.close()
        }
        do {
            let ready = try OwnedFixtureProcess.decodeJSONObject(await peer.readLineData())
            let port = try #require(ready["port"] as? Int)
            let session = try #require(ready["sessionId"] as? String)
            #expect(port != 18765)
            if mode.hasPrefix("codex-") {
                try await checkCodexRefusal(mode: mode, port: port, session: session, identity: identity,
                    ready: ready, directory: own, peer: peer)
            } else if mode == "agy-pty" {
                try await checkAgyPtyReadOnly(port: port, session: session, identity: identity,
                    ready: ready, directory: own, peer: peer)
            } else {
                try await exerciseStore(mode: mode, port: port, session: session, identity: identity, log: log, peer: peer)
            }
            await stop()
        } catch {
            await stop()
            throw error
        }
    }

    @MainActor
    private func checkCodexRefusal(mode: String, port: Int, session: String, identity: ClientIdentity,
                                   ready: [String: Any], directory: URL, peer: OwnedFixtureProcess) async throws {
        let secure = mode == "codex-terminal"
        let publicKey = try #require(ready["publicKey"] as? String)
        let store = MachineStore(endpoints: [], identity: identity, clientVersion: "owned-codex-delivery",
            clientId: UUID().uuidString)
        var tlsSession: URLSession?
        defer {
            store.stop()
            tlsSession?.invalidateAndCancel()
        }
        let endpoint: MachineEndpoint
        if secure {
            let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
            let urlSession = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
            tlsSession = urlSession
            store.useOwnedTestSession(urlSession)
            store.ownedSecureFixtureAdmissionControl = true
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: directory))
            endpoint = .secureDirect(host: "127.0.0.1", port: port, expectedPublicKey: publicKey)
        } else {
            endpoint = MachineEndpoint(host: "127.0.0.1", port: port, expectedPublicKey: publicKey)
        }
        store.start()
        store.addMachine(endpoint, displayName: "Owned Codex fixture")
        try await until("Codex source session") {
            store.machines.first?.activeSessions.contains { $0.sessionId == session } == true
        }
        let machine = try #require(store.machines.first)
        let row = try #require(machine.activeSessions.first { $0.sessionId == session })
        #expect(row.harness == (mode == "codex-hello" ? nil : "codex"))
        #expect(row.acceptsTypedChat == (secure ? true : nil))
        #expect(store.nativeChatHarness(machineID: machine.id, session: row) == "codex")
        let inputs = store.paneAvailabilityInputs(machineID: machine.id, sessionID: session)
        let panes = RemiPaneAvailability(ack: inputs.ack, isConnected: inputs.isConnected,
            terminalBlock: inputs.terminalBlock, filesBlock: inputs.filesBlock)
        #expect(panes.terminal.isAvailable == secure)
        let key = store.sessionKey(machineID: machine.id, sessionID: session)
        let connection = try #require(store.connection(for: key))
        let origin = try #require(await connection.chatOrigin())
        #expect(await !store.sendChat(machineID: machine.id, sessionId: session, content: "owned unsent Codex draft"))
        #expect(store.outgoingMessages(machineID: machine.id, sessionID: session).isEmpty)
        #expect(store.outgoingHistory.isEmpty)
        #expect(await connection.chatOrigin() == origin)
        try await peer.writeLine("stats")
        let stats = try await peer.readJSONObject()
        #expect(stats["inputs"] as? Int == 0)
        #expect(stats["outputBytes"] as? Int == 0)
        print("C0-NATIVE direct \(mode): signed route, Terminal \(panes.terminal.isAvailable), \(stats["inputs"] ?? "?") legacy inputs")
    }

    @MainActor
    private func checkAgyPtyReadOnly(port: Int, session: String, identity: ClientIdentity,
                                     ready: [String: Any], directory: URL, peer: OwnedFixtureProcess) async throws {
        let publicKey = try #require(ready["publicKey"] as? String)
        let store = MachineStore(endpoints: [], identity: identity, clientVersion: "owned-agy-pty",
            clientId: UUID().uuidString)
        let ca = try OwnedRelayCA(path: #require(ready["certPath"] as? String))
        let urlSession = URLSession(configuration: .ephemeral, delegate: ca, delegateQueue: nil)
        defer {
            store.stop()
            urlSession.invalidateAndCancel()
        }
        store.useOwnedTestSession(urlSession)
        store.ownedSecureFixtureAdmissionControl = true
        store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: directory))
        let endpoint = MachineEndpoint.secureDirect(host: "127.0.0.1", port: port, expectedPublicKey: publicKey)
        store.start()
        store.addMachine(endpoint, displayName: "Owned Agy PTY fixture")
        try await until("Agy PTY source session") {
            store.machines.first?.activeSessions.contains { $0.sessionId == session } == true
        }
        let machine = try #require(store.machines.first)
        let row = try #require(machine.activeSessions.first { $0.sessionId == session })
        #expect(row.harness == "agy")
        #expect(row.acceptsTypedChat == false)
        #expect(row.chatMode == .readOnly)
        #expect(store.composerReadiness(machineID: machine.id, session: row)
            == .readOnly(chatMode: .readOnly, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machine.id, session: row))
        let inputs = store.paneAvailabilityInputs(machineID: machine.id, sessionID: session)
        let panes = RemiPaneAvailability(ack: inputs.ack, isConnected: inputs.isConnected,
            terminalBlock: inputs.terminalBlock, filesBlock: inputs.filesBlock)
        #expect(panes.terminal.isAvailable)
        #expect(panes.terminalUnavailableReason(isLiveSession: true) == nil)
        #expect(await !store.sendChat(machineID: machine.id, sessionId: session, content: "owned unsent agy draft"))
        #expect(store.outgoingMessages(machineID: machine.id, sessionID: session).isEmpty)
        try await peer.writeLine("stats")
        let stats = try await peer.readJSONObject()
        #expect(stats["inputs"] as? Int == 0)
        #expect(stats["outputBytes"] as? Int == 0)
        print("Direct WSS agy PTY: read_only, Terminal available, zero inputs")
    }

    @MainActor
    private func exerciseStore(mode: String, port: Int, session: String, identity: ClientIdentity, log: URL,
                               peer: OwnedFixtureProcess) async throws {
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: port)
        let active = MachineStore(endpoints: [endpoint], identity: identity,
            clientVersion: "owned-delivery-test", clientId: UUID().uuidString)
        defer { active.stop() }
        active.outgoingUncertaintyDelay = .milliseconds(600)
        active.start()
        do { try await until("source session") { active.machines.first?.activeSessions.contains { $0.sessionId == session } == true } }
        catch {
            print("Owned delivery connection: \(String(describing: active.machines.first?.status)); source \(log.path)"); throw error }
        let machine = try #require(active.machines.first?.id)
        if mode == "allow" {
            #expect(active.machines.first?.activeSessions.first { $0.sessionId == session }?.harness == "claude")
        }
        let key = active.sessionKey(machineID: machine, sessionID: session)
        let connection = try #require(active.connection(for: key))
        let gate = DeliverySendGate()
        // Hold after a real socket invocation so the daemon outcome can beat send return.
        await connection.ownedSetChatSendReturn {
            try await gate.hold()
            if mode == "allow" { throw Failure.afterInvocation }
        }
        let send = Task { await active.sendChat(machineID: machine, sessionId: session, content: "owned inert input") }
        try await until("outcome") { await gate.entered }
        if mode == "refuse" { try await until("outcome") { active.outgoingBySession[key]?.items.first?.delivery == .refused } }
        if mode == "partial" { try await until("outcome") { active.outgoingBySession[key]?.items.first?.delivery == .uncertain } }
        await gate.release()
        #expect(await send.value) // Draft now belongs to the retained row, including uncertainty.
        let expected: OutgoingMessage.Delivery = mode == "refuse" ? .refused : .uncertain
        #expect(active.outgoingBySession[key]?.items.first?.delivery == expected)
        let oldOrigin = try #require(await connection.chatOrigin())
        // A concurrent history refusal has session identity but no message identity.
        active.loadTranscript(machineID: machine, sessionId: session)
        try await until("outcome") { active.latestError?.code == "SESSION_NOT_FOUND" }
        #expect(active.outgoingBySession[key]?.items.first?.delivery == expected)
        await connection.stop()
        await connection.start()
        try await until("outcome") { await connection.chatOrigin() != nil }
        #expect(await connection.chatOrigin() != oldOrigin)
        let stale = UserInputMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
            sessionId: session, content: "must never invoke", claudeSessionId: nil)
        #expect(await connection.sendChat(stale, origin: oldOrigin) == .notInvoked)
        try await Task.sleep(for: .milliseconds(100))
        if mode == "allow" {
            let source = try #require(active.outgoingBySession[key]?.items.first?.origin)
            for index in 1..<OutgoingMessages.limit {
                active.trackOutgoing(key: key, id: "capacity-\(index)", content: "retained", origin: source)
            }
            #expect(await !active.sendChat(machineID: machine, sessionId: session, content: "keep draft"))
            #expect(active.latestOperationError == MachineStore.outgoingCapacityMessage)
            #expect(active.outgoingBySession[key]?.items.count == 50)
        }
        try await peer.writeLine("stats")
        let stats = try await peer.readJSONObject()
        #expect(stats["inputs"] as? Int == 1) // Reconnect and stale origin never replay input.
        let outputBytes = try #require(stats["outputBytes"] as? Int)
        #expect(mode == "refuse" ? outputBytes == 0 : outputBytes > 0)
        #expect(active.outgoingBySession[key]?.items.count == (mode == "allow" ? 50 : 1))
        if mode == "allow" {
            active.terminateSession(machineID: machine, sessionId: session)
            try await until("source kill acknowledgement") { active.sessionByKillRequest.isEmpty }
            #expect(active.machines.first?.sessions.contains { $0.sessionId == session } == false)
            #expect(active.outgoingHistory.first?.messages.count == 50)
            #expect(active.removeMachine(endpoint))
            #expect(active.machines.isEmpty)
            #expect(active.outgoingHistory.first?.key == key)
            #expect(active.outgoingHistory.first?.messages.first?.content == "owned inert input")
            let retained = try #require(active.outgoingHistory.first)
            active.dismissOutgoing(groupID: retained.id,
                messageID: try #require(retained.messages.first?.id))
            #expect(active.outgoingHistory.first?.messages.count == 49)
        }
        print("Owned delivery \(mode): one input; retained \(expected); log \(log.path)")
    }

    private static func readStats(writingTo writer: DeliveryUncheckedBox<FileHandle>,
                                  readingFrom reader: DeliveryUncheckedBox<FileHandle>) async throws -> [String: Any] {
        try writer.value.write(contentsOf: Data("stats\n".utf8))
        return try #require(JSONSerialization.jsonObject(with: await readLine(from: reader.value)) as? [String: Any])
    }

    /// Pipe reads can block while the owned source starts. Keep those reads off MainActor
    /// and Swift's cooperative pool so notification callbacks continue to run.
    private nonisolated static func readLine(from handle: FileHandle) async throws -> Data {
        let box = OwnedBlockingWork.UncheckedTransfer(handle)
        return try await OwnedBlockingWork.runIO {
            var data = Data()
            while data.count < 4096, let next = try box.value.read(upToCount: 1), let byte = next.first {
                if byte == 10 { return data }
                data.append(byte)
            }
            throw Failure.deadline("owned source metadata")
        }
    }

    private func until(_ label: String, isolation: isolated (any Actor)? = #isolation,
                       _ condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while ContinuousClock.now < deadline {
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw Failure.deadline(label)
    }
}
#endif
