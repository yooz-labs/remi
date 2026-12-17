import CryptoKit
import Foundation
import Testing
@testable import RemiKit

#if os(macOS)
@MainActor @Suite(.serialized)
struct StructuredChatSourceTests {
    private enum Failure: Error { case deadline(String) }

    @MainActor private struct Fixture {
        let process: OwnedFixtureProcess
        let store: MachineStore
        let machineID: String
        let sessionIDs: [String]
        let endpoint: MachineEndpoint
        var first: String { sessionIDs[0] }

        func row(_ sessionID: String) -> DiscoverableSession? {
            store.machine(withIdentifier: machineID)?.sessions.first { $0.sessionId == sessionID }
        }

        func state(_ sessionID: String) -> StructuredChatComposerState? {
            row(sessionID).flatMap { store.structuredChatComposerState(machineID: machineID, session: $0) }
        }

        func rows(_ sessionID: String) -> [OutgoingMessage] {
            store.outgoingMessages(machineID: machineID, sessionID: sessionID)
        }

        func send(_ content: String, to sessionID: String) async -> Bool {
            await store.sendChat(machineID: machineID, sessionId: sessionID, content: content)
        }

        func control(_ command: String) async throws {
            try await process.writeLine(command)
            let response = try await process.readJSONObject()
            #expect(response["command"] as? String == command)
        }

        func stats() async throws -> [String: Any] {
            try await process.writeLine("stats")
            return try await process.readJSONObject()
        }
    }

    private func until(_ label: String, timeout: Duration = .seconds(8), _ ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while !ready(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        guard ready() else { throw Failure.deadline(label) }
    }

    private func exercise(_ mode: String, _ body: (Fixture) async throws -> Void) async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/structured-chat-native-fixture.ts")
        let identity = ClientIdentity()
        let own = try OwnedRecoveryFixture.prepareDirectory()
        let log = own.appendingPathComponent("structured-chat-\(mode).log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        defer { try? errors.close() }
        let process = try await OwnedRecoveryFixture.launch(script: script, arguments: [mode, identity.publicKeyBase64],
            environment: ["TMPDIR": "/private/tmp",
                "REMI_NATIVE_CODEX_ACCOUNTLESS": ProcessInfo.processInfo.environment["REMI_NATIVE_CODEX_ACCOUNTLESS"] ?? ""],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"],
            directory: own, standardError: errors, removeDirectoryOnStop: false)
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(80))
            if !Task.isCancelled, process.isRunning { process.terminateGroup() }
        }
        defer { watchdog.cancel() }
        do {
            let ready = try await process.readJSONObject()
            #expect(ready["account"] is NSNull)
            let sessions = try #require(ready["sessionIDs"] as? [String])
            let endpoint: MachineEndpoint
            if mode == "relay" {
                let pin = try RelayMachinePin(relayURL: #require(ready["relayURL"] as? String),
                                              machinePublicKey: #require(ready["machinePublicKey"] as? String))
                let url = try #require(pin.clientURL)
                endpoint = MachineEndpoint(host: try #require(url.host), port: try #require(url.port), relayPin: pin)
            } else {
                let port = try #require(ready["port"] as? Int)
                try #require(port != 18765 && (ready["ports"] as? [Int])?.contains(18765) == false)
                endpoint = MachineEndpoint(host: "127.0.0.1", port: port,
                    expectedPublicKey: mode == "unsigned" ? nil : try #require(ready["publicKey"] as? String))
            }
            let store = MachineStore(endpoints: [endpoint], identity: identity, clientVersion: "owned-native-structured",
                                     clientId: UUID().uuidString.lowercased())
            store.structuredChatTimeout = .milliseconds(550)
            store.start()
            let machineID = try #require(store.machines.first?.id)
            do {
                try await until("owned census \(mode)") { store.machines.first?.sessions.count == sessions.count }
                try await body(.init(process: process, store: store, machineID: machineID,
                                     sessionIDs: sessions, endpoint: endpoint))
            } catch {
                print("Owned structured \(mode) failed. Machine state \(String(describing: store.machines.first?.status)).")
                await store.suspendForegroundConnectionsAndDrain()
                throw error
            }
            await store.suspendForegroundConnectionsAndDrain()
            _ = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(12))
            #expect(!process.isRunning)
            print("Native structured \(mode), account null, owned host: \(log.path)")
        } catch {
            _ = await process.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(12))
            print("Owned structured source log: \(log.path)")
            throw error
        }
    }

    private func accepted(_ fixture: Fixture, _ session: String, _ method: StructuredChatMethod) async throws {
        try await until("\(method.rawValue) accepted for the addressed child") {
            guard case .structured(.accepted(let actual, _))? = fixture.rows(session).last?.delivery else { return false }
            return actual == method
        }
    }

    private func qualified(_ fixture: Fixture) async throws {
        let first = fixture.first
        fixture.store.prepareStructuredChat(machineID: fixture.machineID, sessionID: first)
        try await until("waiting for the first thread") { fixture.state(first) == .waitingForThread }
        #expect(await !fixture.send("owned draft before binding", to: first))
        #expect(fixture.rows(first).isEmpty)
        try await fixture.control("bind")
        try await until("late first thread") { fixture.state(first) == .ready }
        #expect(await !fixture.send(String(repeating: "x", count: 16_385), to: first))
        #expect(fixture.rows(first).isEmpty)
        let text = "\u{FEFF}owned first e\u{0301} \n  "
        #expect(await fixture.send(text, to: first))
        try await accepted(fixture, first, .start)
        #expect(await fixture.send("owned steer", to: first))
        try await accepted(fixture, first, .steer)
        try await fixture.control("held")
        #expect(await fixture.send("owned prompt-up control", to: first))
        try await until("held prompt refusal") { fixture.rows(first).last?.delivery == .structured(.refused(.promptUp)) }
        try await fixture.control("release")
        try await fixture.control("rotate-hidden")
        #expect(await fixture.send("owned stale thread", to: first))
        try await until("stale binding refusal") { fixture.rows(first).last?.delivery == .structured(.refused(.bindingChanged)) }
        try await fixture.control("show-binding")
        try await until("thread rotation without sequence reset") { fixture.state(first) == .ready }
        try await fixture.control("detach")
        try await until("detached child") { fixture.state(first) == .unavailable }
        #expect(await !fixture.send("owned detached draft", to: first))
        try await fixture.control("reattach")
        try await until("reattached child") { fixture.state(first) == .ready }
        if let second = fixture.sessionIDs.dropFirst().first {
            let hub = try #require(fixture.store.machine(withIdentifier: fixture.machineID)?.helloAck)
            #expect(!hub.capabilities.contains("structured_chat"))
            let transport = fixture.store.structuredChatTransportID(machineID: fixture.machineID, sessionID: first)
            fixture.store.prepareStructuredChat(machineID: fixture.machineID, sessionID: second)
            try await until("second child's own Hello") { fixture.state(second) == .ready }
            #expect(await fixture.send("owned other child", to: second))
            try await accepted(fixture, second, .start)
            #expect(fixture.store.machine(withIdentifier: fixture.machineID)?.helloAck == hub)
            #expect(fixture.store.structuredChatTransportID(machineID: fixture.machineID, sessionID: first) == transport)
        }
        let uncertainText = "owned uncertain input"
        try await fixture.control("withhold")
        #expect(await fixture.send(uncertainText, to: first))
        #expect(fixture.state(first) == .submitting)
        #expect(await !fixture.send("owned concurrent draft", to: first))
        try await fixture.control("wait-rpc \(sha(uncertainText))")
        if fixture.endpoint.relayPin != nil {
            let ingress = try await fixture.stats()
            #expect((ingress["requestLog"] as? [[String: Any]])?.last?["digest"] as? String == sha(uncertainText))
            try await fixture.control("close-child")
        }
        try await until("uncertain delivery fence") {
            fixture.rows(first).last?.delivery == .structured(.uncertain(.deliveryUnknown)) && fixture.state(first) == .needsReconnect
        }
        #expect(await !fixture.send("owned blocked draft", to: first))
        let before = try await fixture.stats()
        let beforeHellos = try #require(before["childHellos"] as? Int)
        let beforeRequests = try #require(before["requestLog"] as? [[String: Any]])
        #expect(beforeRequests.first?["digest"] as? String == sha(text))
        let expected = [1, 2, 3, 4, 5]
        #expect(beforeRequests.filter { $0["sessionId"] as? String == first }.compactMap { $0["seq"] as? Int } == expected)
        #expect(beforeRequests.allSatisfy { $0["keys"] as? [String] == ["binding", "content", "id", "seq", "sessionId", "timestamp", "type"] })
        #expect(before["legacy"] as? Int == 0)
        #expect(before["ptyBytes"] as? Int == 0)
        try await fixture.control("respond")
        try await fixture.control("failed-turn")
        fixture.store.reconnectStructuredChat(machineID: fixture.machineID, sessionID: first)
        fixture.store.reconnectStructuredChat(machineID: fixture.machineID, sessionID: first)
        try await until("replacement attachment after two reconnect actions") { fixture.state(first) == .ready }
        let after = try await fixture.stats()
        #expect((after["requestLog"] as? [[String: Any]])?.count == beforeRequests.count)
        if fixture.endpoint.relayPin == nil {
            #expect(after["childHellos"] as? Int == beforeHellos + 1)
            #expect(after["openChildren"] as? [Int] == [1])
        } else if let count = before["admissions"] as? Int {
            #expect(after["admissions"] as? Int == count + 1)
            let oldMetadata = try #require(before["childMetadata"] as? [[String: Any]])
            let newMetadata = try #require(after["childMetadata"] as? [[String: Any]])
            #expect(newMetadata.count == oldMetadata.count + 1)
            #expect(newMetadata.last?["sessionId"] as? String == first)
            #expect(newMetadata.last?["keys"] as? [String] == ["clientCapabilities", "clientId", "clientVersion",
                "deviceId", "id", "resumeSessionId", "timestamp", "type"])
            #expect(beforeRequests.filter { $0["sessionId"] as? String != first }.first?["seq"] as? Int == 1)
        }
        let key = fixture.store.sessionKey(machineID: fixture.machineID, sessionID: first)
        try #require(fixture.store.loadTranscript(machineID: fixture.machineID, sessionId: first) != nil)
        try await until("replacement transcript") { fixture.store.transcriptsBySession[key] != nil && !fixture.store.isLoadingTranscript(machineID: fixture.machineID, sessionID: first) }
        #expect(fixture.store.transcriptsBySession[key]?.entries.last?.content == uncertainText)
        #expect(fixture.rows(first).last?.delivery == .structured(.uncertain(.deliveryUnknown)))
        #expect(await fixture.send("owned explicit post-reconnect start", to: first))
        try await accepted(fixture, first, .start)
        let finished = try await fixture.stats()
        #expect((finished["requestLog"] as? [[String: Any]])?.last?["seq"] as? Int == 1)
        #expect(finished["legacy"] as? Int == 0)
        do {
            try await fixture.control("revoke")
            #expect(await fixture.send("owned revoked device", to: first))
            try await until("revoked socket outcome") {
                fixture.rows(first).last?.delivery == .structured(.uncertain(.deliveryUnknown))
                    && fixture.state(first) == .needsReconnect
            }
            let revoked = try await fixture.stats()
            #expect((revoked["rpcLog"] as? [[String: Any]])?.count == (finished["rpcLog"] as? [[String: Any]])?.count)
            try await fixture.control("regrant")
            fixture.store.reconnectStructuredChat(machineID: fixture.machineID, sessionID: first)
            try await until("fresh authorization grant") { fixture.state(first) == .ready }
            #expect(await fixture.send("owned regranted device", to: first))
            try await accepted(fixture, first, .steer)
            let regranted = try await fixture.stats()
            #expect((regranted["requestLog"] as? [[String: Any]])?.last?["seq"] as? Int == 1)
        }
        try await fixture.control("host-request")
        try await until("host request retired the owning socket") { fixture.state(first) != .ready }
        #expect(await !fixture.send("owned draft after protocol error", to: first))
    }

    private func sha(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    @Test func signedDirect() async throws { try await exercise("direct", qualified) }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_DELIVERY_RELAY_TESTS"] == "1",
        "Runs the private Worker and real encrypted child route"))
    func encryptedRelay() async throws { try await exercise("relay", qualified) }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_NATIVE_CODEX_ACCOUNTLESS"]?.hasPrefix("/") == true,
        "Requires an installed Codex executable; the fixture permits only its own loopback provider"))
    func newExplicitStartAfterActualNativeFailedTurn() async throws {
        try await exercise("native-failed-turn") { fixture in
            let first = fixture.first
            try await until("native signed attachment") { fixture.state(first) == .ready }
            try await fixture.control("withhold")
            #expect(await fixture.send("owned native failure control", to: first))
            try await fixture.process.writeLine("wait-native-failure")
            let failure = try await fixture.process.readJSONObject()
            #expect(failure["status"] as? String == "systemError")
            #expect((failure["providerRequests"] as? Int ?? 0) > 0)
            try await until("unconfirmed native turn") { fixture.state(first) == .needsReconnect }
            #expect(fixture.rows(first).last?.delivery == .structured(.uncertain(.deliveryUnknown)))
            try await fixture.control("respond")
            fixture.store.reconnectStructuredChat(machineID: fixture.machineID, sessionID: first)
            try await until("native attachment after failure") { fixture.state(first) == .ready }
            let before = try await fixture.stats()
            #expect((before["requestLog"] as? [[String: Any]])?.count == 1)
            #expect(await fixture.send("owned new intent after native failure", to: first))
            try await accepted(fixture, first, .start)
            let after = try await fixture.stats()
            let sequences = (after["requestLog"] as? [[String: Any]])?.compactMap { $0["seq"] as? Int }
            #expect(sequences == [1, 1])
            #expect(after["legacy"] as? Int == 0)
            #expect(after["ptyBytes"] as? Int == 0)
            print("Installed Codex systemError: localhost provider, no replay, new explicit turn/start at sequence 1")
        }
    }

    @Test(arguments: ["unsigned", "no-capability"])
    func directWithoutAuthorityOrChildCapabilityKeepsDraft(_ mode: String) async throws {
        try await exercise(mode) { fixture in
            try await until("unavailable Codex composer") { fixture.state(fixture.first) == .unavailable }
            #expect(await !fixture.send("owned unsent draft", to: fixture.first))
            #expect(fixture.rows(fixture.first).isEmpty)
            let stats = try await fixture.stats()
            #expect((stats["requestLog"] as? [[String: Any]])?.isEmpty == true)
            #expect(stats["legacy"] as? Int == 0)
        }
    }
}
#endif
