import Foundation
import Testing

@testable import RemiKit

#if DEBUG
/// The store's pane entry points against real decoded frames at its post-verification boundary
/// (as ChildRouteOriginTests does). The transport policy and the frame sink are injected through
/// the store's internal seams, so the send, route, binding and cleanup paths run for real while
/// no socket is involved.
@MainActor
struct MachinePanesTests {
    static let sessionA = "00000000-0000-4000-8000-0000000000a1"
    static let sessionB = "00000000-0000-4000-8000-0000000000b2"
    static let stamp = "2026-10-22T00:00:00.000Z"
    static let view = "AAECAwQFBgcICQoLDA0ODw"

    static let picture = SessionTerminalSnapshot(
        header: WireHeader(id: "00000000-0000-4000-8000-000000000001", timestamp: stamp, sessionId: sessionA),
        requestId: "00000000-0000-4000-8000-000000000002", viewId: view, revision: 1, columns: 10, rows: 1,
        lines: ["hello"], cursor: nil)

    final class Sent { var frames: [String] = [] }

    @MainActor struct Fixture {
        let store: MachineStore
        let directory: URL?
        let origin: MachineEndpoint
        let machine: String
        let childA: MachineEndpoint
        let childB: MachineEndpoint
        let sent: Sent

        func generation(_ endpoint: MachineEndpoint) throws -> UUID {
            try #require(store.connectionGenerations[endpoint])
        }

        func deliver(_ event: RemiInboundEvent, from endpoint: MachineEndpoint) throws {
            store.receive(event, from: endpoint, generation: try generation(endpoint))
        }

        func decodedTerminal() throws -> [TerminalViewMessage] { sent.frames.compactMap { try? TerminalViewMessage.decode($0) } }
        func decodedFile() throws -> [FileFetchMessage] { sent.frames.compactMap { try? FileFetchMessage.decode($0) } }

        func cleanup() {
            store.stop()
            if let directory { try? FileManager.default.removeItem(at: directory) }
        }
    }

    private static func descriptor() throws -> [String: Any] {
        ["id": try MachineIdentityVerifier.machineID(forPublicKey: Data(repeating: 9, count: 32)),
         "name": "Pane Mac", "platform": "darwin", "remiVersion": "0.8.0", "harnesses": ["claude"], "capabilities": []]
    }

    private static func frame<T: Decodable>(_ fields: [String: Any]) throws -> T {
        var object = fields
        object["id"] = UUID().uuidString
        object["timestamp"] = "2026-10-20T06:00:00Z"
        return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private static func session(_ id: String, port: Int, _ extra: [String: Any] = [:]) -> [String: Any] {
        var s: [String: Any] = [
            "sessionId": id, "projectPath": "/p", "status": "active", "source": "daemon", "wsPort": port,
            "canAttach": true,
        ]
        for (key, value) in extra { s[key] = value }
        return s
    }

    /// A connected signed WSS machine with two daemon sessions on two child routes.
    private func fixture(
        capabilities: [String] = ["terminal_view", "file_download"],
        rootCapabilities: [String]? = nil,
        secure: Bool = true,
        allowFileDownloads: Bool = false,
        useFrameSink: Bool = true,
        a: [String: Any] = [:]
    ) throws -> Fixture {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-panes-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let origin = MachineEndpoint(host: "192.0.2.50", port: 28050, secure: secure)
        let store = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        if secure {
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: directory))
        }
        store.ownedSuppressConnectionStart = true
        store.start()
        store.addMachine(origin)
        let generation = try #require(store.connectionGenerations[origin])
        let ack: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "capabilities": rootCapabilities ?? capabilities,
            "machine": try Self.descriptor(),
        ])
        // This suite enters at the post-verification Store seam; the matching
        // socket-authentication controls run in NativeWSSTransportTests and DirectTerminalPaneSourceTests.
        let authority = Data(repeating: 9, count: 32)
        store.ownedObserveParentHello(origin, key: authority)
        store.receive(.hello(ack, authorityPublicKey: authority), from: origin, generation: generation)
        store.receive(.connected(sessionId: nil), from: origin, generation: generation)
        let list: SessionListResponse = try Self.frame([
            "type": "session_list_response", "requestId": "list",
            "sessions": [
                Self.session(Self.sessionA, port: 28051, ["claudeSessionId": "claude-a", "harness": "claude"].merging(a) { $1 }),
                Self.session(Self.sessionB, port: 28052, ["claudeSessionId": "claude-b"]),
            ],
            "daemonPorts": [28051, 28052], "machine": try Self.descriptor(),
        ])
        store.receive(.sessions(list), from: origin, generation: generation)
        let childA = origin.sessionChild(port: 28051)
        let childB = origin.sessionChild(port: 28052)
        let machineID = try #require(store.machines.first?.id)
        for (child, session) in [(childA, Self.sessionA), (childB, Self.sessionB)] {
            let childGeneration = try #require(store.connectionGenerations[child])
            store.ownedObserveParentHello(child, key: authority)
            let row = try #require(list.sessions.first { $0.sessionId == session })
            let harness = row.harness ?? "claude"
            let conversation = row.harnessSessionId ?? (harness == "claude" ? row.claudeSessionId : nil)
            var fields: [String: Any] = [
                "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
                "sessionId": session, "capabilities": capabilities, "attachState": "attached",
                "harness": harness, "machine": try Self.descriptor(),
            ]
            fields["harnessSessionId"] = conversation
            let childAck: HelloAckMessage = try Self.frame(fields)
            store.receive(.hello(childAck, authorityPublicKey: authority), from: child, generation: childGeneration)
            store.receive(.connected(sessionId: session), from: child, generation: childGeneration)
            store.routeBySession[store.sessionKey(machineID: machineID, sessionID: session)] = child
        }
        let sent = Sent()
        if allowFileDownloads {
            store.paneTransportPolicy = PaneTransportPolicy(
                directTerminalView: true, directFileDownload: true, relaySemanticChild: false)
        }
        if useFrameSink {
            store.paneFrameSender = { sent.frames.append($0) }
        }
        return Fixture(
            store: store, directory: directory, origin: origin, machine: machineID,
            childA: childA, childB: childB, sent: sent)
    }

    private func terminalHeader(_ id: String = "00000000-0000-4000-8000-000000000001", session: String = sessionA) -> WireHeader {
        WireHeader(id: id, timestamp: Self.stamp, sessionId: session)
    }

    private func openedFor(_ open: SessionTerminalOpen, session: String = sessionA) -> TerminalViewMessage {
        .opened(SessionTerminalOpened(
            header: terminalHeader(session: session), requestId: open.header.id, viewId: Self.view,
            expiresAt: "2099-01-01T00:00:00.000Z"))
    }

    // MARK: Gate

    @Test func sessionListKeepsTheHarnessSessionId() throws {
        let f = try fixture(a: ["harnessSessionId": "h-a"])
        defer { f.cleanup() }
        #expect(f.store.machines.first?.sessions.first { $0.sessionId == Self.sessionA }?.harnessSessionId == "h-a")
    }

    @Test func machineWithoutTheCapabilityIsToldToUpdate() throws {
        let f = try fixture(capabilities: ["workspaces"], allowFileDownloads: true)
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .waiting)
        #expect(f.store.terminalReason(machineID: f.machine, sessionID: Self.sessionA) == .unavailable)
        guard case .blocked(let files) = f.store.beginFileDownload(machineID: f.machine, sessionID: Self.sessionA, path: "a.txt")
        else {
            Issue.record("started")
            return
        }
        #expect(files.contains("download a file from the attached session"))
        #expect(f.store.terminalViews.isEmpty && f.store.fileDownloads.isEmpty && f.sent.frames.isEmpty)
    }

    @Test func currentPolicyAdmitsWSSTerminalAndBlocksLANTerminalAndFileDownload() throws {
        let secure = try fixture()
        defer { secure.cleanup() }
        #expect(secure.store.routeBySession[secure.store.sessionKey(machineID: secure.machine, sessionID: Self.sessionA)] == secure.childA)
        #expect(secure.store.openTerminal(machineID: secure.machine, sessionID: Self.sessionA) == .started)
        #expect(
            secure.store.beginFileDownload(machineID: secure.machine, sessionID: Self.sessionA, path: "a.txt")
                == .blocked(PaneTransportPolicy.current.reason(for: secure.childA, needs: .fileDownload)!))
        #expect(secure.store.fileDownloads.isEmpty)

        let plain = try fixture(rootCapabilities: ["terminal_view_relay"], secure: false, useFrameSink: false)
        defer { plain.cleanup() }
        #expect(
            plain.store.openTerminal(machineID: plain.machine, sessionID: Self.sessionA)
                == .blocked(.needsEncryption))
        #expect(
            plain.store.beginFileDownload(machineID: plain.machine, sessionID: Self.sessionA, path: "a.txt")
                == .blocked(PaneTransportPolicy.current.reason(for: plain.childA, needs: .fileDownload)!))
        #expect(plain.store.terminalViews.isEmpty && plain.store.fileDownloads.isEmpty)
    }

    @Test(arguments: [
        "100.64.0.1", "100.127.255.254", "mac.tail123.ts.net", "TS.NET",
        "fd7a:115c:a1e0::1", "[FD7A:115C:A1E0::1%utun0]", "::FFFF:100.64.0.1",
        "127.0.0.1", "127.255.40.3", "::1", "[::1%lo0]", "[::FFFF:127.2.3.4]", "LOCALHOST",
    ])
    func qualifiedPlainHostsCarryOnlyTerminal(_ host: String) {
        let endpoint = MachineEndpoint(host: host, port: 18765)
        let policy = PaneTransportPolicy.current
        #expect(endpoint.isTailscaleOrLoopbackDirect)
        #expect(policy.reason(for: endpoint, needs: .terminalView) == nil)
        for capability: HubCapability? in [.fileDownload, .imageStaging, .imageInsertion, nil] {
            #expect(policy.reason(for: endpoint, needs: capability) != nil)
        }
        let injected = PaneTransportPolicy(directSecureTransport: true, relaySemanticChild: true)
        #expect(injected.reason(for: endpoint, needs: .terminalView) != nil)
    }

    @Test(arguments: [
        "192.168.1.5", "10.0.0.1", "example.com", "ts.net.example.com", "localhost.example.com",
        "100.63.255.255", "100.128.0.0", "::ffff:100.128.0.0", "fd7a:115c:a1e1::1", "128.0.0.1", "::2",
    ])
    func otherPlainHostsCannotCarryTerminal(_ host: String) {
        let endpoint = MachineEndpoint(host: host, port: 18765)
        #expect(!endpoint.isTailscaleOrLoopbackDirect)
        #expect(PaneTransportPolicy.current.reason(for: endpoint, needs: .terminalView) == PaneTransportPolicy.insecureDirectReason)
    }

    @Test func hubOnlyCapabilityDoesNotAdmitAChildWithoutIt() throws {
        let f = try fixture(capabilities: ["workspaces"], rootCapabilities: ["terminal_view"])
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .waiting)
        #expect(f.store.terminalReason(machineID: f.machine, sessionID: Self.sessionA) == .unavailable)
        #expect(f.store.terminalViews.isEmpty && f.sent.frames.isEmpty)
    }

    @Test func mismatchedChildSessionAckIsBlocked() throws {
        let f = try fixture()
        defer { f.cleanup() }
        let wrongAck: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "sessionId": Self.sessionB, "capabilities": ["terminal_view"],
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(wrongAck, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .blocked(.identityChanged))
        #expect(f.store.terminalViews.isEmpty)
    }

    // MARK: Binding

    @Test func claudeFallsBackToClaudeSessionId() throws {
        let f = try fixture()
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        guard case .open(let open)? = try f.decodedTerminal().first else { Issue.record("no open"); return }
        #expect(open.binding == AttachedBinding(harness: .claude, harnessSessionId: "claude-a"))
        #expect(open.header.sessionId == Self.sessionA)
    }

    @Test func harnessSessionIdWinsAndCodexUsesIt() throws {
        let f = try fixture(a: ["harness": "codex", "harnessSessionId": "codex-1", "claudeSessionId": NSNull()])
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        guard case .open(let open)? = try f.decodedTerminal().first else { Issue.record("no open"); return }
        #expect(open.binding == AttachedBinding(harness: .codex, harnessSessionId: "codex-1"))
    }

    @Test func agyPTYOpensTerminalOnASecureDirectRoute() throws {
        let f = try fixture(a: ["harness": "agy", "harnessSessionId": "agy-1", "claudeSessionId": NSNull()])
        defer { f.cleanup() }
        #expect(f.store.terminalIsReady(machineID: f.machine, sessionID: Self.sessionA))
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        guard case .open(let open)? = try f.decodedTerminal().first else { Issue.record("no open"); return }
        #expect(open.binding == AttachedBinding(harness: .agy, harnessSessionId: "agy-1"))
    }

    @Test func agyNeverStartsAFileDownload() throws {
        let f = try fixture(
            allowFileDownloads: true, a: ["harness": "agy", "harnessSessionId": "agy-1", "claudeSessionId": NSNull()])
        defer { f.cleanup() }
        guard case .blocked(let reason) = f.store.beginFileDownload(
            machineID: f.machine, sessionID: Self.sessionA, path: "src/report.txt")
        else { Issue.record("agy file download started"); return }
        #expect(reason == "File downloads are not available for this session.")
        #expect(f.sent.frames.isEmpty)
        #expect(AttachedHarness.fileFetch == [.claude, .codex])
    }

    @Test func codexWithoutAHarnessSessionIdDoesNotBorrowClaudesId() throws {
        let f = try fixture(a: ["harness": "codex", "claudeSessionId": "claude-a"])
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .waiting)
        #expect(f.store.terminalReason(machineID: f.machine, sessionID: Self.sessionA) == .notStarted)
        #expect(f.sent.frames.isEmpty)
    }

    @Test func aSessionThatIsNotDaemonOwnedHasNoBinding() throws {
        let f = try fixture(a: ["source": "transcript"])
        defer { f.cleanup() }
        // Give it a route anyway, so the binding is the check that stops it.
        f.store.routeBySession[f.store.sessionKey(machineID: f.machine, sessionID: Self.sessionA)] = f.childA
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .blocked(.sessionEnded))
    }

    // MARK: Terminal sending and receiving

    @Test func terminalOpensReadsAndClosesThroughRealFrames() throws {
        let f = try fixture()
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        guard case .open(let open)? = try f.decodedTerminal().last else { Issue.record("no open"); return }

        try f.deliver(.terminalView(openedFor(open)), from: f.childA)
        guard case .read(let read)? = try f.decodedTerminal().last else { Issue.record("no read"); return }
        #expect(read.viewId == Self.view && read.afterRevision == nil)

        let snapshot = SessionTerminalSnapshot(
            header: terminalHeader(), requestId: read.header.id, viewId: Self.view, revision: 4, columns: 10, rows: 1,
            lines: ["hello"], cursor: nil)
        try f.deliver(.terminalView(.snapshot(snapshot)), from: f.childA)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.screen?.lines == ["hello"])

        f.store.leaveTerminal(machineID: f.machine, sessionID: Self.sessionA)
        guard case .close(let close)? = try f.decodedTerminal().last else { Issue.record("no close"); return }
        #expect(close.viewId == Self.view)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.screen == nil)
    }

    @Test func capabilityWithdrawalAndBindingChangeRemoveOldScreens() throws {
        let f = try fixture()
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        guard case .open(let open)? = try f.decodedTerminal().last else { Issue.record("no open"); return }
        try f.deliver(.terminalView(openedFor(open)), from: f.childA)
        guard case .read(let read)? = try f.decodedTerminal().last else { Issue.record("no read"); return }
        let snapshot = SessionTerminalSnapshot(
            header: terminalHeader(), requestId: read.header.id, viewId: Self.view, revision: 2, columns: 10, rows: 1,
            lines: ["live line"], cursor: nil)
        try f.deliver(.terminalView(.snapshot(snapshot)), from: f.childA)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.screen?.lines == ["live line"])

        // Capability withdrawal drops the view and clears the cached screen immediately.
        let withdrawn: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "sessionId": Self.sessionA, "capabilities": ["workspaces"], "attachState": "attached",
            "harness": "claude", "harnessSessionId": "claude-a",
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(withdrawn, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA) == nil)

        // Restore capability, reopen, then rotate binding in session_list_response.
        let restored: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "sessionId": Self.sessionA, "capabilities": ["terminal_view"], "attachState": "attached",
            "harness": "claude", "harnessSessionId": "claude-a",
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(restored, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.isActive == true)
        let rotatedList: SessionListResponse = try Self.frame([
            "type": "session_list_response", "requestId": "list-rotated",
            "sessions": [
                Self.session(Self.sessionA, port: 28051, ["claudeSessionId": "claude-rotated", "harness": "claude"]),
            ],
            "daemonPorts": [28051, 28052], "machine": try Self.descriptor(),
        ])
        try f.deliver(.sessions(rotatedList), from: f.childA)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA) == nil)
    }

    @Test func blockedLeaveSendsNothingAndLeavesNothingBehind() throws {
        let f = try fixture()
        defer { f.cleanup() }
        _ = f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA)
        guard case .open(let open)? = try f.decodedTerminal().last else { Issue.record("no open"); return }
        try f.deliver(.terminalView(openedFor(open)), from: f.childA)
        let before = f.sent.frames.count
        f.store.paneTransportPolicy = PaneTransportPolicy(
            directTerminalView: false, directFileDownload: false, relaySemanticChild: false)
        f.store.leaveTerminal(machineID: f.machine, sessionID: Self.sessionA)
        #expect(f.sent.frames.count == before)  // nothing could go out; the host retires the view with the connection
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .closed)
    }

    @Test func framesFromTheWrongEndpointAreDropped() throws {
        let f = try fixture()
        defer { f.cleanup() }
        _ = f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA)
        guard case .open(let open)? = try f.decodedTerminal().last else { Issue.record("no open"); return }
        let framesBefore = f.sent.frames.count
        // Another session's daemon, and the machine's own hub, both claim to answer for session A.
        for wrong in [f.childB, f.origin] {
            try f.deliver(.terminalView(openedFor(open)), from: wrong)
            #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .opening)
        }
        #expect(f.sent.frames.count == framesBefore)
        try f.deliver(.terminalView(openedFor(open)), from: f.childA)  // the right one is accepted
        #expect(f.sent.frames.count == framesBefore + 1)
    }

    @Test func unsolicitedFramesWithoutAViewAreIgnored() throws {
        let f = try fixture()
        defer { f.cleanup() }
        let snapshot = SessionTerminalSnapshot(
            header: terminalHeader(), requestId: "00000000-0000-4000-8000-000000000002", viewId: Self.view, revision: 1,
            columns: 4, rows: 1, lines: ["x"], cursor: nil)
        try f.deliver(.terminalView(.snapshot(snapshot)), from: f.childA)
        #expect(f.store.terminalViews.isEmpty)
        f.store.tickPanes()
        #expect(f.sent.frames.isEmpty)
    }

    // MARK: Files

    private func download(_ f: Fixture, path: String = "src/report.txt") throws -> FileFetchBegin {
        #expect(f.store.beginFileDownload(machineID: f.machine, sessionID: Self.sessionA, path: path) == .started)
        guard case .begin(let begin)? = try f.decodedFile().last else {
            Issue.record("no begin")
            throw CancellationError()
        }
        return begin
    }

    @Test func fileDownloadSendsBeginReadCompleteAndNeverExposesPartials() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        let begin = try download(f)
        #expect(begin.relativePath == "src/report.txt")
        #expect(begin.binding == AttachedBinding(harness: .claude, harnessSessionId: "claude-a"))

        let data = FileFetchStateMachineTests.payload(FileFetchLimits.chunkBytes + 7)
        let transfer = FileFetchStateMachineTests.transfer
        let header = { (n: Int) in WireHeader(id: String(format: "00000000-0000-4000-8000-%012x", n), timestamp: Self.stamp, sessionId: Self.sessionA) }
        try f.deliver(.fileFetch(.accepted(FileFetchAccepted(
            header: header(1), requestId: begin.header.id, transferId: transfer, fileName: "report.txt",
            byteLength: data.count, digest: FileFetchStateMachineTests.digest(data), expiresAt: "2099-01-01T00:00:00.000Z"))),
            from: f.childA)
        guard case .read(let first)? = try f.decodedFile().last else { Issue.record("no read"); return }
        #expect(first.seq == 0)
        func chunk(_ seq: Int) -> FileFetchMessage {
            let start = seq * FileFetchLimits.chunkBytes
            let slice = data.subdata(in: start..<min(data.count, start + FileFetchLimits.chunkBytes))
            return .chunk(FileFetchChunk(
                header: header(10 + seq), requestId: header(20 + seq).id, transferId: transfer, seq: seq,
                data: WireGuards.encodeBase64URL(slice)))
        }
        try f.deliver(.fileFetch(chunk(0)), from: f.childA)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA)?.verifiedFile == nil)
        try f.deliver(.fileFetch(chunk(1)), from: f.childA)
        guard case .complete? = try f.decodedFile().last else { Issue.record("no complete"); return }
        try f.deliver(.fileFetch(.result(FileFetchResult(header: header(30), requestId: header(31).id, transferId: transfer))), from: f.childA)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA)?.verifiedFile?.data == data)

        f.store.discardFileDownload(machineID: f.machine, sessionID: Self.sessionA)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA) == nil)
    }

    @Test func cancelSendsCancelAndDiscardCancelsARunningDownload() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        let begin = try download(f)
        f.store.cancelFileDownload(machineID: f.machine, sessionID: Self.sessionA)
        guard case .cancel(let cancel)? = try f.decodedFile().last else { Issue.record("no cancel"); return }
        #expect(cancel.beginId == begin.header.id)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA)?.status == .cancelled)

        let second = try download(f)  // a finished one may be replaced
        f.store.discardFileDownload(machineID: f.machine, sessionID: Self.sessionA)
        guard case .cancel(let again)? = try f.decodedFile().last else { Issue.record("no cancel"); return }
        #expect(again.beginId == second.header.id)
        #expect(f.store.fileDownloads.isEmpty)
    }

    @Test func aRunningDownloadBlocksASecondAndBadPathsSendNothing() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        #expect(f.store.beginFileDownload(machineID: f.machine, sessionID: Self.sessionA, path: "a\\b") == .invalidPath(.unsafeCharacter))
        #expect(f.sent.frames.isEmpty)
        _ = try download(f)
        guard case .blocked = f.store.beginFileDownload(machineID: f.machine, sessionID: Self.sessionA, path: "b.txt") else {
            Issue.record("second started"); return
        }
        #expect(f.sent.frames.count == 1)
    }

    @Test func offerForAnotherFileEndsTheDownloadAndCancels() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        let begin = try download(f)
        let data = Data([1, 2, 3])
        try f.deliver(.fileFetch(.accepted(FileFetchAccepted(
            header: terminalHeader("00000000-0000-4000-8000-000000000001"), requestId: begin.header.id,
            transferId: FileFetchStateMachineTests.transfer, fileName: "evil.sh", byteLength: 3,
            digest: FileFetchStateMachineTests.digest(data), expiresAt: "2099-01-01T00:00:00.000Z"))), from: f.childA)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA)?.status
            == .failed(FileDownloadFlow.text(for: .protocolViolation)))
        guard case .cancel? = try f.decodedFile().last else { Issue.record("no cancel"); return }
    }

    @Test func fileFramesFromTheWrongEndpointAreDropped() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        let begin = try download(f)
        let data = Data([1])
        let offer = FileFetchMessage.accepted(FileFetchAccepted(
            header: terminalHeader(), requestId: begin.header.id, transferId: FileFetchStateMachineTests.transfer,
            fileName: "report.txt", byteLength: 1, digest: FileFetchStateMachineTests.digest(data),
            expiresAt: "2099-01-01T00:00:00.000Z"))
        try f.deliver(.fileFetch(offer), from: f.childB)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA)?.status == .requesting)
        #expect(f.sent.frames.count == 1)
    }

    // MARK: Connection loss and cleanup

    @Test func lostSessionConnectionInterruptsTheViewAndDiscardsTheDownload() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        _ = f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA)
        _ = try download(f)
        try f.deliver(.fileFetch(.refused(FileFetchRefused(
            header: terminalHeader(), requestId: "00000000-0000-4000-8000-000000000009", operation: .read, code: .busy))),
            from: f.childA)  // unrelated; changes nothing
        let framesBefore = f.sent.frames.count
        // A signed event on another session's connection does not disturb session A's view.
        let otherHello: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1", "protocolVersion": 1,
            "sessionId": Self.sessionB, "capabilities": ["terminal_view"],
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(otherHello, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childB)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .opening)

        f.store.receive(.stopped, from: f.childA, generation: try f.generation(f.childA))
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .interrupted)
        #expect(f.store.fileDownload(machineID: f.machine, sessionID: Self.sessionA)?.status
            == .failed(FileDownloadFlow.text(for: .disconnected)))
        #expect(f.sent.frames.count == framesBefore)  // a dead connection sends no close or cancel

        // An unsigned Hello on any socket of a secure profile fails closed and drops terminal views.
        let unsignedHello: HelloAckMessage = try Self.frame(["type": "hello_ack", "serverVersion": "1"])
        try f.deliver(.hello(unsignedHello, authorityPublicKey: nil), from: f.childB)
        #expect(f.store.terminalViews.isEmpty)
    }

    @Test func removingTheMachineDropsViewsAndPartialDownloads() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        _ = f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA)
        _ = try download(f)
        #expect(!f.store.terminalViews.isEmpty && !f.store.fileDownloads.isEmpty)
        #expect(f.store.removeMachine(f.origin))
        #expect(f.store.terminalViews.isEmpty && f.store.fileDownloads.isEmpty)
    }

    @Test func aKilledSessionDropsItsViewAndDownloadButNotAnotherSessions() throws {
        let f = try fixture(allowFileDownloads: true)
        defer { f.cleanup() }
        for session in [Self.sessionA, Self.sessionB] {
            _ = f.store.openTerminal(machineID: f.machine, sessionID: session)
        }
        _ = try download(f)
        let key = f.store.sessionKey(machineID: f.machine, sessionID: Self.sessionA)
        f.store.sessionByKillRequest["kill-1"] = key
        let response: KillSessionResponseMessage = try Self.frame([
            "type": "kill_session_response", "requestId": "kill-1", "success": true, "sessionId": Self.sessionA,
        ])
        try f.deliver(.killSessionResponse(response), from: f.origin)
        #expect(f.store.terminalViews[key] == nil && f.store.fileDownloads[key] == nil)
        #expect(f.store.terminalViews[f.store.sessionKey(machineID: f.machine, sessionID: Self.sessionB)] != nil)
    }

    @Test func sendFailureOnARealConnectionInterruptsInsteadOfHanging() async throws {
        // No injected sink: the real connection is not open, so the send throws and the view is interrupted.
        let f = try fixture(useFrameSink: false)
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        for _ in 0..<50 where f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .opening {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .interrupted)
    }

    @Test func anAdmissionThatNoLongerHoldsEndsTheViewAndItsPicture() throws {
        let f = try fixture()
        defer { f.cleanup() }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        let key = f.store.sessionKey(machineID: f.machine, sessionID: Self.sessionA)
        f.store.terminalWatches[key]?.picture = TerminalPicture(
            screen: Self.picture, binding: AttachedBinding(harness: .claude, harnessSessionId: "claude-a"),
            answeredAt: f.store.terminalClock(), date: Date())
        // As if the sockets or the key under the view had been replaced without a word.
        f.store.terminalWatches[key]?.admission = SecureDirectAdmission(
            profile: SecureDirectProfileIdentity(id: UUID(), incarnation: 99), machineID: f.machine, sessionID: Self.sessionA,
            root: f.origin, child: f.childA, machinePublicKey: Data(repeating: 1, count: 32),
            lifetime: UUID(), rootGeneration: UUID(), childGeneration: UUID(),
            rootEpoch: UUID(), childEpoch: UUID())

        #expect(f.store.terminalReason(machineID: f.machine, sessionID: Self.sessionA) == .identityChanged)
        #expect(f.store.terminalViews[key] != nil, "Asking for the reason changes nothing")
        f.store.tickPanes()
        #expect(f.store.terminalViews[key] == nil && f.store.terminalWatches[key]?.picture == nil)
        #expect(f.store.terminalWatches[key]?.admission == nil)
    }

    @Test func fileDownloadsHaveTheirOwnGate() throws {
        let f = try fixture()
        defer { f.cleanup() }
        #expect(f.store.fileDownloadBlock(machineID: f.machine, sessionID: Self.sessionA) == PaneTransportPolicy.fileDownloadDisabledReason)
        f.store.paneTransportPolicy = PaneTransportPolicy(
            directTerminalView: true, directFileDownload: true, relaySemanticChild: false)
        #expect(f.store.fileDownloadBlock(machineID: f.machine, sessionID: Self.sessionA) == nil)
    }

    @Test func missingSessionIdOrHelloBindingMismatchBlocksTerminalView() throws {
        let f = try fixture(a: ["harness": "codex", "harnessSessionId": "codex-new", "claudeSessionId": NSNull()])
        defer { f.cleanup() }

        // Missing sessionId in hello_ack must fail closed for .terminalView.
        let missingSessionAck: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "capabilities": ["terminal_view"],
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(missingSessionAck, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.terminalReason(machineID: f.machine, sessionID: Self.sessionA) == .identityChanged)

        // hello_ack reporting an older harnessSessionId than session_list_response blocks until synchronized.
        let staleThreadAck: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "sessionId": Self.sessionA, "harness": "codex", "harnessSessionId": "codex-old",
            "capabilities": ["terminal_view"],
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(staleThreadAck, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .waiting)
        #expect(f.store.terminalViews.isEmpty && f.sent.frames.isEmpty, "Two names for the conversation open nothing")

        // Once hello_ack agrees with attachedBinding, open succeeds, then sessionId -> nil retires it.
        let syncedAck: HelloAckMessage = try Self.frame([
            "type": "hello_ack", "serverVersion": "1.0.0", "protocolVersion": 1,
            "sessionId": Self.sessionA, "harness": "codex", "harnessSessionId": "codex-new",
            "capabilities": ["terminal_view"],
            "machine": try Self.descriptor(),
        ])
        try f.deliver(.hello(syncedAck, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.isActive == true)

        try f.deliver(.hello(missingSessionAck, authorityPublicKey: Data(repeating: 9, count: 32)), from: f.childA)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA) == nil)
    }

    @Test func leavingDuringTheOpenClosesTheViewThatStillArrives() async throws {
        let f = try fixture()
        defer { f.cleanup() }
        let key = f.store.sessionKey(machineID: f.machine, sessionID: Self.sessionA)
        let clock = TerminalStoreTests.Clock()
        f.store.terminalClock = { clock.now }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        guard case .open(let open)? = try f.decodedTerminal().last else { Issue.record("no open"); return }

        f.store.leaveTerminal(machineID: f.machine, sessionID: Self.sessionA)
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .closed)

        try f.deliver(.terminalView(openedFor(open)), from: f.childA)
        guard case .close(let close)? = try f.decodedTerminal().last else { Issue.record("no abandoned close"); return }
        #expect(close.viewId == Self.view)
        #expect(f.store.terminalWatches[key]?.admission != nil, "The close still needs its connection")

        // Chat shares this connection. A Close that is never confirmed leaves it alone.
        let generation = f.store.connectionGenerations[f.childA]
        for _ in 0..<4 {
            guard case .close(let close)? = try f.decodedTerminal().last else { break }
            try f.deliver(.terminalView(.refused(SessionTerminalRefused(
                header: terminalHeader(), requestId: close.header.id, operation: .close, code: .busy))), from: f.childA)
            clock.now += 1.3
            f.store.tickPanes()
        }
        #expect(f.store.terminalWatches[key] == nil && f.store.connectionGenerations[f.childA] == generation)

        // A stale send task of a retired view cannot interrupt the next one.
        f.store.paneFrameSender = nil
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        let firstTask = try #require(f.store.paneSendTails[key])
        f.store.retireTerminalViews { $0 == key }
        #expect(firstTask.isCancelled)
        f.store.paneFrameSender = { f.sent.frames.append($0) }
        #expect(f.store.openTerminal(machineID: f.machine, sessionID: Self.sessionA) == .started)
        await firstTask.value
        #expect(f.store.terminalView(machineID: f.machine, sessionID: Self.sessionA)?.state == .opening)
    }
}
#endif
