import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

#if os(macOS) && DEBUG
/// The owner's setup with nothing replaced: the shipping hub and session daemon from source, the real
/// Worker, and the production store. The relay is on, chat runs on plain `ws://`, and
/// `[daemon.panes].terminal_view` is true.
@MainActor @Suite(.serialized)
struct TerminalRelaySourceTests {
    typealias Fixture = DirectTerminalPaneSourceTests.FixtureIPC

    @MainActor struct Home {
        let fixture: Fixture
        let store: MachineStore
        let sessionID: String
        let marker: String
        var machine: MachineState { store.machines[0] }
        var key: MachineSessionKey { store.sessionKey(machineID: machine.id, sessionID: sessionID) }
        var pane: TerminalPane { store.terminalPane(machineID: machine.id, sessionID: sessionID) }
        /// The lines of a live picture.
        var live: [String]? {
            if case .picture(let screen, nil) = pane { return screen.lines }
            return nil
        }

        @discardableResult
        func open() -> MachineStore.TerminalStart { store.openTerminal(machineID: machine.id, sessionID: sessionID) }
        func leave() { store.leaveTerminal(machineID: machine.id, sessionID: sessionID) }

        func shows(_ text: String) -> Bool { live?.contains { $0.contains(text) } == true }

        func stats() async throws -> [String: Any] {
            try await fixture.command(["cmd": "stats", "markers": [marker]])
        }
    }

    /// Waits as the pane does, with a tick each tenth of a second. The limit only ends a hang.
    private func until(_ what: String, _ home: Home, seconds: Int = 90, ticking: Bool = true,
                       _ condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while ContinuousClock.now < deadline {
            if ticking { home.store.tickPanes() }
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        Issue.record("\(what): \(home.store.machines.first.map { "\($0.status)" } ?? "no machine"), \(home.pane), link \(home.store.terminalLinks.values.map(\.phase))")
        throw CancellationError()
    }

    private func withHome(preference: MachineConnectionPreference = .automatic, terminalView: Bool = true, harness: String = "claude",
                          known: Bool = true,
                          _ body: (Home) async throws -> Void) async throws {
        let identity = ClientIdentity(), marker = "OWNER_\(UUID().uuidString.prefix(8))"
        let fixture = try await Fixture(mode: "hub-direct", client: identity, options: [
            "harness": harness, "tls": false, "relay": true, "terminalView": terminalView, "known": known, "consumerMarker": marker])
        do {
            let rawKey = try #require(fixture.meta["publicKey"] as? String), key = try #require(Data(base64Encoded: rawKey))
            let pin = try RelayMachinePin(relayURL: #require(fixture.meta["relayURL"] as? String),
                                          machinePublicKey: #require(fixture.meta["machinePublicKey"] as? String))
            let url = try #require(pin.clientURL)
            let direct = MachineEndpoint(host: "127.0.0.1", port: try #require(fixture.meta["rootPort"] as? Int), expectedPublicKey: rawKey)
            let relay = MachineEndpoint(host: try #require(url.host), port: try #require(url.port), relayPin: pin)
            let store = MachineStore(
                profiles: [MachineRouteProfile(
                    machineID: try MachineIdentityVerifier.machineID(forPublicKey: key), routes: [direct, relay],
                    displayName: "Studio", connectionPreference: preference, machinePublicKey: RelayCrypto.b64(key))],
                identity: identity, clientVersion: "test", clientId: UUID().uuidString.lowercased())
            let home = Home(fixture: fixture, store: store,
                            sessionID: try #require(fixture.meta["sessionId"] as? String), marker: marker)
            do {
                store.start()
                try await until("the session on its connection", home) {
                    home.machine.status == .connected && home.machine.sessions.contains { $0.sessionId == home.sessionID }
                }
                try await body(home)
            } catch { await store.suspendForegroundConnectionsAndDrain(); throw error }
            await store.suspendForegroundConnectionsAndDrain()
        } catch { await fixture.stop(); throw error }
        await fixture.stop()
    }

    /// How long a "No" takes from the tap until the agent has it.
    private func answerNo(_ home: Home) async throws -> Double {
        _ = try await home.fixture.command(["cmd": "hold_question"])
        try await until("the question", home) { !home.machine.questions.isEmpty }
        let card = try #require(home.machine.questions.first), no = try #require(card.question.options.first { $0.isNo })
        let started = ContinuousClock.now
        home.store.answer(machineID: home.machine.id, sessionId: card.sessionId, questionId: card.question.id,
                          answer: no.value, claudeSessionId: card.claudeSessionId)
        let result = try await home.fixture.command(["cmd": "wait_held_no"])
        let took = started.duration(to: .now)
        #expect(result["decision"] as? String == "deny")
        try await until("the answered question to go", home) { home.machine.questions.isEmpty }
        return Double(took.components.seconds) * 1000 + Double(took.components.attoseconds) / 1e15
    }

    /// How long a message takes until the session has accepted it.
    private func say(_ text: String, _ home: Home) async throws -> Double {
        #expect(try await home.fixture.command(["cmd": "idle"])["ok"] as? Bool == true)
        let row = try #require(home.machine.sessions.first { $0.sessionId == home.sessionID })
        try await until("the message box", home) {
            home.store.composerPresentation(machineID: home.machine.id, session: row)?.state == .ready
        }
        let draft = home.store.drafts[home.key], controller = RemiSessionSendController()
        draft.text = text
        let started = ContinuousClock.now
        #expect(controller.submit(state: .liveMain(promptWaiting: false), draft: draft, hasConfirmedImageDraft: false,
                                  preserveText: true) { await home.store.send($0, claudeSessionId: row.claudeSessionId) })
        await controller.waitForInFlightSubmission()
        let took = started.duration(to: .now)
        #expect(!controller.sendFailed, "\(String(describing: home.store.composerPresentation(machineID: home.machine.id, session: row)?.notice))")
        return Double(took.components.seconds) * 1000 + Double(took.components.attoseconds) / 1e15
    }

    @Test func aPictureComesOverTheRelayWhileChatStaysOnPlainDirect() async throws {
        try await withHome { home in
            let store = home.store
            #expect(home.machine.endpoint.relayPin == nil && !home.machine.endpoint.secure)
            let child = try #require(store.routeBySession[home.key]), generation = store.connectionGenerations[child]
            let before = (no: try await answerNo(home), message: try await say("before the terminal", home))

            #expect(home.open() == .waiting, "The relay is opened beside chat")
            try await until("the picture", home) { home.shows(home.marker) }
            _ = try await home.fixture.command(["cmd": "emit", "text": "\u{1b}[2;1HSECOND_ROW"])
            try await until("the next picture", home) { home.shows("SECOND_ROW") }

            // Chat did not move: the same connection of the same session, and it still sends and answers.
            #expect(store.machines[0].endpoint.relayPin == nil)
            #expect(store.routeBySession[home.key] == child && store.connectionGenerations[child] == generation)
            #expect(store.connections.keys.allSatisfy { $0.relayPin == nil })
            let during = (no: try await answerNo(home), message: try await say("with the terminal", home))
            print("T1B_LATENCY no \(Int(before.no)) ms without, \(Int(during.no)) ms with; message \(Int(before.message)) ms without, \(Int(during.message)) ms with")
            #expect(during.no < max(1000, before.no * 3) && during.message < max(1000, before.message * 3))
            let typed = try await home.fixture.command(["cmd": "typed"])["text"] as? String ?? ""
            #expect(typed.contains("before the terminal") && typed.contains("with the terminal"))
            #expect(typed.components(separatedBy: "terminal").count == 3, "Each message arrived once and nothing else was typed")
            try await until("a picture after both", home) { home.live != nil }

            home.leave()
            #expect(store.terminalPanes[home.key] == nil && store.terminalWatches[home.key]?.lastPicture == nil)
            try await until("the closed view", home) { try await home.stats()["reservedViews"] as? Int == 0 }
            let stats = try await home.stats()
            #expect(stats["plainTerminals"] as? Int == 0, "No picture frame reached the session on a plain connection")
            #expect(stats["remoteResizes"] as? Int == 0)
            #expect((stats["leaks"] as? [String])?.isEmpty == true)
        }
    }

    @Test func aLostConnectionDimsThePictureAndANewOneBringsItBack() async throws {
        try await withHome { home in
            home.open()
            try await until("the picture", home) { home.shows(home.marker) }
            let restarted = Task { @MainActor in _ = try await home.fixture.command(["cmd": "restart_hub"]) }
            var dimmed = false
            try await until("the dimmed picture", home) {
                if case .picture(_, .some) = home.pane { dimmed = true }
                return dimmed
            }
            try await restarted.value
            _ = try await home.fixture.command(["cmd": "emit", "text": "\u{1b}[3;1HAFTER_RETURN"])
            try await until("the picture of now", home) { home.shows("AFTER_RETURN") }
        }
    }

    /// Codex at its update or trust question has no thread yet. Its session is there, and so is the switch.
    @Test func aSessionWithoutAConversationSaysSoAndShowsItsTerminalOnceItHasOne() async throws {
        try await withHome(harness: "codex", known: false) { home in
            home.open()
            try await until("the reason", home) { home.pane == .reason(.notStarted) }
            #expect(home.store.terminalViews.isEmpty)
            _ = try await home.fixture.command(["cmd": "commit_codex_thread"])
            var others: [TerminalReason] = []
            try await until("the picture by itself", home) {
                if case .reason(let reason) = home.pane, reason != .notStarted { others.append(reason) }
                return home.shows(home.marker)
            }
            #expect(others.isEmpty)
        }
    }

    @Test func aComputerWithViewingOffSaysSoOnTheChatConnection() async throws {
        try await withHome(terminalView: false) { home in
            try await until("the reason", home) {
                home.open()
                return home.pane == .reason(.viewingOff)
            }
            #expect(home.store.terminalLinks.isEmpty, "No channel is opened for nothing")
        }
    }

    @Test func aRevokedDeviceKeepsNoPicture() async throws {
        try await withHome { home in
            home.open()
            try await until("the picture", home) { home.shows(home.marker) }
            _ = try await home.fixture.command(["cmd": "revoke"])
            try await until("the end of the picture", home) {
                if case .picture = home.pane { return false }
                return home.store.terminalWatches[home.key]?.lastPicture == nil
            }
            try await until("the closed view", home) { try await home.stats()["reservedViews"] as? Int == 0 }
            for _ in 0..<20 {
                home.store.tickPanes()
                #expect(home.live == nil)
                try await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    @Test func theBackgroundClosesTheViewAndItsChannel() async throws {
        try await withHome { home in
            home.open()
            try await until("the picture", home) { home.shows(home.marker) }
            await home.store.suspendForegroundConnectionsAndDrain()
            #expect(home.store.terminalLinks.isEmpty && home.store.terminalPanes.isEmpty && home.store.terminalViews.isEmpty)
            try await until("the closed view", home, ticking: false) { try await home.stats()["reservedViews"] as? Int == 0 }
        }
    }

    @Test func chatOnTheRelayAndItsTerminalShareOneChannel() async throws {
        try await withHome(preference: .relayOnly) { home in
            #expect(home.machine.endpoint.relayPin != nil)
            home.open()
            try await until("the picture", home) { home.shows(home.marker) }
            #expect(home.store.terminalLinks.isEmpty && home.store.connections.count == 1)
            _ = try await say("over the relay", home)
            _ = try await answerNo(home)
            try await until("a picture after both", home) { home.live != nil }
            home.leave()
            try await until("the closed view", home) { try await home.stats()["reservedViews"] as? Int == 0 }
        }
    }
}
#endif
