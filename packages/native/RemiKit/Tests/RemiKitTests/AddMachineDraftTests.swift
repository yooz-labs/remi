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
                      ("2001:db8::7", "wss://[2001:db8::7]:18799/ws"), ("Studio.Tail0000.ts.net", "wss://Studio.Tail0000.ts.net:18799/ws")])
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

    /// OG-VIS: an address of this device is refused in the Add sheet before saving, with the
    /// reason, while secure mode is on. Plain mode keeps accepting it.
    @Test(arguments: ["localhost", "LOCALHOST", "studio.localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]",
                      "::ffff:127.0.0.1"])
    func secureModeRefusesAnAddressOfThisDevice(_ host: String) {
        let draft = AddMachineDraft()
        draft.secureTransport = true
        draft.host = host
        draft.port = 18801
        #expect(draft.secureLoopbackRejected && !draft.secureHostRejected)
        #expect(!draft.canSubmit && draft.makeEndpoint() == nil)
        #expect(draft.makeRequest(proposedLabel: "Phone", fallbackLabel: "Phone") == nil)
        #expect(draft.connectionSummary == "Enter the machine's certificate name")
        #expect(AddMachineDraft.secureLoopbackMessage.contains("certificate"))
        draft.secureTransport = false
        #expect(!draft.secureLoopbackRejected && draft.canSubmit, "Plain mode keeps local connections")
    }

    /// OG-VIS: a refusal after submit (a saved secure address) stays on the draft, blocks a
    /// second submit, and clears when the person edits the address, the port or the switch.
    @Test func aSecureRefusalStaysUntilTheAddressChanges() {
        let draft = AddMachineDraft()
        draft.secureTransport = true
        draft.host = "studio.example.invalid"
        draft.port = 18801
        draft.refuseSecureEndpoint("Already saved")
        #expect(draft.secureRefusal == "Already saved" && !draft.canSubmit)
        // Dismissing the keyboard writes the same values back; the refusal stays.
        draft.host = "studio.example.invalid"
        draft.port = 18801
        draft.secureTransport = true
        #expect(draft.secureRefusal == "Already saved" && !draft.canSubmit)
        draft.port = 18802
        #expect(draft.secureRefusal == nil && draft.canSubmit)
        draft.refuseSecureEndpoint("Already saved")
        draft.host = "other.example.invalid"
        #expect(draft.secureRefusal == nil)
        draft.refuseSecureEndpoint("Already saved")
        draft.secureTransport = false
        #expect(draft.secureRefusal == nil)
        draft.refuseSecureEndpoint("Already saved")
        draft.mode = .relay
        #expect(draft.secureRefusal == nil)
    }
}
