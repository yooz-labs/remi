import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

#if os(macOS)
@MainActor
struct RelayChatAcceptanceSourceTests {
    private enum Failure: Error { case deadline(String) }

    @Test func theCurrentHubTakesTheComposerAndALegacyHubSettlesRealChat() async throws {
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

        // This hub and its session know the composer, so the message goes that way. The fixture's Claude
        // never reports that it started, which the session answers before anything is typed;
        // `UnifiedComposerSourceTests` covers accepted messages on this route.
        // The Board tile asks for the session's own Hello on each relay channel, as on screen.
        let tile = RenderedView(AskingTile(store: store, machineID: machine, sessionID: session), size: CGSize(width: 420, height: 440))
        defer { tile.close() }
        try await tile.settle()
        func box() -> ComposerPresentation? {
            store.machines.first?.sessions.first { $0.sessionId == session }.flatMap {
                store.composerPresentation(machineID: machine, session: $0)
            }
        }
        try await until("the message box") { box()?.state == .ready }
        let current = "owned prompt sent through the current hub"
        #expect(await !store.sendChat(machineID: machine, sessionId: session, content: current))
        #expect(box()?.notice == .refused(.starting))
        #expect(row(current) == nil, "The draft keeps the text")
        #expect(store.drafts[key].text == current)
        #expect(await connection.chatOrigin() == originalSocket)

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
        // Also behind this hub the session says first how it is reached (ADR 0053), and the tile asks again.
        try await until("the older box") {
            box() == nil && store.machines.first?.sessions.first { $0.sessionId == session }.map {
                store.nativeChatAvailable(machineID: machine, session: $0)
            } == true
        }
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

private struct AskingTile: View {
    let store: MachineStore
    let machineID: String
    let sessionID: String
    @FocusState private var focus: String?

    var body: some View {
        if let session = store.machines.first?.sessions.first(where: { $0.sessionId == sessionID }) {
            let box = store.composerPresentation(machineID: machineID, session: session)
            RemiBoardTile<EmptyView>(
                session: RemiSessionSummary(
                    id: sessionID, machineID: machineID, machineName: "Studio", name: "owned", harness: "claude", project: "example",
                    status: .idle, isLive: true, composer: box,
                    composerTransportID: store.composerTransportID(machineID: machineID, sessionID: sessionID)),
                tileKey: sessionID, size: .regular, isPinned: false,
                draft: store.drafts[store.sessionKey(machineID: machineID, sessionID: sessionID)], focus: $focus,
                onOpen: {}, onSend: { _ in false }, onTogglePin: {},
                extras: RemiBoardTileExtras(onPrepareComposer: { store.prepareComposer(machineID: machineID, sessionID: sessionID) }))
        }
    }
}
#endif
