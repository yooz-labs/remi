import Foundation
import RemiUI
import Testing
@testable import RemiKit

#if os(macOS)
@MainActor
struct RelayChatAcceptanceSourceTests {
    private enum Failure: Error { case deadline(String) }

    @Test func currentAndLegacyHubsSettleRealChatOnItsOriginalRelaySocket() async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/chat-acceptance-relay-fixture.ts")
        let identity = ClientIdentity()
        let directory = try OwnedRecoveryFixture.prepareDirectory()
        let log = directory.appendingPathComponent("relay-chat.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        let fixture = try await OwnedRecoveryFixture.launch(script: script, arguments: [identity.publicKeyBase64],
            environment: ["TMPDIR": "/private/tmp"], directory: directory, standardError: errors,
            removeDirectoryOnStop: false)
        let watchdog = Task {
            try? await Task.sleep(for: .seconds(65))
            if !Task.isCancelled, fixture.isRunning { fixture.terminateGroup() }
        }
        defer { watchdog.cancel() }

        do {
            try await exercise(fixture, identity: identity)
        } catch {
            await stop(fixture, errors: errors)
            print("Owned relay chat fixture log: \(log.path)")
            throw error
        }
        await stop(fixture, errors: errors)
        try FileManager.default.removeItem(at: directory)
    }

    private func exercise(_ fixture: OwnedFixtureProcess, identity: ClientIdentity) async throws {
        let ready = try await fixture.readJSONObject()
        try #require(ready["kind"] as? String == "ready")
        let pin = try RelayMachinePin(relayURL: #require(ready["relayURL"] as? String),
            machinePublicKey: #require(ready["machinePublicKey"] as? String))
        let url = try #require(pin.clientURL)
        let endpoint = MachineEndpoint(host: try #require(url.host), port: try #require(url.port), relayPin: pin)
        let session = try #require(ready["sessionID"] as? String)
        let store = MachineStore(endpoints: [endpoint], identity: identity,
            clientVersion: "owned-relay-chat", clientId: UUID().uuidString)
        defer { store.stop() }
        store.outgoingUncertaintyDelay = .seconds(2)
        store.outgoingAcceptanceDelay = .seconds(6)
        store.start()

        try await until("capable relay census") {
            store.machines.first?.sessions.first { $0.sessionId == session }?.chatAcceptance == true
        }
        let machine = try #require(store.machines.first?.id)
        let key = store.sessionKey(machineID: machine, sessionID: session)
        let connection = try #require(store.connection(for: key))
        let originalSocket = try #require(await connection.chatOrigin())
        let generation = try #require(store.connectionGenerations[endpoint])

        func row(_ text: String) -> OutgoingMessage? {
            store.outgoingMessages(machineID: machine, sessionID: session).first { $0.content == text }
        }
        func command(_ kind: String, text: String) async throws {
            let data = try JSONEncoder().encode(["kind": kind, "text": text])
            try await fixture.writeLine(String(decoding: data, as: UTF8.self))
            let reply = try await fixture.readJSONObject()
            try #require(reply["kind"] as? String == kind)
        }

        let early = "owned prompt accepted after short wait"
        try #require(await store.sendChat(machineID: machine, sessionId: session, content: early))
        let earlyHandoff = ContinuousClock.now
        let earlyRow = try #require(row(early))
        #expect(earlyRow.awaitsAcceptance)
        #expect(earlyRow.origin.socket == originalSocket)
        #expect(RemiOutgoingState(message: earlyRow) == .awaitingAgent)
        try await command("input", text: early)
        try await Task.sleep(until: earlyHandoff.advanced(by: .milliseconds(2200)))
        let stillWaiting = try #require(row(early))
        #expect(RemiOutgoingState(message: stillWaiting).title == "Sending to agent")
        try await command("accept", text: early)
        try await until("accepted before the long wait") { row(early)?.delivery == .accepted }
        #expect(earlyHandoff.duration(to: .now) < .seconds(6))

        let late = "owned prompt withheld until after long wait"
        try #require(await store.sendChat(machineID: machine, sessionId: session, content: late))
        let lateHandoff = ContinuousClock.now
        let lateRow = try #require(row(late))
        #expect(lateRow.awaitsAcceptance)
        try await command("input", text: late)
        try await Task.sleep(until: lateHandoff.advanced(by: .milliseconds(2200)))
        #expect(row(late)?.delivery == .handedOff)
        try await until("uncertain after the long wait") { row(late)?.delivery == .uncertain }
        #expect(Date().timeIntervalSince(lateRow.createdAt) >= 6)
        try await command("accept", text: late)
        try await until("late accepted result on the original socket") { row(late)?.delivery == .accepted }
        #expect(row(late)?.origin.socket == originalSocket)

        // Restart only the hub from develop before S4. The Worker, session daemon, stored
        // route and Swift connection survive while the encrypted machine socket is replaced.
        try await fixture.writeLine("legacy")
        let restarted = try await fixture.readJSONObject()
        try #require(restarted["kind"] as? String == "legacy")
        try await until("replacement socket with a legacy census") {
            guard let socket = await connection.chatOrigin(), socket != originalSocket,
                  let listed = store.machines.first?.sessions.first(where: { $0.sessionId == session })
            else { return false }
            return listed.canAttach == true && listed.chatAcceptance == nil
        }
        #expect(store.connection(for: key) === connection)
        #expect(store.connectionGenerations[endpoint] == generation)
        let legacy = "owned prompt sent through legacy hub"
        try #require(await store.sendChat(machineID: machine, sessionId: session, content: legacy))
        let legacyRow = try #require(row(legacy))
        #expect(!legacyRow.awaitsAcceptance)
        #expect(RemiOutgoingState(message: legacyRow) == .handedOff)
        #expect(legacyRow.origin.socket != originalSocket)
        #expect(legacyRow.origin.connection == generation)
        try await command("input", text: legacy)
        try await until("legacy short wait", timeout: .seconds(4)) { row(legacy)?.delivery == .uncertain }
        try await command("accept", text: legacy)
        try await until("legacy hub forwards acceptance") { row(legacy)?.delivery == .accepted }
    }

    private func stop(_ fixture: OwnedFixtureProcess, errors: FileHandle) async {
        _ = await fixture.stop(gracefulData: Data("stop\n".utf8), graceTimeout: .seconds(8), termTimeout: .seconds(4))
        #expect(!fixture.isRunning)
        try? errors.close()
    }

    private func until(_ what: String, timeout: Duration = .seconds(15),
                       _ check: () async -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while ContinuousClock.now < deadline {
            if await check() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        throw Failure.deadline(what)
    }
}
#endif
