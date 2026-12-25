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
        let identity: ClientIdentity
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
            let home = Home(fixture: fixture, store: store, identity: identity,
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
    private func answerNo(_ home: Home, behindARead: Bool = false) async throws -> Double {
        _ = try await home.fixture.command(["cmd": "hold_question"])
        try await until("the question", home) { !home.machine.questions.isEmpty }
        let card = try #require(home.machine.questions.first), no = try #require(card.question.options.first { $0.isNo })
        if behindARead { try await aReadGoesOut(home) }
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
    private func say(_ text: String, _ home: Home, behindARead: Bool = false) async throws -> Double {
        #expect(try await home.fixture.command(["cmd": "idle"])["ok"] as? Bool == true)
        let row = try #require(home.machine.sessions.first { $0.sessionId == home.sessionID })
        try await until("the message box", home) {
            home.store.composerPresentation(machineID: home.machine.id, session: row)?.state == .ready
        }
        let draft = home.store.drafts[home.key], controller = RemiSessionSendController()
        draft.text = text
        if behindARead { try await aReadGoesOut(home) }
        let started = ContinuousClock.now
        #expect(controller.submit(state: .liveMain(promptWaiting: false), draft: draft, hasConfirmedImageDraft: false,
                                  preserveText: true) { await home.store.send($0, claudeSessionId: row.claudeSessionId) })
        await controller.waitForInFlightSubmission()
        let took = started.duration(to: .now)
        #expect(!controller.sendFailed, "\(String(describing: home.store.composerPresentation(machineID: home.machine.id, session: row)?.notice))")
        return Double(took.components.seconds) * 1000 + Double(took.components.attoseconds) / 1e15
    }

    /// A read of the terminal is on its way right now.
    private func aReadGoesOut(_ home: Home) async throws {
        for _ in 0..<6000 {
            if home.store.terminalViews[home.key]?.isReading == true { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("No read"); throw CancellationError()
    }

    /// The same "No" and the same message, by turns without and with a terminal whose agent writes all the
    /// time and whose reads go on. What counts is the difference, from the middle one of each, so that a
    /// busy computer weighs on both alike. Chat is on the direct connection and the terminal on the relay.
    /// Two seconds of each message are the daemon's wait for the agent's `UserPromptSubmit` hook, which
    /// this fixture never sends.
    @Test func answersAndMessagesTakeNoLongerBesideTheTerminal() async throws {
        try await withHome { home in
            _ = try await home.fixture.command(["cmd": "emit_all_the_time", "on": true])
            let pane = Task { @MainActor in
                while !Task.isCancelled { home.store.tickPanes(); try? await Task.sleep(for: .milliseconds(100)) }
            }
            defer { pane.cancel() }
            var no = (without: [Double](), with: [Double]()), message = no, pictures = 0
            for round in 0..<5 {
                no.without.append(try await answerNo(home))
                if round < 3 { message.without.append(try await say("round \(round) without", home)) }

                home.open()
                try await until("the picture", home) { home.live != nil }
                no.with.append(try await answerNo(home, behindARead: true))
                try await until("a picture after the answer", home) { home.live != nil }
                if round < 3 {
                    let before = home.store.terminalViews[home.key]?.screen?.revision ?? 0
                    message.with.append(try await say("round \(round) with", home, behindARead: true))
                    try await until("a newer picture", home) { (home.store.terminalViews[home.key]?.screen?.revision ?? 0) > before }
                    pictures += 1
                }
                home.leave()
            }
            _ = try await home.fixture.command(["cmd": "emit_all_the_time", "on": false])
            func middle(_ all: [Double]) -> Double { all.sorted()[all.count / 2] }
            print("T1B_LATENCY no \(no.without.map(Int.init)) without, \(no.with.map(Int.init)) with; message \(message.without.map(Int.init)) without, \(message.with.map(Int.init)) with")
            #expect(pictures == 3)
            #expect(middle(no.with) - middle(no.without) < 150)
            #expect(middle(message.with) - middle(message.without) < 150)
        }
    }

    /// The hub's own lane, with one pong that never comes. It asks again, and the picture goes on.
    @Test func aLostPongDoesNotStopThePicture() async throws {
        try await withHome { home in
            home.open()
            try await until("the picture", home) { home.shows(home.marker) }
            await home.store.terminalLinks[home.machine.id]?.connection.loseOwnedPongs(1)
            _ = try await home.fixture.command(["cmd": "emit", "text": "\u{1b}[2;1HPONG_IS_LOST"])
            try await until("the picture whose pong is lost", home) { home.shows("PONG_IS_LOST") }
            _ = try await home.fixture.command(["cmd": "emit", "text": "\u{1b}[3;1HAFTER_THE_LOSS"])
            try await until("the next picture", home) {
                if case .reason(let reason) = home.pane { Issue.record("\(reason)"); throw CancellationError() }
                return home.shows("AFTER_THE_LOSS")
            }
        }
    }

    /// An answer from a notification dials its own channel. The terminal's one is in the way, and its
    /// goodbye hangs here: the hub has to have the signed answer, and its reply has to be back, before that
    /// ends. The answer names a session that the hub does not have. `session-not-found` comes only after
    /// the hub's handler has checked the signature and looked for the session; a bad one gets `stale`.
    @Test func aNotificationAnswerIsAnsweredBeforeTheTerminalSaidGoodbye() async throws {
        final class Order: @unchecked Sendable {
            private let lock = NSLock()
            private var events: [String] = [], isFree = false
            func note(_ event: String) { lock.withLock { events.append(event) } }
            var all: [String] { lock.withLock { events } }
            func free() { lock.withLock { isFree = true } }
            var hangs: Bool { lock.withLock { !isFree } }
        }
        try await withHome { home in
            home.open()
            try await until("the picture", home) { home.shows(home.marker) }
            let link = try #require(home.store.terminalLinks[home.machine.id]), order = Order()
            await link.connection.beforeOwnedStop {
                order.note("goodbye begins")
                for _ in 0..<400 where order.hangs { try await Task.sleep(for: .milliseconds(50)) }
                order.note("goodbye ends")
            }
            let pin = try #require(link.relay.relayPin), url = try #require(pin.clientURL)
            let broker = RelayChannelBroker.shared
            let key = RelayChannelBroker.key(device: home.identity.publicKeyRaw, room: RelayCrypto.room(try RelayCrypto.unb64(pin.machinePublicKey)))
            // The steps of `answerRelayNotification`.
            let lease = try #require(broker.claim(key: key))
            await lease.retired.value
            order.note("the channel is free")
            let answer = RemiConnection(configuration: .init(url: url, clientVersion: "test", clientId: "answer", relayPin: pin),
                                        identity: home.identity, stateHandler: { _ in }, eventHandler: { _ in })
            try await answer.configureOneShot()
            await answer.start()
            try await answer.waitForRelayReady(until: .now.advanced(by: .seconds(60)))
            let now = UInt64(Date().timeIntervalSince1970), machine = try RelayCrypto.unb64(pin.machinePublicKey)
            var proof = NativeAnswerProof(
                type: "native_answer", v: 2, id: UUID().uuidString.lowercased(), timestamp: NativeAnswerProof.timestamp(now),
                rid: RelayCrypto.hex(RelayCrypto.room(machine)), machinePublicKey: pin.machinePublicKey,
                devicePublicKey: RelayCrypto.b64(home.identity.publicKeyRaw), sessionId: UUID().uuidString.lowercased(),
                runtimeInstance: RelayCrypto.b64(try RelayCrypto.random(32)), questionId: UUID().uuidString.lowercased(),
                collapseId: RelayCrypto.b64(try RelayCrypto.random(16)), revision: 1, contentDigest: RelayCrypto.b64(try RelayCrypto.random(32)),
                nonce: RelayCrypto.b64(try RelayCrypto.random(32)), issuedAt: now, expiresAt: now + 30, answer: "No",
                claudeSessionId: nil, selections: nil, cancel: nil, message: nil, signature: nil)
            proof.signature = RelayCrypto.b64(try home.identity.signature(for: proof.signingInput()))
            let result = try await answer.exchange(proof, id: proof.id, expected: .answer(session: proof.sessionId, question: proof.questionId),
                                                   until: .now.advanced(by: .seconds(25)), validate: {})
            guard case .answer(let response) = result else { Issue.record("\(result)"); throw CancellationError() }
            #expect(response.outcome == "session-not-found")
            order.note("the hub answered")
            #expect(order.all.filter { $0 != "goodbye begins" } == ["the channel is free", "the hub answered"])
            // The terminal's connection never comes back to take the channel away.
            await link.connection.start()
            try await until("the view that ended with its channel", home, ticking: false) { try await home.stats()["reservedViews"] as? Int == 0 }
            try await answer.waitForRelayReady(until: .now.advanced(by: .seconds(1)))
            order.free()
            await answer.stop()
            broker.release(lease)
        }
    }

    @Test func aPictureComesOverTheRelayWhileChatStaysOnPlainDirect() async throws {
        try await withHome { home in
            let store = home.store
            #expect(home.machine.endpoint.relayPin == nil && !home.machine.endpoint.secure)
            let child = try #require(store.routeBySession[home.key]), generation = store.connectionGenerations[child]
            _ = (try await answerNo(home), try await say("before the terminal", home))

            #expect(home.open() == .waiting, "The relay is opened beside chat")
            try await until("the picture", home) { home.shows(home.marker) }
            _ = try await home.fixture.command(["cmd": "emit", "text": "\u{1b}[2;1HSECOND_ROW"])
            try await until("the next picture", home) { home.shows("SECOND_ROW") }

            // Chat did not move: the same connection of the same session, and it still sends and answers.
            #expect(store.machines[0].endpoint.relayPin == nil)
            #expect(store.routeBySession[home.key] == child && store.connectionGenerations[child] == generation)
            #expect(store.connections.keys.allSatisfy { $0.relayPin == nil })
            _ = (try await answerNo(home), try await say("with the terminal", home))
            let typed = try await home.fixture.command(["cmd": "typed"])["text"] as? String ?? ""
            #expect(typed.contains("before the terminal") && typed.contains("with the terminal"))
            #expect(typed.components(separatedBy: "terminal").count == 3, "Each message arrived once and nothing else was typed")
            try await until("a picture after both", home) { home.live != nil }

            home.leave()
            #expect(store.terminalPanes[home.key] == nil && store.terminalWatches[home.key]?.picture == nil)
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
                return home.store.terminalWatches[home.key]?.picture == nil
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
