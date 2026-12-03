import Foundation
import Observation

@MainActor
@Observable
public final class AddMachineDraft {
    public enum ConnectionMode: String, CaseIterable, Sendable {
        case direct
        case relay
        case pairingCode
    }

    public enum ValidationIssue: Sendable, Equatable {
        case pairingCodeRequiresForm
        case missingHost
        case invalidPort
        case missingRelayToken
        case invalidRelayToken
        case missingPairingCode
        case invalidPairingCode(PairingPayloadError)
    }

    public var mode: ConnectionMode = .direct {
        didSet {
            guard oldValue != mode else { return }
            submissionIssue = nil
            secureRefusal = nil
        }
    }

    // A field clears an issue only when its value changes: SwiftUI writes the same text back
    // when the keyboard is dismissed, which must not clear a refusal the sheet is showing.
    public var host: String = "127.0.0.1" {
        didSet { if oldValue != host { clearDirectIssue() } }
    }

    public var port = 18765 {
        didSet { if oldValue != port { clearDirectIssue() } }
    }

    /// Direct mode only: create a separately saved secure (WSS) profile instead of a plain one
    /// (#1641, J1). Normal OS certificate and hostname validation applies; there is no pin,
    /// no trust bypass and no fallback to `ws://`. Off by default, so existing callers are unchanged.
    public var secureTransport = false {
        didSet { if oldValue != secureTransport { clearDirectIssue() } }
    }

    /// True when secure mode refuses the host text: a secure profile takes only an IPv4 or IPv6
    /// literal or a DNS name, because the certificate is checked against exactly that name.
    public var secureHostRejected: Bool {
        mode == .direct && secureTransport && !normalizedHost.isEmpty && !SecureDirectHost.isAcceptable(secureHost)
    }

    /// True when secure mode is given an address of this device (localhost, 127.0.0.0/8, ::1 and
    /// the other forms `SecureDirectHost.isLoopback` names). A loopback address reaches a local
    /// listener, never the machine's certificate name, so it is refused before saving (#1641).
    public var secureLoopbackRejected: Bool {
        mode == .direct && secureTransport && !normalizedHost.isEmpty && !secureHostRejected
            && SecureDirectHost.isLoopback(secureHost)
    }

    public static let secureLoopbackMessage = "A secure connection needs the name on the machine's certificate, such as its Tailscale name. Local connections on this device do not use the secure switch."

    /// A refusal the Add sheet shows inline after a submit, such as an address that is already
    /// saved as a secure connection. Editing the address, the port or the switch clears it.
    public private(set) var secureRefusal: String?

    /// Keeps the sheet open with `message` instead of adding the entry.
    public func refuseSecureEndpoint(_ message: String) {
        secureRefusal = message
    }

    public var relayToken = "" {
        didSet {
            if submissionIssue == .invalidRelayToken { submissionIssue = nil }
        }
    }

    public var pairingCode = "" {
        didSet { if mode == .pairingCode { submissionIssue = nil } }
    }

    public private(set) var submissionIssue: ValidationIssue?

    private let relayEndpoint: (String) throws -> MachineEndpoint

    public init(
        relayEndpoint: @escaping (String) throws -> MachineEndpoint = MachineEndpoint.pairingOverRelay
    ) {
        self.relayEndpoint = relayEndpoint
    }

    public var canSubmit: Bool {
        validationIssue == nil && secureRefusal == nil
    }

    public var validationIssue: ValidationIssue? {
        switch mode {
        case .direct:
            if normalizedHost.hasPrefix("remi://") { return .pairingCodeRequiresForm }
            if normalizedHost.isEmpty || secureHostRejected || secureLoopbackRejected { return .missingHost }
            if !(1...65535).contains(port) { return .invalidPort }
            return nil
        case .relay:
            return normalizedRelayToken.isEmpty ? .missingRelayToken : nil
        case .pairingCode:
            return pairingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .missingPairingCode : nil
        }
    }

    public var connectionSummary: String {
        switch mode {
        case .direct:
            guard validationIssue == nil else {
                if secureLoopbackRejected { return "Enter the machine's certificate name" }
                return secureHostRejected ? "Enter an IP address or DNS name that matches the certificate" : "Enter a valid host and port"
            }
            if secureTransport {
                return "Secure (WSS) to \(MachineEndpoint.secureDirect(host: secureHost, port: port).displayAddress)"
            }
            return "Direct to \(normalizedHost):\(port)"
        case .relay:
            return normalizedRelayToken.isEmpty
                ? "Paste a relay pairing token"
                : "Relay pairing with terminal confirmation"
        case .pairingCode:
            return "Pairing code with terminal fingerprint approval"
        }
    }

    public func makeRequest(proposedLabel: String, fallbackLabel: String, now: Date = Date()) -> AddMachineRequest? {
        if mode == .pairingCode {
            guard validationIssue == nil else { submissionIssue = validationIssue; return nil }
            do {
                let payload = try PairingPayload(scannedValue: pairingCode.trimmingCharacters(in: .whitespacesAndNewlines), now: now)
                submissionIssue = nil
                return .pairing(payload, proposedLabel: proposedLabel, fallback: fallbackLabel)
            } catch {
                submissionIssue = .invalidPairingCode(error as? PairingPayloadError ?? .malformed)
                return nil
            }
        }
        return makeEndpoint().map(AddMachineRequest.endpoint)
    }

    public func makeEndpoint() -> MachineEndpoint? {
        guard let issue = validationIssue else {
            switch mode {
            case .direct:
                submissionIssue = nil
                if secureTransport { return MachineEndpoint.secureDirect(host: secureHost, port: port) }
                return MachineEndpoint(host: normalizedHost, port: port)
            case .pairingCode:
                // Code callers must retain the complete payload through makeRequest.
                return nil
            case .relay:
                do {
                    let endpoint = try relayEndpoint(normalizedRelayToken)
                    submissionIssue = nil
                    return endpoint
                } catch {
                    submissionIssue = .invalidRelayToken
                    return nil
                }
            }
        }
        submissionIssue = issue
        return nil
    }

    private var normalizedHost: String {
        host.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A bracketed IPv6 literal, as typed from a URL, is stored without its brackets.
    private var secureHost: String {
        let text = normalizedHost
        guard text.hasPrefix("["), text.hasSuffix("]"), text.count > 2 else { return text }
        return String(text.dropFirst().dropLast())
    }

    private var normalizedRelayToken: String {
        relayToken.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func clearDirectIssue() {
        secureRefusal = nil
        if submissionIssue == .missingHost || submissionIssue == .invalidPort || submissionIssue == .pairingCodeRequiresForm {
            submissionIssue = nil
        }
    }
}
