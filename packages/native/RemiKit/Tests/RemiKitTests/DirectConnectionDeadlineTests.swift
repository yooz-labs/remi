import Darwin
import Foundation
import Testing
@testable import RemiKit

private actor DeadlineStates {
    var values: [RemiConnectionState] = []
    func append(_ value: RemiConnectionState) { values.append(value) }
    var reachedTimeout: Bool { values.contains { if case .reachabilityFailed = $0 { return true }; return false } }
}

struct DirectConnectionDeadlineTests {
    @Test func silentRealTCPListenerCannotLeaveDirectConnectSpinning() async throws {
        // A real TCP listener accepts the kernel's connection but never sends
        // an HTTP upgrade. No app protocol or authentication is substituted.
        let descriptor = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        #expect(descriptor >= 0)
        defer { Darwin.close(descriptor) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        #expect(bound == 0)
        #expect(Darwin.listen(descriptor, 4) == 0)
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let named = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(descriptor, $0, &size)
            }
        }
        #expect(named == 0)
        let port = UInt16(bigEndian: address.sin_port)
        let states = DeadlineStates()
        let connection = RemiConnection(configuration: RemiConnectionConfiguration(
            url: try #require(URL(string: "ws://127.0.0.1:\(port)/ws")),
            clientVersion: "test", clientId: "deadline-test", directConnectTimeout: .milliseconds(100)),
            identity: ClientIdentity(), stateHandler: { state in Task { await states.append(state) } },
            eventHandler: { _ in })
        await connection.start()
        // The connection's own limit is 100 ms. The wait here only has to be longer than a loaded
        // CI runner can delay it, so a hang still fails but a slow runner does not: three seconds
        // was missed on shared runners (the same test failed on several unrelated pull requests).
        let until = ContinuousClock.now.advanced(by: .seconds(15))
        while !(await states.reachedTimeout), ContinuousClock.now < until {
            try await Task.sleep(for: .milliseconds(10))
        }
        let timedOut = await states.reachedTimeout
        await connection.stop()
        #expect(timedOut)
    }

    /// #1641: a secure socket refuses a plain URL before any socket exists, and trust failures
    /// are terminal refusals rather than reachability (so nothing retries or falls back).
    @Test func secureSocketRefusesPlainURLsAndClassifiesTrustAsRefusal() async throws {
        let states = DeadlineStates()
        let configuration = RemiConnectionConfiguration(url: try #require(URL(string: "ws://192.0.2.1:18799/ws")),
            clientVersion: "test", clientId: "secure-test", secureTransport: true)
        #expect(configuration.admittedConfiguration().secureTransport)
        let connection = RemiConnection(configuration: configuration, identity: ClientIdentity(),
            stateHandler: { state in Task { await states.append(state) } }, eventHandler: { _ in })
        await connection.start()
        let until = ContinuousClock.now.advanced(by: .seconds(5))
        while !(await states.values.contains { if case .rejected = $0 { return true }; return false }), ContinuousClock.now < until {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await states.values.contains(.rejected(reason: "A secure connection can only use a wss:// address.")))
        #expect(await !states.values.contains { if case .reachabilityFailed = $0 { return true }; return false })
        await connection.stop()
        // Certificate verdicts (-1201 to -1206) and the ATS refusal (-1022) are terminal.
        for code in [URLError.Code.serverCertificateHasBadDate, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot,
                     .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired,
                     .appTransportSecurityRequiresSecureConnection] {
            #expect(RemiConnection.secureTransportRejectionDescription(URLError(code)) != nil, "\(code.rawValue)")
            #expect(!RemiConnection.isDirectReachabilityFailure(URLError(code)))
        }
        // -1200 is a TLS handshake that did not complete: retried on the same URL with its own text.
        #expect(RemiConnection.secureTransportRejectionDescription(URLError(.secureConnectionFailed)) == nil)
        #expect(RemiConnection.isSecureNegotiationFailure(URLError(.secureConnectionFailed)))
        #expect(!RemiConnection.isSecureNegotiationFailure(URLError(.serverCertificateUntrusted)))
        // Cancellation (our own close, a deadline) is never a trust verdict.
        #expect(RemiConnection.secureTransportRejectionDescription(URLError(.cancelled)) == nil)
        #expect(RemiConnection.secureTransportRejectionDescription(URLError(.cannotConnectToHost)) == nil)
        #expect(RemiConnectionConfiguration(url: try #require(URL(string: "wss://relay.example.test/ws")), clientVersion: "t",
            clientId: "t", relayPin: try RelayMachinePin(relayURL: "wss://relay.example.test",
                machinePublicKey: RelayCrypto.b64(ClientIdentity().publicKeyRaw)), secureTransport: true).secureTransport == false)
        #expect(RemiConnection.isPaneFrameType("session_terminal_snapshot") && RemiConnection.isPaneFrameType("file_fetch_chunk"))
        #expect(!RemiConnection.isPaneFrameType("transcript_content"))
    }
}
