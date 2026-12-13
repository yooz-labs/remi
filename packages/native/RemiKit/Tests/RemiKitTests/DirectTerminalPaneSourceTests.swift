import Darwin
import Foundation
import Security
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Real-daemon / real-WSS / real-Worker source integration suite for native direct terminal panes
/// (`#1641`, `#1595`, ADR 0045, ADR 0046, ADR 0047, ADR 0048).
@MainActor
@Suite(.serialized)
struct DirectTerminalPaneSourceTests {
    // MARK: - Privacy: snapshot concealment & zero persisted/logged terminal content

    @Test func backgroundSnapshotConcealmentAndZeroTerminalPersistence() throws {
        #if canImport(UIKit)
        #expect(!RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .active, resignedActive: false, runningForPreviews: false))
        #expect(RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .inactive, resignedActive: false, runningForPreviews: false))
        #expect(RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .background, resignedActive: false, runningForPreviews: false))
        #expect(RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .active, resignedActive: true, runningForPreviews: false))
        #expect(RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .active, resignedActive: true, runningForPreviews: true))
        #expect(!RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .inactive, resignedActive: false, runningForPreviews: true))
        #else
        #expect(!RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .active, resignedActive: false, runningForPreviews: false))
        #expect(!RemiTerminalScreenView.shouldConcealSnapshot(scenePhase: .background, resignedActive: true, runningForPreviews: false))
        #endif

        // Terminal content stays in bounded memory only and never reaches disk, UserDefaults or push/alert text.
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-term-privacy-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let defaultsKey = "remi.owned-terminal-privacy.\(UUID())"
        defer {
            try? FileManager.default.removeItem(at: directory)
            UserDefaults.standard.removeObject(forKey: defaultsKey)
        }

        let marker = "TOP_SECRET_TERMINAL_ONLY_MARKER_9823"
        let profileStore = SecureDirectProfileStore(directory: directory)
        let legacyStore = MachineConfigurationStore(key: defaultsKey)
        let store = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "privacy-test")
        store.reconcileSecureProfiles(from: profileStore)
        store.start()
        defer { store.stop() }

        let authority = Data(repeating: 7, count: 32)
        let machineID = try MachineIdentityVerifier.machineID(forPublicKey: authority)
        let origin = MachineEndpoint.secureDirect(host: "192.0.2.99", port: 28900, expectedPublicKey: authority.base64EncodedString())
        store.addMachine(origin, displayName: "Privacy Mac")
        let rootGen = try #require(store.connectionGenerations[origin])
        let descriptor: [String: Any] = [
            "id": machineID, "name": "Privacy Mac", "platform": "darwin",
            "remiVersion": "0.9.2", "harnesses": ["claude"], "capabilities": ["workspaces"],
        ]
        let rootAck = try Self.decodeFrame(HelloAckMessage.self, [
            "type": "hello_ack", "serverVersion": "0.9.2", "protocolVersion": 1,
            "capabilities": ["workspaces"], "machine": descriptor,
        ])
        store.ownedObserveParentHello(origin, key: authority)
        store.receive(.hello(rootAck, authorityPublicKey: authority), from: origin, generation: rootGen)
        store.receive(.connected(sessionId: nil), from: origin, generation: rootGen)
        let sessionID = "00000000-0000-4000-8000-000000000777"
        let rootList = try Self.decodeFrame(SessionListResponse.self, [
            "type": "session_list_response", "requestId": "req-root",
            "sessions": [],
            "daemonPorts": [28901], "machine": descriptor,
        ])
        store.receive(.sessions(rootList), from: origin, generation: rootGen)
        let child = origin.sessionChild(port: 28901)
        let childGen = try #require(store.connectionGenerations[child])
        store.ownedObserveParentHello(child, key: authority)
        let childAck = try Self.decodeFrame(HelloAckMessage.self, [
            "type": "hello_ack", "serverVersion": "0.9.2", "protocolVersion": 1,
            "sessionId": sessionID, "capabilities": ["terminal_view"], "machine": descriptor,
        ])
        store.receive(.hello(childAck, authorityPublicKey: authority), from: child, generation: childGen)
        store.receive(.connected(sessionId: sessionID), from: child, generation: childGen)
        let childList = try Self.decodeFrame(SessionListResponse.self, [
            "type": "session_list_response", "requestId": "req-child",
            "sessions": [[
                "sessionId": sessionID, "projectPath": "/tmp/p", "status": "active",
                "source": "daemon", "canAttach": true,
                "harness": "claude", "harnessSessionId": "claude-secret", "claudeSessionId": "claude-secret",
            ]],
            "daemonPorts": [], "machine": descriptor,
        ])
        store.receive(.sessions(childList), from: child, generation: childGen)
        var sentFrames: [String] = []
        store.paneFrameSender = { sentFrames.append($0) }

        #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
        let open = try #require(sentFrames.first.flatMap { try? TerminalViewMessage.decode($0) })
        guard case .open(let openMsg) = open else { Issue.record("Expected open"); return }
        let stamp = "2026-10-31T00:00:00.000Z"
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: stamp, sessionId: sessionID)
        store.receive(.terminalView(.opened(SessionTerminalOpened(
            header: header, requestId: openMsg.header.id, viewId: "AAECAwQFBgcICQoLDA0ODw",
            expiresAt: "2099-01-01T00:00:00.000Z"))), from: child, generation: childGen)
        let readFrame = try #require(sentFrames.dropFirst().first.flatMap { try? TerminalViewMessage.decode($0) })
        guard case .read(let readMsg) = readFrame else { Issue.record("Expected read"); return }
        store.receive(.terminalView(.snapshot(SessionTerminalSnapshot(
            header: header, requestId: readMsg.header.id, viewId: "AAECAwQFBgcICQoLDA0ODw",
            revision: 1, columns: 80, rows: 2, lines: [marker, ""], cursor: nil))),
            from: child, generation: childGen)

        #expect(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines.first == marker)
        #expect(store.persistSecureProfiles())
        legacyStore.saveProfiles(store.persistableProfiles)

        let persistedBytes = try String(contentsOf: profileStore.fileURL, encoding: .utf8)
        #expect(!persistedBytes.contains(marker))
        #expect((UserDefaults.standard.object(forKey: defaultsKey) as? Data).map { !String(decoding: $0, as: UTF8.self).contains(marker) } ?? true)
        #expect(store.latestOperationError?.contains(marker) != true)
        #expect(store.latestOperationNotice?.contains(marker) != true)
        #expect(store.localQuestionNotification(for: RemiNavigationDestination(machineID: machineID, sessionID: sessionID)) == nil)

        store.leaveTerminal(machineID: machineID, sessionID: sessionID)
        #expect(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen == nil)
    }

    private static func decodeFrame<T: Decodable>(_ type: T.Type, _ fields: [String: Any]) throws -> T {
        var object = fields
        object["id"] = UUID().uuidString.lowercased()
        object["timestamp"] = "2026-10-31T00:00:00.000Z"
        return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    // MARK: - Live Owned Harness Infrastructure

    #if os(macOS)
    private final class OwnedMultiCATrust: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
        let anchors: [SecCertificate]
        init(anchors: [SecCertificate]) { self.anchors = anchors }
        func disposition(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
            SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, challenge.protectionSpace.host as CFString))
            SecTrustSetAnchorCertificates(trust, anchors as CFArray)
            SecTrustSetAnchorCertificatesOnly(trust, true)
            guard SecTrustEvaluateWithError(trust, nil) else { return (.performDefaultHandling, nil) }
            return (.useCredential, URLCredential(trust: trust))
        }
        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { disposition(challenge) }
        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge) async
            -> (URLSession.AuthChallengeDisposition, URLCredential?) { disposition(challenge) }
    }

    private static func anchor(caPath: String) throws -> SecCertificate {
        let pem = try String(contentsOfFile: caPath, encoding: .utf8)
        let body = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
        let der = try #require(Data(base64Encoded: body))
        return try #require(SecCertificateCreateWithData(nil, der as CFData))
    }

    private static func ownedSession(caPaths: [String]) throws -> URLSession {
        let certs = try caPaths.map(anchor(caPath:))
        return URLSession(configuration: .ephemeral, delegate: OwnedMultiCATrust(anchors: certs), delegateQueue: nil)
    }

    private actor CommandChannel {
        private let input: FileHandle
        private let output: FileHandle
        private var buffer = Data()
        private var tail: Task<Void, Never>?

        init(input: FileHandle, output: FileHandle) {
            self.input = input
            self.output = output
        }

        func initialLineData() async throws -> Data {
            try await serialized(writeData: nil)
        }

        func sendLineData(_ writeData: Data) async throws -> Data {
            try await serialized(writeData: writeData)
        }

        // Serialize concurrent callers (e.g. pumpTask + test commands) so replies never swap.
        private func serialized(writeData: Data?) async throws -> Data {
            let prior = tail
            let job = Task<Data, Error> {
                await prior?.value
                if let writeData {
                    try input.write(contentsOf: writeData)
                }
                return try await readLine()
            }
            tail = Task { _ = try? await job.value }
            return try await job.value
        }

        private func readLine() async throws -> Data {
            while true {
                if let newline = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<newline])
                    buffer.removeSubrange(...newline)
                    return line
                }
                let box = OwnedBlockingWork.UncheckedTransfer(output)
                let chunk = try await OwnedBlockingWork.runIO { () throws -> Data in
                    try withExtendedLifetime(box.value) {
                        var chunkBuffer = [UInt8](repeating: 0, count: 4096)
                        while true {
                            let count = Darwin.read(box.value.fileDescriptor, &chunkBuffer, chunkBuffer.count)
                            if count > 0 {
                                return Data(chunkBuffer[..<count])
                            }
                            if count == 0 {
                                return Data()
                            }
                            if errno == EINTR {
                                continue
                            }
                            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                        }
                    }
                }
                if chunk.isEmpty {
                    guard !buffer.isEmpty else { throw CocoaError(.fileReadUnknown) }
                    let rest = buffer
                    buffer.removeAll()
                    return rest
                }
                buffer.append(chunk)
            }
        }
    }

    @MainActor
    private final class FixtureIPC {
        let process: Process
        let input: Pipe
        let output: Pipe
        let folder: URL
        private let channel: CommandChannel
        var meta: [String: Any]

        init(mode: String, client: ClientIdentity, options: [String: Any] = [:]) async throws {
            let script = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent().deletingLastPathComponent()
                .appendingPathComponent("Integration/direct-terminal-pane-fixture.ts")
            let p = Process(), inp = Pipe(), out = Pipe()
            let jsonData = try JSONSerialization.data(withJSONObject: options)
            let jsonText = String(decoding: jsonData, as: UTF8.self)
            let args = [mode, client.publicKeyBase64] + (options.isEmpty ? [] : [jsonText])
            let dir = try OwnedRecoveryFixture.configure(p, script: script, arguments: args)
            p.environment?["TMPDIR"] = dir.path
            p.standardInput = inp; p.standardOutput = out; p.standardError = FileHandle.standardError
            _ = fcntl(inp.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
            let commandChannel = CommandChannel(input: inp.fileHandleForWriting, output: out.fileHandleForReading)
            self.process = p; self.input = inp; self.output = out; self.folder = dir; self.channel = commandChannel; self.meta = [:]
            try p.run()
            self.meta = try Self.decodeJSONObject(await commandChannel.initialLineData())
        }

        private static func decodeJSONObject(_ line: Data) throws -> [String: Any] {
            guard let object = try JSONSerialization.jsonObject(with: line) as? [String: Any] else {
                throw CocoaError(.coderReadCorrupt)
            }
            return object
        }

        func command(_ payload: [String: Any]) async throws -> [String: Any] {
            let data = try JSONSerialization.data(withJSONObject: payload) + Data([10])
            return try Self.decodeJSONObject(await channel.sendLineData(data))
        }

        func stop() async {
            if process.isRunning {
                _ = try? input.fileHandleForWriting.write(contentsOf: Data("{\"cmd\":\"stop\"}\n".utf8))
            }
            try? input.fileHandleForWriting.close()
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while process.isRunning && ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
            if process.isRunning { process.terminate() }
            try? FileManager.default.removeItem(at: folder)
        }
    }

    @MainActor
    private final class OwnedScope {
        var stores: [MachineStore] = []
        var fixtures: [FixtureIPC] = []
        var sessions: [URLSession] = []
        var directories: [URL] = []

        func makeDirectory() throws -> URL {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("remi-pane-e2e-\(UUID())", isDirectory: true)
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            directories.append(url)
            return url
        }

        func keep(_ store: MachineStore) -> MachineStore { stores.append(store); return store }
        func keep(_ fixture: FixtureIPC) -> FixtureIPC { fixtures.append(fixture); return fixture }
        func keep(_ session: URLSession) -> URLSession { sessions.append(session); return session }

        func finish() async {
            for store in stores { store.stop() }
            for session in sessions { session.invalidateAndCancel() }
            for fixture in fixtures { await fixture.stop() }
            for directory in directories { try? FileManager.default.removeItem(at: directory) }
        }
    }

    private func withOwned(_ body: (OwnedScope) async throws -> Void) async throws {
        let scope = OwnedScope()
        do { try await body(scope) } catch { await scope.finish(); throw error }
        await scope.finish()
        for fixture in scope.fixtures { #expect(!FileManager.default.fileExists(atPath: fixture.folder.path)) }
        for directory in scope.directories { #expect(!FileManager.default.fileExists(atPath: directory.path)) }
    }

    private func waitUntil(_ seconds: Double = 15, _ condition: @MainActor () async throws -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1000)))
        while ContinuousClock.now < deadline {
            if try await condition() { return true }
            try await Task.sleep(for: .milliseconds(25))
        }
        return try await condition()
    }

    private func pumpReadsUntil(_ seconds: Double = 10, store: MachineStore, _ condition: @MainActor () async throws -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1000)))
        while ContinuousClock.now < deadline {
            store.tickPanes()
            if try await condition() { return true }
            try await Task.sleep(for: .milliseconds(50))
        }
        store.tickPanes()
        return try await condition()
    }

    private func availability(for store: MachineStore, machineID: String, sessionID: String) -> RemiPaneAvailability {
        let inputs = store.paneAvailabilityInputs(machineID: machineID, sessionID: sessionID)
        return RemiPaneAvailability(
            ack: inputs.ack,
            isConnected: inputs.isConnected,
            terminalBlock: inputs.terminalBlock,
            filesBlock: inputs.filesBlock)
    }

    private func makeSecureStore(_ scope: OwnedScope, client: ClientIdentity, session: URLSession?, fixtureControl: Bool = true) throws -> MachineStore {
        let dir = try scope.makeDirectory()
        let store = scope.keep(MachineStore(profiles: [], identity: client, clientVersion: "test", clientId: "owned-pane-test"))
        if let session { store.useOwnedTestSession(session) }
        store.ownedSecureFixtureAdmissionControl = fixtureControl
        store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: dir))
        return store
    }

    // MARK: - Live shipping hub + child (Claude & Codex): open, read, redraw, alt-screen, Unicode, local resize, unchanged, close

    @Test(arguments: ["claude", "codex"])
    func signedDirectWSSLifecycleAndScreenFidelity(_ harness: String) async throws {
        try await withOwned { scope in
            let client = ClientIdentity()
            let marker = "PANE_\(harness.uppercased())_INIT_\(UUID().uuidString.prefix(8))"
            let fixture = scope.keep(try await FixtureIPC(
                mode: "hub-direct",
                client: client,
                options: [
                    "harness": harness,
                    "terminalView": true,
                    "known": harness == "claude",
                    "consumerMarker": marker,
                ]))
            let rootPort = try #require(fixture.meta["rootPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = scope.keep(try Self.ownedSession(caPaths: [caPath]))
            let store = try makeSecureStore(scope, client: client, session: session)
            store.start()
            let root = MachineEndpoint.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: publicKey)
            store.addMachine(root, displayName: "Direct Host")

            // Wait until root connects AND session route connects to child.
            try #require(await waitUntil(20) {
                guard let m = store.machines.first, m.status == .connected else { return false }
                return store.ownedSessionRoutes[store.sessionKey(machineID: m.id, sessionID: sessionID)] != nil
            })
            let machineID = try #require(store.machines.first?.id)

            // Hub root ack itself must NOT unlock terminal_view even on signed WSS.
            let rootAck = try #require(store.machines.first?.helloAck)
            #expect(!HubSupport.check(rootAck, needs: [.terminalView]).isSupported)

            if harness == "codex" {
                // Before thread assignment, Codex refuses terminal view without borrowing any wrong ID.
                try #require(await waitUntil {
                    store.paneBlock(machineID: machineID, sessionID: sessionID, needs: .terminalView) != nil
                })
                #expect(availability(for: store, machineID: machineID, sessionID: sessionID).offeredPanes == [.chat])
                _ = try await fixture.command(["cmd": "commit_codex_thread"])
            }

            // Once attached + binding committed, child WSS advertises terminal_view and Files remains off.
            try #require(await waitUntil(15) {
                let avail = availability(for: store, machineID: machineID, sessionID: sessionID)
                return avail.terminal.isAvailable && !avail.files.isAvailable && avail.offeredPanes == [.chat, .terminal]
            })

            #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines.contains { $0.contains(marker) } == true
            })

            // Redraw & alternate screen enter
            _ = try await fixture.command(["cmd": "emit", "text": "\u{1b}[?1049h\u{1b}[2J\u{1b}[HALT_SCREEN_ONLY_ROW"])
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines.contains { $0.contains("ALT_SCREEN_ONLY_ROW") } == true
            })

            // Leave alternate screen & emit wide/combining Unicode (valid scalar subset per ADR 0047)
            _ = try await fixture.command(["cmd": "emit", "text": "\u{1b}[?1049l\u{1b}[2J\u{1b}[HMAIN_界e\u{0301}Ω"])
            try #require(await pumpReadsUntil(10, store: store) {
                let lines = store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines ?? []
                return lines.contains { $0.contains("MAIN_界e\u{0301}Ω") } && !lines.contains { $0.contains("ALT_SCREEN_ONLY_ROW") }
            })
            let unicodeScreen = try #require(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen)
            let revBeforeUnchanged = unicodeScreen.revision

            // Wait past the 1s read cadence and confirm steady screen receives unchanged cleanly without bumping revision.
            try await Task.sleep(for: .milliseconds(1200))
            store.tickPanes()
            try await Task.sleep(for: .milliseconds(250))
            let steadyController = try #require(store.terminalView(machineID: machineID, sessionID: sessionID))
            #expect(steadyController.state == .open(viewId: unicodeScreen.viewId, revision: revBeforeUnchanged))

            // Local terminal resize propagates to next snapshot without any remote terminal_resize message.
            _ = try await fixture.command(["cmd": "resize_local", "cols": 92, "rows": 30])
            try #require(await pumpReadsUntil(10, store: store) {
                let screen = store.terminalView(machineID: machineID, sessionID: sessionID)?.screen
                return screen?.columns == 92 && screen?.rows == 30
            })

            if harness == "codex" {
                // Codex detach/rebind (new thread ID) retires the old view immediately, then reopen succeeds.
                _ = try await fixture.command(["cmd": "commit_codex_thread"])
                try #require(await waitUntil {
                    store.terminalView(machineID: machineID, sessionID: sessionID) == nil
                })
                try #require(await waitUntil {
                    store.paneBlock(machineID: machineID, sessionID: sessionID, needs: .terminalView) == nil
                })
                #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
                try #require(await pumpReadsUntil(10, store: store) {
                    store.terminalView(machineID: machineID, sessionID: sessionID)?.screen != nil
                })
            }

            // Close cleanly and check invariants: 0 PTY stdin bytes, 0 remote resizes, 0 reservations, 0 leaks.
            store.leaveTerminal(machineID: machineID, sessionID: sessionID)
            #expect(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen == nil)
            #expect(store.terminalView(machineID: machineID, sessionID: sessionID)?.state == .closed)
            try #require(await waitUntil {
                let s = try await fixture.command(["cmd": "stats", "markers": [marker, "ALT_SCREEN_ONLY_ROW", "MAIN_界"]])
                return (s["reservedViews"] as? Int) == 0
            })
            let stats = try await fixture.command(["cmd": "stats", "markers": [marker, "ALT_SCREEN_ONLY_ROW", "MAIN_界"]])
            #expect(stats["stdinBytes"] as? Int == 0)
            #expect(stats["remoteResizes"] as? Int == 0)
            #expect(stats["localResizes"] as? Int == 1)
            #expect(stats["reservedViews"] as? Int == 0)
            #expect((stats["leaks"] as? [String])?.isEmpty == true)
        }
    }

    // MARK: - Expiry (reopen once then expire) & Grant replacement

    @Test func viewExpiryReopensOnceThenExpiresOnSecondExpiry() async throws {
        try await withOwned { scope in
            let client = ClientIdentity()
            let fixture = scope.keep(try await FixtureIPC(mode: "short-ttl", client: client))
            let rootPort = try #require(fixture.meta["rootPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = scope.keep(try Self.ownedSession(caPaths: [caPath]))
            let store = try makeSecureStore(scope, client: client, session: session)
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: publicKey), displayName: "TTL")

            try #require(await waitUntil {
                guard let id = store.machines.first?.id else { return false }
                return store.paneBlock(machineID: id, sessionID: sessionID, needs: .terminalView) == nil
            })
            let machineID = try #require(store.machines.first?.id)
            #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(15, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines.contains { $0.contains("SHORT_TTL_SCREEN") } == true
            })
            let firstViewID = try #require(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.viewId)

            // First expiry: read gets .refused(.read, .expired) -> controller automatically reopens ONCE -> new viewId!
            _ = try await fixture.command(["cmd": "expire_now"])
            try #require(await pumpReadsUntil(20, store: store) {
                guard case .open(let viewId, let rev) = store.terminalView(machineID: machineID, sessionID: sessionID)?.state else {
                    return false
                }
                return rev != nil && viewId != firstViewID
            })

            // Second expiry: reopen budget exhausted -> controller settles in .expired with status copy.
            _ = try await fixture.command(["cmd": "expire_now"])
            try #require(await pumpReadsUntil(20, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.state == .expired
            })
            store.leaveTerminal(machineID: machineID, sessionID: sessionID)
            #expect(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen == nil)
        }
    }

    @Test func grantReplacementAndServerKeyRotationRetireOldViewsAndFailClosed() async throws {
        try await withOwned { scope in
            let client = ClientIdentity()
            let fixture = scope.keep(try await FixtureIPC(
                mode: "hub-direct",
                client: client,
                options: ["harness": "claude", "terminalView": true, "consumerMarker": "GRANT_REPLACE_MARKER"]))
            let rootPort = try #require(fixture.meta["rootPort"] as? Int)
            let publicKey = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let caPath = try #require(fixture.meta["caPath"] as? String)
            let session = scope.keep(try Self.ownedSession(caPaths: [caPath]))
            let store = try makeSecureStore(scope, client: client, session: session)
            store.start()
            let endpoint = MachineEndpoint.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: publicKey)
            store.addMachine(endpoint, displayName: "Grant Host")

            try #require(await waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.paneBlock(machineID: id, sessionID: sessionID, needs: .terminalView) == nil
            })
            let machineID = try #require(store.machines.first?.id)
            let originalProfile = try #require(store.machines.first?.secureProfile)
            #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.screen != nil
            })

            // Client Forget + re-pair creates a new profile incarnation and leaves zero old views/admissions.
            #expect(store.removeMachine(endpoint))
            #expect(store.terminalViews.isEmpty)
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort), displayName: "Readded")
            let nextProfile = try #require(store.machines.first?.secureProfile)
            #expect(nextProfile.id != originalProfile.id && nextProfile.incarnation > originalProfile.incarnation)
            try #require(await waitUntil(15) {
                guard let id = store.machines.first?.id else { return false }
                return store.paneBlock(machineID: id, sessionID: sessionID, needs: .terminalView) == nil
            })
            let nextID = try #require(store.machines.first?.id)
            #expect(store.openTerminal(machineID: nextID, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: nextID, sessionID: sessionID)?.screen?.lines.contains { $0.contains("GRANT_REPLACE_MARKER") } == true
            })

            // Server host-key rotation causes pinned client to fail closed and drop terminalViews.
            _ = try await fixture.command(["cmd": "rotate_host_key"])
            try #require(await waitUntil(20) {
                if case .unavailable(let reason) = store.machines.first?.status {
                    return reason == RemiConnection.secureKeyMismatchDescription
                        || reason == "The machine public key does not match the saved identity."
                }
                return false
            })
            #expect(store.terminalViews.isEmpty)
            #expect(store.paneBlock(machineID: nextID, sessionID: sessionID, needs: .terminalView) != nil)
        }
    }

    // MARK: - Equal session IDs across two separate machines

    @Test func twoSeparateMachinesWithEqualSessionIdsStayIndependentAcrossRouteLoss() async throws {
        try await withOwned { scope in
            let client = ClientIdentity()
            let sharedSessionID = UUID().uuidString.lowercased()
            let fixtureA = scope.keep(try await FixtureIPC(
                mode: "hub-direct",
                client: client,
                options: [
                    "harness": "claude",
                    "terminalView": true,
                    "fixedSessionId": sharedSessionID,
                    "consumerMarker": "MACHINE_ALPHA_VIEW",
                ]))
            let fixtureB = scope.keep(try await FixtureIPC(
                mode: "hub-direct",
                client: client,
                options: [
                    "harness": "claude",
                    "terminalView": true,
                    "fixedSessionId": sharedSessionID,
                    "consumerMarker": "MACHINE_BETA_VIEW",
                ]))
            let rootA = try #require(fixtureA.meta["rootPort"] as? Int)
            let keyA = try #require(fixtureA.meta["publicKey"] as? String)
            let caA = try #require(fixtureA.meta["caPath"] as? String)
            let rootB = try #require(fixtureB.meta["rootPort"] as? Int)
            let keyB = try #require(fixtureB.meta["publicKey"] as? String)
            let caB = try #require(fixtureB.meta["caPath"] as? String)
            #expect(keyA != keyB)

            let session = scope.keep(try Self.ownedSession(caPaths: [caA, caB]))
            let store = try makeSecureStore(scope, client: client, session: session)
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootA, expectedPublicKey: keyA), displayName: "Alpha")
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootB, expectedPublicKey: keyB), displayName: "Beta")

            try #require(await waitUntil(20) {
                store.machines.count == 2
                    && store.machines.allSatisfy { store.paneBlock(machineID: $0.id, sessionID: sharedSessionID, needs: .terminalView) == nil }
            })
            let alphaID = try #require(store.machines.first { $0.displayName == "Alpha" }?.id)
            let betaID = try #require(store.machines.first { $0.displayName == "Beta" }?.id)
            #expect(alphaID != betaID)

            #expect(store.openTerminal(machineID: alphaID, sessionID: sharedSessionID) == .started)
            #expect(store.openTerminal(machineID: betaID, sessionID: sharedSessionID) == .started)
            try #require(await pumpReadsUntil(12, store: store) {
                let a = store.terminalView(machineID: alphaID, sessionID: sharedSessionID)?.screen?.lines ?? []
                let b = store.terminalView(machineID: betaID, sessionID: sharedSessionID)?.screen?.lines ?? []
                return a.contains { $0.contains("MACHINE_ALPHA_VIEW") } && b.contains { $0.contains("MACHINE_BETA_VIEW") }
            })
            let aLines = try #require(store.terminalView(machineID: alphaID, sessionID: sharedSessionID)?.screen?.lines)
            let bLines = try #require(store.terminalView(machineID: betaID, sessionID: sharedSessionID)?.screen?.lines)
            #expect(!aLines.contains { $0.contains("MACHINE_BETA_VIEW") })
            #expect(!bLines.contains { $0.contains("MACHINE_ALPHA_VIEW") })

            // Dropping Alpha's fixture interrupts Alpha without disturbing Beta's live terminal view.
            await fixtureA.stop()
            try #require(await waitUntil(15) {
                store.terminalView(machineID: alphaID, sessionID: sharedSessionID)?.state == .interrupted
            })
            _ = try await fixtureB.command(["cmd": "emit", "text": "\u{1b}[2J\u{1b}[HBETA_SURVIVES_ALPHA_LOSS"])
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: betaID, sessionID: sharedSessionID)?.screen?.lines.contains {
                    $0.contains("BETA_SURVIVES_ALPHA_LOSS")
                } == true
            })
        }
    }

    // MARK: - Negative controls (root without child, plaintext WS, no-auth, old hub, relay)

    @Test func negativeControlsYieldNoActiveTerminalPane() async throws {
        // 1. Secure root without child attachment
        try await withOwned { scope in
            let client = ClientIdentity()
            let rootOnly = scope.keep(try await FixtureIPC(
                mode: "hub-direct", client: client, options: ["harness": "none", "terminalView": true]))
            let rootPort = try #require(rootOnly.meta["rootPort"] as? Int)
            let key = try #require(rootOnly.meta["publicKey"] as? String)
            let ca = try #require(rootOnly.meta["caPath"] as? String)
            let store = try makeSecureStore(scope, client: client, session: scope.keep(try Self.ownedSession(caPaths: [ca])))
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: key))
            try #require(await waitUntil { store.machines.first?.status == .connected })
            let mID = try #require(store.machines.first?.id)
            let fakeSession = UUID().uuidString.lowercased()
            #expect(availability(for: store, machineID: mID, sessionID: fakeSession).offeredPanes == [.chat])
            guard case .blocked = store.openTerminal(machineID: mID, sessionID: fakeSession) else {
                Issue.record("Unattached hub root must not open terminal"); return
            }
        }

        // 2. Plaintext ws:// even with terminal_view = true
        try await withOwned { scope in
            let client = ClientIdentity()
            let plain = scope.keep(try await FixtureIPC(
                mode: "hub-direct", client: client, options: ["harness": "claude", "tls": false, "terminalView": true]))
            let rootPort = try #require(plain.meta["rootPort"] as? Int)
            let sessionID = try #require(plain.meta["sessionId"] as? String)
            let store = try makeSecureStore(scope, client: client, session: nil)
            store.start()
            store.addMachine(MachineEndpoint(host: "127.0.0.1", port: rootPort))
            try #require(await waitUntil(15) {
                guard let m = store.machines.first, m.status == .connected else { return false }
                return store.ownedSessionRoutes[store.sessionKey(machineID: m.id, sessionID: sessionID)] != nil
            })
            let mID = try #require(store.machines.first?.id)
            let avail = availability(for: store, machineID: mID, sessionID: sessionID)
            #expect(avail.offeredPanes == [.chat])
            #expect(store.openTerminal(machineID: mID, sessionID: sessionID) == .blocked(PaneTransportPolicy.insecureDirectReason))
        }

        // 3. No-auth WSS server fails closed under secure profile
        try await withOwned { scope in
            let client = ClientIdentity()
            let noAuth = scope.keep(try await FixtureIPC(
                mode: "hub-direct", client: client, options: ["harness": "claude", "auth": false, "terminalView": true]))
            let rootPort = try #require(noAuth.meta["rootPort"] as? Int)
            let ca = try #require(noAuth.meta["caPath"] as? String)
            let store = try makeSecureStore(scope, client: client, session: scope.keep(try Self.ownedSession(caPaths: [ca])))
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort))
            try #require(await waitUntil {
                if case .unavailable = store.machines.first?.status { return true }
                return false
            })
            #expect(store.terminalViews.isEmpty)
        }

        // 4. Old hub omitting terminal_view (and legacy ack without capabilities)
        for legacyFlag in [false, true] {
            try await withOwned { scope in
                let client = ClientIdentity()
                let old = scope.keep(try await FixtureIPC(
                    mode: "old-hub", client: client, options: ["oldLegacy": legacyFlag]))
                let rootPort = try #require(old.meta["rootPort"] as? Int)
                let key = try #require(old.meta["publicKey"] as? String)
                let sessionID = try #require(old.meta["sessionId"] as? String)
                let ca = try #require(old.meta["caPath"] as? String)
                let store = try makeSecureStore(scope, client: client, session: scope.keep(try Self.ownedSession(caPaths: [ca])))
                store.start()
                store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: key))
                try #require(await waitUntil { store.machines.first?.status == .connected && !(store.machines.first?.sessions.isEmpty ?? true) })
                let mID = try #require(store.machines.first?.id)
                #expect(availability(for: store, machineID: mID, sessionID: sessionID).offeredPanes == [.chat])
                guard case .blocked = store.openTerminal(machineID: mID, sessionID: sessionID) else {
                    Issue.record("Old hub must block terminal"); return
                }
            }
        }

        // 5. Real signaling Worker + HubRelay stays blocked with 0 relay terminal frames
        try await withOwned { scope in
            let client = ClientIdentity()
            let relayFix = scope.keep(try await FixtureIPC(mode: "relay", client: client))
            let relayURL = try #require(relayFix.meta["relayURL"] as? String)
            let relayComponents = try #require(URLComponents(string: relayURL))
            let machineKey = try #require(relayFix.meta["machinePublicKey"] as? String)
            let sessionID = try #require(relayFix.meta["sessionId"] as? String)
            let pin = try RelayMachinePin(relayURL: relayURL, machinePublicKey: machineKey)
            let store = try makeSecureStore(scope, client: client, session: nil)
            store.start()
            store.addMachine(
                MachineEndpoint(host: relayComponents.host ?? "127.0.0.1", port: relayComponents.port ?? 80, relayPin: pin),
                displayName: "Relay")
            try #require(await waitUntil(15) {
                store.machines.first?.status == .connected && !(store.machines.first?.sessions.isEmpty ?? true)
            })
            let mID = try #require(store.machines.first?.id)
            let avail = availability(for: store, machineID: mID, sessionID: sessionID)
            #expect(avail.offeredPanes == [.chat])
            #expect(avail.terminal == .unavailable(reason: PaneTransportPolicy.relayBlockedReason))
            #expect(store.openTerminal(machineID: mID, sessionID: sessionID) == .blocked(PaneTransportPolicy.relayBlockedReason))
            let relayStats = try await relayFix.command(["cmd": "stats"])
            #expect(relayStats["relayTerminals"] as? Int == 0)
        }
    }

    // MARK: - Held No latency <= 1,000 ms under active terminal load

    @MainActor
    private final class StopFlag {
        var stopped = false
    }

    @Test(arguments: ["claude", "codex"])
    func heldNoCompletesWithin1000msUnderActiveTerminalLoad(_ harness: String) async throws {
        try await withOwned { scope in
            let client = ClientIdentity()
            let marker = "LOAD_\(harness.uppercased())_\(UUID().uuidString.prefix(8))"
            let fixture = scope.keep(try await FixtureIPC(
                mode: "hub-direct",
                client: client,
                options: [
                    "harness": harness,
                    "terminalView": true,
                    "known": true,
                    "consumerMarker": marker,
                ]))
            let rootPort = try #require(fixture.meta["rootPort"] as? Int)
            let key = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let ca = try #require(fixture.meta["caPath"] as? String)
            let store = try makeSecureStore(scope, client: client, session: scope.keep(try Self.ownedSession(caPaths: [ca])))
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: key))
            try #require(await waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.paneBlock(machineID: id, sessionID: sessionID, needs: .terminalView) == nil
            })
            let machineID = try #require(store.machines.first?.id)
            #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines.contains { $0.contains(marker) } == true
            })

            // Drive continuous output & read polling while arming and answering a held PermissionRequest / approval.
            let stopFlag = StopFlag()
            let pumpTask = Task { @MainActor in
                var seq = 0
                while !stopFlag.stopped {
                    seq += 1
                    _ = try? await fixture.command(["cmd": "emit", "text": "\u{1b}[2;1HLIVE_LOAD_\(seq)"])
                    store.tickPanes()
                    try? await Task.sleep(for: .milliseconds(120))
                }
            }
            defer {
                stopFlag.stopped = true
                pumpTask.cancel()
            }

            _ = try await fixture.command(["cmd": "hold_question"])
            try #require(await waitUntil(10) {
                !(store.machines.first?.questions.isEmpty ?? true)
            })
            let card = try #require(store.machines.first?.questions.first)
            let no = try #require(card.question.options.first { $0.isNo })

            let started = ContinuousClock.now
            store.answer(
                machineID: machineID,
                sessionId: card.sessionId,
                questionId: card.question.id,
                answer: no.value,
                claudeSessionId: card.claudeSessionId)
            let result = try await fixture.command(["cmd": "wait_held_no"])
            let elapsed = started.duration(to: .now)
            stopFlag.stopped = true
            pumpTask.cancel()

            let wallMs = Double(elapsed.components.seconds) * 1000.0 + Double(elapsed.components.attoseconds) / 1e15
            let serverMs = result["ms"] as? Double ?? -1
            let decision = result["decision"] as? String
            print("T1_HELD_NO harness=\(harness) wallMs=\(String(format: "%.2f", wallMs)) serverMs=\(serverMs) decision=\(decision ?? "nil")")
            #expect(decision == (harness == "claude" ? "deny" : "cancel"))
            #expect(wallMs <= 1000.0, "Held No took \(wallMs) ms, exceeding 1,000 ms gate")

            await pumpTask.value
            store.leaveTerminal(machineID: machineID, sessionID: sessionID)
            try #require(await waitUntil {
                let s = try await fixture.command(["cmd": "stats", "markers": [marker, "LIVE_LOAD_"]])
                return (s["reservedViews"] as? Int) == 0
            })
            let stats = try await fixture.command(["cmd": "stats", "markers": [marker, "LIVE_LOAD_"]])
            #expect(stats["stdinBytes"] as? Int == 0)
            #expect(stats["remoteResizes"] as? Int == 0)
            #expect(stats["reservedViews"] as? Int == 0)
            #expect((stats["leaks"] as? [String])?.isEmpty == true)
        }
    }

    // MARK: - CP4 rollback: restart with terminal_view = false withdraws capability & retires views

    @Test func cp4RestartDisableRollbackWithdrawsCapabilityAndRetiresViews() async throws {
        try await withOwned { scope in
            let client = ClientIdentity()
            let marker = "CP4_ROLLBACK_\(UUID().uuidString.prefix(8))"
            let fixture = scope.keep(try await FixtureIPC(
                mode: "hub-direct",
                client: client,
                options: ["harness": "claude", "terminalView": true, "consumerMarker": marker]))
            let rootPort = try #require(fixture.meta["rootPort"] as? Int)
            let key = try #require(fixture.meta["publicKey"] as? String)
            let sessionID = try #require(fixture.meta["sessionId"] as? String)
            let ca = try #require(fixture.meta["caPath"] as? String)
            let store = try makeSecureStore(scope, client: client, session: scope.keep(try Self.ownedSession(caPaths: [ca])))
            store.start()
            store.addMachine(.secureDirect(host: "127.0.0.1", port: rootPort, expectedPublicKey: key))
            try #require(await waitUntil(20) {
                guard let id = store.machines.first?.id else { return false }
                return store.paneBlock(machineID: id, sessionID: sessionID, needs: .terminalView) == nil
            })
            let machineID = try #require(store.machines.first?.id)
            #expect(store.openTerminal(machineID: machineID, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(10, store: store) {
                store.terminalView(machineID: machineID, sessionID: sessionID)?.screen?.lines.contains { $0.contains(marker) } == true
            })

            // Restart same Remi home with [daemon.panes].terminal_view = false
            let restarted = try await fixture.command(["cmd": "restart_with_flag", "terminalView": false])
            let newSessionID = try #require(restarted["sessionId"] as? String)

            // Store reconnects, retires the old view, hides terminal from offeredPanes and refuses openTerminal.
            try #require(await waitUntil(20) {
                guard let m = store.machines.first, m.status == .connected else { return false }
                return store.ownedSessionRoutes[store.sessionKey(machineID: m.id, sessionID: newSessionID)] != nil
            })
            #expect(store.terminalView(machineID: machineID, sessionID: sessionID)?.screen == nil)
            let avail = availability(for: store, machineID: machineID, sessionID: newSessionID)
            #expect(avail.offeredPanes == [.chat])
            guard case .blocked = store.openTerminal(machineID: machineID, sessionID: newSessionID) else {
                Issue.record("Disabled after restart must withdraw terminal_view"); return
            }
            let stats = try await fixture.command(["cmd": "stats", "markers": [marker]])
            #expect(stats["reservedViews"] as? Int == 0)
            #expect(stats["stdinBytes"] as? Int == 0)
            #expect(stats["remoteResizes"] as? Int == 0)
            #expect((stats["leaks"] as? [String])?.isEmpty == true)
        }
    }

    // MARK: - OG-TRUST: two separate system-trusted machines with equal session IDs

    @Test func ogTrustTerminalInputsNeedTheExactOptIn() {
        let environment = ProcessInfo.processInfo.environment
        let inputs = environment.keys.filter { $0.hasPrefix("PANE_WSS_") || $0 == "PANE_FIXTURE_SESSION_ID" }
        if !inputs.isEmpty {
            #expect(
                environment["PANE_SYSTEM_TRUST"] == "1",
                "OG-TRUST inputs are set but PANE_SYSTEM_TRUST is not exactly 1, so the positive system-trust test would not run")
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["PANE_SYSTEM_TRUST"] == "1",
                   "OG-TRUST pending: PANE_SYSTEM_TRUST is unset, so the two-machine system-trusted terminal test did not run"))
    func systemTrustedTwoMachinesWithEqualSessionIdCanOpenReadAndCloseTerminal() async throws {
        let environment = ProcessInfo.processInfo.environment
        let rootA = try #require(environment["PANE_WSS_ROOT_A"].flatMap(URLComponents.init(string:)))
        let childA = try #require(environment["PANE_WSS_CHILD_A"].flatMap(URLComponents.init(string:)))
        let keyA = try #require(environment["PANE_WSS_ROOT_KEY_A"])
        let childKeyA = try #require(environment["PANE_WSS_CHILD_KEY_A"])
        let rootB = try #require(environment["PANE_WSS_ROOT_B"].flatMap(URLComponents.init(string:)))
        let childB = try #require(environment["PANE_WSS_CHILD_B"].flatMap(URLComponents.init(string:)))
        let keyB = try #require(environment["PANE_WSS_ROOT_KEY_B"])
        let childKeyB = try #require(environment["PANE_WSS_CHILD_KEY_B"])
        let sessionID = try #require(environment["PANE_FIXTURE_SESSION_ID"])
        let seedFile = try #require(environment["PANE_WSS_CLIENT_KEY_FILE"])

        for comp in [rootA, childA, rootB, childB] {
            try #require(comp.scheme == "wss" && comp.path == "/ws")
        }
        try #require(childA.host == rootA.host && keyA == childKeyA)
        try #require(childB.host == rootB.host && keyB == childKeyB)
        try #require(keyA != keyB)
        let hostA = try #require(rootA.host), portA = try #require(rootA.port)
        let hostB = try #require(rootB.host), portB = try #require(rootB.port)
        let seedMode = try #require(FileManager.default.attributesOfItem(atPath: seedFile)[.posixPermissions] as? Int)
        try #require(seedMode & 0o077 == 0, "The device seed must be private")
        let client = try ClientIdentity(rawPrivateKey: Data(contentsOf: URL(fileURLWithPath: seedFile)))

        try await withOwned { scope in
            // Production URLSession.shared: normal OS trust only.
            let store = try makeSecureStore(scope, client: client, session: nil, fixtureControl: false)
            store.start()
            store.addMachine(.secureDirect(host: hostA, port: portA), displayName: "OG A")
            store.addMachine(.secureDirect(host: hostB, port: portB), displayName: "OG B")
            try #require(await waitUntil(20) {
                store.machines.count == 2
                    && store.machines.allSatisfy { store.paneBlock(machineID: $0.id, sessionID: sessionID, needs: .terminalView) == nil }
            })
            let idA = try #require(store.machines.first { $0.displayName == "OG A" }?.id)
            let idB = try #require(store.machines.first { $0.displayName == "OG B" }?.id)
            #expect(store.openTerminal(machineID: idA, sessionID: sessionID) == .started)
            #expect(store.openTerminal(machineID: idB, sessionID: sessionID) == .started)
            try #require(await pumpReadsUntil(12, store: store) {
                store.terminalView(machineID: idA, sessionID: sessionID)?.screen != nil
                    && store.terminalView(machineID: idB, sessionID: sessionID)?.screen != nil
            })
            store.leaveTerminal(machineID: idA, sessionID: sessionID)
            store.leaveTerminal(machineID: idB, sessionID: sessionID)
            #expect(store.terminalView(machineID: idA, sessionID: sessionID)?.screen == nil)
            #expect(store.terminalView(machineID: idB, sessionID: sessionID)?.screen == nil)
        }
    }
    #endif
}
