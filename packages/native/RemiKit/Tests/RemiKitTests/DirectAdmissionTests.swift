import Foundation
import Testing
@testable import RemiKit

#if os(macOS)
private actor AdmissionRecorder {
    var states: [RemiConnectionState] = []
    var events: [RemiInboundEvent] = []
    private var challengeAt: ContinuousClock.Instant?
    private var rejectionAt: ContinuousClock.Instant?
    func record(_ value: RemiConnectionState, at instant: ContinuousClock.Instant) {
        states.append(value)
        if case .authenticating = value { challengeAt = instant }
        if case .rejected = value { rejectionAt = instant }
    }
    var authenticationWait: Duration? {
        guard let challengeAt, let rejectionAt else { return nil }
        return challengeAt.duration(to: rejectionAt)
    }
    func record(_ value: RemiInboundEvent) { events.append(value) }
    var rejected: Bool { states.contains { if case .rejected = $0 { true } else { false } } }
    var receivedDomain: Bool { events.contains { if case .question = $0 { true } else if case .sessions = $0 { true } else { false } } }
    var complete: Bool { rejected || receivedDomain }
}

@Suite(.serialized)
struct DirectAdmissionTests {
    @Test(arguments: ["preauth", "prehello", "prehello-list", "wrong-key", "admitted", "legacy", "silent", "retry-without-challenge"])
    func applicationFramesRequireVerifiedHello(mode: String) async throws {
        try await exerciseWirePeer(mode: mode)
    }

    @Test func delayedChallengeDoesNotResetAuthenticationDeadline() async throws {
        try await exerciseWirePeer(mode: "delayed-challenge")
    }

    private func exerciseWirePeer(mode: String) async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Integration/direct-admission-peer.ts")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-admission-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700])
        let peer = try await OwnedFixtureProcess(
            executablePath: "/usr/bin/env",
            arguments: ["bun", script.path, mode],
            currentDirectoryURL: directory,
            environment: ["PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin"],
            ownedDirectory: directory
        )
        func stopPeer() async {
            _ = await peer.stop(graceTimeout: .seconds(3), termTimeout: .seconds(2))
            #expect(!peer.isRunning, "Owned wire peer did not exit before its cleanup deadline")
        }
        var activeConnection: RemiConnection?
        do {
            let metadata = try OwnedFixtureProcess.decodeJSONObject(await peer.readLineData())
            let port = try #require(metadata["port"] as? Int)
            let machineID = try #require(metadata["machineID"] as? String)
            let recorder = AdmissionRecorder()
            let connection = RemiConnection(configuration: .init(url: try #require(URL(string: "ws://127.0.0.1:\(port)/ws")),
                clientVersion: "test", clientId: "test", expectedMachineID: mode == "legacy" ? nil : machineID,
                directConnectTimeout: .seconds(1),
                directAuthenticationTimeout: mode == "delayed-challenge" ? .milliseconds(500) : .milliseconds(200),
                directRetryPolicy: .coordinatedPairing),
                identity: ClientIdentity(), stateHandler: { value in
                    let instant = ContinuousClock.now
                    Task { await recorder.record(value, at: instant) }
                },
                eventHandler: { value in Task { await recorder.record(value) } })
            activeConnection = connection
            await connection.start()
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while ContinuousClock.now < deadline {
                if await recorder.complete { break }
                try await Task.sleep(for: .milliseconds(10))
            }
            let admitted = mode == "admitted" || mode == "legacy"
            #expect(await recorder.receivedDomain == admitted)
            #expect(await recorder.rejected == !admitted)
            if mode == "delayed-challenge" {
                let observed = await recorder.authenticationWait
                let remaining = try #require(observed, "The real delayed challenge must arrive before the auth deadline")
                print("Owned auth deadline remaining after delayed challenge: \(remaining)")
                // A challenge at 350 ms leaves about 150 ms of the original 500 ms
                // budget. Restarting that budget incorrectly waits another 500 ms.
                #expect(remaining < .milliseconds(350), "A delayed challenge restarted the authentication budget")
            }
            if !admitted {
                do {
                    try await connection.send(SessionListRequestMessage(id: "forbidden", timestamp: "test", includeExternal: false))
                    Issue.record("Unadmitted socket accepted an application send")
                } catch { /* Refusal is required; no command may reach this peer. */ }
            }
            await connection.stop()
        } catch {
            await activeConnection?.stop()
            await stopPeer()
            throw error
        }
        await stopPeer()
    }
}
#endif
