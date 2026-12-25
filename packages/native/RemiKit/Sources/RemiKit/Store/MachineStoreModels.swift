import Darwin
import Foundation

/// A configured transport endpoint plus its optional authenticated machine descriptor (#1531).
/// Legacy daemons still use `host:port` until their descriptor arrives.
public struct MachineEndpoint: Codable, Sendable, Hashable, Identifiable {
    public var id: String {
        if let relayPin { return "relay:\(relayPin.machinePublicKey)@\(relayPin.relayURL)" }
        // A secure profile is a separate entry from a plain one at the same address (#1641, J1).
        return secure ? "wss:\(host):\(port)" : "\(host):\(port)"
    }

    public var displayAddress: String {
        if let relayPin { return relayPin.relayURL }
        guard secure else { return "\(host):\(port)" }
        return host.contains(":") ? "wss://[\(host)]:\(port)" : "wss://\(host):\(port)"
    }

    public let host: String
    public let port: Int
    public let expectedFingerprint: String?
    /// Full direct pin from a QR or a validated profile. Endpoint Codable omits
    /// it; the profile separately persists authenticated machine authority.
    public let expectedPublicKey: String?
    /// Ephemeral QR rendezvous token. Deliberately excluded from Codable persistence.
    public let pairingNonce: String?
    /// Ephemeral display label sent with a pairing claim. Deliberately excluded from persistence.
    public let pairingLabel: String?
    public let relayPin: RelayMachinePin?
    /// A direct WSS route of a separately saved secure profile (#1641). It is never encoded in
    /// the legacy endpoint format, so no legacy writer can save it back as plain `ws://`.
    public let secure: Bool
    let relayPairingSecret: Data?
    let relayPairingExpiresAt: UInt64?

    public init(
        host: String,
        port: Int,
        expectedFingerprint: String? = nil,
        expectedPublicKey: String? = nil,
        pairingNonce: String? = nil,
        pairingLabel: String? = nil,
        relayPin: RelayMachinePin? = nil,
        secure: Bool = false
    ) {
        self.host = host
        self.port = port
        self.expectedFingerprint = expectedFingerprint
        self.expectedPublicKey = expectedPublicKey
        self.pairingNonce = pairingNonce
        self.pairingLabel = pairingLabel
        self.relayPin = relayPin
        self.secure = secure && relayPin == nil
        relayPairingSecret = nil
        relayPairingExpiresAt = nil
    }

    /// A secure direct route. Its URL is always `wss://`; normal OS trust decides the certificate.
    public static func secureDirect(host: String, port: Int, expectedPublicKey: String? = nil) -> MachineEndpoint {
        MachineEndpoint(host: host, port: port, expectedPublicKey: expectedPublicKey, secure: true)
    }

    /// Explicit opt-in token. Its secret is memory-only and never encoded into configuration.
    public static func pairingOverRelay(_ token: String) throws -> MachineEndpoint {
        let decoded = try RelayPairingToken(token, now: UInt64(Date().timeIntervalSince1970))
        return MachineEndpoint(relayToken: decoded)
    }

    init(relayToken: RelayPairingToken) {
        host = URLComponents(string: relayToken.pin.relayURL)?.host ?? "relay"
        port = URLComponents(string: relayToken.pin.relayURL)?.port ?? 443
        expectedFingerprint = nil
        expectedPublicKey = nil
        pairingNonce = nil
        pairingLabel = nil
        relayPin = relayToken.pin
        secure = false
        relayPairingSecret = relayToken.secret
        relayPairingExpiresAt = relayToken.expiresAt
    }

    public var webSocketURL: URL? {
        if secure {
            // A secure URL is built only from a validated literal or DNS name; anything
            // else (a zone ID, a path or userinfo character) yields no URL and no dial.
            guard (1...65535).contains(port), let literal = SecureDirectHost.urlHost(host) else { return nil }
            return URL(string: "wss://\(literal):\(port)/ws")
        }
        if host.contains(":") {
            return URL(string: "ws://[\(host)]:\(port)/ws")
        }
        var components = URLComponents()
        components.scheme = "ws"
        components.host = host
        components.port = port
        components.path = "/ws"
        return components.url
    }

    /// The session daemon a hub names by port keeps the hub's host and transport (#1641).
    func sessionChild(port: Int) -> MachineEndpoint {
        MachineEndpoint(host: host, port: port, secure: secure)
    }

    var withoutPairingContext: MachineEndpoint {
        MachineEndpoint(host: host, port: port, expectedFingerprint: expectedFingerprint,
            expectedPublicKey: expectedPublicKey, relayPin: relayPin, secure: secure)
    }

    /// Address ownership is textual/numeric normalization, never DNS resolution.
    var pairingAddressIdentity: String {
        guard relayPin == nil else { return id }
        var ipv4 = in_addr(), ipv6 = in6_addr()
        let normalized: String
        if inet_pton(AF_INET, host, &ipv4) == 1 {
            normalized = withUnsafeBytes(of: ipv4) { Data($0).base64EncodedString() }
        } else if inet_pton(AF_INET6, host, &ipv6) == 1 {
            let bytes = withUnsafeBytes(of: ipv6) { Data($0) }
            normalized = bytes.prefix(12) == Data(repeating: 0, count: 10) + Data([255, 255])
                ? bytes.suffix(4).base64EncodedString() : bytes.base64EncodedString()
        } else {
            normalized = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        }
        return secure ? "wss:\(normalized):\(port)" : "\(normalized):\(port)"
    }

    var publicConfiguration: MachineEndpoint {
        guard let relayPin else { return self }
        return MachineEndpoint(host: host, port: port, relayPin: relayPin)
    }

    enum CodingKeys: String, CodingKey {
        case host, port, expectedFingerprint, relayPin
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        host = try values.decode(String.self, forKey: .host)
        port = try values.decode(Int.self, forKey: .port)
        expectedFingerprint = try values.decodeIfPresent(String.self, forKey: .expectedFingerprint)
        expectedPublicKey = nil
        pairingNonce = nil
        pairingLabel = nil
        relayPin = try values.decodeIfPresent(RelayMachinePin.self, forKey: .relayPin)
        // The legacy format cannot describe a secure route; it decodes as the plain route it is.
        secure = false
        relayPairingSecret = nil
        relayPairingExpiresAt = nil
    }

    /// Refuses a secure route: the legacy format has no transport field, and writing one would
    /// let any reader, including an older app, restore it as plain `ws://` (#1641).
    public func encode(to encoder: Encoder) throws {
        guard !secure else {
            throw EncodingError.invalidValue(self, .init(codingPath: encoder.codingPath,
                debugDescription: "A secure direct route is saved only in the secure profile store."))
        }
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(host, forKey: .host)
        try values.encode(port, forKey: .port)
        try values.encodeIfPresent(expectedFingerprint, forKey: .expectedFingerprint)
        try values.encodeIfPresent(relayPin, forKey: .relayPin)
    }
}

public enum MachineConnectionStatus: Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case waitingForApproval(fingerprint: String)
    case waitingForRelayConfirmation(fingerprint: String)
    case unavailable(reason: String?)
}

/// The first authoritative pending-question set received on an attach-confirmed session connection.
/// Later question snapshots in the same connection reflect live changes and do not move the baseline.
public struct MachineQuestionConnectionSnapshot: Sendable, Equatable {
    public let endpointID: String
    public let generation: UUID
    public let questionIDs: Set<String>
}

/// Connection endpoint state needed to reject snapshots from retired sockets.
struct MachineQuestionConnectionGeneration: Sendable, Equatable {
    let generation: UUID
    let hasAttachState: Bool
}

public struct MachineState: Sendable, Equatable, Identifiable {
    /// Stable local profile identity. Authenticated wire identity remains `machineID`,
    /// so navigation keys do not change when the active route or descriptor changes.
    public var id: String { navigationID ?? routes[0].id }
    private var navigationID: String?

    public private(set) var routes: [MachineEndpoint]
    /// Authenticated discovery routes remain memory-only and separately bounded.
    private(set) var discoveredRoutes: [MachineEndpoint] = []
    var routingRoutes: [MachineEndpoint] { routes + discoveredRoutes }
    var recoveryRevision: UInt64 = 0
    public var recoveryProgress: MachineRecoveryProgress?
    public var activeConnectionLayer: MachineConnectionLayer? { status == .connected ? endpoint.connectionLayer : nil }
    /// #1586: a healthy locked route has no permitted improvement to search for.
    var needsRouteRecovery: Bool {
        status != .connected || (connectionPreference == .automatic && endpoint.connectionLayer != .local)
    }
    public var attemptedConnectionLayer: MachineConnectionLayer? {
        if let progress = recoveryProgress { return progress.attemptedLayer }
        switch status {
        case .connecting, .waitingForApproval, .waitingForRelayConfirmation: return endpoint.connectionLayer
        default: return nil
        }
    }
    public var connectionPreference: MachineConnectionPreference = .automatic
    /// Memory-only id of the last route that connected cleanly, used to dial it first on foreground resume.
    public internal(set) var lastHealthyRouteID: String?
    public private(set) var endpoint: MachineEndpoint
    public var displayName: String
    public private(set) var machineDescriptor: MachineDescriptor?
    private var persistedMachineID: String?
    private var persistedMachinePublicKey: String?
    var policyOwner = MachineConnectionPolicyFence.shared.makeOwner()
    /// Forget/recreate is a new authority lifetime even when the full pin is identical.
    let pairingLifetime = UUID()
    /// Set only for a separately saved secure profile (#1641, J1). Such a profile holds only
    /// secure direct routes; plain, relay and discovered routes never join it.
    public internal(set) var secureProfile: SecureDirectProfileIdentity?
    public var isSecureProfile: Bool { secureProfile != nil }
    /// False while the entry is stopped for a reason a retry cannot fix, such as a secure entry
    /// for an address of this device or a conflicting secure record (#1641).
    public var allowsConnectionRetry: Bool { configurationIssue == nil }

    /// The route choices that can apply to this entry. A secure entry has only its own direct
    /// `wss://` routes, so it offers Automatic and the layers of those routes, never Relay (#1641).
    public var applicableConnectionPreferences: [MachineConnectionPreference] {
        guard isSecureProfile else { return MachineConnectionPreference.allCases }
        let layers = Set(routes.map(\.connectionLayer))
        return MachineConnectionPreference.allCases.filter { preference in
            switch preference {
            case .automatic: true
            case .localOnly: layers.contains(.local)
            case .tailscaleOnly: layers.contains(.tailscale)
            case .relayOnly: false
            }
        }
    }
    var configurationIssue: String?
    public var status: MachineConnectionStatus
    public var sessionConnectionIssue: String?
    public var sessions: [DiscoverableSession]
    /// Live events override a list's coarse discovery state until their socket is lost (#1673).
    struct SessionActivity: Sendable, Equatable {
        let status: String
        let origin: MachineEndpoint
    }
    var sessionActivity: [String: SessionActivity] = [:]
    public func activityStatus(for session: DiscoverableSession) -> String {
        sessionActivity[session.sessionId]?.status ?? session.status
    }
    public var hasLoadedSessions: Bool
    /// The session list came after the latest greeting. Greetings repeat on one connection, so what is
    /// on screen follows `hasLoadedSessions`; only a conclusion from a missing profile waits for this.
    public var hasCurrentSessionList = false
    /// Questions are unique by (`sessionId`, `question.id`); different sessions may reuse an id (#1732).
    public var questions: [QuestionMessage]
    /// Active generation for every socket endpoint, including endpoints with no questions yet.
    var questionConnectionGenerations: [String: MachineQuestionConnectionGeneration]
    /// First attach-confirmed pending set for each session connection generation.
    var questionConnectionSnapshots: [String: MachineQuestionConnectionSnapshot]
    public var capabilities: [String]
    /// The protocol version and capabilities of the latest `hello_ack` from this machine's active
    /// route (#1639). Nil until one arrives; decide with `HubSupport.check`, never by daemon version.
    public internal(set) var helloAck: HubSupportAck?
    public var harnesses: [String]
    public var activeSessions: [DiscoverableSession] { sessions.filter { $0.source == "daemon" } }

    /// Looks up by both session and question id because sessions may reuse an id (#1732).
    public func question(sessionID: String, questionID: String) -> QuestionMessage? {
        questionIndex(sessionID: sessionID, questionID: questionID).map { questions[$0] }
    }

    /// Returns an attach-time snapshot only while its originating socket generation is current
    /// and that generation's hello_ack confirmed a real session attach. Query and legacy sessions
    /// without attach state fail closed for local question notifications.
    public func currentQuestionSnapshot(for sessionID: String) -> MachineQuestionConnectionSnapshot? {
        guard let snapshot = questionConnectionSnapshots[sessionID],
              let connection = questionConnectionGenerations[snapshot.endpointID],
              connection.generation == snapshot.generation,
              connection.hasAttachState
        else { return nil }
        return snapshot
    }

    func questionIndex(sessionID: String, questionID: String) -> Int? {
        questions.firstIndex { $0.sessionId == sessionID && $0.question.id == questionID }
    }

    public init(endpoint: MachineEndpoint, displayName: String, configuredDisplayName: Bool = false) {
        self.endpoint = endpoint
        routes = [endpoint]
        self.displayName = displayName
        machineDescriptor = nil
        persistedMachineID = nil
        usesConfiguredDisplayName = configuredDisplayName
        status = .disconnected
        sessions = []
        hasLoadedSessions = false
        questions = []
        questionConnectionGenerations = [:]
        questionConnectionSnapshots = [:]
        capabilities = []
        harnesses = NewSessionDraft.defaultHarnesses
    }

    /// Stable identity supplied by the authenticated daemon, or the endpoint for legacy peers.
    public var machineID: String { machineDescriptor?.id ?? endpoint.id }

    var usesConfiguredDisplayName: Bool

    mutating func apply(_ descriptor: MachineDescriptor) {
        machineDescriptor = descriptor
        persistedMachineID = descriptor.id
        if !usesConfiguredDisplayName { displayName = descriptor.name }
    }


    mutating func bindPersistedMachineID(_ machineID: String) {
        persistedMachineID = machineID
    }

    mutating func preserveInvalidSavedIdentity(_ profile: MachineRouteProfile) {
        persistedMachineID = profile.machineID
        persistedMachinePublicKey = profile.machinePublicKey
        configurationIssue = "The saved machine identity is invalid. Forget this profile and pair again."
        status = .unavailable(reason: configurationIssue)
    }

    var durableMachineID: String? { persistedMachineID }
    var durableMachinePublicKey: String? { persistedMachinePublicKey }
    var policyMachineID: String? {
        persistedMachineID ?? routes.compactMap(\.relayPin).first.flatMap {
            try? MachineIdentityVerifier.machineID(forRelayPin: $0)
        }
    }

    mutating func bindAuthenticatedPublicKey(_ key: Data) {
        guard let id = try? MachineIdentityVerifier.machineID(forPublicKey: key),
              persistedMachineID == nil || persistedMachineID == id else { return }
        persistedMachineID = id
        persistedMachinePublicKey = RelayCrypto.b64(key)
    }


    /// A route may join this profile only when its transport class matches (#1641).
    func admitsRoute(_ route: MachineEndpoint) -> Bool {
        isSecureProfile ? route.secure && route.relayPin == nil : !route.secure
    }

    mutating func addRoute(_ route: MachineEndpoint) {
        guard admitsRoute(route), !routes.contains(where: { $0.id == route.id }) else { return }
        routes.append(route)
        routes.sort { ($0.relayPin == nil ? 0 : 1) < ($1.relayPin == nil ? 0 : 1) }
    }

    mutating func preserveNavigationID(_ id: String) {
        guard routes.contains(where: { $0.id == id }) else { return }
        navigationID = id
    }

    mutating func appendPairingHint(_ route: MachineEndpoint) {
        guard admitsRoute(route), !routes.contains(where: { $0.id == route.id }) else { return }
        // Admission preserves the first route's navigation identity (#1574).
        routes.append(route)
    }

    /// A secure profile never takes a plaintext local route, and a route is never listed twice (#1641).
    @discardableResult
    mutating func preferNewLocalRoute(_ route: MachineEndpoint) -> Bool {
        guard admitsRoute(route), !routes.contains(where: { $0.id == route.id }) else { return false }
        let currentID = id
        routes.insert(route, at: 0)
        preserveNavigationID(currentID)
        return true
    }

    mutating func replaceRoute(_ route: MachineEndpoint) {
        guard admitsRoute(route), let index = routes.firstIndex(where: { $0.id == route.id }) else { return }
        routes[index] = route
        if endpoint.id == route.id { endpoint = route }
    }

    mutating func activate(_ route: MachineEndpoint) {
        guard admitsRoute(route), routingRoutes.contains(where: { $0.id == route.id }) else { return }
        endpoint = route
    }

    mutating func installDiscoveredRoute(_ route: MachineEndpoint) {
        // Discovery and recovery never add a route to a secure profile (#1641).
        guard !isSecureProfile, admitsRoute(route), !routes.contains(where: { $0.id == route.id }), !discoveredRoutes.contains(where: { $0.id == route.id }) else { return }
        if discoveredRoutes.count == LocalDiscoveryLimits.candidatesPerProfile {
            discoveredRoutes.remove(at: discoveredRoutes.firstIndex(where: { $0.id != endpoint.id }) ?? 0)
        }
        discoveredRoutes.append(route)
    }

    mutating func clearDiscoveredRoutes() { discoveredRoutes = [] }
}

public struct ResumedSessionDestination: Sendable, Equatable, Identifiable {
    public let id: UUID
    public let machineID: String
    public let requestedSessionID: String
    public let sessionID: String
}

/// A session on a machine: the machine profile id (`MachineState.id`) with the session id.
/// A session id alone is not unique across machines (a resumed or forked session, an id
/// collision). The store's routes, transcripts, session views, pending answers, kill requests
/// and transcript loading are keyed by it, and its per-session calls take the machine id (#1601).
public typealias MachineSessionKey = ResumeSessionKey

public struct ResumeSessionKey: Sendable, Hashable {
    public let machineID: String
    public let sessionID: String

    public init(machineID: String, sessionID: String) {
        self.machineID = machineID
        self.sessionID = sessionID
    }
}

public struct ResolvedQuestionRecord: Sendable, Equatable, Identifiable {
    public let id: String
    public let machineID: String
    public let message: QuestionMessage
    public let resolvedBy: QuestionResolvedBy?
    public let reason: String
}

