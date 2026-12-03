import Testing
@testable import RemiKit

@MainActor
@Suite struct AddMachineDraftTests {
    @Test func defaultsToValidLoopbackEndpoint() throws {
        let draft = AddMachineDraft()

        #expect(draft.mode == .direct)
        #expect(draft.canSubmit)
        #expect(draft.connectionSummary == "Direct to 127.0.0.1:18765")
        #expect(try #require(draft.makeEndpoint()).id == "127.0.0.1:18765")
    }

    @Test func trimsDirectHostAtSubmission() throws {
        let draft = AddMachineDraft()
        draft.host = "  studio.local\n"
        draft.port = 8765

        let endpoint = try #require(draft.makeEndpoint())
        #expect(endpoint.host == "studio.local")
        #expect(endpoint.port == 8765)
    }

    @Test(arguments: [0, -1, 65536])
    func refusesOutOfRangePorts(_ port: Int) {
        let draft = AddMachineDraft()
        draft.port = port

        #expect(draft.validationIssue == .invalidPort)
        #expect(!draft.canSubmit)
        #expect(draft.makeEndpoint() == nil)
        #expect(draft.submissionIssue == .invalidPort)
    }

    @Test func acceptsPortBoundaries() {
        let draft = AddMachineDraft()
        draft.port = 1
        #expect(draft.canSubmit)
        draft.port = 65535
        #expect(draft.canSubmit)
    }

    @Test func refusesWhitespaceOnlyHost() {
        let draft = AddMachineDraft()
        draft.host = " \n "

        #expect(draft.validationIssue == .missingHost)
        #expect(draft.makeEndpoint() == nil)
    }

    @Test func relaySubmissionTrimsTokenAndUsesContract() throws {
        var receivedToken: String?
        let expected = MachineEndpoint(host: "relay.example", port: 443)
        let draft = AddMachineDraft { token in
            receivedToken = token
            return expected
        }
        draft.mode = .relay
        draft.relayToken = "  token-value\n"

        #expect(draft.makeEndpoint() == expected)
        #expect(receivedToken == "token-value")
        #expect(draft.submissionIssue == nil)
    }

    @Test func invalidRelayTokenSurfacesAndEditingClearsError() {
        struct Rejected: Error {}
        let draft = AddMachineDraft { _ in throw Rejected() }
        draft.mode = .relay
        draft.relayToken = "expired"

        #expect(draft.makeEndpoint() == nil)
        #expect(draft.submissionIssue == .invalidRelayToken)

        draft.relayToken = "replacement"
        #expect(draft.submissionIssue == nil)
    }

    @Test func changingModeClearsModeSpecificError() {
        let draft = AddMachineDraft()
        draft.mode = .relay
        #expect(draft.makeEndpoint() == nil)
        #expect(draft.submissionIssue == .missingRelayToken)

        draft.mode = .direct
        #expect(draft.submissionIssue == nil)
        #expect(draft.canSubmit)
    }

    @Test func secureModeIsOffByDefaultAndBuildsOnlyASeparateWSSRoute() throws {
        let draft = AddMachineDraft()
        #expect(!draft.secureTransport)
        #expect(try #require(draft.makeEndpoint()).secure == false, "Existing callers keep plain profiles")
        draft.secureTransport = true
        draft.host = " studio.tail0000.ts.net "
        draft.port = 18799
        let endpoint = try #require(draft.makeEndpoint())
        #expect(endpoint.secure && endpoint.webSocketURL?.absoluteString == "wss://studio.tail0000.ts.net:18799/ws")
        #expect(endpoint.id == "wss:studio.tail0000.ts.net:18799")
        #expect(draft.connectionSummary == "Secure (WSS) to wss://studio.tail0000.ts.net:18799")
        let request = try #require(draft.makeRequest(proposedLabel: "Phone", fallbackLabel: "Phone"))
        guard case .endpoint(let requested) = request else { Issue.record("A secure entry is an endpoint request"); return }
        #expect(requested.secure)
    }

    @Test(arguments: [("192.0.2.7", "wss://192.0.2.7:18799/ws"), ("[2001:db8::7]", "wss://[2001:db8::7]:18799/ws"),
                      ("2001:db8::7", "wss://[2001:db8::7]:18799/ws"), ("localhost", "wss://localhost:18799/ws")])
    func secureModeAcceptsLiteralsAndDNSNames(_ host: String, _ url: String) throws {
        let draft = AddMachineDraft()
        draft.secureTransport = true
        draft.host = host
        draft.port = 18799
        #expect(!draft.secureHostRejected && draft.canSubmit)
        #expect(try #require(draft.makeEndpoint()).webSocketURL?.absoluteString == url)
    }

    @Test(arguments: ["fe80::1%en0", "host/path", "user@host", "host name", "1.2.3", "[::1", "0.0.0.0", "[::]"])
    func secureModeRefusesHostTextACertificateCannotMatch(_ host: String) {
        let draft = AddMachineDraft()
        draft.secureTransport = true
        draft.host = host
        #expect(draft.secureHostRejected)
        #expect(draft.validationIssue == .missingHost && !draft.canSubmit)
        #expect(draft.makeEndpoint() == nil)
        draft.secureTransport = false
        #expect(!draft.secureHostRejected, "Plain mode keeps its existing validation")
    }
}
