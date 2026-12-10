import Foundation

/// Why a session cannot use the secure direct route (#1641). Eligibility is one gate only: it
/// enables no image or file family, and `PaneTransportPolicy.current` permits only
/// `session_terminal_*` over admitted direct `wss://` routes.
public enum SecureDirectIneligibility: Error, Sendable, Equatable {
    /// The machine is a plain `ws://` or relay profile, which never grants secure authority.
    case notSecureProfile
    /// The profile was forgotten, replaced or quarantined.
    case profileChanged
    /// The route is not a validated `wss://` route.
    case routeNotSecure
    /// A loopback route reaches a same-host companion, such as the private control listener.
    case loopbackCompanion
    /// No signed, authenticated application Hello on the machine's current socket.
    case rootNotAdmitted
    /// No signed, authenticated application Hello on the session's current socket.
    case childNotAdmitted
    /// An authenticated key differs from the profile's saved full machine key.
    case keyMismatch
    /// The session's socket does not belong to this root, or was opened under an older root.
    case childNotOwned
    /// No current route to that session.
    case sessionNotRouted
    /// Owned-fixture trust (a test CA) is never qualification.
    case fixtureTrust
    /// The profile, a socket or the key changed since the admission was captured.
    case replaced
}

extension SecureDirectIneligibility {
    /// The refusal for a secure route that can never be admitted, checked before it is dialed:
    /// a loopback address reaches this device, not the machine named on a certificate.
    static func routeRefusal(for route: MachineEndpoint) -> SecureDirectIneligibility? {
        route.secure && route.relayPin == nil && SecureDirectHost.isLoopback(route.host) ? .loopbackCompanion : nil
    }

    /// What the machine's status says when a saved secure entry is stopped for this reason.
    var unavailableMessage: String {
        switch self {
        case .loopbackCompanion: SecureDirectProfileStore.loopbackMessage
        default: "This secure connection cannot be used."
        }
    }
}

/// A captured admission of one session on a secure profile: the root and the exact session
/// child, each with a signed application Hello under the profile's full machine key, on
/// sockets that used normal OS certificate and hostname validation. Recheck it with
/// `MachineStore.revalidateSecureDirectAdmission` immediately before any admitted effect;
/// replacement, detach, revocation, Forget, a reconnect or a trust or identity error ends it.
public struct SecureDirectAdmission: Sendable, Equatable {
    public let profile: SecureDirectProfileIdentity
    public let machineID: String
    public let sessionID: String
    public let root: MachineEndpoint
    public let child: MachineEndpoint
    public let machinePublicKey: Data
    let lifetime: UUID
    let rootGeneration: UUID
    let childGeneration: UUID
    let rootEpoch: UUID
    let childEpoch: UUID
}

/// What the store observed about one session, gathered under the main actor. The decision is a
/// pure function so each refusal is testable without a socket.
struct SecureDirectObservation: Sendable, Equatable {
    struct Socket: Sendable, Equatable {
        let endpoint: MachineEndpoint
        let generation: UUID
        let epoch: UUID
        /// The key on the socket's signed Hello; nil when Hello was unsigned or has not arrived.
        let admittedKey: Data?
    }

    var profile: SecureDirectProfileIdentity?
    var machineID: String
    var sessionID: String
    var lifetime: UUID
    var configurationIssue: Bool
    var savedKey: Data?
    var root: Socket?
    var child: Socket?
    /// The child's parent and the root generation and key it was opened under.
    var childParent: MachineEndpoint?
    var childParentGeneration: UUID?
    var childExpectedKey: String?
    var fixtureTrust: Bool
    /// Debug-only owned fixture control: lets a loopback fixture reach the remaining checks.
    var loopbackPermittedForOwnedFixture = false
}

enum SecureDirectAdmissionDecision {
    static func evaluate(_ observed: SecureDirectObservation) -> Result<SecureDirectAdmission, SecureDirectIneligibility> {
        guard let profile = observed.profile else { return .failure(.notSecureProfile) }
        guard !observed.configurationIssue, let key = observed.savedKey, key.count == 32 else {
            return .failure(.profileChanged)
        }
        guard let root = observed.root else { return .failure(.rootNotAdmitted) }
        guard root.endpoint.secure, root.endpoint.relayPin == nil, root.endpoint.webSocketURL?.scheme == "wss" else {
            return .failure(.routeNotSecure)
        }
        guard observed.loopbackPermittedForOwnedFixture || !SecureDirectHost.isLoopback(root.endpoint.host) else {
            return .failure(.loopbackCompanion)
        }
        guard let rootKey = root.admittedKey else { return .failure(.rootNotAdmitted) }
        guard rootKey == key else { return .failure(.keyMismatch) }
        guard let child = observed.child else { return .failure(.sessionNotRouted) }
        guard child.endpoint.secure, child.endpoint.host == root.endpoint.host,
              child.endpoint.webSocketURL?.scheme == "wss" else { return .failure(.routeNotSecure) }
        if child.endpoint != root.endpoint {
            guard observed.childParent == root.endpoint, observed.childParentGeneration == root.generation,
                  observed.childExpectedKey == key.base64EncodedString() else { return .failure(.childNotOwned) }
        }
        guard let childKey = child.admittedKey else { return .failure(.childNotAdmitted) }
        guard childKey == key else { return .failure(.keyMismatch) }
        guard !observed.fixtureTrust else { return .failure(.fixtureTrust) }
        return .success(SecureDirectAdmission(profile: profile, machineID: observed.machineID,
            sessionID: observed.sessionID, root: root.endpoint, child: child.endpoint, machinePublicKey: key,
            lifetime: observed.lifetime, rootGeneration: root.generation, childGeneration: child.generation,
            rootEpoch: root.epoch, childEpoch: child.epoch))
    }
}
