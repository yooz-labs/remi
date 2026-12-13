import Dispatch
import Foundation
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

    @Test(arguments: ["refuse", "allow", "partial"])
    func actualSourceInputOutcomesAreRetainedWithoutReplay(_ mode: String) async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/delivery-source-fixture.ts")
        let identity = ClientIdentity()
        let peer = Process()
        let own = try Self.configureProcess(peer, script: script,
            arguments: [mode, identity.publicIdentity.publicKey],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"])
        let output = Pipe(), input = Pipe()
        // A peer that already exited must not kill the test runner with SIGPIPE.
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw POSIXError(.EIO) }
        let log = own.appendingPathComponent("source.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        peer.standardOutput = output; peer.standardInput = input; peer.standardError = errors
        try peer.run()
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(30))
            if !Task.isCancelled, peer.isRunning { peer.terminate() }
        }
        defer { watchdog.cancel() }
        func stop() async {
            if peer.isRunning { try? input.fileHandleForWriting.write(contentsOf: Data("stop\n".utf8)) }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(4))
            while peer.isRunning, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if peer.isRunning { peer.terminate() }
            let terminated = ContinuousClock.now.advanced(by: .seconds(2))
            while peer.isRunning, ContinuousClock.now < terminated { try? await Task.sleep(for: .milliseconds(20)) }
            #expect(!peer.isRunning, "Owned delivery fixture cleanup deadline")
            try? errors.close()
        }
        do {
            let ready = try #require(JSONSerialization.jsonObject(with: await Self.readLine(from: output.fileHandleForReading)) as? [String: Any])
            let port = try #require(ready["port"] as? Int)
            let session = try #require(ready["sessionId"] as? String)
            #expect(port != 18765)
            try await exerciseStore(mode: mode, port: port, session: session, identity: identity, log: log,
                writer: DeliveryUncheckedBox(value: input.fileHandleForWriting),
                reader: DeliveryUncheckedBox(value: output.fileHandleForReading))
            await stop()
        } catch {
            await stop()
            throw error
        }
    }

    @MainActor
    private func exerciseStore(mode: String, port: Int, session: String, identity: ClientIdentity, log: URL,
                               writer: DeliveryUncheckedBox<FileHandle>, reader: DeliveryUncheckedBox<FileHandle>) async throws {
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
        let stats = try await Self.readStats(writingTo: writer, readingFrom: reader)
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

    /// Pipe reads can block while the owned source starts. Keep those reads off MainActor and
    /// Swift's cooperative pool so native callbacks and deadlines continue to run in the full suite.
    private static func readLine(from handle: FileHandle) async throws -> Data {
        let box = DeliveryUncheckedBox(value: handle)
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                do {
                    var data = Data()
                    while data.count < 4096, let next = try box.value.read(upToCount: 1), let byte = next.first {
                        if byte == 10 {
                            continuation.resume(returning: data)
                            return
                        }
                        data.append(byte)
                    }
                    continuation.resume(throwing: Failure.deadline("owned source metadata"))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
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
