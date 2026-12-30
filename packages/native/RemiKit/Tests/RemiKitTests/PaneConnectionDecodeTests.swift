import Darwin
import Foundation
import Security
import Testing
@testable import RemiKit

#if os(macOS)
/// Real `RemiConnection` decode/send boundary tests against `Integration/direct-terminal-pane-fixture.ts`
/// (`#1641`, ADR 0045, ADR 0047).
@MainActor
@Suite(.serialized)
struct PaneConnectionDecodeTests {
    private static let sampleStamp = "2026-10-31T00:00:00.000Z"

    final class OwnedCATrust: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
        let anchor: SecCertificate
        init(anchor: SecCertificate) { self.anchor = anchor }
        func disposition(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
            SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, challenge.protectionSpace.host as CFString))
            SecTrustSetAnchorCertificates(trust, [anchor] as CFArray)
            SecTrustSetAnchorCertificatesOnly(trust, true)
            guard SecTrustEvaluateWithError(trust, nil) else { return (.performDefaultHandling, nil) }
            return (.useCredential, URLCredential(trust: trust))
        }
        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { disposition(challenge) }
        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { disposition(challenge) }
    }

    static func ownedSession(caPath: String) throws -> URLSession {
        let pem = try String(contentsOfFile: caPath, encoding: .utf8)
        let body = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
        let der = try #require(Data(base64Encoded: body))
        let anchor = try #require(SecCertificateCreateWithData(nil, der as CFData))
        return URLSession(configuration: .ephemeral, delegate: OwnedCATrust(anchor: anchor), delegateQueue: nil)
    }

    private actor ConnectionRecorder {
        var states: [RemiConnectionState] = []
        var events: [RemiInboundEvent] = []
        var terminalMessages: [TerminalViewMessage] = []
        var fileMessages: [FileFetchMessage] = []
        var unsupportedTypes: [String] = []
        var admitted = false
        var sessionsCount = 0

        func state(_ state: RemiConnectionState) {
            states.append(state)
            if case .connected = state { admitted = true }
        }

        func event(_ event: RemiInboundEvent) {
            events.append(event)
            switch event {
            case .terminalView(let m): terminalMessages.append(m)
            case .fileFetch(let m): fileMessages.append(m)
            case .unsupported(let t): unsupportedTypes.append(t)
            case .sessions: sessionsCount += 1
            default: break
            }
        }

        struct Snapshot: Sendable {
            let terminals: [TerminalViewMessage]
            let files: [FileFetchMessage]
            let unsupported: [String]
            let admitted: Bool
            let sessionsCount: Int
            let rejected: String?
        }

        func snapshot() -> Snapshot {
            var rejectedReason: String?
            for state in states.reversed() {
                if case .rejected(let reason) = state {
                    rejectedReason = reason
                    break
                }
            }
            return Snapshot(
                terminals: terminalMessages,
                files: fileMessages,
                unsupported: unsupportedTypes,
                admitted: admitted,
                sessionsCount: sessionsCount,
                rejected: rejectedReason
            )
        }
    }

    struct GenericFrame: Encodable, Sendable {
        let type: String
        let id: String
        let timestamp: String
        let sessionId: String
    }

    @MainActor
    private final class FixtureIPC {
        let process: OwnedFixtureProcess
        let folder: URL
        var meta: [String: Any] = [:]

        init(mode: String, client: ClientIdentity, optionsJSON: String? = nil) async throws {
            let script = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent().deletingLastPathComponent()
                .appendingPathComponent("Integration/direct-terminal-pane-fixture.ts")
            let args = [mode, client.publicKeyBase64] + (optionsJSON.map { [$0] } ?? [])
            let dir = try OwnedRecoveryFixture.prepareDirectory()
            let proc = try await OwnedRecoveryFixture.launch(
                script: script,
                arguments: args,
                environment: ["TMPDIR": dir.path],
                directory: dir
            )
            self.process = proc
            self.folder = dir
            do {
                self.meta = try await proc.readJSONObject()
            } catch {
                await proc.stop()
                throw error
            }
        }

        func command(_ payload: [String: Any]) async throws -> [String: Any] {
            try await process.commandJSON(payload)
        }

        func stop() async {
            _ = await process.stop(gracefulData: Data("{\"cmd\":\"stop\"}\n".utf8))
        }
    }

    private func waitUntil(_ seconds: Double = 8, _ condition: @MainActor () async throws -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1000)))
        while ContinuousClock.now < deadline {
            if try await condition() { return true }
            try await Task.sleep(for: .milliseconds(20))
        }
        return try await condition()
    }

    @Test func allFiveTerminalAndAllFiveFileResponseDiscriminatorsDecodeStrictly() async throws {
        let client = ClientIdentity()
        let fixture = try await FixtureIPC(mode: "decode-probe", client: client)
        do {
            let childAPort = try #require(fixture.meta["childAPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = try Self.ownedSession(caPath: caPath)
            defer { session.invalidateAndCancel() }

            let recorder = ConnectionRecorder()
            let url = try #require(URL(string: "wss://127.0.0.1:\(childAPort)/ws"))
            let connection = RemiConnection(
                configuration: .init(
                    url: url, clientVersion: "test", clientId: "decode-client",
                    expectedServerPublicKey: publicKey, secureTransport: true),
                identity: client,
                stateHandler: { state in Task { await recorder.state(state) } },
                eventHandler: { event in Task { await recorder.event(event) } })
            try await connection.useOwnedTestSession(session)
            await connection.start()
            try #require(await waitUntil { await recorder.snapshot().admitted })

            let uuid1 = "00000000-0000-4000-8000-000000000101"
            let uuid2 = "00000000-0000-4000-8000-000000000102"
            let viewID = "AAECAwQFBgcICQoLDA0ODw"
            let transferID = "AAECAwQFBgcICQoLDA0ODw"
            let digest = FileFetchStateMachineTests.digest(Data("hello".utf8))
            let b64Chunk = WireGuards.encodeBase64URL(Data("hello".utf8))

            let validFrames: [[String: Any]] = [
                ["type": "session_terminal_opened", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "viewId": viewID, "expiresAt": "2099-01-01T00:00:00.000Z"],
                ["type": "session_terminal_snapshot", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "viewId": viewID, "revision": 1, "columns": 80, "rows": 2,
                 "lines": ["line 1", "line 2"], "cursor": ["row": 0, "column": 3]],
                ["type": "session_terminal_unchanged", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "viewId": viewID, "revision": 1],
                ["type": "session_terminal_closed", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "viewId": viewID],
                ["type": "session_terminal_refused", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "operation": "session_terminal_open", "code": "busy"],
                ["type": "file_fetch_accepted", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "transferId": transferID, "fileName": "a.txt", "byteLength": 5,
                 "mediaType": "application/octet-stream", "digest": digest, "expiresAt": "2099-01-01T00:00:00.000Z"],
                ["type": "file_fetch_chunk", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "transferId": transferID, "seq": 0, "data": b64Chunk],
                ["type": "file_fetch_result", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "transferId": transferID, "outcome": "complete"],
                ["type": "file_fetch_cancel_result", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "beginId": uuid2, "outcome": "cancelled"],
                ["type": "file_fetch_refused", "id": uuid1, "timestamp": Self.sampleStamp, "sessionId": sessionID,
                 "requestId": uuid2, "operation": "file_fetch_begin", "code": "unavailable"],
            ]
            for frame in validFrames {
                _ = try await fixture.command(["cmd": "send_inbound", "target": "childA", "frame": frame])
            }
            try #require(await waitUntil {
                let s = await recorder.snapshot()
                return s.terminals.count == 5 && s.files.count == 5
            })
            let snap = await recorder.snapshot()
            let terms = snap.terminals
            let files = snap.files
            #expect(terms.contains { if case .opened = $0 { return true }; return false })
            #expect(terms.contains { if case .snapshot = $0 { return true }; return false })
            #expect(terms.contains { if case .unchanged = $0 { return true }; return false })
            #expect(terms.contains { if case .closed = $0 { return true }; return false })
            #expect(terms.contains { if case .refused = $0 { return true }; return false })
            #expect(files.contains { if case .accepted = $0 { return true }; return false })
            #expect(files.contains { if case .chunk = $0 { return true }; return false })
            #expect(files.contains { if case .result = $0 { return true }; return false })
            #expect(files.contains { if case .cancelResult = $0 { return true }; return false })
            #expect(files.contains { if case .refused = $0 { return true }; return false })

            // Malformed and client-direction pane frames map to .unsupported without closing the socket.
            let malformedRaw = [
                #"{"type":"session_terminal_snapshot","id":"\#(uuid1)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","requestId":"\#(uuid2)","viewId":"\#(viewID)","revision":1,"revision":2,"columns":10,"rows":1,"lines":["ok"],"cursor":null}"#,
                #"{"type":"session_terminal_snapshot","id":"\#(uuid1)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","requestId":"\#(uuid2)","viewId":"\#(viewID)","revision":1,"columns":10,"rows":1,"lines":["\u001b[31m"],"cursor":null}"#,
                #"{"type":"file_fetch_accepted","id":"\#(uuid1)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","requestId":"\#(uuid2)","transferId":"\#(transferID)","fileName":"a.txt","byteLength":1,"mediaType":"text/plain","digest":"\#(digest)","expiresAt":"2099-01-01T00:00:00.000Z"}"#,
                #"{"type":"session_terminal_open","id":"\#(uuid1)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","binding":{"harness":"claude","harnessSessionId":"h"}}"#,
                #"{"type":"file_fetch_begin","id":"\#(uuid1)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","binding":{"harness":"claude","harnessSessionId":"h"},"relativePath":"a.txt"}"#,
            ]
            for raw in malformedRaw {
                _ = try await fixture.command(["cmd": "send_inbound", "target": "childA", "raw": raw])
            }
            try #require(await waitUntil { await recorder.snapshot().unsupported.count == malformedRaw.count })
            try await connection.send(SessionListRequestMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format()))
            try #require(await waitUntil { await recorder.snapshot().sessionsCount >= 1 })
            #expect(await recorder.snapshot().rejected == nil)
            await connection.stop()
        } catch {
            await fixture.stop()
            throw error
        }
        await fixture.stop()
    }

    @Test(arguments: ["session_terminal_snapshot", "file_fetch_chunk"])
    func oversizedPaneFrameClosesSocketWithPaneFrameOversize(_ type: String) async throws {
        let client = ClientIdentity()
        let fixture = try await FixtureIPC(mode: "decode-probe", client: client)
        do {
            let childAPort = try #require(fixture.meta["childAPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = try Self.ownedSession(caPath: caPath)
            defer { session.invalidateAndCancel() }

            let recorder = ConnectionRecorder()
            let connection = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: "wss://127.0.0.1:\(childAPort)/ws")),
                    clientVersion: "test", clientId: "oversize-client",
                    expectedServerPublicKey: publicKey, secureTransport: true),
                identity: client,
                stateHandler: { state in Task { await recorder.state(state) } },
                eventHandler: { event in Task { await recorder.event(event) } })
            try await connection.useOwnedTestSession(session)
            await connection.start()
            try #require(await waitUntil { await recorder.snapshot().admitted })

            let oversized = #"{"type":"\#(type)","padding":"\#(String(repeating: "z", count: 70_000))"}"#
            _ = try await fixture.command(["cmd": "send_inbound", "target": "childA", "raw": oversized])
            try #require(await waitUntil { await recorder.snapshot().rejected != nil })
            let snap = await recorder.snapshot()
            #expect(snap.rejected == "The incoming frame was oversized or its type could not be verified safely.")
            #expect(snap.terminals.isEmpty && snap.files.isEmpty)
            await connection.stop()
        } catch {
            await fixture.stop()
            throw error
        }
        await fixture.stop()
    }

    @Test(arguments: ["session_terminal_snapshot", "file_fetch_chunk"])
    func oversizedEscapedPaneFramePreflightsBeforeEnvelopeDecode(_ type: String) async throws {
        let client = ClientIdentity()
        let fixture = try await FixtureIPC(mode: "decode-probe", client: client)
        do {
            let childAPort = try #require(fixture.meta["childAPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = try Self.ownedSession(caPath: caPath)
            defer { session.invalidateAndCancel() }

            let recorder = ConnectionRecorder()
            let connection = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: "wss://127.0.0.1:\(childAPort)/ws")),
                    clientVersion: "test", clientId: "oversize-escaped-client",
                    expectedServerPublicKey: publicKey, secureTransport: true),
                identity: client,
                stateHandler: { state in Task { await recorder.state(state) } },
                eventHandler: { event in Task { await recorder.event(event) } })
            try await connection.useOwnedTestSession(session)
            await connection.start()
            try #require(await waitUntil { await recorder.snapshot().admitted })

            let oversizedEscaped = #"{"padding":"\#(String(repeating: "z", count: 70_000))","ty\u0070e":"\#(type)"}"#
            _ = try await fixture.command(["cmd": "send_inbound", "target": "childA", "raw": oversizedEscaped])
            try #require(await waitUntil { await recorder.snapshot().rejected != nil })
            let snap = await recorder.snapshot()
            #expect(snap.rejected == "The incoming frame was oversized or its type could not be verified safely.")
            #expect(snap.terminals.isEmpty && snap.files.isEmpty)
            await connection.stop()
        } catch {
            await fixture.stop()
            throw error
        }
        await fixture.stop()
    }

    @Test func wrongSourceAndStaleResponsesAreDroppedAtStoreBoundary() async throws {
        let client = ClientIdentity()
        let fixture = try await FixtureIPC(mode: "decode-probe", client: client)
        do {
            let rootAPort = try #require(fixture.meta["rootAPort"] as? Int)
            let rootBPort = try #require(fixture.meta["rootBPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let otherKey = try #require(fixture.meta["otherKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = try Self.ownedSession(caPath: caPath)
            defer { session.invalidateAndCancel() }

            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-decode-store-\(UUID())", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            defer { try? FileManager.default.removeItem(at: directory) }

            let store = MachineStore(profiles: [], identity: client, clientVersion: "test", clientId: "decode-store")
            store.useOwnedTestSession(session)
            store.ownedSecureFixtureAdmissionControl = true
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: directory))
            store.start()
            defer { store.stop() }
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootAPort, expectedPublicKey: publicKey), displayName: "A")
            store.addMachine(.secureDirect(host: "localhost", port: rootBPort, expectedPublicKey: otherKey), displayName: "B")

            try #require(await waitUntil {
                store.machines.count == 2
                    && store.machines.allSatisfy { $0.status == .connected && $0.sessions.count == 1 }
                    && store.machines.allSatisfy { store.terminalIsReady(machineID: $0.id, sessionID: sessionID) }
            })
            let machineA = try #require(store.machines.first { $0.displayName == "A" }?.id)
            let machineB = try #require(store.machines.first { $0.displayName == "B" }?.id)
            let wrongBEndpoint = try #require(store.ownedSessionRoutes[store.sessionKey(machineID: machineB, sessionID: sessionID)])
            #expect(store.openTerminal(machineID: machineA, sessionID: sessionID) == .started)
            #expect(store.terminalView(machineID: machineA, sessionID: sessionID)?.state == .opening)
            #expect(store.terminalView(machineID: machineA, sessionID: sessionID)?.screen == nil)

            // First confirm server received our open frame, then push wrong-source & stale opened frames!
            try #require(await waitUntil {
                let s = try await fixture.command(["cmd": "stats"])
                return (s["wssTerminals"] as? Int ?? 0) >= 1
            })
            let staleOpen = SessionTerminalOpened(
                header: WireHeader(id: UUID().uuidString.lowercased(), timestamp: Self.sampleStamp, sessionId: sessionID),
                requestId: "00000000-0000-4000-8000-000000000999",
                viewId: "AAECAwQFBgcICQoLDA0ODw",
                expiresAt: "2099-01-01T00:00:00.000Z")
            // Stale requestId from childA and wrong-source from childB's socket into MachineA's view:
            let staleRaw = try TerminalViewMessage.opened(staleOpen).encodedFrame()
            _ = try await fixture.command(["cmd": "send_inbound", "target": "childA", "raw": staleRaw])
            let wrongGen = try #require(store.connectionGenerations[wrongBEndpoint])
            store.receiveTerminalView(.opened(staleOpen), on: wrongBEndpoint, connection: wrongGen, machineID: machineA)
            try await Task.sleep(for: .milliseconds(50))
            #expect(store.terminalView(machineID: machineA, sessionID: sessionID)?.state == .opening)
        } catch {
            await fixture.stop()
            throw error
        }
        await fixture.stop()
    }

    /// The one rule of the terminal's transport, in both directions, on a plain connection whose peer
    /// knows the machine key and offers `terminal_view`.
    @Test(arguments: [true, false])
    func loopbackTerminalRequiresSignedAdmission(_ signed: Bool) async throws {
        let client = ClientIdentity()
        let fixture = try await FixtureIPC(mode: "decode-probe", client: client)
        do {
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let port = try #require(fixture.meta[signed ? "plainPort" : "unsignedPlainPort"] as? Int)
            let recorder = ConnectionRecorder()
            let connection = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: "ws://127.0.0.1:\(port)/ws")),
                    clientVersion: "test", clientId: "plain",
                    expectedServerPublicKey: signed ? fixture.meta["publicKey"] as? String : nil),
                identity: client,
                stateHandler: { s in Task { await recorder.state(s) } },
                eventHandler: { e in Task { await recorder.event(e) } })
            await connection.start()
            try #require(await waitUntil(30) { await recorder.snapshot().admitted })

            let id = "00000000-0000-4000-8000-000000000101", view = "AAECAwQFBgcICQoLDA0ODw"
            let header = WireHeader(id: id, timestamp: Self.sampleStamp, sessionId: sessionID)
            for request in [
                TerminalViewMessage.open(SessionTerminalOpen(header: header, binding: AttachedBinding(harness: .claude, harnessSessionId: sessionID))),
                .read(SessionTerminalRead(header: header, viewId: view, afterRevision: nil)),
                .close(SessionTerminalClose(header: header, viewId: view)),
            ] {
                let frame = try request.encodedFrame()
                if signed {
                    try await connection.sendEncodedFrame(frame)
                } else {
                    await #expect(throws: PaneTransportBlocked(reason: "Terminal views require a signed, admitted connection.")) {
                        try await connection.sendEncodedFrame(frame)
                    }
                }
            }
            let answers: [TerminalViewMessage] = [
                .opened(SessionTerminalOpened(header: header, requestId: id, viewId: view, expiresAt: "2099-01-01T00:00:00.000Z")),
                .snapshot(SessionTerminalSnapshot(header: header, requestId: id, viewId: view, revision: 1, columns: 10, rows: 1,
                                                  lines: ["secret"], cursor: nil)),
                .unchanged(SessionTerminalUnchanged(header: header, requestId: id, viewId: view, revision: 1)),
            ]
            for answer in answers {
                _ = try await fixture.command(["cmd": "send_inbound", "target": signed ? "plain" : "unsignedPlain",
                                               "raw": try answer.encodedFrame()])
            }
            if signed {
                try #require(await waitUntil { await recorder.snapshot().terminals.count == answers.count })
                #expect(await recorder.snapshot().unsupported.isEmpty)
                #expect((try await fixture.command(["cmd": "stats"])["wsTerminals"] as? Int ?? 0) >= 3)
            } else {
                try #require(await waitUntil { await recorder.snapshot().unsupported.count == answers.count })
                #expect(await recorder.snapshot().terminals.isEmpty)
                #expect(try await fixture.command(["cmd": "stats"])["unsignedTerminals"] as? Int == 0)
            }
            await connection.stop()
        } catch { await fixture.stop(); throw error }
        await fixture.stop()
    }

    @Test func lanTerminalFailsCarrierCheck() async throws {
        let connection = RemiConnection(
            configuration: .init(url: try #require(URL(string: "ws://192.168.1.5:18765/ws")),
                                 clientVersion: "test", clientId: "lan"),
            identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in })
        let id = "00000000-0000-4000-8000-000000000101"
        let header = WireHeader(id: id, timestamp: Self.sampleStamp, sessionId: id)
        let frame = try TerminalViewMessage.open(SessionTerminalOpen(
            header: header, binding: AttachedBinding(harness: .claude, harnessSessionId: id))).encodedFrame()
        await #expect(throws: PaneTransportBlocked(reason: PaneTransportPolicy.insecureDirectReason)) {
            try await connection.sendEncodedFrame(frame)
        }
    }

    @Test func genericAndEncodedSendsProduceZeroUnqualifiedWritesAndZeroFileResponseBytes() async throws {
        let client = ClientIdentity()
        let fixture = try await FixtureIPC(mode: "decode-probe", client: client)
        let relayFixture = try await FixtureIPC(mode: "relay", client: client)
        do {
            let childAPort = try #require(fixture.meta["childAPort"] as? Int)
            let plainPort = try #require(fixture.meta["plainPort"] as? Int)
            let unsignedPort = try #require(fixture.meta["unsignedPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = try Self.ownedSession(caPath: caPath)
            defer { session.invalidateAndCancel() }

            // 1. Admitted WSS client
            let wssObs = ConnectionRecorder()
            let wssConn = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: "wss://127.0.0.1:\(childAPort)/ws")),
                    clientVersion: "test", clientId: "probe-wss",
                    expectedServerPublicKey: publicKey, secureTransport: true),
                identity: client,
                stateHandler: { s in Task { await wssObs.state(s) } },
                eventHandler: { e in Task { await wssObs.event(e) } })
            try await wssConn.useOwnedTestSession(session)
            await wssConn.start()
            try #require(await waitUntil { await wssObs.snapshot().admitted })

            // 2. Admitted plain ws:// client
            let wsObs = ConnectionRecorder()
            let wsConn = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: "ws://127.0.0.1:\(plainPort)/ws")),
                    clientVersion: "test", clientId: "probe-ws",
                    expectedServerPublicKey: publicKey, secureTransport: false),
                identity: client,
                stateHandler: { s in Task { await wsObs.state(s) } },
                eventHandler: { e in Task { await wsObs.event(e) } })
            await wsConn.start()
            try #require(await waitUntil { await wsObs.snapshot().admitted })

            // 3. Un-admitted unsigned WSS client (never dialed or signed; probe before/without admission)
            let unsignedConn = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: "wss://127.0.0.1:\(unsignedPort)/ws")),
                    clientVersion: "test", clientId: "probe-unsigned", secureTransport: true),
                identity: client, stateHandler: { _ in }, eventHandler: { _ in })

            // 4. Enrolled Relay client
            let relayURL = try #require(relayFixture.meta["relayURL"] as? String)
            let relayMachineKey = try #require(relayFixture.meta["machinePublicKey"] as? String)
            let relaySessionID = try #require(relayFixture.meta["sessionId"] as? String)
            let relayPin = try RelayMachinePin(relayURL: relayURL, machinePublicKey: relayMachineKey)
            let relayObs = ConnectionRecorder()
            let relayConn = RemiConnection(
                configuration: .init(
                    url: try #require(URL(string: relayURL)),
                    clientVersion: "test", clientId: "probe-relay", relayPin: relayPin),
                identity: client,
                stateHandler: { s in Task { await relayObs.state(s) } },
                eventHandler: { e in Task { await relayObs.event(e) } })
            await relayConn.start()
            try #require(await waitUntil { await relayObs.snapshot().admitted })

            let uuid = UUID().uuidString.lowercased()
            let fileBeginFrame = try FileFetchMessage.begin(FileFetchBegin(
                header: WireHeader(id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID),
                binding: AttachedBinding(harness: .claude, harnessSessionId: "s1"),
                relativePath: "README.md")).encodedFrame()
            let termOpenFrame = try TerminalViewMessage.open(SessionTerminalOpen(
                header: WireHeader(id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID),
                binding: AttachedBinding(harness: .claude, harnessSessionId: "s1"))).encodedFrame()
            let permissive = PaneTransportPolicy(directTerminalView: true, directFileDownload: true, relaySemanticChild: true)

            // Admitted WSS refuses all file_fetch_* (generic & encoded), duplicate types, escaped types, server types.
            for probe in [
                GenericFrame(type: "file_fetch_begin", id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID),
                GenericFrame(type: "file_fetch_read", id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID),
                GenericFrame(type: "session_terminal_snapshot", id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID),
            ] {
                await #expect(throws: PaneTransportBlocked.self) { try await wssConn.send(probe) }
            }
            await #expect(throws: PaneTransportBlocked.self) { try await wssConn.sendEncodedFrame(fileBeginFrame) }
            await #expect(throws: PaneTransportBlocked.self) {
                try await wssConn.sendEncodedFrame(#"{"type":"user_input","type":"session_terminal_open"}"#, policy: permissive)
            }
            await #expect(throws: PaneTransportBlocked.self) {
                try await wssConn.sendEncodedFrame(
                    #"{"ty\u0070e":"file_\u0066etch_begin","id":"\#(uuid)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","binding":{"harness":"claude","harnessSessionId":"s"},"relativePath":"a"}"#)
            }
            await #expect(throws: PaneTransportBlocked.self) {
                try await wsConn.sendEncodedFrame(
                    #"{"ty\u0070e":"session_\u0074erminal_open","id":"\#(uuid)","timestamp":"\#(Self.sampleStamp)","sessionId":"\#(sessionID)","binding":{"harness":"claude","harnessSessionId":"s"}}"#,
                    policy: permissive)
            }

            // The injected policy enables WSS only (leaving directTailscaleOrLoopbackTerminalView false);
            // generic send refuses malformed terminal frames without a binding and refuses file frames on ws://.
            for blockedConn in [wsConn, unsignedConn] {
                await #expect(throws: PaneTransportBlocked.self) {
                    try await blockedConn.send(GenericFrame(type: "session_terminal_open", id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID))
                }
                await #expect(throws: PaneTransportBlocked.self) {
                    try await blockedConn.send(GenericFrame(type: "file_fetch_begin", id: uuid, timestamp: Self.sampleStamp, sessionId: sessionID))
                }
                await #expect(throws: PaneTransportBlocked.self) {
                    try await blockedConn.sendEncodedFrame(termOpenFrame, policy: permissive)
                }
                await #expect(throws: PaneTransportBlocked.self) {
                    try await blockedConn.sendEncodedFrame(fileBeginFrame, policy: permissive)
                }
            }

            // This hub routes no terminal, so its relay refuses terminal AND file across send, sendEncodedFrame (even permissive), and sendOnce.
            await #expect(throws: PaneTransportBlocked.self) {
                try await relayConn.send(GenericFrame(type: "session_terminal_open", id: uuid, timestamp: Self.sampleStamp, sessionId: relaySessionID))
            }
            await #expect(throws: PaneTransportBlocked.self) {
                try await relayConn.send(GenericFrame(type: "file_fetch_begin", id: uuid, timestamp: Self.sampleStamp, sessionId: relaySessionID))
            }
            await #expect(throws: PaneTransportBlocked.self) {
                try await relayConn.sendEncodedFrame(termOpenFrame, policy: permissive)
            }
            await #expect(throws: PaneTransportBlocked.self) {
                try await relayConn.sendEncodedFrame(fileBeginFrame, policy: permissive)
            }
            let relayOrigin = try #require(await relayConn.chatOrigin())
            switch await relayConn.sendOnce(
                GenericFrame(type: "session_terminal_open", id: uuid, timestamp: Self.sampleStamp, sessionId: relaySessionID),
                origin: relayOrigin) {
            case .notInvoked: break
            case .handedOff, .deviceKeyUnproven, .uncertain: Issue.record("Relay sendOnce must refuse terminal frames")
            }

            // Verify ordinary messages still flow and collect zero unqualified writes on servers.
            try await wssConn.send(SessionListRequestMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format()))
            try await wsConn.send(SessionListRequestMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format()))
            try #require(await waitUntil {
                let a = await wssObs.snapshot().sessionsCount
                let b = await wsObs.snapshot().sessionsCount
                return a >= 1 && b >= 1
            })

            let stats = try await fixture.command(["cmd": "stats"])
            #expect(stats["wssFiles"] as? Int == 0)
            #expect(stats["wssUnqualifiedBytes"] as? Int == 0)
            #expect(stats["wsTerminals"] as? Int == 0)
            #expect(stats["wsFiles"] as? Int == 0)
            #expect(stats["unsignedTerminals"] as? Int == 0)

            let relayStats = try await relayFixture.command(["cmd": "stats"])
            #expect(relayStats["relayTerminals"] as? Int == 0)
            #expect(relayStats["relayFiles"] as? Int == 0)

            let wssFilesEmpty = await wssObs.snapshot().files.isEmpty
            let wsFilesEmpty = await wsObs.snapshot().files.isEmpty
            let relayFilesEmpty = await relayObs.snapshot().files.isEmpty
            #expect(wssFilesEmpty && wsFilesEmpty && relayFilesEmpty)
            await wssConn.stop()
            await wsConn.stop()
            await unsignedConn.stop()
            await relayConn.stop()
        } catch {
            await fixture.stop()
            await relayFixture.stop()
            throw error
        }
        await fixture.stop()
        await relayFixture.stop()
    }
}
#endif
