import Foundation

/// The complete QR survives every UI boundary; it is never reduced to its first host.
/// An `.endpoint` whose route is `secure` asks for a separately saved secure (WSS) profile
/// (#1641, J1): `MachineStore` keeps it out of the legacy store and never merges it with a plain
/// entry for the same machine. A pairing QR describes only plain routes.
public enum AddMachineRequest: Sendable, Equatable {
    case endpoint(MachineEndpoint)
    case pairing(PairingPayload, label: String)

    public var createsSecureProfile: Bool {
        if case .endpoint(let endpoint) = self { return endpoint.secure }
        return false
    }

    public static func pairing(_ payload: PairingPayload, proposedLabel: String, fallback: String) -> Self {
        .pairing(payload, label: PairingPayload.isValidLabel(proposedLabel) ? proposedLabel : fallback)
    }
}
