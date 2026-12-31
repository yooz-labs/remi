import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

#if DEBUG
/// The store's terminal against decoded frames, with the owner's shape: a computer with a plain direct
/// route and a paired relay. No socket is involved; `TerminalRelaySourceTests` has the real ones.
@MainActor
struct TerminalStoreTests {
    static let session = "00000000-0000-4000-8000-0000000000a1"
    static let other = "00000000-0000-4000-8000-0000000000b2"
    static let conversation = "conversation-a"
    static let view = "AAECAwQFBgcICQoLDA0ODw"
    static let key = Data(repeating: 9, count: 32)

    final class Clock { var now = 1000.0 }
    final class Sent { var frames: [String] = [] }

    @MainActor struct Home {
        let store: MachineStore
        let direct: MachineEndpoint
        let machineID: String
        let clock: Clock
        let sent: Sent

        var key: MachineSessionKey { store.sessionKey(machineID: machineID, sessionID: TerminalStoreTests.session) }
        var pane: TerminalPane { store.terminalPane(machineID: machineID, sessionID: TerminalStoreTests.session) }
        var reason: TerminalReason? {
            if case .reason(let reason) = pane { return reason }
            return nil
        }
        var picture: [String]? {
            if case .picture(let screen, _) = pane { return screen.lines }
            return nil
        }
        var isStale: Bool {
            if case .picture(_, .some) = pane { return true }
            return false
        }
        var link: TerminalRelayLink? { store.terminalLinks[machineID] }
        var requests: [TerminalViewMessage] { sent.frames.compactMap { try? TerminalViewMessage.decode($0) } }

        @discardableResult func open(_ viewer: UUID = MachineStore.soleTerminalViewer, session: String = TerminalStoreTests.session) -> MachineStore.TerminalStart {
            store.openTerminal(machineID: machineID, sessionID: session, viewer: viewer)
        }
        func leave(_ viewer: UUID = MachineStore.soleTerminalViewer) {
            store.leaveTerminal(machineID: machineID, sessionID: TerminalStoreTests.session, viewer: viewer)
        }
        func wait(_ seconds: TimeInterval) {
            clock.now += seconds
            store.tickPanes()
        }
        func deliver(_ event: RemiInboundEvent, from endpoint: MachineEndpoint? = nil) throws {
            let endpoint = endpoint ?? direct
            store.receive(event, from: endpoint, generation: try #require(store.connectionGenerations[endpoint]))
        }
        func deliver(_ state: RemiConnectionState, from endpoint: MachineEndpoint? = nil) throws {
            let endpoint = endpoint ?? direct
            store.receive(state, from: endpoint, generation: try #require(store.connectionGenerations[endpoint]))
        }

        /// The relay channel beside chat is admitted, and the session answers on it.
        func admitLink(hub: [String: Any] = [:], child: [String: Any]? = [:], session: String = TerminalStoreTests.session) throws {
            let link = try #require(link), socket = UUID()
            link.deliver(.composerAdmission(socket: socket, hub: HubSupportAck(try TerminalStoreTests.hubAck(hub))))
            try answer(child: child, session: session, socket: socket)
        }
        func answer(child: [String: Any]? = [:], session: String = TerminalStoreTests.session, socket: UUID? = nil) throws {
            let link = try #require(link)
            guard case .admitted(let current, _) = link.phase else { return }
            let attachment = try child.map { ComposerAttachment(try TerminalStoreTests.sessionAck(session, $0)) }
            link.deliver(.composerAttachment(sessionID: session, attachment, socket: socket ?? current))
        }

        /// The host answers the last request, as it would on this channel.
        func answerOpen(session: String = TerminalStoreTests.session) throws {
            guard case .open(let open)? = requests.last(where: { $0.sessionId == session }) else { Issue.record("no open: \(requests)"); return }
            try answer(open, session: session)
        }
        func answer(_ open: SessionTerminalOpen, session: String = TerminalStoreTests.session, view: String = TerminalStoreTests.view) throws {
            try #require(link).deliver(.terminalView(.opened(SessionTerminalOpened(
                header: TerminalStoreTests.header(session), requestId: open.header.id, viewId: view,
                expiresAt: "2099-01-01T00:00:00.000Z"))))
        }
        func answerClose() throws {
            guard case .close(let close)? = requests.last else { Issue.record("no close: \(requests)"); return }
            try #require(link).deliver(.terminalView(.closed(SessionTerminalClosed(
                header: TerminalStoreTests.header(), requestId: close.header.id, viewId: close.viewId))))
        }
        var closes: Int { requests.filter { if case .close = $0 { true } else { false } }.count }
        func answerRead(_ line: String, revision: Int = 1, session: String = TerminalStoreTests.session) throws {
            guard case .read(let read)? = requests.last(where: { $0.sessionId == session }) else { Issue.record("no read: \(requests)"); return }
            try #require(link).deliver(.terminalView(.snapshot(SessionTerminalSnapshot(
                header: TerminalStoreTests.header(session), requestId: read.header.id, viewId: read.viewId, revision: revision,
                columns: 40, rows: 1, lines: [line], cursor: nil))))
        }
        func refuse(_ code: TerminalViewRefusalCode) throws {
            let (id, operation): (String, TerminalViewOperation) = switch try #require(requests.last) {
            case .open(let open): (open.header.id, .open)
            case .read(let read): (read.header.id, .read)
            case .close(let close): (close.header.id, .close)
            default: throw CancellationError()
            }
            try #require(link).deliver(.terminalView(.refused(SessionTerminalRefused(
                header: TerminalStoreTests.header(), requestId: id, operation: operation, code: code))))
        }
        /// A live picture over the channel beside chat.
        func show(_ line: String = "ALPHA") throws {
            open()
            if link?.phase == .connecting { try admitLink() }
            try answerOpen()
            try answerRead(line)
            #expect(picture == [line] && !isStale)
        }
    }

    static func header(_ session: String = session) -> WireHeader {
        WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-22T00:00:00.000Z", sessionId: session)
    }

    private static func decode<T: Decodable>(_ fields: [String: Any], _ changes: [String: Any]) throws -> T {
        var object: [String: Any] = ["id": UUID().uuidString, "timestamp": "2026-10-20T06:00:00Z"]
        object.merge(fields) { $1 }
        object.merge(changes) { $1 }
        return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object.filter { !($0.value is NSNull) }))
    }

    static func hubAck(_ changes: [String: Any] = [:]) throws -> HelloAckMessage {
        try decode(["type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1, "capabilities": ["terminal_view_relay"],
                    "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio", "platform": "darwin",
                                "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": ["terminal_view_relay"]]], changes)
    }

    static func sessionAck(_ session: String, _ changes: [String: Any] = [:]) throws -> HelloAckMessage {
        try decode(["type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1, "capabilities": ["terminal_view"],
                    "sessionId": session, "harness": "claude", "harnessSessionId": conversation, "claudeSessionId": conversation,
                    "attachState": "attached"], changes)
    }

    static func list(_ sessions: [[String: Any]]) throws -> SessionListResponse {
        try decode(["type": "session_list_response", "requestId": "list", "sessions": sessions, "daemonPorts": [28051, 28052]], [:])
    }

    static func row(_ id: String = session, port: Int = 28051, _ changes: [String: Any] = [:]) -> [String: Any] {
        ["sessionId": id, "projectPath": "/p", "status": "active", "source": "daemon", "wsPort": port, "canAttach": true,
         "claudeSessionId": conversation, "harness": "claude", "harnessSessionId": conversation].merging(changes) { $1 }
            .filter { !($0.value is NSNull) }
    }

    /// By default the direct child has no Terminal capability, as on an older daemon.
    private func home(relay: Bool = true, host: String = "192.0.2.50", preference: MachineConnectionPreference = .automatic,
                      hub: [String: Any] = [:], child: [String: Any]? = [:], rows: [[String: Any]]? = nil,
                      extraRoutes: [MachineEndpoint] = []) throws -> Home {
        let raw = Self.key.base64EncodedString()
        let direct = MachineEndpoint(host: host, port: 28050, expectedPublicKey: raw)
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(Self.key))
        let relayRoute = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(
            profiles: [MachineRouteProfile(
                machineID: try MachineIdentityVerifier.machineID(forPublicKey: Self.key),
                routes: [direct] + extraRoutes + (relay ? [relayRoute] : []),
                displayName: "Studio", connectionPreference: preference, machinePublicKey: RelayCrypto.b64(Self.key))],
            identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        let clock = Clock(), sent = Sent()
        store.terminalClock = { clock.now }
        store.paneFrameSender = { sent.frames.append($0) }
        store.ownedSuppressConnectionStart = true
        store.start()
        let generation = try #require(store.connectionGenerations[direct])
        store.ownedObserveParentHello(direct, key: Self.key)
        store.receive(.hello(try Self.hubAck(hub), authorityPublicKey: Self.key), from: direct, generation: generation)
        store.receive(.connected(sessionId: nil), from: direct, generation: generation)
        store.receive(.sessions(try Self.list(rows ?? [Self.row(), Self.row(Self.other, port: 28052)])), from: direct, generation: generation)
        for (session, port) in [(Self.session, 28051), (Self.other, 28052)] {
            let endpoint = direct.sessionChild(port: port)
            let generation = try #require(store.connectionGenerations[endpoint])
            if let child {
                store.ownedObserveParentHello(endpoint, key: Self.key)
                store.receive(.hello(try Self.sessionAck(session, ["capabilities": []].merging(child) { $1 }), authorityPublicKey: Self.key),
                              from: endpoint, generation: generation)
                store.receive(.connected(sessionId: session), from: endpoint, generation: generation)
            }
            store.routeBySession[store.sessionKey(machineID: store.machines[0].id, sessionID: session)] = endpoint
        }
        let machine = try #require(store.machines.first)
        #expect(machine.status == .connected && machine.endpoint == direct)
        return Home(store: store, direct: direct, machineID: machine.id, clock: clock, sent: sent)
    }

    private func with(_ home: Home, _ body: (Home) throws -> Void) rethrows {
        defer { home.store.stop() }
        try body(home)
    }

    // MARK: The way

    @Test(arguments: ["100.64.0.1", "127.0.0.1"])
    func qualifiedDirectTerminalWorksWithoutRelay(_ host: String) throws {
        let tailscale = host == "100.64.0.1"
        try with(home(relay: tailscale, host: host, preference: .automatic,
                      child: ["capabilities": ["terminal_view"]])) { home in
            #expect(home.open() == .started)
            #expect(home.link == nil)
            let child = try #require(home.store.routeBySession[home.key])
            #expect(home.store.terminalWatches[home.key]?.route?.endpoint == child)
            guard case .open(let open)? = home.requests.last else { Issue.record("expected direct open"); return }
            let reply = SessionTerminalOpened(header: Self.header(), requestId: open.header.id, viewId: Self.view,
                                              expiresAt: "2099-01-01T00:00:00.000Z")
            try home.deliver(.terminalView(.opened(reply)), from: child)
            guard case .read? = home.requests.last else { Issue.record("expected direct read"); return }
            try home.deliver(.connecting(attempt: 1), from: child)
            #expect(home.store.terminalWatches[home.key]?.route == nil)
            home.wait(1)
            #expect(home.link == nil)
        }
    }

    @Test func waitsForDirectChildBeforeStartingLegacyRelayFallback() throws {
        try with(home(host: "mac.tail123.ts.net", child: nil)) { home in
            #expect(home.open() == .waiting)
            #expect(home.link == nil && home.requests.isEmpty)
            let child = try #require(home.store.routeBySession[home.key])
            home.store.ownedObserveParentHello(child, key: Self.key)
            try home.deliver(.hello(Self.sessionAck(Self.session, ["capabilities": []]), authorityPublicKey: Self.key), from: child)
            #expect(home.link != nil && home.requests.isEmpty)
            try home.admitLink()
            #expect(home.store.terminalWatches[home.key]?.route?.endpoint == home.link?.relay)
            guard case .open? = home.requests.last else { Issue.record("expected relay open"); return }
        }
    }

    @Test(arguments: [TerminalUnavailable.off, .notCaptured, .unsupportedScreen])
    func directChildRefusalDoesNotStartRelay(_ unavailable: TerminalUnavailable) throws {
        try with(home(host: "localhost", child: ["terminalUnavailable": unavailable.rawValue])) { home in
            #expect(home.open() == .blocked(TerminalReason(unavailable)))
            #expect(home.link == nil && home.requests.isEmpty)
        }
    }

    @Test func thePictureComesOverTheRelayAndChatKeepsItsConnection() throws {
        try with(home()) { home in
            let connections = home.store.connectionGenerations, routes = home.store.routeBySession
            #expect(home.open() == .waiting)
            #expect(home.pane == .opening && home.requests.isEmpty)
            try home.admitLink()
            #expect(home.requests.count == 1)
            try home.answerOpen()
            try home.answerRead("ALPHA")
            #expect(home.picture == ["ALPHA"])
            #expect(home.store.connectionGenerations == connections && home.store.routeBySession == routes)
            #expect(home.store.machines[0].endpoint == home.direct)
        }
    }

    @Test func onlyTheChannelThatTheViewWasOpenedOnMayAnswer() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink()
            guard case .open(let open)? = home.requests.last, let link = home.link else { Issue.record("no open"); return }
            let answer = TerminalViewMessage.opened(SessionTerminalOpened(
                header: Self.header(), requestId: open.header.id, viewId: Self.view, expiresAt: "2099-01-01T00:00:00.000Z"))
            // The plain connections of the same computer, with their real generations.
            for endpoint in [home.direct, home.direct.sessionChild(port: 28051)] {
                try home.deliver(.terminalView(answer), from: endpoint)
            }
            home.store.receiveTerminalView(answer, on: link.relay, connection: UUID(), machineID: home.machineID)
            #expect(home.requests.count == 1 && home.store.terminalViews[home.key]?.state == .opening)
        }
    }

    @Test func twoSessionsShareOneChannelAndReadInTurn() throws {
        try with(home()) { home in
            try home.show()
            // A read of this session is out when the other one opens. Its first read waits for the answer,
            // and for the pong that the hub asks behind a picture.
            home.wait(1)
            guard case .read? = home.requests.last else { Issue.record("no read"); return }
            #expect(home.open(session: Self.other) == .waiting)
            try home.answer(session: Self.other)
            try home.answerOpen(session: Self.other)
            #expect(home.store.terminalLinks.count == 1)
            home.wait(0.2)
            guard case .open? = home.requests.last else { Issue.record("Two reads on one channel: \(home.requests.suffix(2))"); return }
            try home.answerRead("ALPHA", revision: 2)
            home.wait(0.2)
            guard case .open? = home.requests.last else { Issue.record("Before the pong"); return }
            home.wait(0.1)
            #expect(home.requests.last?.sessionId == Self.other)
            // Now it is the other one's read that is out, so this one waits although it is due.
            let before = home.requests.count
            home.wait(1.1)
            #expect(home.requests.count == before)
            try home.answerRead("BETA", session: Self.other)
            #expect(home.store.terminalPane(machineID: home.machineID, sessionID: Self.other)
                == home.store.terminalPanes[home.store.sessionKey(machineID: home.machineID, sessionID: Self.other)])
            home.wait(0.3)
            #expect(home.requests.count == before + 1 && home.requests.last?.sessionId == Self.session)
            #expect(home.picture == ["ALPHA"])
        }
    }

    // MARK: Reasons, each from a state of the store

    @Test func aComputerThatIsAwaySaysSo() throws {
        try with(home()) { home in
            home.open()
            try home.deliver(.reachabilityFailed(attempt: 9))
            #expect(home.reason == nil || home.reason == .offline)
            home.wait(20)
            #expect(home.reason == .offline)
            #expect(home.open() != .started)
        }
    }

    @Test func aDeviceThatIsNotAllowedSaysSo() throws {
        try with(home()) { home in
            home.open()
            try home.deliver(.awaitingLocalApproval(fingerprint: "f"))
            home.wait(0.1)
            #expect(home.reason == .approval)
        }
    }

    @Test func aHubThatRoutesNoTerminalNeedsAnUpdate() throws {
        try with(home(hub: ["capabilities": ["workspaces"]])) { home in
            #expect(home.open() == .blocked(.machineOutdated) && home.reason == .machineOutdated)
            #expect(home.link == nil, "No channel is opened for nothing")
        }
    }

    @Test func aNewerProtocolNeedsANewerApp() throws {
        try with(home(hub: ["protocolVersion": 2])) { home in
            #expect(home.open() == .blocked(.appOutdated) && home.reason == .appOutdated)
        }
    }

    @Test func aSessionOfAnOlderRemiSaysSo() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(child: ["protocolVersion": NSNull(), "capabilities": NSNull()])
            #expect(home.reason == .sessionOutdated)
        }
    }

    @Test func aComputerWithoutTheRelayNeedsAnEncryptedConnection() throws {
        try with(home(relay: false)) { home in
            #expect(home.open() == .blocked(.needsEncryption) && home.reason == .needsEncryption)
            #expect(home.requests.isEmpty)
        }
    }

    @Test func aPreferenceWithoutTheRelayAsksToAllowIt() throws {
        try with(home(preference: .localOnly)) { home in
            #expect(home.open() == .blocked(.relayNotAllowed) && home.reason == .relayNotAllowed)
            home.store.setConnectionPreference(.automatic, for: home.direct)
            home.wait(0.1)
            #expect(home.reason != .relayNotAllowed)
        }
    }

    @Test func aRelayThatDoesNotAnswerSaysSoAfterAWhileAndStillComes() throws {
        try with(home()) { home in
            home.open()
            home.wait(14)
            #expect(home.pane == .opening)
            home.wait(2)
            #expect(home.reason == .relayUnreachable)
            try home.admitLink()
            try home.answerOpen()
            try home.answerRead("LATE")
            #expect(home.picture == ["LATE"])
        }
    }

    @Test func aRelayThatRefusesSaysSoAndTriesAgainWhenAsked() throws {
        try with(home()) { home in
            home.open()
            let refused = try #require(home.link)
            refused.deliver(.rejected(reason: "no"))
            #expect(home.reason == .relayUnreachable)
            home.wait(5)
            #expect(home.link === refused, "It does not try by itself")
            home.open()
            #expect(home.link !== refused && home.link != nil)
        }
    }

    @Test func aRelayThatWaitsForApprovalSaysSo() throws {
        try with(home()) { home in
            home.open()
            try #require(home.link).deliver(.awaitingLocalApproval(fingerprint: "f"))
            #expect(home.reason == .approval)
        }
    }

    @Test func aSessionThatTheHubCannotReachSaysSo() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(child: nil)
            #expect(home.reason == .sessionUnreachable)
        }
    }

    @Test func aSessionWithoutAConversationSaysSo() throws {
        let empty = Self.row(Self.session, ["claudeSessionId": NSNull(), "harnessSessionId": NSNull(), "harness": "codex"])
        try with(home(rows: [empty])) { home in
            home.open()
            // As a real session says it: no name for the conversation, and no terminal offered yet.
            try home.admitLink(child: ["harness": "codex", "harnessSessionId": NSNull(), "claudeSessionId": NSNull(), "capabilities": []])
            #expect(home.pane == .opening)
            home.wait(0.1)
            home.wait(2.1)
            #expect(home.reason == .notStarted && home.requests.isEmpty)
            #expect(home.open() == .waiting, "Trying again is no dead end")

            // The person answered on the computer: the picture comes by itself.
            let begun: [String: Any] = ["harness": "codex", "harnessSessionId": "thread-a", "claudeSessionId": NSNull()]
            try home.deliver(.sessions(try Self.list([Self.row(Self.session, begun)])))
            home.wait(0.1)
            #expect(home.reason == nil || home.reason == .notStarted, "\(home.pane)")
            try home.answer(child: begun)
            home.wait(0.1)
            try home.answerOpen()
            try home.answerRead("BEGUN")
            #expect(home.picture == ["BEGUN"])
        }
    }

    @Test(arguments: [(TerminalUnavailable.off, TerminalReason.viewingOff), (.notCaptured, .notCaptured),
                      (.noTerminal, .noTerminal), (.noPlace, .allPlacesTaken),
                      (.storageUnavailable, .storageUnavailable), (.unsupportedScreen, .unsupportedScreen)])
    func whatTheSessionSaysIsHeardOnTheChatConnectionAlready(_ said: TerminalUnavailable, _ reason: TerminalReason) throws {
        try with(home(child: ["capabilities": [], "terminalUnavailable": said.rawValue])) { home in
            #expect(home.open() == .blocked(reason) && home.reason == reason)
            #expect(home.link == nil, "No channel is opened for nothing")
        }
        try with(home()) { home in
            home.open()
            try home.admitLink(child: ["capabilities": [], "terminalUnavailable": said.rawValue])
            #expect(home.reason == reason)
        }
    }

    @Test(arguments: ["no harness", "no conversation", "different conversation", "queued", "offers terminal", "old connection"])
    func directChildEvidenceMustDescribeTheCurrentUnavailableAttachment(_ variant: String) throws {
        try with(home()) { home in
            let child = home.direct.sessionChild(port: 28051)
            var fields: [String: Any] = ["terminalUnavailable": "off", "capabilities": [String]()]
            switch variant {
            case "no harness": fields["harness"] = NSNull()
            case "no conversation":
                fields["harnessSessionId"] = NSNull()
                fields["claudeSessionId"] = NSNull()
            case "different conversation": fields["harnessSessionId"] = "old"
            case "queued": fields["attachState"] = "queued"
            case "offers terminal": fields["capabilities"] = ["terminal_view"]
            default: break
            }
            let event = RemiInboundEvent.hello(try Self.sessionAck(Self.session, fields), authorityPublicKey: Self.key)
            if variant == "old connection" {
                home.store.receive(event, from: child, generation: UUID())
            } else {
                try home.deliver(event, from: child)
            }
            #expect(home.open() == .waiting && home.reason == nil)
            #expect(home.link != nil)
            try home.admitLink()
            #expect(home.requests.count == 1 && home.reason == nil)
        }
    }

    @Test(arguments: ["no harness", "no conversation", "different conversation", "queued"])
    func relayChildNeedsCurrentAttachmentBeforeGivingAReason(_ variant: String) throws {
        try with(home()) { home in
            home.open()
            var fields: [String: Any] = ["terminalUnavailable": "off", "capabilities": [String]()]
            switch variant {
            case "no harness": fields["harness"] = NSNull()
            case "no conversation":
                fields["harnessSessionId"] = NSNull()
                fields["claudeSessionId"] = NSNull()
            case "different conversation": fields["harnessSessionId"] = "old"
            default: fields["attachState"] = "queued"
            }
            try home.admitLink(child: fields)
            #expect(home.reason != .viewingOff && home.requests.isEmpty)
            try home.answer(child: ["terminalUnavailable": "off", "capabilities": [String]()])
            #expect(home.reason == .viewingOff)
        }
    }

    @Test(arguments: [
        (["terminal_view_styled", "terminal_view_history"], [String](), false),
        ([String](), ["terminal_view_styled", "terminal_view_history"], false),
        (["terminal_view_history"], ["terminal_view_history"], false),
        (["terminal_view_styled"], ["terminal_view_styled", "terminal_view_history"], true),
    ])
    func optionalCapabilitiesRequireBothRelayPeers(_ hub: [String], _ child: [String], _ styled: Bool) throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(hub: ["capabilities": ["terminal_view_relay"] + hub],
                               child: ["capabilities": ["terminal_view"] + child])
            try home.answerOpen()
            if styled {
                guard case .readStyled? = home.requests.last else { Issue.record("Expected styled read"); return }
            } else {
                guard case .read? = home.requests.last else { Issue.record("Expected monochrome read"); return }
            }
            guard case .ready(let route) = home.store.terminalRoute(home.key) else {
                Issue.record("Expected terminal route")
                return
            }
            #expect(route.id.styled == styled && !route.id.history)
        }
    }

    @Test func aSessionThatOffersNoneAndGivesNoReasonIsNotExplained() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(child: ["capabilities": []])
            #expect(home.pane == .opening, "It may offer it a moment later")
            home.wait(2.1)
            #expect(home.reason == .unavailable && home.requests.isEmpty)
        }
    }

    @Test func anEndedSessionSaysSo() throws {
        try with(home()) { home in
            try home.show()
            // Its daemon is gone, and what is listed is the transcript it left.
            try home.deliver(.sessions(try Self.list([Self.row(Self.session, ["source": "transcript", "canAttach": false, "wsPort": NSNull()])])))
            home.wait(0.1)
            #expect(home.reason == .sessionEnded, "\(home.pane) \(home.store.machines[0].sessions.map(\.sessionId))")
            #expect(home.store.terminalWatches[home.key]?.picture == nil)
        }
    }

    @Test func busyIsAReasonOnlyAfterThreeMoreTries() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink()
            for delay in [0.3, 0.6, 1.2] {
                let before = home.requests.count
                try home.refuse(.busy)
                #expect(home.pane == .opening)
                home.wait(delay - 0.05)
                #expect(home.requests.count == before)
                home.wait(0.06)
                #expect(home.requests.count == before + 1)
            }
            try home.refuse(.busy)
            #expect(home.reason == .busy)
            let before = home.requests.count
            home.wait(5)
            #expect(home.requests.count == before)
            #expect(home.open() == .started)
        }
    }

    /// A host whose pong got lost has its lane taken: every read is refused as busy. The view is closed
    /// there, and the person's next try gets a new one.
    @Test func aLostPongKeepsThePictureThroughTheTriesAndEndsInBusy() throws {
        try with(home()) { home in
            try home.show()
            home.wait(1)
            for delay in [0.3, 0.6, 1.2] {
                try home.refuse(.busy)
                #expect(home.picture == ["ALPHA"])
                home.wait(delay + 0.01)
            }
            try home.refuse(.busy)
            #expect(home.reason == .busy)
            guard case .close? = home.requests.last else { Issue.record("The view stays open there"); return }
            home.open()
            try home.answerOpen()
            try home.answerRead("BACK")
            #expect(home.picture == ["BACK"])
        }
    }

    @Test(arguments: [(TerminalViewRefusalCode.unsupportedScreen, TerminalReason.unsupportedScreen), (.unavailable, .unavailable)])
    func aRefusalIsNamed(_ code: TerminalViewRefusalCode, _ reason: TerminalReason) throws {
        try with(home()) { home in
            try home.show()
            home.wait(1)
            try home.refuse(code)
            #expect(home.reason == reason && home.store.terminalWatches[home.key]?.picture == nil)
        }
    }

    @Test func aRepeatedMalformedRequestLeavesTheViewUnavailable() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink()
            try home.refuse(.malformed)
            home.wait(0.1)
            #expect(home.requests.count == 2 && home.reason == nil)
            try home.refuse(.malformed)
            #expect(home.reason == .unavailable)
        }
    }

    @Test func aChangedConversationSaysSoAndItsPictureGoes() throws {
        try with(home()) { home in
            try home.show()
            home.wait(1)
            try home.refuse(.bindingChanged)
            #expect(home.reason == .conversationChanged)
            // The list names the new one, and its terminal opens by itself.
            let new = "conversation-b"
            try home.deliver(.sessions(try Self.list([Self.row(Self.session, ["claudeSessionId": new, "harnessSessionId": new])])))
            try home.answer(child: ["harnessSessionId": new, "claudeSessionId": new])
            home.wait(0.1)
            guard case .open(let open)? = home.requests.last else { Issue.record("no new view"); return }
            #expect(open.binding.harnessSessionId == new)
        }
    }

    @Test func aHostThatStopsAnsweringIsNamedAfterItsTime() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink()
            home.wait(14.9)
            #expect(home.pane == .opening)
            home.wait(0.2)
            #expect(home.reason == .stopped)
            #expect(home.open() == .started)
        }
    }

    // MARK: The last picture

    @Test func aLostChannelDimsThePictureForTenSecondsAtMost() throws {
        try with(home()) { home in
            try home.show()
            try #require(home.link).deliver(.retrying(attempt: 1, delaySeconds: 1))
            #expect(home.picture == ["ALPHA"] && home.isStale)
            home.wait(9.9)
            #expect(home.isStale)
            home.wait(0.2)
            #expect(home.pane == .opening)

            try home.admitLink()
            try home.answerOpen()
            try home.answerRead("BACK")
            #expect(home.picture == ["BACK"] && !home.isStale)
        }
    }

    /// The three that name a conversation learn of a change one after the other, in any order. The first
    /// one takes the picture of the old one away, with no tick between.
    @Test(arguments: ["relay", "own connection", "list"])
    func whoeverNamesAnotherConversationFirstTakesThePictureAway(_ first: String) throws {
        try with(home()) { home in
            try home.show()
            let new: [String: Any] = ["harnessSessionId": "conversation-b", "claudeSessionId": "conversation-b"]
            switch first {
            case "relay": try home.answer(child: new)
            case "own connection":
                try home.deliver(.hello(try Self.sessionAck(Self.session, new.merging(["capabilities": [String]()]) { $1 }),
                                        authorityPublicKey: Self.key), from: home.direct.sessionChild(port: 28051))
            default: try home.deliver(.sessions(try Self.list([Self.row(Self.session, new)])))
            }
            #expect(home.picture == nil, "\(home.pane)")
            #expect(home.store.terminalWatches[home.key]?.picture == nil)
        }
    }

    /// The late answer finds the time for it over, before any tick did.
    @Test func aPictureNeverOutlivesTenSecondsWhateverItsViewIsDoing() throws {
        try with(home()) { home in
            try home.show()
            home.wait(1)
            guard case .read(let read)? = home.requests.last else { Issue.record("no read"); return }
            home.clock.now += 15.1
            try #require(home.link).deliver(.terminalView(.unchanged(SessionTerminalUnchanged(
                header: Self.header(), requestId: read.header.id, viewId: Self.view, revision: 1))))
            #expect(home.reason == .stopped)
            for _ in 0..<3 { home.wait(5); #expect(home.picture == nil) }
            #expect(home.store.terminalViews[home.key]?.screen == nil && home.store.terminalWatches[home.key]?.picture == nil)
        }
        // A read that is only slow: the picture says its age and goes, and the view goes on.
        try with(home()) { home in
            try home.show()
            home.wait(1)
            home.wait(4)
            #expect(home.isStale)
            home.wait(5.1)
            #expect(home.pane == .opening && home.store.terminalViews[home.key]?.isActive == true)
            try home.answerRead("BETA", revision: 2)
            #expect(home.picture == ["BETA"] && !home.isStale)
        }
    }

    /// The lease is over before any tick saw it, so the controller drops the late answer and opens again.
    /// The old screen it still holds gets no new age from that.
    @Test func anAnswerThatTheViewDropsBringsNoOldPictureBack() throws {
        try with(home()) { home in
            try home.show()
            let screen = try #require(home.store.terminalWatches[home.key]?.picture?.screen), start = home.clock.now
            var view = TerminalViewController(sessionId: Self.session)
            guard case .open(let open)? = view.handle(.open, now: start, date: .distantPast).first else { Issue.record("no open"); return }
            _ = view.handle(.message(.opened(SessionTerminalOpened(
                header: Self.header(), requestId: open, viewId: Self.view, expiresAt: "2026-01-01T00:00:00.000Z"))), now: start, date: .distantPast)
            guard case .read(let first, _, _)? = view.handle(.tick, now: start, date: .distantPast).first else { Issue.record("no read"); return }
            _ = view.handle(.message(.snapshot(SessionTerminalSnapshot(
                header: Self.header(), requestId: first, viewId: Self.view, revision: screen.revision, columns: screen.columns, rows: screen.rows,
                lines: screen.lines, cursor: nil))), now: start, date: .distantPast)
            guard case .read(let late, _, _)? = view.handle(.tick, now: start + 1, date: .distantPast).first else { Issue.record("no second read"); return }
            home.store.terminalViews[home.key] = view

            home.clock.now += 10.2
            try #require(home.link).deliver(.terminalView(.unchanged(SessionTerminalUnchanged(
                header: Self.header(), requestId: late, viewId: Self.view, revision: screen.revision))))
            #expect(home.store.terminalViews[home.key]?.state == .opening, "The view opens again")
            #expect(home.picture == nil, "\(home.pane)")
        }
    }

    // MARK: Leaving

    @Test func leavingDuringTheOpenHoldsUpNoLaterVisit() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink()
            guard case .open(let lost)? = home.requests.last else { Issue.record("no open"); return }
            home.leave()
            // Its answer got lost, and the person is back while the channel lingers.
            home.wait(2)
            #expect(home.open() == .started)
            guard case .open(let second)? = home.requests.last, second.header.id != lost.header.id else { Issue.record("no second open"); return }
            // The first one answers after all: it is closed, and the present one goes on.
            try home.answer(lost, view: "BAECAwQFBgcICQoLDA0ODw")
            guard case .close(let close)? = home.requests.last else { Issue.record("no close"); return }
            #expect(close.viewId == "BAECAwQFBgcICQoLDA0ODw")
            try home.answer(second)
            try home.answerRead("BACK")
            #expect(home.picture == ["BACK"])
        }
        // A host that says nothing at all is named.
        try with(home()) { home in
            home.open()
            try home.admitLink()
            home.leave()
            home.open()
            home.wait(15.1)
            #expect(home.reason == .stopped)
        }
    }

    @Test func aViewThatOpensLongAfterTheLookIsClosed() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink()
            guard case .open(let open)? = home.requests.last else { Issue.record("no open"); return }
            home.leave()
            home.wait(16)
            #expect(home.store.terminalWatches.isEmpty)
            try home.answer(open)
            #expect(home.closes == 1 && home.store.terminalPanes.isEmpty)
            try home.answerClose()
            #expect(home.store.terminalWatches.isEmpty)
        }
    }

    @Test func aCloseThatIsNeverConfirmedTakesItsOwnChannelWithIt() throws {
        try with(home()) { home in
            try home.show()
            home.leave()
            for _ in 0..<4 {
                #expect(home.link != nil && home.store.terminalWatches[home.key] != nil)
                try home.refuse(.busy)
                home.wait(1.3)
            }
            #expect(home.closes == 4 && home.link == nil && home.store.terminalWatches.isEmpty)
            #expect(home.store.connections.keys.contains(home.direct), "Chat keeps its connection")
        }
    }

    /// No pane ticks once nobody looks, so the store has to follow the Close itself.
    @Test func aBusyCloseGoesOutAgainWithoutAPane() async throws {
        let home = try home()
        defer { home.store.stop() }
        home.store.terminalClock = { MachineStore.monotonicNow }
        try home.show()
        home.leave()
        try home.refuse(.busy)
        for _ in 0..<300 where home.closes < 2 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(home.closes == 2)
        try home.answerClose()
        for _ in 0..<300 where home.store.terminalCloseTask != nil { try await Task.sleep(for: .milliseconds(20)) }
        #expect(home.store.terminalWatches.isEmpty && home.store.terminalCloseTask == nil)
    }

    @Test func anotherRouteTakesThePictureAwayAtOnce() throws {
        try with(home()) { home in
            try home.show()
            home.store.setConnectionPreference(.localOnly, for: home.direct)
            home.wait(0.1)
            #expect(home.picture == nil && !home.requests.isEmpty, "\(home.pane) \(home.store.machines[0].status)")
            #expect(home.link == nil && home.store.terminalWatches[home.key]?.picture == nil)
        }
    }

    @Test func aForgottenComputerKeepsNothing() throws {
        try with(home()) { home in
            try home.show()
            #expect(home.store.removeMachine(home.direct))
            #expect(home.store.terminalLinks.isEmpty && home.store.terminalViews.isEmpty)
            #expect(home.store.terminalWatches[home.key]?.picture == nil && home.picture == nil)
        }
    }

    @Test func nothingIsKeptOnceNobodyLooks() throws {
        try with(home()) { home in
            let first = UUID(), second = UUID()
            home.open(first)
            home.open(second)
            try home.admitLink()
            try home.answerOpen()
            try home.answerRead("ALPHA")
            home.leave(first)
            #expect(home.picture == ["ALPHA"])
            home.leave(second)
            guard case .close(let close)? = home.requests.last else { Issue.record("no close"); return }
            #expect(close.viewId == Self.view)
            #expect(home.store.terminalPanes.isEmpty && home.store.terminalWatches[home.key]?.picture == nil)
            #expect(home.store.terminalViews[home.key]?.screen == nil)
            try home.answerClose()
            #expect(home.store.terminalWatches.isEmpty)
            let before = home.requests.count
            home.wait(5)
            #expect(home.requests.count == before)
        }
    }

    private func beginHistory(_ home: Home) throws -> SessionTerminalHistoryPage {
        let extensions = ["terminal_view_styled", "terminal_view_history"]
        home.open()
        try home.admitLink(hub: ["capabilities": ["terminal_view_relay"] + extensions],
                           child: ["capabilities": ["terminal_view"] + extensions])
        try home.answerOpen()
        guard case .readStyled(let read) = try #require(home.requests.last) else { throw CancellationError() }
        let raw = try #require(try TerminalViewProtocolTests.vectors().positive.first { $0.name == "history-page" }).raw
        guard case .historyPage(let sample) = try TerminalViewMessage.decode(raw) else { throw CancellationError() }
        let row = try #require(sample.lines.first)
        try #require(home.link).deliver(.terminalView(.styledSnapshot(SessionTerminalSnapshot(
            header: Self.header(), requestId: read.header.id, viewId: read.viewId, revision: 1,
            columns: sample.columns, rows: 1, lines: [row.text], cursor: nil, styledLines: [row], history: sample.position))))
        home.store.terminalHistoryIntent(machineID: home.machineID, sessionID: Self.session, earlier: true)
        home.wait(1.1)
        guard case .readHistory(let request) = try #require(home.requests.last) else { throw CancellationError() }
        return SessionTerminalHistoryPage(
            header: Self.header(), requestId: request.header.id, viewId: request.viewId, position: request.position,
            start: sample.start, columns: sample.columns, earlier: true, expired: false, lines: [row])
    }

    @Test func aHistoryAnswerKeepsThePaneLiveWithoutRedatingTheViewport() throws {
        try with(home()) { home in
            let page = try beginHistory(home)
            let original = try #require(home.store.terminalWatches[home.key]?.picture)
            home.wait(3.1)
            try #require(home.link).deliver(.terminalView(.historyPage(page)))
            #expect(!home.isStale && home.store.terminalHistories[home.key]?.rows.map(\.id) == [8])
            #expect(home.store.terminalWatches[home.key]?.picture == original)
            home.store.terminalHistoryIntent(machineID: home.machineID, sessionID: Self.session, earlier: true)
            home.wait(1.1)
            guard case .readStyled(let read)? = home.requests.last else { Issue.record("Expected a live read"); return }
            #expect(read.afterRevision == 1)
        }
    }

    @Test(arguments: ["close", "conceal", "revoke"])
    func historyClearsWithTheView(_ ending: String) async throws {
        let home = try home()
        defer { home.store.stop() }
        let page = try beginHistory(home)
        let link = try #require(home.link)
        link.deliver(.terminalView(.historyPage(page)))
        #expect(home.store.terminalHistories[home.key]?.rows.map(\.id) == [8])
        switch ending {
        case "close": home.leave()
        case "conceal": await home.store.suspendForegroundConnectionsAndDrain()
        default: link.deliver(.awaitingRelayConfirmation(fingerprint: "revoked"))
        }
        #expect(home.store.terminalHistories[home.key] == nil)
        #expect(home.store.terminalViews[home.key]?.history == nil)
        link.deliver(.terminalView(.historyPage(page)))
        #expect(home.store.terminalHistories[home.key] == nil)
    }

    @Test func theBackgroundEndsEverything() async throws {
        let home = try home()
        try home.show()
        await home.store.suspendForegroundConnectionsAndDrain()
        #expect(home.store.terminalLinks.isEmpty && home.store.terminalPanes.isEmpty && home.store.terminalViews.isEmpty
            && home.store.terminalWatches.isEmpty)
        home.store.stop()
    }

    // MARK: Suspension recovery and Tailscale routing

    private func relayChatHome() throws -> (store: MachineStore, relay: MachineEndpoint, machineID: String, sent: Sent) {
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(Self.key))
        let relay = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(
            profiles: [MachineRouteProfile(
                machineID: try MachineIdentityVerifier.machineID(forPublicKey: Self.key), routes: [relay],
                displayName: "Studio", connectionPreference: .automatic, machinePublicKey: RelayCrypto.b64(Self.key))],
            identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        let sent = Sent()
        store.paneFrameSender = { sent.frames.append($0) }
        store.ownedSuppressConnectionStart = true
        store.start()
        let generation = try #require(store.connectionGenerations[relay])
        let socket = UUID()
        store.receive(.hello(try Self.hubAck(), authorityPublicKey: Self.key), from: relay, generation: generation)
        store.receive(.composerAdmission(socket: socket, hub: HubSupportAck(try Self.hubAck()), reconnect: nil),
                      from: relay, generation: generation)
        store.receive(.connected(sessionId: nil), from: relay, generation: generation)
        store.receive(.sessions(try Self.list([Self.row()])), from: relay, generation: generation)
        let machine = try #require(store.machines.first)
        return (store, relay, machine.id, sent)
    }

    @Test func directSuspendedSessionRecoversWhenCapabilityReturns() throws {
        try with(home(relay: false, host: "100.64.0.1", child: ["capabilities": ["terminal_view"]])) { home in
            #expect(home.open() == .started)
            let child = try #require(home.store.routeBySession[home.key])
            let suspended = try Self.sessionAck(Self.session, ["capabilities": [String](), "terminalUnavailable": "suspended"])
            try home.deliver(.hello(suspended, authorityPublicKey: Self.key), from: child)
            #expect(home.reason == .suspended && home.reason?.action == .tryAgain)

            let before = home.requests.count
            let restored = try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]])
            try home.deliver(.hello(restored, authorityPublicKey: Self.key), from: child)
            #expect(home.reason == nil && home.requests.count == before + 1)
            guard case .open? = home.requests.last else { Issue.record("expected direct reopen"); return }
        }
    }

    @Test func sidecarRelaySuspendedSessionRecoversAndIgnoresSiblingUpdates() throws {
        try with(home()) { home in
            try home.show()
            try home.answer(child: ["capabilities": [String](), "terminalUnavailable": "suspended"])
            #expect(home.reason == .suspended && home.reason?.action == .tryAgain)

            let before = home.requests.count
            try home.answer(child: ["capabilities": ["terminal_view"]], session: Self.other)
            #expect(home.reason == .suspended && home.requests.count == before)

            try home.answer(child: ["capabilities": ["terminal_view"]])
            #expect(home.reason == nil && home.requests.count == before + 1)
            try home.answerOpen()
            try home.answerRead("RESUMED")
            #expect(home.picture == ["RESUMED"])
        }
    }

    @Test func relayChatSuspendedSessionRecoversWhenCapabilityReturns() throws {
        let f = try relayChatHome()
        defer { f.store.stop() }
        let generation = try #require(f.store.connectionGenerations[f.relay])
        let socket = try #require(f.store.composerRoutes[f.relay]?.controller.socket)
        let key = f.store.sessionKey(machineID: f.machineID, sessionID: Self.session)

        func deliverAttachment(_ changes: [String: Any]) throws {
            let attachment = ComposerAttachment(try Self.sessionAck(Self.session, changes))
            f.store.receive(.composerAttachment(sessionID: Self.session, attachment, socket: socket),
                            from: f.relay, generation: generation)
        }

        _ = f.store.openTerminal(machineID: f.machineID, sessionID: Self.session)
        try deliverAttachment(["capabilities": ["terminal_view"]])
        #expect(f.store.terminalViews[key]?.isActive == true)

        try deliverAttachment(["capabilities": [String](), "terminalUnavailable": "suspended"])
        #expect(f.store.terminalPane(machineID: f.machineID, sessionID: Self.session) == .reason(.suspended))

        let before = f.sent.frames.count
        try deliverAttachment(["capabilities": ["terminal_view"]])
        #expect(f.store.terminalViews[key]?.isActive == true && f.sent.frames.count == before + 1)
    }

    @Test(arguments: [TerminalReason.busy, .stopped, .unsupportedScreen])
    func repeatedHealthyHelloDoesNotClearNonSuspendedRefusals(_ issue: TerminalReason) throws {
        func settle(_ home: Home, deliverRefusal: (TerminalViewRefusalCode) throws -> Void) throws {
            switch issue {
            case .busy:
                for delay in [0.3, 0.6, 1.2] {
                    try deliverRefusal(.busy)
                    home.wait(delay + 0.01)
                }
                try deliverRefusal(.busy)
            case .stopped:
                home.wait(15.1)
            case .unsupportedScreen:
                try deliverRefusal(.unsupportedScreen)
            default:
                Issue.record("unexpected issue \(issue)")
            }
            #expect(home.reason == issue)
        }

        // Sidecar Relay path
        try with(home()) { home in
            home.open()
            try home.admitLink()
            try settle(home) { try home.refuse($0) }
            let before = home.requests.count
            try home.answer(child: ["capabilities": ["terminal_view"]])
            #expect(home.reason == issue && home.requests.count == before)
            try home.answer(child: ["capabilities": ["terminal_view"]], session: Self.other)
            #expect(home.reason == issue && home.requests.count == before)
        }

        // Direct path (Tailscale)
        try with(home(relay: false, host: "100.64.0.1", child: ["capabilities": ["terminal_view"]])) { home in
            #expect(home.open() == .started)
            let child = try #require(home.store.routeBySession[home.key])
            try settle(home) { code in
                let (id, operation): (String, TerminalViewOperation) = switch try #require(home.requests.last) {
                case .open(let open): (open.header.id, .open)
                case .read(let read): (read.header.id, .read)
                case .close(let close): (close.header.id, .close)
                default: throw CancellationError()
                }
                try home.deliver(.terminalView(.refused(SessionTerminalRefused(
                    header: Self.header(), requestId: id, operation: operation, code: code))), from: child)
            }
            let before = home.requests.count
            let healthy = try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]])
            try home.deliver(.hello(healthy, authorityPublicKey: Self.key), from: child)
            #expect(home.reason == issue && home.requests.count == before)
        }

        // Relay chat path (MachineStore+Composer)
        let f = try relayChatHome()
        defer { f.store.stop() }
        let clock = Clock()
        f.store.terminalClock = { clock.now }
        let generation = try #require(f.store.connectionGenerations[f.relay])
        let socket = try #require(f.store.composerRoutes[f.relay]?.controller.socket)
        let key = f.store.sessionKey(machineID: f.machineID, sessionID: Self.session)
        _ = f.store.openTerminal(machineID: f.machineID, sessionID: Self.session)
        let first = ComposerAttachment(try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]]))
        f.store.receive(.composerAttachment(sessionID: Self.session, first, socket: socket),
                        from: f.relay, generation: generation)
        func refuseOnRelayChat(_ code: TerminalViewRefusalCode) throws {
            let (id, operation): (String, TerminalViewOperation) = switch try #require(
                f.sent.frames.compactMap({ try? TerminalViewMessage.decode($0) }).last
            ) {
            case .open(let open): (open.header.id, .open)
            case .read(let read): (read.header.id, .read)
            case .close(let close): (close.header.id, .close)
            default: throw CancellationError()
            }
            f.store.receive(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: id, operation: operation, code: code))),
                from: f.relay, generation: generation)
        }
        switch issue {
        case .busy:
            for delay in [0.3, 0.6, 1.2] {
                try refuseOnRelayChat(.busy)
                clock.now += delay + 0.01
                f.store.tickPanes()
            }
            try refuseOnRelayChat(.busy)
        case .stopped:
            clock.now += 15.1
            f.store.tickPanes()
        case .unsupportedScreen:
            try refuseOnRelayChat(.unsupportedScreen)
        default:
            Issue.record("unexpected issue \(issue)")
        }
        #expect(f.store.terminalPane(machineID: f.machineID, sessionID: Self.session) == .reason(issue))
        let before = f.sent.frames.count
        let second = ComposerAttachment(try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]]))
        f.store.receive(.composerAttachment(sessionID: Self.session, second, socket: socket),
                        from: f.relay, generation: generation)
        #expect(f.store.terminalPane(machineID: f.machineID, sessionID: Self.session) == .reason(issue))
        #expect(f.store.terminalWatches[key]?.issue == issue && f.sent.frames.count == before)
    }

    @Test(arguments: [TerminalReason.suspended, .unavailable])
    func freshHealthyHelloClearsRecoverableIssuesAcrossPaths(_ issue: TerminalReason) throws {
        // Sidecar Relay path
        try with(home()) { home in
            home.open()
            try home.admitLink()
            try home.refuse(.unavailable)
            #expect(home.reason == .unavailable)
            if issue == .suspended {
                home.store.terminalWatches[home.key]?.issue = .suspended
            }
            let before = home.requests.count
            try home.answer(child: ["capabilities": ["terminal_view"]], session: Self.other)
            #expect(home.store.terminalWatches[home.key]?.issue == issue && home.requests.count == before)
            try home.answer(child: ["capabilities": ["terminal_view"]])
            #expect(home.store.terminalWatches[home.key]?.issue == nil && home.requests.count == before + 1)
            guard case .open? = home.requests.last else { Issue.record("expected sidecar relay reopen"); return }
        }

        // Direct path (Tailscale)
        try with(home(relay: false, host: "100.64.0.1", child: ["capabilities": ["terminal_view"]])) { home in
            #expect(home.open() == .started)
            let child = try #require(home.store.routeBySession[home.key])
            guard case .open(let open)? = home.requests.last else { Issue.record("expected open"); return }
            try home.deliver(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: open.header.id, operation: .open, code: .unavailable))), from: child)
            #expect(home.reason == .unavailable)
            if issue == .suspended {
                home.store.terminalWatches[home.key]?.issue = .suspended
            }
            let before = home.requests.count
            let healthy = try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]])
            try home.deliver(.hello(healthy, authorityPublicKey: Self.key), from: child)
            #expect(home.store.terminalWatches[home.key]?.issue == nil && home.requests.count == before + 1)
            guard case .open? = home.requests.last else { Issue.record("expected direct reopen"); return }
        }

        // Relay chat path (MachineStore+Composer)
        let f = try relayChatHome()
        defer { f.store.stop() }
        let generation = try #require(f.store.connectionGenerations[f.relay])
        let socket = try #require(f.store.composerRoutes[f.relay]?.controller.socket)
        let key = f.store.sessionKey(machineID: f.machineID, sessionID: Self.session)
        _ = f.store.openTerminal(machineID: f.machineID, sessionID: Self.session)
        let first = ComposerAttachment(try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]]))
        f.store.receive(.composerAttachment(sessionID: Self.session, first, socket: socket),
                        from: f.relay, generation: generation)
        guard case .open(let open)? = f.sent.frames.compactMap({ try? TerminalViewMessage.decode($0) }).last else {
            Issue.record("expected open"); return
        }
        f.store.receive(.terminalView(.refused(SessionTerminalRefused(
            header: Self.header(), requestId: open.header.id, operation: .open, code: .unavailable))),
            from: f.relay, generation: generation)
        #expect(f.store.terminalPane(machineID: f.machineID, sessionID: Self.session) == .reason(.unavailable))
        if issue == .suspended {
            f.store.terminalWatches[key]?.issue = .suspended
        }
        let before = f.sent.frames.count
        let second = ComposerAttachment(try Self.sessionAck(Self.session, ["capabilities": ["terminal_view"]]))
        f.store.receive(.composerAttachment(sessionID: Self.session, second, socket: socket),
                        from: f.relay, generation: generation)
        #expect(f.store.terminalWatches[key]?.issue == nil && f.sent.frames.count == before + 1)
        guard case .open? = f.sent.frames.compactMap({ try? TerminalViewMessage.decode($0) }).last else {
            Issue.record("expected relay chat reopen"); return
        }
    }

    @Test func reopeningDuringLinkLingerSeedsObservedAttachmentAndIgnoresSiblingUpdates() throws {
        try with(home()) { home in
            try home.show()
            home.leave()
            try home.answerClose()
            #expect(home.store.terminalWatches[home.key] == nil && home.link != nil)

            home.open()
            try home.refuse(.unavailable)
            #expect(home.reason == .unavailable)
            let before = home.requests.count
            try home.answer(child: ["capabilities": ["terminal_view"]], session: Self.other)
            #expect(home.reason == .unavailable && home.requests.count == before)

            try home.answer(child: ["capabilities": ["terminal_view"]])
            #expect(home.reason == nil && home.requests.count == before + 1)
            guard case .open? = home.requests.last else { Issue.record("expected reopen after fresh ack"); return }
        }
    }

    @Test(arguments: [TerminalReason.busy, .stopped, .unsupportedScreen])
    func absentToPresentTransitionClearsTransientIssues(_ issue: TerminalReason) throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(child: ["capabilities": [String]()])
            home.store.terminalWatches[home.key]?.issue = issue
            let before = home.requests.count
            try home.answer(child: ["capabilities": ["terminal_view"]])
            #expect(home.store.terminalWatches[home.key]?.issue == nil && home.requests.count == before + 1)
            guard case .open? = home.requests.last else { Issue.record("expected reopen after absent->present"); return }
        }
    }

    @Test(arguments: [TerminalReason.identityChanged, .approval, .needsEncryption, .relayNotAllowed, .useTailscale])
    func securityIssuesAreNeverClearedAutomatically(_ issue: TerminalReason) throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(child: ["capabilities": [String]()])
            home.store.terminalWatches[home.key]?.issue = issue
            let before = home.requests.count
            try home.answer(child: ["capabilities": ["terminal_view"]])
            #expect(home.store.terminalWatches[home.key]?.issue == issue && home.requests.count == before)
        }
    }

    @Test func lanWithoutRelayOffersTailscaleWhenConfiguredAndExcludesLoopback() throws {
        let raw = Self.key.base64EncodedString()
        let tailscale = MachineEndpoint(host: "100.64.0.1", port: 28050, expectedPublicKey: raw)
        let secureTailscale = MachineEndpoint(host: "100.64.0.1", port: 28050, expectedPublicKey: raw, secure: true)
        let loopback = MachineEndpoint(host: "localhost", port: 28050, expectedPublicKey: raw)
        let ipv4Loopback = MachineEndpoint(host: "127.0.0.1", port: 28050, expectedPublicKey: raw)

        try with(home(relay: false, extraRoutes: [tailscale])) { home in
            #expect(home.open() == .blocked(.useTailscale) && home.reason == .useTailscale)
            #expect(home.reason?.action == .useTailscale)
            #expect(home.requests.isEmpty)
        }

        try with(home(relay: false)) { home in
            #expect(!home.store.machines[0].admitsRoute(secureTailscale))
            home.store.machines[0].addRoute(secureTailscale)
            #expect(!home.store.machines[0].routes.contains(where: { $0.secure }))
            #expect(home.open() == .blocked(.needsEncryption) && home.reason == .needsEncryption)
        }

        try with(home(relay: false, extraRoutes: [loopback])) { home in
            #expect(home.open() == .blocked(.needsEncryption) && home.reason == .needsEncryption)
        }

        try with(home(relay: false, extraRoutes: [ipv4Loopback])) { home in
            #expect(home.open() == .blocked(.needsEncryption) && home.reason == .needsEncryption)
        }

        try with(home(relay: false, preference: .localOnly, extraRoutes: [tailscale])) { home in
            #expect(home.open() == .blocked(.needsEncryption) && home.reason == .needsEncryption)
        }
    }

    @Test func switchingToTailscalePreservesKeyPinning() throws {
        let raw = Self.key.base64EncodedString()
        let tailscale = MachineEndpoint(host: "100.64.0.1", port: 28050, expectedPublicKey: raw)
        try with(home(relay: false, extraRoutes: [tailscale])) { home in
            #expect(home.open() == .blocked(.useTailscale))
            let sessionTerminal = RemiSessionTerminal(
                store: home.store, machineID: home.machineID, sessionID: Self.session, onPairRelay: {})
            sessionTerminal.act(.useTailscale)
            let machine = try #require(home.store.machines.first)
            #expect(machine.connectionPreference == .tailscaleOnly)
            #expect(machine.endpoint == tailscale)
            #expect(machine.endpoint.expectedPublicKey == raw)
            #expect(machine.durableMachinePublicKey == RelayCrypto.b64(Self.key))
            #expect(machine.status == .connecting)
            #expect(home.pane == .opening)
            #expect(home.reason != .useTailscale && home.reason != .needsEncryption)

            // Switching does not weaken pinning: a mismatched key fails closed.
            let wrongKey = Data(repeating: 3, count: 32)
            let generation = try #require(home.store.connectionGenerations[tailscale])
            home.store.ownedObserveParentHello(tailscale, key: wrongKey)
            home.store.receive(.hello(try Self.hubAck(), authorityPublicKey: wrongKey), from: tailscale, generation: generation)
            let afterMismatch = try #require(home.store.machines.first)
            #expect(afterMismatch.status != .connected)
            #expect(afterMismatch.durableMachinePublicKey == RelayCrypto.b64(Self.key))
        }
    }

    // MARK: Interactive terminal input (I3)

    @Test func terminalInputRequiresCapabilityOnBothDirectAndRelay() throws {
        // Direct without terminal_input: supportsInput stays false, unlock and send refuse.
        try with(home(relay: false, host: "127.0.0.1", child: ["capabilities": ["terminal_view"]])) { home in
            #expect(home.open() == .started)
            let child = try #require(home.store.routeBySession[home.key])
            guard case .open(let open)? = home.requests.last else { Issue.record("no open"); return }
            try home.deliver(.terminalView(.opened(SessionTerminalOpened(
                header: Self.header(), requestId: open.header.id, viewId: Self.view, expiresAt: "2099-01-01T00:00:00.000Z"))),
                             from: child)
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).supportsInput)
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)
            let before = home.requests.count
            #expect(!home.store.sendTerminalInput(Data("ls\r".utf8), machineID: home.machineID, sessionID: Self.session))
            #expect(home.requests.count == before)
        }

        // Relay where only child lists terminal_input (hub lacks it): supportsInput stays false.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("ALPHA")
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).supportsInput)
            #expect(!home.store.sendTerminalInput(Data("a".utf8), machineID: home.machineID, sessionID: Self.session))
        }

        // Relay where only hub lists terminal_input (child lacks it): supportsInput stays false.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view"]])
            try home.answerOpen()
            try home.answerRead("ALPHA")
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).supportsInput)
            #expect(!home.store.sendTerminalInput(Data("a".utf8), machineID: home.machineID, sessionID: Self.session))
        }

        // Unopened session: sendTerminalInput returns false and does not leak terminalInputStates.
        try with(home()) { home in
            #expect(!home.store.sendTerminalInput(Data("a".utf8), machineID: home.machineID, sessionID: Self.session))
            #expect(home.store.terminalInputStates.isEmpty)
        }

        // Relay where both hub and child list terminal_input: supportsInput is true and input sends.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("ALPHA")
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).supportsInput)
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)
            #expect(home.store.sendTerminalInput(Data("ls\r".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let input)? = home.requests.last else { Issue.record("expected input frame"); return }
            #expect(input.viewId == Self.view)
            #expect(SessionTerminalInput.decodeInputData(input.data) == Data("ls\r".utf8))
        }
    }

    @Test func sendTerminalInputDoesNotBlockOnReadAndResultSchedulesPromptRefresh() throws {
        try with(home(relay: false, host: "127.0.0.1", child: ["capabilities": ["terminal_view", "terminal_input"]])) { home in
            #expect(home.open() == .started)
            let child = try #require(home.store.routeBySession[home.key])
            guard case .open(let open)? = home.requests.last else { Issue.record("no open"); return }
            try home.deliver(.terminalView(.opened(SessionTerminalOpened(
                header: Self.header(), requestId: open.header.id, viewId: Self.view, expiresAt: "2099-01-01T00:00:00.000Z"))),
                             from: child)
            // First read is already in flight (`isReading == true`): input still sends immediately.
            guard case .read(let firstRead)? = home.requests.last else { Issue.record("expected read"); return }
            #expect(home.store.terminalViews[home.key]?.isReading == true)
            #expect(home.store.sendTerminalInput(Data("x".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let duringRead)? = home.requests.last else { Issue.record("expected input"); return }

            // Settle the in-flight read; next read is scheduled 1.0s away.
            try home.deliver(.terminalView(.snapshot(SessionTerminalSnapshot(
                header: Self.header(), requestId: firstRead.header.id, viewId: Self.view, revision: 1,
                columns: 40, rows: 1, lines: ["prompt> "], cursor: nil))), from: child)
            let readScheduledAt = try #require(home.store.terminalViews[home.key]?.nextReadAt)
            #expect(abs(readScheduledAt - (home.clock.now + TerminalViewController.readInterval)) < 0.001)

            // Accepted input pulls the next read forward to 0.15s on direct routes without advancing lastHostAnswer.
            let lastAnswerBefore = home.store.terminalWatches[home.key]?.lastHostAnswer
            home.clock.now += 0.2
            try home.deliver(.terminalView(.inputResult(SessionTerminalInputResult(
                header: Self.header(), requestId: duringRead.header.id, viewId: Self.view, acceptedBytes: 1))), from: child)
            #expect(home.store.terminalWatches[home.key]?.lastHostAnswer == lastAnswerBefore)
            let accelerated = try #require(home.store.terminalViews[home.key]?.nextReadAt)
            #expect(abs(accelerated - (home.clock.now + 0.15)) < 0.001)
            #expect(home.store.terminalWatches[home.key]?.pendingInputRequests.isEmpty == true)

            // Advancing 0.2s issues the follow-up read promptly (well before 1.0s readInterval).
            home.wait(0.2)
            guard case .read? = home.requests.last else { Issue.record("expected prompt refresh read"); return }
        }
    }

    @Test func inputRepliesRejectUnknownRequestIdMismatchedViewIdAndWrongAcceptedBytes() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.sendTerminalInput(Data("ab".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let sent)? = home.requests.last else { Issue.record("no input"); return }
            let scheduledBefore = try #require(home.store.terminalViews[home.key]?.nextReadAt)

            // Unknown requestId on .inputResult and .refused(.input) is ignored completely.
            let unknownReq = "00000000-0000-4000-8000-0000000000ff"
            try #require(home.link).deliver(.terminalView(.inputResult(SessionTerminalInputResult(
                header: Self.header(), requestId: unknownReq, viewId: Self.view, acceptedBytes: 2))))
            try #require(home.link).deliver(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: unknownReq, operation: .input, code: .expired))))
            #expect(home.store.terminalWatches[home.key]?.pendingInputRequests[sent.header.id] != nil)
            #expect(home.store.terminalViews[home.key]?.nextReadAt == scheduledBefore)
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)

            // Mismatched viewId on .inputResult is ignored without retiring the active pending request.
            let otherView = "BAECAwQFBgcICQoLDA0ODw"
            try #require(home.link).deliver(.terminalView(.inputResult(SessionTerminalInputResult(
                header: Self.header(), requestId: sent.header.id, viewId: otherView, acceptedBytes: 2))))
            #expect(home.store.terminalWatches[home.key]?.pendingInputRequests[sent.header.id] != nil)
            #expect(home.store.terminalViews[home.key]?.nextReadAt == scheduledBefore)

            // Matching requestId and viewId with mismatched acceptedBytes retires pending without accelerating read.
            try #require(home.link).deliver(.terminalView(.inputResult(SessionTerminalInputResult(
                header: Self.header(), requestId: sent.header.id, viewId: Self.view, acceptedBytes: 1))))
            #expect(home.store.terminalWatches[home.key]?.pendingInputRequests.isEmpty == true)
            #expect(home.store.terminalViews[home.key]?.nextReadAt == scheduledBefore)
        }
    }

    @Test func inputRefusalsHandleBusyExpiredAndBindingChangedWithoutReplaying() throws {
        // 1. Busy keeps the open view alive and preserves temporary unlock, never replays.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.sendTerminalInput(Data("a".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let sent)? = home.requests.last else { Issue.record("no input"); return }
            let countBefore = home.requests.count
            try #require(home.link).deliver(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: sent.header.id, operation: .input, code: .busy))))
            let state = home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session)
            #expect(state.notice == "Terminal input is busy.")
            #expect(state.supportsInput && state.temporarilyUnlocked)
            #expect(home.picture == ["LIVE"] && !home.isStale)
            home.wait(2)
            #expect(home.requests.dropFirst(countBefore).allSatisfy { if case .input = $0 { false } else { true } })
        }

        // 2. Expired resets and reopens the view without replaying the refused input.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.sendTerminalInput(Data("a".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let sent)? = home.requests.last else { Issue.record("no input"); return }
            try #require(home.link).deliver(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: sent.header.id, operation: .input, code: .expired))))
            let state = home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session)
            #expect(state.notice == "Terminal view expired.")
            #expect(!state.temporarilyUnlocked)
            guard case .open(let reopened)? = home.requests.last else { Issue.record("expected reopen after expired"); return }
            #expect(home.requests.filter { if case .input = $0 { true } else { false } }.count == 1)
            // Once the fresh view opens, the stale expired notice clears automatically.
            try home.answer(reopened, view: "BAECAwQFBgcICQoLDA0ODw")
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).notice == nil)
        }

        // 3. bindingChanged clears temporary unlock, marks conversationChanged, and sets unavailable notice without replaying.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.sendTerminalInput(Data("a".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let sent)? = home.requests.last else { Issue.record("no input"); return }
            try #require(home.link).deliver(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: sent.header.id, operation: .input, code: .bindingChanged))))
            let state = home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session)
            #expect(!state.temporarilyUnlocked && !state.supportsInput)
            #expect(state.notice == "Terminal input is unavailable.")
            #expect(home.reason == .conversationChanged)
            #expect(home.requests.filter { if case .input = $0 { true } else { false } }.count == 1)
        }
    }

    @Test func pendingInputCapAndTTLPruningNeverReplay() throws {
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")

            for i in 0..<MachineStore.maxPendingTerminalInputs {
                #expect(home.store.sendTerminalInput(Data("\(i)".utf8), machineID: home.machineID, sessionID: Self.session))
            }
            // 17th request is refused locally while 16 are pending.
            #expect(!home.store.sendTerminalInput(Data("overflow".utf8), machineID: home.machineID, sessionID: Self.session))
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).notice == "Terminal input is busy.")
            #expect(home.store.terminalWatches[home.key]?.pendingInputRequests.count == MachineStore.maxPendingTerminalInputs)

            // Advancing past responseTimeout (15s) prunes stale pending entries without replaying any.
            home.clock.now += TerminalViewController.responseTimeout + 0.1
            #expect(home.store.sendTerminalInput(Data("after-ttl".utf8), machineID: home.machineID, sessionID: Self.session))
            #expect(home.store.terminalWatches[home.key]?.pendingInputRequests.count == 1)
            #expect(home.requests.filter { if case .input = $0 { true } else { false } }.count == 17)
        }
    }

    @Test func temporaryUnlockSurvivesLeaseRenewalAndClearsOnLeaveAndFaults() throws {
        // 1. Automatic same-route lease renewal keeps supportsInput, temporarilyUnlocked, and live picture stable.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)

            // Next read gets host `expired`, triggering `TerminalViewController.leaseEnded` -> `.opening` on the same route.
            home.wait(1.0)
            guard case .read(let readReq)? = home.requests.last else { Issue.record("no read"); return }
            try #require(home.link).deliver(.terminalView(.refused(SessionTerminalRefused(
                header: Self.header(), requestId: readReq.header.id, operation: .read, code: .expired))))
            #expect(home.store.terminalViews[home.key]?.state == .opening)
            #expect(home.picture == ["LIVE"] && !home.isStale)
            let duringRenewal = home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session)
            #expect(duringRenewal.supportsInput && duringRenewal.temporarilyUnlocked)
            // Typing during the brief `.opening` window returns false with a notice, without clearing unlock or replaying.
            #expect(!home.store.sendTerminalInput(Data("k".utf8), machineID: home.machineID, sessionID: Self.session))
            let afterNotice = home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session)
            #expect(afterNotice.temporarilyUnlocked && afterNotice.notice != nil)
            #expect(home.requests.filter { if case .input = $0 { true } else { false } }.isEmpty)

            // Renewal finishes with a new viewId; unlock stays active and typing works immediately.
            let newView = "BAECAwQFBgcICQoLDA0ODw"
            guard case .open(let renewOpen)? = home.requests.last else { Issue.record("no renew open"); return }
            try home.answer(renewOpen, view: newView)
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)
            #expect(home.store.sendTerminalInput(Data("k".utf8), machineID: home.machineID, sessionID: Self.session))
            guard case .input(let afterRenew)? = home.requests.last else { Issue.record("expected input"); return }
            #expect(afterRenew.viewId == newView)

            // Leaving clears temporary unlock.
            home.leave()
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)
        }

        // 2. Disconnect / offline and retireAllTerminals clear temporary unlock.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)

            try #require(home.link).deliver(.retrying(attempt: 1, delaySeconds: 1))
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)
        }

        // 3. retireAllTerminals clears temporary unlock and all terminal input state.
        try with(home()) { home in
            home.open()
            try home.admitLink(
                hub: ["capabilities": ["terminal_view_relay", "terminal_input"]],
                child: ["capabilities": ["terminal_view", "terminal_input"]])
            try home.answerOpen()
            try home.answerRead("LIVE")
            home.store.setTerminalTemporarilyUnlocked(true, machineID: home.machineID, sessionID: Self.session)
            #expect(home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)

            _ = home.store.retireAllTerminals()
            #expect(!home.store.terminalInputState(machineID: home.machineID, sessionID: Self.session).temporarilyUnlocked)
            #expect(home.store.terminalInputStates.isEmpty)
        }
    }
}
#endif
