import Darwin
import Foundation
import Observation
import RemiPush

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
        harnesses = ["claude"]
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

/// The single source of truth for every configured machine and its joined session daemons.
@MainActor
@Observable
public final class MachineStore {
    struct EndpointHelloRecord: Equatable, Sendable {
        let generation: UUID
        let ack: HubSupportAck
        let harness: String?
        let harnessSessionId: String?
        let sessionId: String?
        let chatMode: SessionChatMode?
        let attachState: String?
        let authorityKey: Data?
        let socketEpoch: UUID?
        let isSessionlessHub: Bool
        var localHubStatus: LocalHubStatus?
        /// The session this socket is attached to (M2): the ack's session when its `attachState` is
        /// `attached`, nil for a query, queued or failed attach, and cleared when the session ends.
        var attachedSessionID: String?
    }

    public private(set) var machines: [MachineState]
    public private(set) var pairingAttempts: [PairingAttemptState] = []
    /// Per-endpoint latest verified `hello_ack`, including child session daemons (#1641).
    private var localConfig = LocalHubConfigState()
    @ObservationIgnored private var localConfigResponder: LocalHubResponder?
    @ObservationIgnored private var localConfigSend: Task<Void, Never>?
    @ObservationIgnored private var localConfigTimeout: Task<Void, Never>?

    var helloAcksByEndpoint: [MachineEndpoint: EndpointHelloRecord] = [:]
    /// One read-only terminal view per session while its pane is open (#1639).
    public internal(set) var terminalViews: [MachineSessionKey: TerminalViewController] = [:]
    /// Original N1 admission captured when a direct terminal view was opened; revalidated before every read/close.
    @ObservationIgnored var terminalAdmissions: [MachineSessionKey: SecureDirectAdmission] = [:]
    /// Live controller lifetime token so an old failed send cannot interrupt a reopened view (#1641).
    @ObservationIgnored var terminalViewEpochs: [MachineSessionKey: UUID] = [:]
    /// Outstanding `session_terminal_open` request id while the controller is `.opening` (#1641).
    @ObservationIgnored var activeTerminalOpenRequestIDs: [MachineSessionKey: String] = [:]
    /// An abandoned `open` request id after leaving while `.opening`, awaiting `.opened`/`.refused` (#1641).
    @ObservationIgnored var abandonedTerminalOpenRequestIDs: [MachineSessionKey: String] = [:]
    /// Per-session serialized pane write tasks so open/read/close never reorder across actor hops.
    @ObservationIgnored var paneSendTails: [MachineSessionKey: Task<Void, Never>] = [:]
    /// One file download per session while its sheet is open (#1639).
    public internal(set) var fileDownloads: [MachineSessionKey: FileDownloadFlow] = [:]
    /// Per-session direct Claude image attachment status (#1313).
    public internal(set) var imageAttachments: [MachineSessionKey: ImageAttachmentState] = [:]
    @ObservationIgnored var imageAttachmentRuntimes: [MachineSessionKey: SessionImageAttachmentRuntime] = [:]
    @ObservationIgnored var retiredImageCleanupRecordIDs: [MachineSessionKey: Set<UUID>] = [:]
    @ObservationIgnored var retiredImageSlotTasks: [MachineSessionKey: Task<Void, Never>] = [:]
    @ObservationIgnored var rehydratedBlockingImageRecordIDs: Set<UUID> = []
    @ObservationIgnored var activeImageAdmissions: [UUID: ActiveImageAttachmentAdmission] = [:]
    @ObservationIgnored var imageStorageHandle: ImageAttachmentStorageHandle?
    @ObservationIgnored var imageStorageFactory: (() throws -> ImageAttachmentStorageHandle)?
    /// Which routes may carry pane frames. Tests inject another; the app always uses `current`.
    @ObservationIgnored var paneTransportPolicy = PaneTransportPolicy.current
    /// Receives each pane frame instead of the connection, so tests can read what would be sent.
    @ObservationIgnored var paneFrameSender: (@MainActor (String) -> Void)?
    /// The separately saved secure profiles (#1641, J1). Nothing secure is added or saved until
    /// `reconcileSecureProfiles` has read the file; a file that fails validation stays untouched.
    public private(set) var secureProfilesReconciled = false
    public private(set) var secureProfileIssue: String?
    /// True when the secure file failed for a reason only the person can resolve; offer
    /// `setAsideUnreadableSecureProfiles` then (#1641).
    public private(set) var secureProfileRecoveryAvailable = false
    @ObservationIgnored private var secureProfileStore: SecureDirectProfileStore?
    @ObservationIgnored private var secureRevision: UInt64 = 0
    @ObservationIgnored private var secureIncarnationFloor: UInt64 = 0
    @ObservationIgnored private var lastSavedSecureRecords: [SecureDirectProfileRecord]?
    /// A change that has not reached the file yet; retried on the next reconcile or activation.
    @ObservationIgnored private var secureSaveDirty = false
    @ObservationIgnored private var forgottenSecureProfiles: Set<UUID> = []
    @ObservationIgnored private var secureConflicts: Set<UUID> = []
    @ObservationIgnored private var secureConflictIssue: String?
    @ObservationIgnored private var secureReloadAfterConflict = false
    /// The secure entries a shown duplicate refusal names; removing one clears that refusal.
    @ObservationIgnored private var secureDuplicateNotice: (message: String, profiles: Set<UUID>)?
    #if DEBUG
    /// Owned tests only: lets an owned-CA loopback fixture reach the remaining admission checks.
    /// Release builds have no such switch, and a fixture result is never qualification.
    @ObservationIgnored var ownedSecureFixtureAdmissionControl = false
    /// Owned tests only: lets a store without an owned session dial the loopback TLS fixture, to
    /// prove that normal OS trust refuses the owned CA. Release builds have no such switch.
    @ObservationIgnored var ownedLoopbackDialControl = false
    #endif
    @ObservationIgnored private var pairingCoordinator: PairingAttemptCoordinator?
    @ObservationIgnored private var pairingOriginLifetime: UUID?
    @ObservationIgnored private var recoveryCoordinator: MachineRecoveryCoordinator?
    @ObservationIgnored private var recoveryRequestedLifetimes: Set<UUID> = []
    #if DEBUG
    @ObservationIgnored var ownedBeforePairingAdmission: (@MainActor () async -> Void)?
    var ownedPairingCoordinator: PairingAttemptCoordinator? { pairingCoordinator }
    @ObservationIgnored var ownedBeforeRecoveryAdmission: (@MainActor () async -> Void)?
    @ObservationIgnored var ownedBeforeChildSignature: (@Sendable () async throws -> Void)?
    @ObservationIgnored var ownedBeforeParentHello: (@Sendable () async -> Void)?
    @ObservationIgnored var ownedBeforeParentReconnectState: (@Sendable () async -> Void)?
    var ownedRecoveryCoordinator: MachineRecoveryCoordinator? { recoveryCoordinator }
    func ownedConnectionID(_ endpoint: MachineEndpoint) -> ObjectIdentifier? { connections[endpoint].map(ObjectIdentifier.init) }
    func ownedObserveParentHello(_ endpoint: MachineEndpoint, key: Data?) {
        _ = (directParentHelloFences[endpoint] ?? connections[endpoint]?.directParentHelloFence)?.observeHello(key)
    }
    func ownedParentEpoch(_ endpoint: MachineEndpoint) -> UUID? { directParentHelloFences[endpoint]?.snapshot().0 }
    func ownedResetParentHello(_ endpoint: MachineEndpoint) { _ = directParentHelloFences[endpoint]?.reset() }
    private(set) var ownedSessionListReceipts: Set<String> = []
    func ownedRequestSessions(_ endpoint: MachineEndpoint) -> String? { requestSessions(from: endpoint) }
    var ownedSessionRoutes: [MachineSessionKey: MachineEndpoint] { routeBySession }
    var ownedParentRoutes: [MachineEndpoint: MachineEndpoint] { parentByConnection }
    var ownedTerminalRootIDs: [String] { terminalRootStates.keys.map(\.id).sorted() }
    var ownedApprovalPollCount: Int { approvalPollTasks.count }
    /// Every endpoint this Store opened a connection to, in order (owned tests only).
    @ObservationIgnored private(set) var ownedDialedEndpoints: [MachineEndpoint] = []
    @ObservationIgnored private(set) var ownedForegroundRecoveryActivationCount = 0
    func ownedStartApprovalPolling(_ endpoint: MachineEndpoint) { startApprovalPolling(for: endpoint) }
    #endif
    public private(set) var transcriptsBySession: [MachineSessionKey: RemiOrderedTranscript] = [:]
    /// Tracks structured chat for one admitted route generation and its child attachments.
    private struct StructuredChatRouteState {
        let lifetime: UUID
        let connection: UUID
        let controller: StructuredChatController
        var attachments: [String: StructuredChatAttachment] = [:]
        var requestedChildren: Set<String> = []
        var unavailableChildren: Set<String> = []
    }

    private struct StructuredChatReconnect {
        let id = UUID()
        let lifetime: UUID
        let connection: UUID
        let sessionID: String
    }

    private var structuredChatRoutes: [MachineEndpoint: StructuredChatRouteState] = [:]
    private var blockedStructuredChat: [MachineEndpoint: UUID] = [:]
    private var structuredChatReconnects: [MachineEndpoint: StructuredChatReconnect] = [:]
    @ObservationIgnored var structuredChatTimeout: Duration = .seconds(15)

    /// Retained storage is indexed by an immutable profile namespace, never host:port (#1710).
    private var outgoingByGroup: [OutgoingGroupID: OutgoingMessages] = [:]
    @ObservationIgnored private var outgoingLabels: [OutgoingGroupID: (key: MachineSessionKey, machine: String, session: String)] = [:]
    @ObservationIgnored private var outgoingProfileScopes: [UUID: OutgoingProfileScope] = [:]
    @ObservationIgnored private var outgoingAuthenticatedAuthorities: [UUID: Data] = [:]
    /// Only authenticated, still-configured profiles may inherit these namespaces on a route merge.
    @ObservationIgnored private var outgoingConsolidatedScopes: [OutgoingProfileScope: Set<OutgoingProfileScope>] = [:]
    public nonisolated static let outgoingRowLimit = 512
    public nonisolated static let outgoingSessionLimit = 64
    public nonisolated static let outgoingCapacityMessage = "Message outcome storage is full. Open Message outcomes to copy or dismiss retained text. Your draft is still here."

    public var outgoingCount: Int { outgoingByGroup.values.reduce(0) { $0 + $1.items.count } }
    /// The current profiles' conversation snapshots. Earlier or forgotten profiles are history only.
    public var outgoingBySession: [MachineSessionKey: OutgoingMessages] {
        var result: [MachineSessionKey: OutgoingMessages] = [:]
        for machine in machines {
            let scopes = currentOutgoingScopes(for: machine)
            let sessions = Set(outgoingByGroup.keys.filter { scopes.contains($0.profile) }.map(\.sessionID))
            for session in sessions {
                let key = MachineSessionKey(machineID: machine.id, sessionID: session)
                result[key] = OutgoingMessages(retainedItems: outgoingItems(in: scopes, sessionID: session))
            }
        }
        return result
    }
    public var outgoingHistory: [OutgoingMessageGroup] {
        let current = machines.reduce(into: Set<OutgoingProfileScope>()) { $0.formUnion(currentOutgoingScopes(for: $1)) }
        return outgoingByGroup.compactMap { id, messages in
            guard !messages.items.isEmpty, let label = outgoingLabels[id] else { return nil }
            let related = quotaScopes(containing: id.profile)
            let retained = outgoingItems(in: related, sessionID: id.sessionID).count
            return OutgoingMessageGroup(id: id, key: label.key, machineName: label.machine,
                sessionName: label.session, messages: messages.items, isCurrentProfile: current.contains(id.profile),
                remainingSessionCapacity: max(0, OutgoingMessages.limit - retained))
        }.sorted { ($0.messages.first?.createdAt ?? .distantPast) < ($1.messages.first?.createdAt ?? .distantPast) }
    }
    /// A selected conversation reloads when its owning socket becomes ready or reconnects.
    /// The routing table itself is not observable; a task keyed only by session id misses this.
    public private(set) var transcriptRouteGenerations: [MachineSessionKey: UUID] = [:]
    /// Sessions whose transcript has been requested and has not finished arriving (#1602).
    public private(set) var transcriptsLoading: Set<MachineSessionKey> = []
    /// A missing receipt cannot establish delivery. Tests shorten this local display deadline.
    @ObservationIgnored var outgoingUncertaintyDelay: Duration = .seconds(15)
    /// How long a message sent to a daemon that lists `chat_acceptance` reads as in progress
    /// before it is shown as uncertain (#1818). Claude reports a prompt it submits within a
    /// fraction of a second when it is idle, but a message typed while Claude works waits for the
    /// turn to take it, so this is longer than the receipt deadline above. After it the row
    /// carries the same warning as any unconfirmed message, and a later result still clears it.
    /// Tests shorten it.
    public nonisolated static let acceptanceWait: Duration = .seconds(45)
    @ObservationIgnored var outgoingAcceptanceDelay: Duration = MachineStore.acceptanceWait
    /// The socket generation of each direct endpoint whose `hello_ack` listed `chat_acceptance`. A
    /// generation that is no longer current never matches an origin (#1818).
    @ObservationIgnored private var chatAcceptanceGenerations: [MachineEndpoint: UUID] = [:]
    /// The user transcript entries each session's client has received, in arrival order, for matching
    /// an accepted message to its own entry (#1818). Bounded; display reconciliation only.
    @ObservationIgnored private var userArrivals: [MachineSessionKey: UserEntryArrivals] = [:]
    public private(set) var sessionViewsBySession: [MachineSessionKey: [SessionViewMeta]] = [:]
    /// The action of each delegated worker's take-over request in flight (M2), for the disabled
    /// control. The request itself is in `pendingSubagentControls`.
    public private(set) var subagentControlPending: [MachineSessionKey: SubagentControlAction] = [:]
    /// A short, non-blocking message after a refused or uncertain take-over request (M2).
    public private(set) var subagentControlNotices: [MachineSessionKey: String] = [:]
    /// The latest `subagent_attention` each parent session received and the person has not opened (M2).
    public private(set) var subagentAttention: [MachineSessionKey: SubagentAttentionMark] = [:]
    @ObservationIgnored var pendingSubagentControls: [String: PendingSubagentControl] = [:]
    @ObservationIgnored private var subagentControlTimers: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var subagentNoticeTokens: [MachineSessionKey: UUID] = [:]
    /// Counts each change of a worker's delegation fields from a list, ack or push (M2). A result
    /// applies its latch only while the count is the one captured at send, so a late result never
    /// overwrites a newer state.
    @ObservationIgnored private(set) var subagentStateVersions: [MachineSessionKey: Int] = [:]
    @ObservationIgnored var subagentAttentionEvents = SubagentAttentionEventLog()
    /// A take-over request with no result by then reads as uncertain and triggers a fresh read,
    /// never a retry. Tests shorten it.
    @ObservationIgnored var subagentControlTimeout: Duration = .seconds(15)
    #if DEBUG
    /// Stands in for the socket in tests: the authenticated socket a request is fenced to, and the
    /// requests it would have written, so tests drive the real state path without a socket.
    @ObservationIgnored var ownedSubagentSocket: UUID?
    @ObservationIgnored var ownedSubagentRequests: [SubagentControlRequestMessage] = []
    /// Every fresh read the take-over path asked for.
    @ObservationIgnored var ownedSubagentRefreshes: [MachineSessionKey] = []
    #endif
    public private(set) var recentRepositoriesByMachine: [String: [RecentRepository]] = [:]
    /// The profile each session is known to run in (#1788), from the machine's current census,
    /// or from its create result or attach until a census lists it. Never from a guess.
    public private(set) var sessionProfileRecords: [MachineSessionKey: SessionProfileRecord] = [:]
    /// Per machine (`MachineState.id`): whether a profile other than the default is shared.
    public private(set) var accountProfileSharing: [String: AccountProfileSharing] = [:]
    /// The socket generation and admission whose `hello_ack` set each route's `helloAck` (#1788).
    /// A new admission on the same connection (a reconnect) gets a new id, so a lookup or create
    /// bound to the old one can never match.
    @ObservationIgnored var profileAdmissions: [MachineEndpoint: AccountProfileAdmission] = [:]
    @ObservationIgnored var pendingProfileLookups: [String: PendingAccountProfileLookup] = [:]
    @ObservationIgnored var pendingProfileCreates: [String: PendingAccountProfileCreate] = [:]
    /// Bounded waits for a lookup and a profile create. Tests shorten them.
    @ObservationIgnored var profileLookupTimeout: Duration = .seconds(15)
    /// Longer than the hub's 60-second git deadline for a new worktree, so a slow create is not
    /// reported uncertain while the hub is still working on it.
    @ObservationIgnored var profileCreateTimeout: Duration = .seconds(90)
    /// Profile creates that ended uncertain (timed out or lost), so a late reply is attributed to
    /// that create: it never raises the legacy banner and never reports a second success.
    @ObservationIgnored var uncertainProfileCreates: [String: AccountProfileRoute] = [:]
    @ObservationIgnored var uncertainProfileCreateOrder: [String] = []
    /// How many uncertain create ids are kept; the oldest is forgotten first. Tests shrink it.
    @ObservationIgnored var uncertainProfileCreateLimit = 64
    /// Machines (`MachineState.id`) with a profile create that may have started a session the
    /// person has not checked yet. Kept here, not in a sheet, so a reopened sheet starts blocked;
    /// cleared by the acknowledgment, a new admission, or removing the machine.
    public private(set) var uncertainProfileCreateMachines: Set<String> = []
    #if DEBUG
    /// Receives each profile lookup and create frame instead of the connection, and answers what
    /// the socket did with it, so tests drive the real state path without a socket.
    @ObservationIgnored var profileFrameSender: (@MainActor (Data) -> RemiConnection.ChatSendResult)?
    #endif
    public private(set) var latestError: ErrorMessage? {
        didSet { if latestError == nil { latestErrorScope = nil } }
    }
    /// The machine whose socket sent `latestError`, so removing that machine withdraws it (#1641).
    @ObservationIgnored private var latestErrorScope: (lifetime: UUID, route: MachineEndpoint)?
    public private(set) var latestOperationError: String?
    /// Identifies the transient error on screen, so its timer clears that one and not a newer one.
    private var transientOperationErrorToken = UUID()
    public private(set) var latestOperationNotice: String?
    public private(set) var resumedSessionDestination: ResumedSessionDestination?
    public private(set) var resumingSessions: Set<ResumeSessionKey> = []
    public private(set) var resumeErrorsBySession: [ResumeSessionKey: String] = [:]
    public private(set) var recentlyResolvedQuestions: [ResolvedQuestionRecord] = []
    public private(set) var verifiedRelayNotification: VerifiedPushNotification?
    public private(set) var relayNotificationNotice: String?
    public private(set) var relayNotificationBusy = false
    public private(set) var lastRelayAnswerOutcome: String?
    public private(set) var pairedNotificationStates: [String: PairedNotificationState] = [:]
    /// The one push registration in flight per machine. Every trigger (an explicit Enable,
    /// the automatic refresh, a token, preference, READY or admission callback) runs under
    /// it, so no two `secure_push_register_request`s for one machine overlap and a newer
    /// request never supersedes an explicit `renewExpired` one on the host.
    @ObservationIgnored private var notificationAttempts: [String: UUID] = [:] {
        didSet {
            for host in oldValue.keys where notificationAttempts[host] == nil {
                for waiter in notificationAttemptWaiters.removeValue(forKey: host) ?? [] { waiter.resume() }
            }
        }
    }
    @ObservationIgnored private var notificationAttemptWaiters: [String: [CheckedContinuation<Void, Never>]] = [:]
    /// Each machine's Enable epoch. Revoke and Forget move it, so an Enable that queued
    /// behind an in-flight registration cannot reinstall trust once it wakes after them.
    @ObservationIgnored private var notificationEnableEpochs: [String: UUID] = [:]
    /// The latest token, preference or READY refresh waiting for a machine's attempt; newer
    /// triggers replace an older one rather than queueing another request.
    @ObservationIgnored private var queuedRelayRefreshes: [String: (endpoint: MachineEndpoint, generation: UUID)] = [:]
    /// An explicit relay Enable waiting for its socket's authenticated `.connected`. Trust is
    /// never committed at READY, before the application Hello, for such an Enable.
    @ObservationIgnored private var pendingRelayEnables: [MachineEndpoint: (generation: UUID, continueAfterInactivity: Bool,
                                                                          intent: NotificationEnableIntent)] = [:]
    /// The socket generation each route is currently admitted on, and the admission epoch:
    /// a new value each time a socket completes authenticated admission, including a
    /// reconnect inside the same `RemiConnection` (which keeps its generation).
    @ObservationIgnored private var admittedSockets: [MachineEndpoint: UUID] = [:]
    @ObservationIgnored private var notificationAdmissions: [MachineEndpoint: Int] = [:]
    @ObservationIgnored private var notificationAdmissionCounter = 0
    #if DEBUG
    /// Counts the direct registrations that reached the host-capability check.
    @ObservationIgnored var ownedPairedNotificationAttemptCount = 0
    /// Observes each relay registration request just before its exchange, under the attempt.
    @ObservationIgnored var ownedBeforeRelayRegisterExchange: (@MainActor (RelayPushRequest) async -> Void)?
    /// Runs at the start of each direct registration attempt, under the attempt, before any check.
    @ObservationIgnored var ownedBeforePairedNotificationExchange: (@MainActor () async -> Void)?
    /// Stands in for the host's `notification_host_response` bytes (decoded strictly) in place of
    /// the socket round trip, as an HTTP response fixture would; it runs where the attempt awaits
    /// the live handshake key, so a test can change the inputs during that await.
    @ObservationIgnored var ownedPairedNotificationHostResponse: (@MainActor () async -> Data)?
    #endif
    @ObservationIgnored private let pushStore: RemiPushStore?
    @ObservationIgnored private var pushTrustIntents: Set<MachineEndpoint> = []
    @ObservationIgnored private var pushRenewalIntents: Set<MachineEndpoint> = []
    @ObservationIgnored private var pushEnabled: Set<String> = []
    @ObservationIgnored private var suspendedRelayRooms: Set<Data> = []
    @ObservationIgnored private var tokenRegistration: (token: String, environment: String)?
    @ObservationIgnored private(set) var notificationPreferences = NativeNotificationPreferences()
    /// Moves each time the APNs token or the notification preferences change, the inputs every
    /// registration carries. A coordinator snapshots it before an attempt and records that
    /// attempt's result in its backoff only while it is unchanged: a change resets the backoff
    /// for the new inputs, and a stale attempt's failure must not park them again.
    @ObservationIgnored private(set) var notificationInputsGeneration = 0
    /// Set by the coordinator that owns OS permission and the per-host backoff
    /// (`NativeRelayNotifications`). A token, preference, READY or admission refresh of an
    /// enabled relay route asks it first and is skipped when it returns nil; the closure it
    /// returns runs after the attempt, so the coordinator records it. An explicit Enable never
    /// asks. Nil (a store with no coordinator) admits every refresh.
    @ObservationIgnored var automaticRelayRefreshAdmission: (@MainActor (MachineEndpoint) -> (@MainActor () -> Void)?)?
    @ObservationIgnored private let registrationEpoch = RelayRegistrationEpoch()
    @ObservationIgnored private let answerEpoch = RelayRegistrationEpoch()
    @ObservationIgnored private let presentationEpoch = RelayRegistrationEpoch()
    @ObservationIgnored private var running = false
    #if DEBUG
    @ObservationIgnored private var ownedTestSession: URLSession?
    @ObservationIgnored var ownedBeforeNativeSend: (@Sendable (NativeAnswerProof) async throws -> Void)?
    @ObservationIgnored var ownedBeforeNativeH2: (@Sendable () async throws -> Void)?
    @ObservationIgnored var ownedBeforeNativeSignature: (@Sendable () throws -> Void)?
    #endif

    @ObservationIgnored private let identity: ClientIdentity
    @ObservationIgnored private let clientVersion: String
    @ObservationIgnored private let clientId: String
    @ObservationIgnored var connections: [MachineEndpoint: RemiConnection] = [:]
    /// Bounded retries for machines waiting for local approval (#1599); see ApprovalPollPolicy.
    @ObservationIgnored private var approvalPollTasks: [MachineEndpoint: Task<Void, Never>] = [:]
    /// Injectable so tests can use a short interval; production always uses the standard policy.
    @ObservationIgnored var approvalPollPolicy = ApprovalPollPolicy.standard
    private struct DirectParentAuthority {
        let generation: UUID
        let lifetime: UUID
        let key: String
    }
    private struct DirectChildOwner {
        let parent: MachineEndpoint
        let parentGeneration: UUID
        let lifetime: UUID
        let key: String?
        let parentEpoch: UUID?
        let signingFence: DirectChildSigningFence
    }
    private struct DeferredDirectChild {
        let epoch: UUID
        let lifetime: UUID
        let resumeRequestID: String?
    }
    @ObservationIgnored private var directParentAuthorities: [MachineEndpoint: DirectParentAuthority] = [:]
    @ObservationIgnored private var directChildOwners: [MachineEndpoint: DirectChildOwner] = [:]
    @ObservationIgnored private var directParentHelloFences: [MachineEndpoint: DirectParentHelloFence] = [:]
    @ObservationIgnored private var deferredDirectChildren: [MachineEndpoint: [MachineEndpoint: DeferredDirectChild]] = [:]
    @ObservationIgnored private(set) var connectionGenerations: [MachineEndpoint: UUID] = [:] {
        didSet {
            // Retire signers synchronously, before the asynchronous socket stop.
            for (route, oldGeneration) in oldValue where connectionGenerations[route] != oldGeneration {
                loseStructuredChatTransport(route)
                if structuredChatReconnects[route]?.connection == oldGeneration { structuredChatReconnects[route] = nil }
                // A take-over request on the replaced connection lost its route (M2).
                for (requestID, pending) in pendingSubagentControls
                where pending.endpoint == route && pending.generation == oldGeneration {
                    finishSubagentControl(requestID, outcome: .uncertain, humanActive: nil)
                }
                if helloAcksByEndpoint[route]?.generation == oldGeneration {
                    helloAcksByEndpoint[route] = nil
                }
                directParentAuthorities[route] = nil
                directParentHelloFences[route] = nil
                if let deferred = deferredDirectChildren.removeValue(forKey: route) {
                    for child in deferred.keys {
                        if let request = resumeRequestByChild[child] {
                            finishResume(requestID: request, error: "The machine connection changed. Check the session before resuming again.")
                        }
                    }
                }
                let retired = directChildOwners.filter {
                    $0.key == route || ($0.value.parent == route && $0.value.parentGeneration == oldGeneration)
                }
                for (child, owner) in retired {
                    owner.signingFence.retire()
                    directChildOwners[child] = nil
                    helloAcksByEndpoint[child] = nil
                }
            }
        }
    }
    @ObservationIgnored private var relayPairingContexts: [MachineEndpoint: (Data, UInt64?)] = [:]
    @ObservationIgnored private var parentByConnection: [MachineEndpoint: MachineEndpoint] = [:]
    @ObservationIgnored private var connectedRoutes: Set<MachineEndpoint> = []
    @ObservationIgnored private var failedDirectRoutes: Set<MachineEndpoint> = []
    @ObservationIgnored private var terminalRootStates: [MachineEndpoint: RemiConnectionState] = [:]
    @ObservationIgnored private var failedChildConnections: Set<MachineEndpoint> = []
    @ObservationIgnored var routeBySession: [MachineSessionKey: MachineEndpoint] = [:]
    /// One timer per loading key, so a repeat load replaces the older timer instead of being cut
    /// short by it. The request id says which request the timer and a failure belong to.
    @ObservationIgnored private var transcriptLoadTimers: [MachineSessionKey: (requestID: String, task: Task<Void, Never>)] = [:]
    @ObservationIgnored private var transcriptKeyByRequest: [String: MachineSessionKey] = [:]
    /// History arriving for a load in progress. It is published once, when the load ends, so
    /// replaying a long conversation is one UI update and not one per message. This holds for a
    /// refresh of an already-shown transcript too: live entries wait for the load to end, and a
    /// lost completion ends at the load timeout.
    @ObservationIgnored private var transcriptStaging: [MachineSessionKey: RemiOrderedTranscript] = [:]
    /// The connection generation a live session's transcript was completely loaded on. Only a
    /// session of the machine's own daemon (listed with source "daemon") is recorded: the daemon
    /// sends that session's new entries to every connected client, so the kept text stays current
    /// while the connection lives. Any other id (a subagent, an ended session) is read once from
    /// disk with no live entries after it, so it is never recorded and is reloaded each time.
    @ObservationIgnored private var transcriptLoadedOn: [MachineSessionKey: UUID] = [:]
    /// The connection generation a load in flight was sent on. A load that started on a
    /// generation that has since been replaced will never complete, so it does not block a new one.
    @ObservationIgnored private var transcriptLoadStartedOn: [MachineSessionKey: UUID] = [:]
    /// Open session (and optional subagent view) placed at the head of `warmActiveTranscripts`.
    @ObservationIgnored private var prioritizedTranscripts: [(machineID: String, sessionID: String)] = []
    /// Prioritized `(key, generation)` pairs already warmed under the current priority selection,
    /// so non-live targets (subagent or ended sessions) do not re-fire on unrelated updates.
    @ObservationIgnored private var warmedPrioritizedTargets: [MachineSessionKey: UUID] = [:]
    /// How long a load may run without a completion; tests shorten it.
    @ObservationIgnored var transcriptLoadTimeoutOverride: Duration?
    @ObservationIgnored var sessionByKillRequest: [String: MachineSessionKey] = [:]
    @ObservationIgnored private var resumeAttemptsByRequest: [String: ResumeAttempt] = [:]
    @ObservationIgnored private var resumeRequestByChild: [MachineEndpoint: String] = [:]
    @ObservationIgnored private var resumeTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var resolvedQuestionRemovalTasks: [String: Task<Void, Never>] = [:]
    private var pendingRelayIDs: Set<String> = []
    @ObservationIgnored private var pendingAnswers: [String: PendingAnswer] = [:]
    @ObservationIgnored private var localNotificationAnswers: Set<RemiNavigationDestination> = []
    #if DEBUG
    /// Replaces a route's connection generation, as a reconnect does.
    func ownedReplaceConnectionGeneration(_ route: MachineEndpoint) { connectionGenerations[route] = UUID() }
    /// Registers a session connection under its machine's route, as a hub's `daemonPorts` do.
    @discardableResult
    func ownedAdoptChild(_ child: MachineEndpoint, parent: MachineEndpoint) -> UUID {
        let generation = UUID()
        connectionGenerations[child] = generation
        parentByConnection[child] = parent
        return generation
    }
    func ownedTranscriptStagingIdentity(for key: MachineSessionKey) -> ObjectIdentifier? {
        transcriptStaging[key].map(ObjectIdentifier.init)
    }
    var ownedTranscriptLoadTimerCount: Int { transcriptLoadTimers.count }
    var ownedTranscriptKeyByRequestCount: Int { transcriptKeyByRequest.count }
    var ownedTranscriptLoadStartedOnCount: Int { transcriptLoadStartedOn.count }
    var ownedTranscriptLoadedOnCount: Int { transcriptLoadedOn.count }
    var ownedDirectParentAuthorityCount: Int { directParentAuthorities.count }
    var ownedDirectParentHelloFenceCount: Int { directParentHelloFences.count }
    var ownedDirectChildOwnerCount: Int { directChildOwners.count }
    var ownedDeferredDirectChildrenCount: Int { deferredDirectChildren.count }
    func ownedChildSigningFence(for child: MachineEndpoint) -> DirectChildSigningFence? {
        directChildOwners[child]?.signingFence
    }
    /// Replaces the wire send of a transcript request, so a timer test does not depend on a live hub.
    @ObservationIgnored var ownedTranscriptSend: (@MainActor (TranscriptLoadRequestMessage) async throws -> Void)?
    @ObservationIgnored var ownedBeforeLocalAnswerSend: (@Sendable () async throws -> Void)?
    @ObservationIgnored var ownedSuppressConnectionStart = false
    #endif
    @ObservationIgnored private var answerTimeoutTasks: [String: Task<Void, Never>] = [:]

    /// Pending relay pairings are not durable trust. Both app roots save this list after READY.
    /// Legacy routes only. A secure profile is saved in `SecureDirectProfileStore` (#1641).
    public var persistableEndpoints: [MachineEndpoint] {
        machines.filter { !$0.isSecureProfile }.flatMap(\.routes).filter { !pendingRelayIDs.contains($0.id) && !$0.secure }
    }

    /// Routes that may hold a push registration: direct, Secure Direct (`wss://`) and
    /// relay routes, but not a relay pairing still waiting for its first READY.
    /// Unlike `persistableEndpoints`, this is not a save list (#1641).
    public var notificationEligibleEndpoints: [MachineEndpoint] {
        machines.flatMap(\.routingRoutes).filter { !pendingRelayIDs.contains($0.id) }
    }

    /// The route's authenticated admission epoch, or nil before its first admission. A new
    /// value means a socket completed admission again (`.connected` after `hello_ack`), even
    /// on the same `RemiConnection`, so a host may have become push capable.
    public func notificationAdmissionEpoch(for endpoint: MachineEndpoint) -> Int? {
        notificationAdmissions[endpoint]
    }

    private func noteNotificationAdmission(_ endpoint: MachineEndpoint, generation: UUID) {
        guard admittedSockets[endpoint] != generation else { return }
        admittedSockets[endpoint] = generation
        notificationAdmissionCounter += 1
        notificationAdmissions[endpoint] = notificationAdmissionCounter
    }

    /// Waits until no push registration for this machine is in flight. The caller then
    /// starts its own attempt before its next suspension point.
    private func waitForNotificationAttempt(host: String) async {
        while notificationAttempts[host] != nil {
            await withCheckedContinuation { notificationAttemptWaiters[host, default: []].append($0) }
        }
    }

    /// Legacy profiles only: the legacy writer never receives a secure profile, so no app,
    /// current or older, can save one back as plain `ws://` (#1641, J1).
    public var persistableProfiles: [MachineRouteProfile] {
        machines.filter { !$0.isSecureProfile }.map { machine in
            MachineRouteProfile(
                machineID: machine.durableMachineID,
                routes: machine.routes.filter { !pendingRelayIDs.contains($0.id) },
                displayName: machine.usesConfiguredDisplayName ? machine.displayName : nil,
                connectionPreference: machine.connectionPreference,
                machinePublicKey: machine.durableMachinePublicKey, navigationID: machine.id
            )
        }.filter { !$0.routes.isEmpty }
    }

    public var publicIdentity: PublicClientIdentity { identity.publicIdentity }

    #if DEBUG
    func useOwnedTestSession(_ session: URLSession) { ownedTestSession = session }
    var ownedPendingAnswerCount: Int { pendingAnswers.count }
    var ownedResumeRequestIDs: [String] { Array(resumeAttemptsByRequest.keys) }
    var ownedConnectionMachineIDs: [MachineEndpoint: String] { connections.compactMapValues(\.ownedExpectedMachineID) }
    #endif

    private func commitPushReady(_ endpoint: MachineEndpoint, connection: UUID,
                                 explicit: Bool, ledgerGeneration: Int64?) throws {
        guard connectionGenerations[endpoint] == connection else { throw RemiPushError.changed }
        guard let pushStore, let pin = endpoint.relayPin else { return }
        try identity.validateForSigning()
        let machine = try RelayCrypto.unb64(pin.machinePublicKey), room = RelayCrypto.room(machine)
        if explicit {
            guard pushTrustIntents.contains(endpoint), let ledgerGeneration else { throw RemiPushError.changed }
            try commitRelayPushTrust(pin, ledgerGeneration: ledgerGeneration)
            pushTrustIntents.remove(endpoint)
        } else if let trust = try pushStore.machine(room: room) {
            guard trust.authority == identity.pushAuthority, trust.machinePublicKey == machine,
                  Data(trust.relayURL.utf8) == Data(pin.relayURL.utf8) else { throw RemiPushError.changed }
        }
        // A public UserDefaults hint with absent SQLite trust remains only a hint.
    }

    /// Installs full relay push trust for a pin whose socket has authenticated the
    /// pinned machine key. Callers own that proof (READY, or a connected socket).
    private func commitRelayPushTrust(_ pin: RelayMachinePin, ledgerGeneration: Int64) throws {
        guard let pushStore else { throw RemiPushError.unavailable }
        try identity.validateForSigning()
        guard try pushStore.generation() == ledgerGeneration else { throw RemiPushError.changed }
        let machine = try RelayCrypto.unb64(pin.machinePublicKey), room = RelayCrypto.room(machine)
        var generation = ledgerGeneration
        if try pushStore.authority() != identity.pushAuthority {
            let lease = try pushStore.acquireIdentityMutation(); defer { lease.release() }
            guard try pushStore.generation() == generation else { throw RemiPushError.changed }
            try identity.validateForSigning()
            generation = try lease.invalidate()
            try lease.install(identity.pushAuthority, generation: generation)
        }
        guard var origin = URLComponents(string: pin.relayURL), origin.scheme == "wss" else { throw RemiPushError.invalid }
        origin.scheme = "https"; origin.path = ""
        if origin.port == 443 { origin.port = nil }
        guard let audience = origin.string else { throw RemiPushError.invalid }
        try pushStore.commitMachine(room: room, machinePublicKey: machine, origin: audience,
            relayURL: pin.relayURL, authority: identity.pushAuthority, generation: generation)
    }

    /// The one push subscription entry point for a paired route. A direct or Secure
    /// Direct route bootstraps through `notification_host_request` on its
    /// authenticated socket and registers on a one-shot relay channel; a relay route
    /// registers on its active, pin-verified socket and never replaces it.
    ///
    /// The automatic refresh passes `waitForInFlight: false` and skips a machine whose
    /// registration is in flight; an explicit Enable, Retry or Continue waits for it and
    /// then runs, so its `continue` is never dropped or raced.
    ///
    /// Returns the token-and-preferences generation (`notificationInputsGeneration`) this request
    /// registered with, read when it started after any wait, or nil when it did not run.
    @discardableResult
    public func ensurePushSubscription(for endpoint: MachineEndpoint, continueAfterInactivity: Bool = false,
                                       waitForInFlight: Bool = false) async -> Int? {
        await subscribe(endpoint, continueAfterInactivity: continueAfterInactivity,
                        waitForInFlight: waitForInFlight, announce: false)
    }

    @discardableResult
    private func subscribe(_ endpoint: MachineEndpoint, continueAfterInactivity: Bool,
                           waitForInFlight: Bool, announce: Bool, intent: NotificationEnableIntent? = nil) async -> Int? {
        guard let intent = intent ?? notificationEnableIntent(for: endpoint) else { return nil }
        if waitForInFlight { await waitForNotificationAttempt(host: intent.host) }
        // A Revoke or Forget that ran while this request waited supersedes it.
        guard notificationEnableIntentHolds(intent, for: endpoint) else { return nil }
        // Read after the wait: inputs that changed while it queued are the ones it carries.
        let inputs = notificationInputsGeneration
        let fence: @MainActor () -> Bool = { [weak self] in
            self?.notificationEnableIntentHolds(intent, for: endpoint) == true
        }
        if endpoint.relayPin == nil {
            await registerPairedNotifications(on: endpoint, continueAfterInactivity: continueAfterInactivity,
                                              enableFence: fence)
        } else {
            await registerRelaySubscription(on: endpoint, continueAfterInactivity: continueAfterInactivity,
                                            announce: announce, enableFence: fence)
        }
        return inputs
    }

    /// A subscription request's machine, pairing and Enable epoch, captured when it is made.
    private struct NotificationEnableIntent {
        let host: String
        let pairing: UUID
        let epoch: UUID
    }

    private func notificationEnableIntent(for endpoint: MachineEndpoint) -> NotificationEnableIntent? {
        guard let index = machineIndex(containing: endpoint) else { return nil }
        let host = machines[index].id
        let epoch = notificationEnableEpochs[host] ?? UUID()
        notificationEnableEpochs[host] = epoch
        return .init(host: host, pairing: machines[index].pairingLifetime, epoch: epoch)
    }

    private func notificationEnableIntentHolds(_ intent: NotificationEnableIntent, for endpoint: MachineEndpoint) -> Bool {
        guard !Task.isCancelled, notificationEnableEpochs[intent.host] == intent.epoch,
              let index = machineIndex(containing: endpoint) else { return false }
        return machines[index].id == intent.host && machines[index].pairingLifetime == intent.pairing
    }

    /// Supersedes every subscription request made for this machine so far.
    private func supersedeNotificationEnables(host: String) {
        notificationEnableEpochs[host] = UUID()
    }

    /// A token, preference, READY or admission trigger for an enabled relay route. It
    /// runs under the machine's attempt, after any registration already in flight.
    private func refreshRelayRegistration(on endpoint: MachineEndpoint, generation: UUID) async {
        guard endpoint.relayPin != nil, pushEnabled.contains(endpoint.id),
              let index = machineIndex(containing: endpoint) else { return }
        let host = machines[index].id
        let alreadyQueued = queuedRelayRefreshes[host] != nil
        queuedRelayRefreshes[host] = (endpoint, generation)
        guard !alreadyQueued else { return }
        await waitForNotificationAttempt(host: host)
        guard let queued = queuedRelayRefreshes.removeValue(forKey: host),
              machineIndex(containing: queued.endpoint).map({ machines[$0].id }) == host else { return }
        var finished: (@MainActor () -> Void)?
        if let admit = automaticRelayRefreshAdmission {
            guard let admitted = admit(queued.endpoint) else { return }
            finished = admitted
        }
        let attempt = UUID()
        notificationAttempts[host] = attempt
        defer { if notificationAttempts[host] == attempt { notificationAttempts[host] = nil } }
        // Automatic: the per-machine state carries the result, never a banner.
        await registerRelayToken(on: queued.endpoint, generation: queued.generation, announce: false)
        finished?()
    }

    private func registerRelaySubscription(on endpoint: MachineEndpoint, continueAfterInactivity: Bool,
                                           announce: Bool, enableFence: @MainActor () -> Bool) async {
        guard let index = machineIndex(containing: endpoint), let pushStore, let pin = endpoint.relayPin,
              machines[index].endpoint == endpoint, machines[index].status == .connected,
              !pendingRelayIDs.contains(endpoint.id), connections[endpoint] != nil,
              let generation = connectionGenerations[endpoint], tokenRegistration != nil else { return }
        let host = machines[index].id, pairing = machines[index].pairingLifetime
        guard notificationAttempts[host] == nil, enableFence() else { return }
        let attempt = UUID()
        notificationAttempts[host] = attempt; pairedNotificationStates[host] = .registering
        defer {
            if notificationAttempts[host] == attempt {
                notificationAttempts[host] = nil
                if pairedNotificationStates[host] == .registering,
                   machines.contains(where: { $0.id == host && $0.pairingLifetime == pairing }) {
                    pairedNotificationStates[host] = .failed
                }
            }
        }
        do {
            let room = RelayCrypto.room(try RelayCrypto.unb64(pin.machinePublicKey))
            if try pushStore.machine(room: room) == nil {
                // Revoke forgot this machine's push trust. The socket is still the
                // authenticated pinned machine, so trust is reinstalled here without
                // reconnecting, under the same fences as the READY commit.
                let ledgerGeneration = try pushStore.generation()
                guard connectionGenerations[endpoint] == generation, connections[endpoint] != nil,
                      !pendingRelayIDs.contains(endpoint.id), enableFence() else { throw RemiPushError.changed }
                try commitRelayPushTrust(pin, ledgerGeneration: ledgerGeneration)
            }
        } catch {
            pairedNotificationStates[host] = .failed
            return
        }
        // Checked again right before registering, under the attempt this request holds.
        guard enableFence() else { return }
        if continueAfterInactivity { pushRenewalIntents.insert(endpoint) }
        pushEnabled.insert(endpoint.id)
        // The per-machine state carries the result; only an explicit Enable announces it.
        await registerRelayToken(on: endpoint, generation: generation, announce: announce)
    }

    /// An explicit relay Enable. On an authenticated, connected socket it registers there.
    /// Otherwise it reconnects and records the Enable for that socket: trust is committed
    /// only once the socket reaches authenticated `.connected` (after `hello_ack`), never
    /// at READY, so a relay that drops while the app waits for APNs cannot install trust
    /// before the application Hello.
    public func enableRelayNotifications(on endpoint: MachineEndpoint) async {
        guard pushStore != nil, let pin = endpoint.relayPin, !pendingRelayIDs.contains(endpoint.id),
              let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
              !suspendedRelayRooms.contains(room) else {
            relayNotificationNotice = "Finish pairing before enabling relay notifications."; return
        }
        let continueAfterInactivity = pairedNotificationState(for: endpoint) == .renewalRequired
        guard let enableIntent = notificationEnableIntent(for: endpoint) else { return }
        if let generation = connectionGenerations[endpoint], connections[endpoint] != nil,
           admittedSockets[endpoint] == generation,
           machines.contains(where: { $0.endpoint == endpoint && $0.status == .connected }) {
            await subscribe(endpoint, continueAfterInactivity: continueAfterInactivity,
                            waitForInFlight: true, announce: true, intent: enableIntent)
            return
        }
        let intent = UUID()
        pendingRelayEnables[endpoint] = nil
        connectionGenerations[endpoint] = intent
        let foreground = connections.removeValue(forKey: endpoint)
        parentByConnection[endpoint] = nil
        await foreground?.stop()
        guard connectionGenerations[endpoint] == intent, machines.contains(where: { $0.endpoint == endpoint }) else { return }
        relayNotificationNotice = "Authenticating the relay before enabling notifications."
        connect(endpoint, parent: endpoint)
        if let generation = connectionGenerations[endpoint], generation != intent {
            pendingRelayEnables[endpoint] = (generation, continueAfterInactivity, enableIntent)
        }
    }

    /// Runs a recorded explicit Enable once its own socket completed authenticated admission.
    private func resumePendingRelayEnable(_ endpoint: MachineEndpoint, generation: UUID) {
        guard let pending = pendingRelayEnables[endpoint], pending.generation == generation else { return }
        pendingRelayEnables[endpoint] = nil
        Task { [weak self] in
            await self?.subscribe(endpoint, continueAfterInactivity: pending.continueAfterInactivity,
                                  waitForInFlight: true, announce: true, intent: pending.intent)
        }
    }

    public func pairedNotificationState(for endpoint: MachineEndpoint) -> PairedNotificationState? {
        guard let index = machineIndex(containing: endpoint) else { return nil }
        return pairedNotificationStates[machines[index].id]
    }

    /// The machine (host) a route belongs to, as the notification backoff keys it.
    func notificationHostID(for endpoint: MachineEndpoint) -> String? {
        machineIndex(containing: endpoint).map { machines[$0].id }
    }

    /// Whether a registration is in flight for the route's machine. The automatic refresh
    /// skips such a machine without counting an attempt.
    func notificationAttemptInFlight(for endpoint: MachineEndpoint) -> Bool {
        guard let host = notificationHostID(for: endpoint) else { return false }
        return notificationAttempts[host] != nil
    }

    /// Current direct authentication bootstraps a separate notification-only route (#1680).
    public func registerPairedNotifications(on endpoint: MachineEndpoint, continueAfterInactivity: Bool = false) async {
        await registerPairedNotifications(on: endpoint, continueAfterInactivity: continueAfterInactivity, enableFence: { true })
    }

    private func registerPairedNotifications(on endpoint: MachineEndpoint, continueAfterInactivity: Bool,
                                             enableFence: @escaping @MainActor () -> Bool) async {
        guard let index = machineIndex(containing: endpoint), let pushStore,
              machines[index].endpoint == endpoint, endpoint.relayPin == nil,
              machines[index].status == .connected,
              let connection = connections[endpoint], let generation = connectionGenerations[endpoint],
              let tokenRegistration else { return }
        let host = machines[index].id, pairing = machines[index].pairingLifetime
        guard notificationAttempts[host] == nil else { return }
        #if DEBUG
        ownedPairedNotificationAttemptCount += 1
        #endif
        guard machines[index].capabilities.contains("notifications") else {
            pairedNotificationStates[host] = .unsupported; return
        }
        let attempt = UUID()
        // The token and preferences this attempt carries. A change while it runs makes its
        // failure stale: it must not publish `.failed` over the state the new inputs start from.
        let inputs = notificationInputsGeneration
        let prior = pairedNotificationStates[host].flatMap { $0 == .registering ? nil : $0 }
        notificationAttempts[host] = attempt; pairedNotificationStates[host] = .registering
        defer {
            if notificationAttempts[host] == attempt {
                notificationAttempts[host] = nil
                if pairedNotificationStates[host] == .registering,
                   machines.contains(where: { $0.id == host && $0.pairingLifetime == pairing }) {
                    pairedNotificationStates[host] = notificationInputsGeneration == inputs ? .failed : prior
                }
            }
        }
        let epochStore = registrationEpoch, epoch = registrationEpoch.capture(), identity = identity
        let ledgerGeneration = try? pushStore.generation()
        let validate: @Sendable () throws -> Void = {
            try identity.validateForSigning()
            guard !Task.isCancelled, epochStore.matches(epoch), let ledgerGeneration,
                  try pushStore.generation() == ledgerGeneration else { throw RemiPushError.changed }
        }
        func current() -> Bool {
            guard let found = machineIndex(containing: endpoint) else { return false }
            return notificationAttempts[host] == attempt && connectionGenerations[endpoint] == generation && connections[endpoint] === connection &&
                machines[found].id == host && machines[found].pairingLifetime == pairing && running && enableFence()
        }
        do {
            #if DEBUG
            if let observe = ownedBeforePairedNotificationExchange { await observe() }
            #endif
            try validate()
            let (key, validateConnection, status) = try await exchangeNotificationHost(connection,
                continueAfterInactivity: continueAfterInactivity, validate: validate, current: current)
            guard status.success else {
                // The token or preferences changed while the host answered: a stale refusal
                // leaves the result to the deferred restore instead of publishing it.
                guard notificationInputsGeneration == inputs else { throw RemiPushError.changed }
                pairedNotificationStates[host] = status.error == "HOST_SETUP_REQUIRED" ? .hostSetupRequired :
                    status.error == "UNSUPPORTED" ? .unsupported : .failed
                return
            }
            if status.state == "renewal_required" { pairedNotificationStates[host] = .renewalRequired; return }
            guard let route = status.relayUrl, let ledgerGeneration else { throw RemiPushError.invalid }
            let pin = try RelayMachinePin(relayURL: route, machinePublicKey: RelayCrypto.b64(key))
            let room = RelayCrypto.room(key)
            var origin = URLComponents(string: route)
            origin?.scheme = "https"
            guard let audience = origin?.string else { throw RemiPushError.invalid }
            try validate()
            guard current() else { throw RemiPushError.changed }
            try pushStore.commitNotificationMachine(room: room, machinePublicKey: key, origin: audience,
                relayURL: route, authority: identity.pushAuthority, generation: ledgerGeneration)
            guard let trust = try pushStore.machine(room: room) else { throw RemiPushError.changed }
            let registered = try await PairedNotificationRegistration.register(pin: pin, identity: identity,
                pushStore: pushStore, token: tokenRegistration.token, environment: tokenRegistration.environment,
                renewExpired: continueAfterInactivity, pushPreferences: notificationPreferences, validate: {
                    try validate()
                    try validateConnection()
                    guard try pushStore.machine(room: room) == trust else { throw RemiPushError.changed }
                }, ownedSession: notificationOwnedSession)
            try validate()
            guard current() else { throw RemiPushError.changed }
            pairedNotificationStates[host] = .pushRegistration(success: registered.success, error: registered.error)
        } catch {
            // A stale attempt leaves the result to the deferred restore above.
            if current(), notificationInputsGeneration == inputs { pairedNotificationStates[host] = .failed }
        }
    }

    /// The `notification_host_request` round trip on the authenticated direct socket, ending
    /// with the live handshake key the response is bound to.
    private func exchangeNotificationHost(_ connection: RemiConnection, continueAfterInactivity: Bool,
                                          validate: @escaping @Sendable () throws -> Void,
                                          current: () -> Bool) async throws
        -> (Data, @Sendable () throws -> Void, NotificationHostResponse) {
        #if DEBUG
        if let respond = ownedPairedNotificationHostResponse {
            let bytes = await respond()
            guard current() else { throw RemiPushError.changed }
            return (Data(repeating: 0x07, count: 32), {}, try NotificationHostResponse.decode(bytes))
        }
        #endif
        let (key, validateConnection) = try await connection.notificationHostPermit()
        guard current() else { throw RemiPushError.changed }
        let request = NotificationHostRequest(action: continueAfterInactivity ? "continue" : "enable")
        let response = try await connection.exchange(request, id: request.id, expected: .notificationHost,
            until: .now.advanced(by: .seconds(12)), validate: { try validate(); try validateConnection() })
        try validate()
        try validateConnection()
        guard current(), try await connection.notificationHostKey() == key,
              case .notificationHost(let status) = response else { throw RemiPushError.changed }
        return (key, validateConnection, status)
    }

    private var notificationOwnedSession: URLSession? {
        #if DEBUG
        ownedTestSession
        #else
        nil
        #endif
    }

    /// Local trust is removed before awaiting host acknowledgement or accepting late callbacks.
    /// Only an explicit Revoke announces an unconfirmed revocation; the automatic one that
    /// follows a withdrawn OS permission keeps it in the machine's state.
    @discardableResult public func revokePairedNotifications(on endpoint: MachineEndpoint,
                                                             announce: Bool = true) async -> Bool {
        guard let index = machineIndex(containing: endpoint), let pushStore else { return false }
        let host = machines[index].id
        let identity = identity
        registrationEpoch.replace()
        supersedeNotificationEnables(host: host)
        notificationAttempts[host] = nil
        pushEnabled.remove(endpoint.id); pushTrustIntents.remove(endpoint); pushRenewalIntents.remove(endpoint)
        pendingRelayEnables[endpoint] = nil; queuedRelayRefreshes[host] = nil
        do {
            let rooms = notificationRooms(for: machines[index])
            for trust in try pushStore.notificationMachines() where rooms.contains(trust.room) {
                try pushStore.forgetMachine(room: trust.room)
            }
            pairedNotificationStates[host] = .disabled
            let connection = connections[endpoint]
            if endpoint.relayPin != nil {
                let request = RelayPushRequest(type: "secure_push_unregister_request", id: UUID().uuidString.lowercased(),
                    timestamp: Date().ISO8601Format(), token: nil, environment: nil, pushPublicKey: nil, keyVersion: nil)
                let response = try await connection?.exchange(request, id: request.id,
                    expected: .push(type: "secure_push_unregister_response", keyVersion: nil),
                    until: .now.advanced(by: .seconds(12)), validate: { try identity.validateForSigning() })
                guard case .push(let result) = response, result.success else { throw RemiPushError.unavailable }
                return true
            }
            let key = try await connection?.notificationHostKey()
            guard let key else { throw RemiPushError.unavailable }
            try pushStore.forgetMachine(room: RelayCrypto.room(key))
            let request = NotificationHostRequest(action: "revoke")
            let response = try await connection?.exchange(request, id: request.id, expected: .notificationHost,
                until: .now.advanced(by: .seconds(12)), validate: { try identity.validateForSigning() })
            guard case .notificationHost(let result) = response, result.success, result.state == "revoked" else {
                throw RemiPushError.unavailable
            }
            return true
        } catch {
            if announce {
                relayNotificationNotice = "Notifications are disabled here. Reconnect to confirm revocation on the host."
            }
            return false
        }
    }

    /// A restored profile's display ID is an endpoint until discovery arrives.
    /// Revocation instead derives rooms from validated durable key material (#1680).
    private func notificationRooms(for machine: MachineState) -> Set<Data> {
        var keys: [Data] = []
        if let saved = machine.durableMachinePublicKey, let key = try? RelayCrypto.unb64(saved) { keys.append(key) }
        for route in machine.routingRoutes {
            if let saved = route.expectedPublicKey, let key = Data(base64Encoded: saved), key.base64EncodedString() == saved { keys.append(key) }
            if let pin = route.relayPin, let key = try? RelayCrypto.unb64(pin.machinePublicKey) { keys.append(key) }
        }
        return Set(keys.compactMap { key in
            guard (try? MachineIdentityVerifier.machineID(forPublicKey: key)) != nil else { return nil }
            return RelayCrypto.room(key)
        })
    }

    /// Persisted preference is only registration intent. Existing completed
    /// SQLite authority must already match the current durable private identity.
    @discardableResult public func restoreRelayNotificationIntent(on endpoint: MachineEndpoint) -> Bool {
        guard let pushStore, let pin = endpoint.relayPin else { return false }
        do {
            try identity.validateForSigning()
            let machine = try RelayCrypto.unb64(pin.machinePublicKey), room = RelayCrypto.room(machine)
            guard let trust = try pushStore.machine(room: room), trust.authority == identity.pushAuthority,
                  trust.machinePublicKey == machine, Data(trust.relayURL.utf8) == Data(pin.relayURL.utf8) else { return false }
            pushEnabled.insert(endpoint.id)
            return true
        } catch { return false }
    }

    /// A preference update invalidates older in-flight registrations and uses only
    /// currently enabled relay channels. Direct hosts are refreshed by the owner.
    /// Returns whether the preferences changed; an unchanged snapshot does nothing.
    @discardableResult
    public func updateNotificationPreferences(_ preferences: NativeNotificationPreferences) -> Bool {
        guard notificationPreferences != preferences else { return false }
        notificationPreferences = preferences
        notificationInputsGeneration += 1
        registrationEpoch.replace()
        refreshEnabledRelayRegistrations()
        return true
    }

    /// OS delegates provide the token; environment is resolved from actual runtime
    /// entitlements before this call. No bundle-name or configuration inference.
    /// Returns whether the token or its environment changed; a repeated token does nothing.
    @discardableResult
    public func updateRelayPushToken(_ token: Data, environment: String) -> Bool {
        guard !token.isEmpty, token.count <= 256, ["sandbox", "production"].contains(environment) else { return false }
        let registration = (token: RelayCrypto.hex(token), environment: environment)
        guard tokenRegistration?.token != registration.token || tokenRegistration?.environment != environment else { return false }
        tokenRegistration = registration
        notificationInputsGeneration += 1
        registrationEpoch.replace()
        refreshEnabledRelayRegistrations()
        return true
    }

    private func refreshEnabledRelayRegistrations() {
        for endpoint in machines.map(\.endpoint) where pushEnabled.contains(endpoint.id) {
            if let generation = connectionGenerations[endpoint] {
                Task { await refreshRelayRegistration(on: endpoint, generation: generation) }
            }
        }
    }

    /// Sends one `secure_push_register_request`. Callers hold the machine's attempt. Only an
    /// explicit Enable announces the result in `relayNotificationNotice`.
    private func registerRelayToken(on endpoint: MachineEndpoint, generation: UUID, announce: Bool) async {
        guard connectionGenerations[endpoint] == generation, pushEnabled.contains(endpoint.id),
              let tokenRegistration, let pushStore, let pin = endpoint.relayPin, let connection = connections[endpoint] else { return }
        let epoch = registrationEpoch.capture()
        // An explicit Continue's `renewExpired` is consumed only by a request that reached
        // the channel. One refused at pre-send validation (a newer token or preference)
        // leaves it for the queued follow-up; Revoke clears it.
        let sent = RelaySendDispatch()
        defer { if sent.dispatched { pushRenewalIntents.remove(endpoint) } }
        do {
            let room = RelayCrypto.room(try RelayCrypto.unb64(pin.machinePublicKey))
            guard let trust = try pushStore.machine(room: room), trust.authority == identity.pushAuthority,
                  let recipient = try pushStore.recipient(createIfMissing: true) else { throw RemiPushError.unavailable }
            let ledgerGeneration = try pushStore.generation(), identity = identity
            let epochStore = registrationEpoch
            let validate: @Sendable () throws -> Void = {
                try identity.validateForSigning()
                guard epochStore.matches(epoch), try pushStore.generation() == ledgerGeneration,
                      try pushStore.machine(room: room) == trust, try pushStore.recipient() == recipient else { throw RemiPushError.changed }
            }
            try validate()
            var request = RelayPushRequest(type: "secure_push_register_request", id: UUID().uuidString.lowercased(),
                timestamp: Date().ISO8601Format(), token: tokenRegistration.token, environment: tokenRegistration.environment,
                pushPublicKey: RelayCrypto.b64(recipient.publicKey), keyVersion: recipient.keyVersion)
            request.renewExpired = pushRenewalIntents.contains(endpoint)
            request.pushPrefs = notificationPreferences
            #if DEBUG
            if let observe = ownedBeforeRelayRegisterExchange { await observe(request) }
            #endif
            let response = try await connection.exchange(request, id: request.id,
                expected: .push(type: "secure_push_register_response", keyVersion: recipient.keyVersion),
                until: .now.advanced(by: .seconds(10)), validate: {
                    do { try validate(); sent.record(true) } catch { sent.record(false); throw error }
                })
            guard connectionGenerations[endpoint] == generation else { return }
            try validate()
            guard case .push(let result) = response else { throw RemiPushError.unavailable }
            let state = PairedNotificationState.pushRegistration(success: result.success, error: result.error)
            if let index = machineIndex(containing: endpoint) { pairedNotificationStates[machines[index].id] = state }
            guard result.success else {
                if announce {
                    relayNotificationNotice = state == .hostSetupRequired ? state.guidance
                        : "Relay notifications could not be registered. Enable them again to retry."
                }
                return
            }
            if announce { relayNotificationNotice = "Relay notifications enabled." }
        } catch {
            guard connectionGenerations[endpoint] == generation else { return }
            if announce { relayNotificationNotice = "Relay notifications could not be registered. Enable them again to retry." }
            // A newer token, preference or revoke owns the state once the epoch moves.
            if registrationEpoch.matches(epoch), let index = machineIndex(containing: endpoint) {
                pairedNotificationStates[machines[index].id] = .failed
            }
        }
    }

    public func openRelayNotification(carrier: Data) {
        presentationEpoch.replace()
        do {
            guard let pushStore else { throw RemiPushError.unavailable }
            let opened = try pushStore.open(carrier: carrier)
            guard opened.kind != .dismiss else { throw RemiPushError.changed }
            verifiedRelayNotification = opened; relayNotificationNotice = nil
        } catch { verifiedRelayNotification = nil; relayNotificationNotice = "This relay notification is no longer available. Open the current session." }
    }
    /// Navigation uses a reverified capsule and an existing paired machine; it grants no operation.
    public var notificationSessionDestination: MachineSessionKey? {
        guard let opened = verifiedRelayNotification, let pushStore,
              (try? pushStore.recheck(opened)) != nil, let session = opened.sessionID,
              let machine = machines.first(where: { state in
                  if let encoded = state.durableMachinePublicKey,
                     (try? RelayCrypto.unb64(encoded)) == opened.machine.machinePublicKey { return true }
                  return state.routingRoutes.contains { route in
                      if let key = route.expectedPublicKey, Data(base64Encoded: key) == opened.machine.machinePublicKey { return true }
                      return route.relayPin?.machinePublicKey == RelayCrypto.b64(opened.machine.machinePublicKey)
                  }
              }) else { return nil }
        return sessionKey(machineID: machine.id, sessionID: session)
    }
    /// A question focus comes from the same current capsule as the destination.
    public func notificationQuestionID(for destination: MachineSessionKey) -> String? {
        guard notificationSessionDestination == destination else { return nil }
        return verifiedRelayNotification?.questionID
    }
    public var relayNotificationChoices: [VerifiedPushOption] {
        verifiedRelayNotification.map(NativeAnswerProof.choices) ?? []
    }
    public func closeRelayNotification() { presentationEpoch.replace(); verifiedRelayNotification = nil }

    /// This entry uses the foreground presentation chosen by the person.
    public func answerRelayNotification(choice: String) async {
        guard let original = verifiedRelayNotification else { return }
        _ = await answerRelayNotification(original: original, choice: choice, action: nil)
    }

    /// Background actions enter only through the same facade's opaque verified
    /// original-content context, without creating or replacing an app card.
    public func answerRelayNotification(action: VerifiedPushActionContext) async -> RelayNotificationAnswerOutcome {
        guard let pushStore else { return .refused }
        do { try pushStore.recheckAction(action) }
        catch { return .refused }
        return await answerRelayNotification(original: action.notification, choice: action.action.value, action: action)
    }

    /// One owner per current device authority/room. It suspends and awaits the
    /// foreground channel before a single bounded resume attempt and never retries.
    private func answerRelayNotification(original: VerifiedPushNotification, choice: String,
                                         action: VerifiedPushActionContext?) async -> RelayNotificationAnswerOutcome {
        // Reserve two seconds of the 25-second total for the bounded BYE and
        // URLSession cancellation/actor retirement, not only BYE emission.
        let began = ContinuousClock.now, settlement = began.advanced(by: .seconds(23))
        guard let pushStore else { return .refused }
        guard original.machine.notificationOnly || MachineConnectionPolicyFence.shared.permitsRelay(room: original.machine.room) else {
            if action == nil { relayNotificationNotice = "This machine is locked to a direct layer. Open the session to answer there." }
            return .refused
        }
        guard !relayNotificationBusy, !suspendedRelayRooms.contains(original.machine.room) else { return .busy }
        let brokerKey = RelayChannelBroker.key(device: identity.publicKeyRaw, room: original.machine.room)
        guard let lease = RelayChannelBroker.shared.claim(key: brokerKey) else {
            if action == nil { relayNotificationNotice = "Another relay answer is still settling." }
            return .busy
        }
        suspendedRelayRooms.insert(original.machine.room); relayNotificationBusy = true
        let matching = machines.first { state in
            guard let pin = state.endpoint.relayPin, let key = try? RelayCrypto.unb64(pin.machinePublicKey) else { return false }
            return RelayCrypto.room(key) == original.machine.room
        }?.endpoint
        let restoreForeground = running && matching.flatMap { connections[$0] } != nil
        let identity = identity, lifetime = answerEpoch.capture(), lifetimeStore = answerEpoch
        let presentation = presentationEpoch.capture(), presentationStore = presentationEpoch
        let validate: @Sendable () throws -> Void = {
            guard original.machine.notificationOnly || MachineConnectionPolicyFence.shared.permitsRelay(room: original.machine.room) else { throw RemiPushError.changed }
            guard lifetimeStore.matches(lifetime), action != nil || presentationStore.matches(presentation), !Task.isCancelled else { throw RemiPushError.changed }
            try identity.validateForSigning(); try pushStore.recheck(original)
            if let action { try pushStore.recheckAction(action) }
            let reopened = try pushStore.open(carrier: original.originalCarrier)
            guard reopened.machine == original.machine, reopened.contentDigest == original.contentDigest,
                  reopened.revision == original.revision else { throw RemiPushError.changed }
        }
        #if DEBUG
        let ownedBeforeNativeSignature = self.ownedBeforeNativeSignature
        #endif
        let restrict: @Sendable () throws -> Void = {
            #if DEBUG
            try ownedBeforeNativeSignature?()
            #endif
            try validate()
        }
        let answerIdentity = identity.restrictingSignatures(restrict)
        if let matching {
            connectionGenerations.removeValue(forKey: matching)
            let foreground = connections.removeValue(forKey: matching); parentByConnection[matching] = nil
            // The broker also retains a prior lifecycle-stop retirement that is
            // no longer present in this Store's dictionary.
            _ = foreground
        }
        await lease.retired.value
        var oneShot: RemiConnection?
        var emitted = false
        var outcome = RelayNotificationAnswerOutcome.refused
        do {
            try validate()
            guard ContinuousClock.now < settlement else { throw RelayFailure.expired }
            let pin = try RelayMachinePin(relayURL: original.machine.relayURL,
                machinePublicKey: RelayCrypto.b64(original.machine.machinePublicKey))
            guard let url = pin.clientURL else { throw RelayFailure.malformed }
            let connection = RemiConnection(configuration: .init(url: url, clientVersion: clientVersion,
                clientId: clientId, relayPin: pin), identity: answerIdentity,
                readyHandler: { try validate() }, stateHandler: { _ in }, eventHandler: { _ in })
            oneShot = connection
            try await connection.configureOneShot()
            #if DEBUG
            if let ownedTestSession { try await connection.useOwnedTestSession(ownedTestSession) }
            if let ownedBeforeNativeH2 { try await connection.beforeOwnedH2(ownedBeforeNativeH2) }
            #endif
            try validate()
            await connection.start()
            try validate()
            try await connection.waitForRelayReady(until: settlement)
            try validate()
            let now = UInt64(Date().timeIntervalSince1970)
            let reopened = try pushStore.open(carrier: original.originalCarrier)
            let proof = try NativeAnswerProof.make(reopened, choice: choice, identity: answerIdentity, now: now)
            #if DEBUG
            try await ownedBeforeNativeSend?(proof)
            try validate()
            #endif
            // Exactly one immutable proof/ID/nonce. A missing result is uncertainty.
            emitted = true
            let result = try await connection.exchange(proof, id: proof.id,
                expected: .answer(session: proof.sessionId, question: proof.questionId), until: settlement,
                validate: { try validate(); guard UInt64(Date().timeIntervalSince1970) < proof.expiresAt else { throw RelayFailure.expired } })
            guard case .answer(let response) = result else { throw RelayFailure.malformed }
            // A signed terminal capsule may arrive before its authenticated,
            // tuple-correlated receipt. That receipt remains valid after the transition.
            outcome = RelayNotificationAnswerOutcome.fromWire(response.outcome)
            lastRelayAnswerOutcome = outcome.rawValue
            if action == nil, presentationStore.matches(presentation) {
                relayNotificationNotice = response.outcome == "delivered" ? "Answer delivered." :
                    response.outcome == "uncertain" ? "Delivery is uncertain. Check the current session before answering again." :
                    "The answer was not applied (\(response.outcome))."
                if response.outcome == "delivered" { verifiedRelayNotification = nil }
            }
        } catch {
            outcome = emitted ? .uncertain : .refused
            lastRelayAnswerOutcome = outcome.rawValue
            if action == nil, presentationStore.matches(presentation) {
                relayNotificationNotice = emitted ? "Delivery is uncertain. Check the current session before answering again." : "The notification could not be answered. Open the current session."
            }
        }
        await oneShot?.stop()
        RelayChannelBroker.shared.release(lease)
        suspendedRelayRooms.remove(original.machine.room); relayNotificationBusy = false
        if restoreForeground, running, answerEpoch.matches(lifetime), let matching,
           machines.contains(where: { $0.endpoint == matching }) { connect(matching, parent: matching) }
        return outcome
    }

    public init(
        endpoints: [MachineEndpoint],
        identity: ClientIdentity,
        clientVersion: String,
        clientId: String,
        pushStore: RemiPushStore? = nil,
        displayNames: [String: String] = [:]
    ) {
        self.identity = identity
        self.clientVersion = clientVersion
        self.clientId = clientId
        self.pushStore = pushStore
        machines = endpoints.map {
            MachineState(
                endpoint: $0.publicConfiguration,
                displayName: displayNames[$0.id] ?? $0.displayAddress,
                configuredDisplayName: displayNames[$0.id] != nil
            )
        }
        for endpoint in endpoints {
            if let secret = endpoint.relayPairingSecret {
                pendingRelayIDs.insert(endpoint.id)
                relayPairingContexts[endpoint.publicConfiguration] = (secret, endpoint.relayPairingExpiresAt)
                pushTrustIntents.insert(endpoint.publicConfiguration)
            }
        }
    }

    public init(
        profiles: [MachineRouteProfile],
        identity: ClientIdentity,
        clientVersion: String,
        clientId: String,
        pushStore: RemiPushStore? = nil
    ) {
        self.identity = identity
        self.clientVersion = clientVersion
        self.clientId = clientId
        self.pushStore = pushStore
        MachineConnectionPolicyFence.shared.seed(profiles)
        let safeProfiles = profiles.flatMap { profile -> [(profile: MachineRouteProfile, invalid: Bool)] in
            do {
                guard let verified = try profile.verifiedSavedIdentity() else {
                    return profile.routes.map { (MachineRouteProfile(machineID: nil, routes: [$0], displayName: profile.displayName,
                        connectionPreference: profile.connectionPreference), false) }
                }
                let pinned = profile.routes.map { route in
                    guard route.relayPin == nil else { return route }
                    return MachineEndpoint(host: route.host, port: route.port,
                        expectedFingerprint: route.expectedFingerprint, expectedPublicKey: verified.key.base64EncodedString(),
                        pairingNonce: route.pairingNonce, pairingLabel: route.pairingLabel)
                }
                return [(MachineRouteProfile(machineID: verified.machineID, routes: pinned, displayName: profile.displayName,
                    connectionPreference: profile.connectionPreference, machinePublicKey: RelayCrypto.b64(verified.key), navigationID: profile.navigationID), false)]
            } catch {
                return [(profile, true)]
            }
        }
        machines = safeProfiles.compactMap { item in
            let profile = item.profile
            guard let first = profile.routes.first else { return nil }
            var state = MachineState(
                endpoint: first.publicConfiguration,
                displayName: profile.displayName ?? first.displayAddress,
                configuredDisplayName: profile.displayName != nil
            )
            for route in profile.routes.dropFirst() { state.addRoute(route.publicConfiguration) }
            if let navigationID = profile.navigationID { state.preserveNavigationID(navigationID) }
            state.connectionPreference = profile.connectionPreference
            if item.invalid {
                state.preserveInvalidSavedIdentity(profile)
                return state
            }
            if let machineID = profile.machineID { state.bindPersistedMachineID(machineID) }
            if let encoded = profile.machinePublicKey, let key = try? RelayCrypto.unb64(encoded) {
                state.bindAuthenticatedPublicKey(key)
            }
            if let firstAllowed = state.connectionPreference.orderedRoutes(state.routes).first { state.activate(firstAllowed) }
            if let id = state.policyMachineID {
                MachineConnectionPolicyFence.shared.publish(state.connectionPreference, machineID: id, owner: state.policyOwner)
            }
            return state
        }
        for item in safeProfiles where !item.invalid {
            let profile = item.profile
            for endpoint in profile.routes {
                guard let secret = endpoint.relayPairingSecret else { continue }
                pendingRelayIDs.insert(endpoint.id)
                relayPairingContexts[endpoint.publicConfiguration] = (secret, endpoint.relayPairingExpiresAt)
                pushTrustIntents.insert(endpoint.publicConfiguration)
            }
        }
    }

    private func recovery() -> MachineRecoveryCoordinator {
        if let recoveryCoordinator { return recoveryCoordinator }
        let coordinator = MachineRecoveryCoordinator(identity: identity, clientVersion: clientVersion, clientID: clientId,
            snapshot: { [weak self] in self?.recoveryTargets() ?? [] },
            validate: { [weak self] target, endpoint in
                guard let self else { throw CancellationError() }
                try self.validateRecovery(target, endpoint: endpoint)
            }, admit: { [weak self] target, endpoint, discovered, connection, generation, hello, key in
                guard let self else { throw CancellationError() }
                try self.validateRecovery(target, endpoint: endpoint)
                return try self.admitRecovery(target: target, endpoint: endpoint, discovered: discovered,
                    connection: connection, generation: generation, hello: hello, key: key)
            }, forward: { [weak self] callback, adoption in
                switch callback {
                case .state(let state):
                    if let epoch = adoption.callbackEpoch, self?.directParentHelloFences[adoption.endpoint]?.isCurrent(epoch) != true { return }
                    self?.receive(state, from: adoption.endpoint, generation: adoption.generation)
                case .event(let event):
                    if case .hello = event, let epoch = adoption.callbackEpoch,
                       self?.directParentHelloFences[adoption.endpoint]?.isCurrent(epoch) != true { return }
                    self?.receive(event, from: adoption.endpoint, generation: adoption.generation, callbackEpoch: adoption.callbackEpoch)
                case .authenticationRetry: break
                }
            }, resume: { [weak self] adoption in
                self?.resumeRetiredForeground(adoption.endpoint, generation: adoption.generation)
            }, publish: { [weak self] id, progress in
                guard let self, let index = self.machines.firstIndex(where: { $0.id == id }),
                      self.recoveryTerminalRoot(for: self.machines[index]) == nil else { return }
                guard self.machines[index].needsRouteRecovery || progress.phase == .recovered else { return }
                self.machines[index].recoveryProgress = progress
                if progress.phase == .probing { self.recoveryRequestedLifetimes.insert(self.machines[index].pairingLifetime) }
                if self.machines[index].status != .connected {
                    switch progress.phase {
                    case .probing: self.machines[index].status = .connecting
                    case .waiting, .exhausted: self.machines[index].status = .unavailable(reason: progress.message)
                    default: break
                    }
                }
            })
        #if DEBUG
        coordinator.ownedBeforeAdmission = { [weak self] in await self?.ownedBeforeRecoveryAdmission?() }
        coordinator.ownedBeforeAdoptedReconnectState = { [weak self] in await self?.ownedBeforeParentReconnectState?() }
        #endif
        recoveryCoordinator = coordinator
        return coordinator
    }

    func recoveryTargets() -> [MachineRecoveryTarget] {
        guard running else { return [] }
        return machines.compactMap { machine in
            // Recovery and discovery probes dial plain routes; a secure profile is never probed (#1641).
            guard !machine.isSecureProfile, machine.configurationIssue == nil, machine.needsRouteRecovery else { return nil }
            if machine.status == .connecting, !recoveryRequestedLifetimes.contains(machine.pairingLifetime) { return nil }
            if pairingOriginLifetime == machine.pairingLifetime,
               pairingAttempts.last?.phase.isTerminal == false { return nil }
            guard recoveryTerminalRoot(for: machine) == nil else { return nil }
            let profile = MachineRouteProfile(machineID: machine.durableMachineID,
                routes: machine.routes.filter { !pendingRelayIDs.contains($0.id) },
                displayName: machine.usesConfiguredDisplayName ? machine.displayName : nil,
                connectionPreference: machine.connectionPreference, machinePublicKey: machine.durableMachinePublicKey,
                navigationID: machine.id)
            return MachineRecoveryTarget(profile: profile, lifetime: machine.pairingLifetime,
                revision: machine.recoveryRevision, healthyLayer: machine.activeConnectionLayer)
        }
    }

    /// Only owned root callbacks populate this cache. Compare route IDs because
    /// authenticated pin learning can change an endpoint's value (#1575).
    private func recoveryTerminalRoot(for machine: MachineState) -> MachineEndpoint? {
        let roots = Set(machine.routingRoutes.map(\.id))
        return terminalRootStates.first { route, state in
            guard roots.contains(route.id) else { return false }
            switch state {
            case .rejected, .awaitingLocalApproval, .awaitingRelayConfirmation: return true
            default: return false
            }
        }?.key
    }

    func validateRecovery(_ target: MachineRecoveryTarget, endpoint: MachineEndpoint) throws {
        guard running, let machine = machines.first(where: { $0.id == target.id && $0.pairingLifetime == target.lifetime }),
              recoveryTerminalRoot(for: machine) == nil,
              machine.configurationIssue == nil, machine.recoveryRevision == target.revision,
              machine.connectionPreference == target.profile.connectionPreference,
              machine.connectionPreference.permits(endpoint),
              machine.durableMachineID == target.machineID,
              machine.durableMachinePublicKey == RelayCrypto.b64(target.key),
              machine.activeConnectionLayer.map({ endpoint.connectionLayer < $0 }) ?? true,
              endpoint.relayPin == nil || machine.routes.contains(where: { $0.relayPin == endpoint.relayPin && !pendingRelayIDs.contains($0.id) }),
              pairingOriginLifetime != machine.pairingLifetime || pairingAttempts.last?.phase.isTerminal != false else {
            throw PairingAdmissionError.refused("The saved profile, connection policy or active route changed during recovery.")
        }
    }

    /// Called only inside the ordered bridge's synchronous validity fence, after
    /// full-key, machine-ID and session-less Hello verification on this socket.
    func admitRecovery(target: MachineRecoveryTarget, endpoint: MachineEndpoint, discovered: Bool,
                       connection: RemiConnection, generation: UUID, hello: HelloAckMessage, key: Data) throws -> PairingAdoption {
        // The caller rechecked all mutable authority immediately before this
        // synchronous commit. Never add an await between that check and install.
        guard let index = machines.firstIndex(where: { $0.id == target.id && $0.pairingLifetime == target.lifetime }) else {
            throw CancellationError()
        }
        let hadConnection = parentByConnection.values.contains { machines[index].routingRoutes.contains($0) }
        let configured = machines[index].routes.first { $0.id == endpoint.id }
        let admitted = configured.map(target.pinned) ?? endpoint
        retireProfileConnections(machineIndex: index,
            reason: "The connection changed. Delivery is uncertain; check the session before resuming again.")
        // Retire the previous owner before replacing its value. A candidate
        // resolving to a configured route is still that route, not ephemeral.
        if configured != nil { machines[index].replaceRoute(admitted) }
        else if discovered { machines[index].installDiscoveredRoute(admitted) }
        machines[index].activate(admitted)
        recoveryRequestedLifetimes.remove(machines[index].pairingLifetime)
        connections[admitted] = connection
        connectionGenerations[admitted] = generation
        parentByConnection[admitted] = admitted
        if admitted.relayPin == nil { directParentHelloFences[admitted] = connection.directParentHelloFence }
        if hadConnection {
            latestOperationNotice = "The connection changed. Pending answers, Cancel, chat and session requests may be uncertain. Check the current session before trying again."
        }
        let adoption = PairingAdoption(endpoint: admitted, generation: generation, profileID: machines[index].id)
        receive(.hello(hello, authorityPublicKey: key), from: admitted, generation: generation,
            callbackEpoch: directParentHelloFences[admitted]?.snapshot().0)
        // The pairing socket completed admission before this route owned it.
        noteNotificationAdmission(admitted, generation: generation)
        if admitted.relayPin != nil, pushEnabled.contains(admitted.id) { Task { await refreshRelayRegistration(on: admitted, generation: generation) } }
        return adoption
    }

    func foregroundRecoveryActivated() {
        guard running else { return }
        #if DEBUG
        ownedForegroundRecoveryActivationCount += 1
        #endif
        let hasRecoverableOfflineMachine = recoveryTargets().contains { target in
            machines.first(where: { $0.id == target.id })?.status != .connected
        }
        guard hasRecoverableOfflineMachine else { return }
        recovery().start()
        recovery().trigger(newEpisode: true)
    }

    public func start() {
        running = true
        for index in machines.indices {
            startPermittedRoutes(machineIndex: index)
        }
        recovery().start()
    }

    private func startPermittedRoutes(machineIndex index: Int) {
        guard machines[index].configurationIssue == nil else { return }
        let routes = machines[index].connectionPreference.orderedRoutes(machines[index].routes)
        let selected: MachineEndpoint?
        if let lastHealthyRouteID = machines[index].lastHealthyRouteID {
            if let healthy = routes.first(where: { $0.id == lastHealthyRouteID }) {
                selected = healthy
            } else {
                machines[index].lastHealthyRouteID = nil
                selected = routes.first
            }
        } else {
            selected = routes.first
        }
        guard let first = selected else {
            machines[index].status = .unavailable(reason:
                "No \(machines[index].connectionPreference.title) route is configured. Add that address or pair over that layer.")
            return
        }
        machines[index].activate(first)
        connect(first, parent: first)
    }

    /// A layer change is an explicit routing decision, never a replay of an
    /// outstanding operation. Retire generations before closing the sockets.
    public func setConnectionPreference(_ preference: MachineConnectionPreference, for endpoint: MachineEndpoint) {
        guard let index = machineIndex(containing: endpoint) else { return }
        // A secure entry accepts only a choice that applies to its own wss:// routes (#1641).
        guard machines[index].applicableConnectionPreferences.contains(preference) else { return }
        if machines[index].connectionPreference != preference,
           pairingOriginLifetime == machines[index].pairingLifetime { pairingCoordinator?.cancel() }
        if !machines[index].isSecureProfile, let id = machines[index].policyMachineID {
            MachineConnectionPolicyFence.shared.publish(preference, machineID: id,
                owner: machines[index].policyOwner, explicit: true)
        }
        guard machines[index].connectionPreference != preference else { return }
        recoveryCoordinator?.invalidate()
        machines[index].recoveryRevision &+= 1
        machines[index].connectionPreference = preference
        machines[index].lastHealthyRouteID = nil
        retireProfileConnections(machineIndex: index,
            reason: "The connection layer changed. Check the session list before resuming again.")
        machines[index].clearDiscoveredRoutes()
        machines[index].recoveryProgress = nil
        machines[index].status = running ? .connecting : .disconnected
        machines[index].sessionConnectionIssue = nil
        if let selected = preference.orderedRoutes(machines[index].routes).first {
            machines[index].activate(selected)
        } else {
            machines[index].status = .unavailable(reason: "No \(preference.title) route is configured.")
        }
        if running { startPermittedRoutes(machineIndex: index); recovery().trigger(newEpisode: true) }
    }

    private func retireProfileConnections(machineIndex index: Int, reason: String) {
        defer { invalidateLocalConfigIfStale() }
        let machineID = machines[index].id
        machines[index].sessionActivity.removeAll()
        machines[index].helloAck = nil
        machines[index].capabilities = []
        let roots = Set(machines[index].routingRoutes)
        failedDirectRoutes.subtract(roots)
        for root in roots {
            terminalRootStates[root] = nil
            helloAcksByEndpoint[root] = nil
        }
        let retired = parentByConnection.filter { roots.contains($0.value) }.map(\.key)
        let retiredSet = Set(retired)
        for answer in Array(pendingAnswers.values) where routeBySession[answer.key].map(retiredSet.contains) == true {
            finishAnswer(answer.id, outcome: "uncertain")
        }
        for (requestID, attempt) in Array(resumeAttemptsByRequest) where roots.contains(attempt.parent) {
            finishResume(requestID: requestID, error: reason)
        }
        var affectedKeys = Set(routeBySession.filter { retiredSet.contains($0.value) }.keys)
        affectedKeys.formUnion(transcriptsLoading.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptStaging.keys.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptLoadTimers.keys.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptLoadStartedOn.keys.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptKeyByRequest.values.filter { $0.machineID == machineID })
        for key in affectedKeys {
            finishTranscriptLoad(key)
            transcriptLoadedOn[key] = nil
            warmedPrioritizedTargets[key] = nil
        }
        retireTerminalViews { key in
            key.machineID == machineID || routeBySession[key].map(retiredSet.contains) == true
        }
        routeBySession = routeBySession.filter { !retiredSet.contains($0.value) }
        transcriptRouteGenerations = transcriptRouteGenerations.filter { routeBySession[$0.key] != nil }
        for route in retired {
            helloAcksByEndpoint[route] = nil
            if let key = brokerKey(route), let generation = connectionGenerations[route] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectedRoutes.remove(route)
            failedDirectRoutes.remove(route)
            connectionGenerations[route] = nil
            parentByConnection[route] = nil
            if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
        }
    }

    public func stop() {
        retireForeground(invalidateAnswers: true)
    }

    /// #1385: background suspension retires foreground sockets and prevents their
    /// restoration, while an independently owned, deadline-bound push action finishes.
    public func suspendForegroundConnections() {
        retireForeground(invalidateAnswers: false)
    }

    private func retireForeground(invalidateAnswers: Bool) {
        let activeConnections = retireForegroundState(invalidateAnswers: invalidateAnswers).connections
        guard !activeConnections.isEmpty else { return }
        Task {
            for connection in activeConnections {
                await connection.stop(retire: true)
            }
        }
    }

    /// Retires foreground state synchronously and drains every active socket and
    /// pairing retirement task concurrently, bounded by `timeout`.
    public func suspendForegroundConnectionsAndDrain(timeout: Duration = .seconds(3)) async {
        let retired = retireForegroundState(invalidateAnswers: false)
        guard !retired.connections.isEmpty || retired.pairingCancellation != nil else { return }
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                await withTaskGroup(of: Void.self) { stops in
                    for connection in retired.connections {
                        stops.addTask {
                            await connection.stop(retire: true)
                        }
                    }
                    if let pairingCancellation = retired.pairingCancellation {
                        stops.addTask {
                            await withTaskCancellationHandler {
                                await pairingCancellation.value
                            } onCancel: {
                                pairingCancellation.cancel()
                            }
                        }
                    }
                }
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
            }
            await group.next()
            group.cancelAll()
        }
    }

    @discardableResult
    private func retireForegroundState(invalidateAnswers: Bool) -> (connections: [RemiConnection], pairingCancellation: Task<Void, Never>?) {
        selectLocalHubConfig(nil)
        let pairingCancellation = pairingCoordinator?.cancel()
        recoveryCoordinator?.stop()
        recoveryRequestedLifetimes.removeAll()
        for task in approvalPollTasks.values { task.cancel() }
        approvalPollTasks.removeAll()
        running = false
        registrationEpoch.replace()
        if invalidateAnswers { answerEpoch.replace() }
        for entry in transcriptLoadTimers.values { entry.task.cancel() }
        transcriptLoadTimers.removeAll()
        transcriptKeyByRequest.removeAll()
        transcriptsLoading.removeAll()
        transcriptStaging.removeAll()
        transcriptLoadStartedOn.removeAll()
        transcriptLoadedOn.removeAll()
        for answer in Array(pendingAnswers.values) {
            finishAnswer(answer.id, outcome: "uncertain")
        }
        for task in answerTimeoutTasks.values { task.cancel() }
        answerTimeoutTasks.removeAll()
        pendingAnswers.removeAll()
        for (endpoint, generation) in connectionGenerations {
            loseStructuredChatTransport(endpoint)
            if let key = brokerKey(endpoint) { RelayChannelBroker.shared.retire(key: key, id: generation) }
            panesConnectionLost(endpoint)
            imageAttachmentsConnectionLost(endpoint)
            for groupID in outgoingByGroup.keys {
                outgoingByGroup[groupID]?.connectionLost(endpoint: endpoint, connection: generation)
            }
        }
        retireImageAttachmentsForLifecycle()
        for task in resumeTimeoutTasks.values { task.cancel() }
        resumeTimeoutTasks.removeAll()
        resumeAttemptsByRequest.removeAll()
        resumeRequestByChild.removeAll()
        resumingSessions.removeAll()
        resumeErrorsBySession.removeAll()
        let activeConnections = Array(connections.values)
        connectionGenerations.removeAll()
        for owner in directChildOwners.values {
            owner.signingFence.retire()
        }
        directChildOwners.removeAll()
        directParentAuthorities.removeAll()
        directParentHelloFences.removeAll()
        deferredDirectChildren.removeAll()
        chatAcceptanceGenerations.removeAll()
        routeBySession.removeAll()
        helloAcksByEndpoint.removeAll()
        terminalViews.removeAll()
        terminalAdmissions.removeAll()
        terminalViewEpochs.removeAll()
        activeTerminalOpenRequestIDs.removeAll()
        abandonedTerminalOpenRequestIDs.removeAll()
        for task in paneSendTails.values { task.cancel() }
        paneSendTails.removeAll()
        transcriptRouteGenerations.removeAll()
        warmedPrioritizedTargets.removeAll()
        relayPairingContexts.removeAll()
        connections.removeAll()
        parentByConnection.removeAll()
        connectedRoutes.removeAll()
        failedDirectRoutes.removeAll()
        terminalRootStates.removeAll()
        failedChildConnections.removeAll()
        for index in machines.indices {
            machines[index].status = .disconnected
            machines[index].sessionActivity.removeAll()
            machines[index].sessionConnectionIssue = nil
            machines[index].recoveryProgress = nil
            machines[index].questionConnectionGenerations.removeAll()
        }
        for task in resolvedQuestionRemovalTasks.values { task.cancel() }
        resolvedQuestionRemovalTasks.removeAll()
        recentlyResolvedQuestions.removeAll()
        profileAdmissions.removeAll()
        failAccountProfileRequests { _ in true }
        return (activeConnections, pairingCancellation)
    }

    public func addMachine(_ endpoint: MachineEndpoint, displayName: String? = nil) {
        // One secure entry per address, compared after normalization (case, IPv6 spelling,
        // IPv4-mapped form), never by DNS. A second entry is refused, not merged (#1641).
        if endpoint.secure, let message = secureAddressConflict(endpoint) {
            latestOperationError = message
            if let id = machines.first(where: { $0.secureProfile != nil && $0.routes.contains {
                $0.pairingAddressIdentity == endpoint.pairingAddressIdentity } })?.secureProfile?.id {
                secureDuplicateNotice = (message, [id])
            }
            return
        }
        running = true
        recoveryCoordinator?.invalidate()
        defer { recoveryCoordinator?.trigger(newEpisode: true) }
        if let index = machineIndex(containing: endpoint) {
            guard machines[index].configurationIssue == nil else {
                latestOperationError = machines[index].configurationIssue
                return
            }
            let existing = machines[index]
            machines[index].recoveryRevision &+= 1
            guard let oldRoute = existing.routes.first(where: { $0.id == endpoint.id }) else { return }
            let expected = existing.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0).base64EncodedString() }
                ?? oldRoute.expectedPublicKey
            guard endpoint.expectedPublicKey == nil || expected == nil || endpoint.expectedPublicKey == expected else {
                latestOperationError = "The scanned machine key differs from the saved pin. Forget the profile only if you intended to replace that machine."
                return
            }
            let replacement = endpoint.relayPin == nil ? MachineEndpoint(host: endpoint.host, port: endpoint.port,
                expectedFingerprint: oldRoute.expectedFingerprint ?? endpoint.expectedFingerprint,
                expectedPublicKey: expected ?? endpoint.expectedPublicKey,
                pairingNonce: endpoint.pairingNonce, pairingLabel: endpoint.pairingLabel,
                secure: endpoint.secure) : endpoint.publicConfiguration
            // Re-pairing refreshes a rendezvous, preserving policy and trust.
            let preference = existing.connectionPreference
            setConnectionPreference(preference, for: oldRoute)
            let affected = parentByConnection.filter { $0.value.id == oldRoute.id }.map(\.key)
            let affectedSet = Set(affected)
            for answer in Array(pendingAnswers.values) where routeBySession[answer.key].map(affectedSet.contains) == true {
                finishAnswer(answer.id, outcome: "uncertain")
            }
            for (requestID, attempt) in Array(resumeAttemptsByRequest) where attempt.parent.id == oldRoute.id {
                finishResume(requestID: requestID, error: "The pairing connection changed. Check the session before resuming again.")
            }
            for route in affected {
                helloAcksByEndpoint[route] = nil
                if let key = brokerKey(route), let generation = connectionGenerations[route] {
                    RelayChannelBroker.shared.retire(key: key, id: generation)
                }
                connectionGenerations[route] = nil; parentByConnection[route] = nil
                connectedRoutes.remove(route); failedDirectRoutes.remove(route); terminalRootStates[route] = nil
                if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
            }
            retireTerminalViews { key in
                key.machineID == existing.id || routeBySession[key].map(affectedSet.contains) == true
            }
            routeBySession = routeBySession.filter { !affectedSet.contains($0.value) }
            machines[index].replaceRoute(replacement)
            if let displayName { machines[index].displayName = displayName; machines[index].usesConfiguredDisplayName = true }
            if let secret = endpoint.relayPairingSecret {
                // Keep an enrolled route durable during a memory-only refresh.
                // A genuinely new pending route remains in pendingRelayIDs.
                relayPairingContexts[replacement] = (secret, endpoint.relayPairingExpiresAt)
                pushTrustIntents.insert(replacement)
            }
            startPermittedRoutes(machineIndex: index)
            return
        }
        let publicEndpoint = endpoint.publicConfiguration
        if let secret = endpoint.relayPairingSecret {
            pendingRelayIDs.insert(publicEndpoint.id)
            relayPairingContexts[publicEndpoint] = (secret, endpoint.relayPairingExpiresAt)
            pushTrustIntents.insert(publicEndpoint)
        }
        var added = MachineState(
            endpoint: publicEndpoint,
            displayName: displayName ?? endpoint.displayAddress,
            configuredDisplayName: displayName != nil
        )
        if endpoint.secure {
            // A new secure entry is a new profile with a new incarnation (#1641). It is never
            // merged into a plain profile, and it is saved only in the secure profile store.
            guard secureProfilesReconciled else {
                latestOperationError = SecureDirectProfileStore.notReconciledMessage
                return
            }
            added.secureProfile = SecureDirectProfileIdentity(id: UUID(), incarnation: nextSecureIncarnation())
        }
        machines.append(added)
        publishPolicy(machineIndex: machines.count - 1)
        connect(publicEndpoint, parent: publicEndpoint)
    }

    public func pairingAttempt(id: UUID) -> PairingAttemptState? {
        pairingAttempts.first { $0.id == id }
    }

    public func cancelPairing(_ id: UUID) {
        guard pairingCoordinator?.id == id else { return }
        pairingCoordinator?.cancel()
    }

    struct PairingOrigin: Equatable {
        let lifetime: UUID
        let preference: MachineConnectionPreference
    }

    /// Select policy before any dial. Pins and endpoint ownership must agree across
    /// every hint; a QR never chooses between conflicting or ambiguous profiles.
    private func pairingOrigin(hints: [MachineEndpoint], key: Data, machineID: String) throws -> PairingOrigin? {
        let addresses = Set(hints.map(\.pairingAddressIdentity))
        let matches = machines.filter { machine in
            machine.durableMachineID == machineID
                || machine.durableMachinePublicKey == RelayCrypto.b64(key)
                || machine.routes.contains { route in
                    addresses.contains(route.pairingAddressIdentity)
                        || route.expectedPublicKey == key.base64EncodedString()
                        || route.relayPin?.machinePublicKey == RelayCrypto.b64(key)
                }
        }
        guard matches.count <= 1 else { throw PairingAdmissionError.refused("Several saved profiles match this pairing code. Resolve them before pairing.") }
        guard let machine = matches.first else { return nil }
        if let issue = machine.configurationIssue { throw PairingAdmissionError.refused(issue) }
        guard machine.durableMachineID == nil || machine.durableMachineID == machineID,
              machine.durableMachinePublicKey == nil || machine.durableMachinePublicKey == RelayCrypto.b64(key),
              machine.routes.allSatisfy({ route in
                  (route.expectedPublicKey == nil || route.expectedPublicKey == key.base64EncodedString())
                      && (route.expectedFingerprint == nil || route.expectedFingerprint == ClientIdentity.fingerprint(ofPublicKeyRaw: key))
                      && (route.relayPin == nil || route.relayPin?.machinePublicKey == RelayCrypto.b64(key))
              }) else {
            throw PairingAdmissionError.refused("The pairing key conflicts with the saved machine pin. Forget only if you intend to replace that machine.")
        }
        return PairingOrigin(lifetime: machine.pairingLifetime, preference: machine.connectionPreference)
    }

    private func publishPairing(_ state: PairingAttemptState) {
        pairingAttempts.removeAll { $0.id == state.id }
        pairingAttempts.append(state)
        while pairingAttempts.filter({ $0.phase.isTerminal }).count > 8 {
            if let index = pairingAttempts.firstIndex(where: { $0.phase.isTerminal }) { pairingAttempts.remove(at: index) }
        }
    }

    @discardableResult
    public func beginPairing(_ payload: PairingPayload, label: String,
                             newProfilePreference: MachineConnectionPreference = .automatic) -> UUID {
        recoveryCoordinator?.invalidate()
        let retirement = pairingCoordinator?.cancel()
        let id = UUID()
        pairingOriginLifetime = nil
        do {
            guard let key = Data(base64Encoded: payload.daemonPublicKey), key.count == 32,
                  key.base64EncodedString() == payload.daemonPublicKey,
                  ClientIdentity.fingerprint(ofPublicKeyRaw: key) == payload.daemonFingerprint else {
                throw PairingAdmissionError.refused("The pairing authority is invalid.")
            }
            let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
            let endpoints = payload.candidateEndpoints(pairingLabel: label)
            let hints = endpoints.map(\.withoutPairingContext)
            let origin = try pairingOrigin(hints: hints, key: key, machineID: machineID)
            let preference = origin?.preference ?? newProfilePreference
            let candidates = preference.orderedRoutes(endpoints)
            guard !candidates.isEmpty else { throw PairingAdmissionError.refused("The pairing code has no address permitted by \(preference.title). Choose that layer explicitly before pairing.") }
            guard PairingPayload.isValidLabel(label), payload.expiresAt.addingTimeInterval(120) > Date() else {
                throw PairingAdmissionError.refused("The pairing code expired or the device label is invalid.")
            }
            pairingOriginLifetime = origin?.lifetime
            let validate: () throws -> Void = { [weak self] in
                guard let self, self.pairingCoordinator?.id == id,
                      try self.pairingOrigin(hints: hints, key: key, machineID: machineID) == origin else {
                    throw PairingAdmissionError.refused("The saved profile or connection layer changed. Start pairing again.")
                }
            }
            let coordinator = PairingAttemptCoordinator(id: id, candidates: candidates, authority: key,
                machineID: machineID, deadline: payload.expiresAt.addingTimeInterval(120), identity: identity,
                clientVersion: clientVersion, clientID: clientId, validate: validate,
                publish: { [weak self] in self?.publishPairing($0) },
                admit: { [weak self] connection, endpoint, hello, authority in
                    try validate()
                    guard let self else { throw RelayFailure.closed }
                    return self.admitPairing(connection, endpoint: endpoint, hints: hints, hello: hello,
                        authority: authority, origin: origin, preference: preference)
                }, forward: { [weak self] callback, adoption in
                    switch callback {
                    case .state(let state):
                        if let epoch = adoption.callbackEpoch, self?.directParentHelloFences[adoption.endpoint]?.isCurrent(epoch) != true { return }
                        self?.receive(state, from: adoption.endpoint, generation: adoption.generation)
                    case .event(let event):
                        if case .hello = event, let epoch = adoption.callbackEpoch,
                           self?.directParentHelloFences[adoption.endpoint]?.isCurrent(epoch) != true { return }
                        self?.receive(event, from: adoption.endpoint, generation: adoption.generation, callbackEpoch: adoption.callbackEpoch)
                    case .authenticationRetry: break
                    }
                })
            #if DEBUG
            coordinator.ownedBeforeAdmission = ownedBeforePairingAdmission
            coordinator.ownedBeforeAdoptedReconnectState = { [weak self] in await self?.ownedBeforeParentReconnectState?() }
            #endif
            pairingCoordinator = coordinator
            publishPairing(.init(id: id, address: nil, layer: nil, phase: .connecting))
            coordinator.start(after: retirement)
        } catch {
            publishPairing(.init(id: id, address: nil, layer: nil, phase: .failed(reason: error.localizedDescription)))
        }
        if running { recoveryCoordinator?.trigger(newEpisode: true) }
        return id
    }

    func admitPairing(_ connection: RemiConnection, endpoint: MachineEndpoint, hints: [MachineEndpoint],
                              hello: HelloAckMessage, authority: Data, origin: PairingOrigin?,
                              preference: MachineConnectionPreference) -> PairingAdoption {
        let index: Int
        if let origin, let existing = machines.firstIndex(where: { $0.pairingLifetime == origin.lifetime }) {
            index = existing
            retireProfileConnections(machineIndex: index,
                reason: "The pairing connection changed. Check the session before resuming again.")
        } else {
            machines.append(MachineState(endpoint: endpoint, displayName: endpoint.displayAddress))
            index = machines.count - 1
            machines[index].connectionPreference = preference
        }
        let navigationID = machines[index].id
        for hint in hints {
            if machines[index].routes.contains(where: { $0.id == hint.id }) { machines[index].replaceRoute(hint) }
            else { machines[index].appendPairingHint(hint) }
        }
        machines[index].preserveNavigationID(navigationID)
        machines[index].bindAuthenticatedPublicKey(authority)
        machines[index].activate(endpoint)
        let generation = UUID()
        running = true
        connections[endpoint] = connection
        connectionGenerations[endpoint] = generation
        parentByConnection[endpoint] = endpoint
        if endpoint.relayPin == nil { directParentHelloFences[endpoint] = connection.directParentHelloFence }
        let adoption = PairingAdoption(endpoint: endpoint, generation: generation, profileID: machines[index].id)
        receive(.hello(hello, authorityPublicKey: authority), from: endpoint, generation: generation,
            callbackEpoch: directParentHelloFences[endpoint]?.snapshot().0)
        recovery().start()
        return adoption
    }

    public func renameMachine(_ endpoint: MachineEndpoint, to proposedName: String) {
        let name = proposedName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 80,
              let index = machines.firstIndex(where: { $0.endpoint == endpoint }) else { return }
        machines[index].displayName = name
        machines[index].usesConfiguredDisplayName = true
    }

    @discardableResult public func removeMachine(_ endpoint: MachineEndpoint) -> Bool {
        recoveryCoordinator?.invalidate()
        defer {
            invalidateLocalConfigIfStale()
            if running { recoveryCoordinator?.trigger(newEpisode: true) }
        }
        registrationEpoch.replace(); answerEpoch.replace()
        let removedMachine = machines.first { $0.routingRoutes.contains(where: { $0.id == endpoint.id }) }
        if let removedMachine {
            supersedeNotificationEnables(host: removedMachine.id)
            notificationAttempts[removedMachine.id] = nil
            pairedNotificationStates[removedMachine.id] = nil
        }
        if removedMachine?.pairingLifetime == pairingOriginLifetime { pairingCoordinator?.cancel() }
        let configuredRoutes = removedMachine?.routingRoutes ?? [endpoint]
        for route in configuredRoutes {
            approvalPollTasks.removeValue(forKey: route)?.cancel()
            if let pin = route.relayPin, let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
               verifiedRelayNotification?.machine.room == room { verifiedRelayNotification = nil }
            pushTrustIntents.remove(route); pushRenewalIntents.remove(route)
            pendingRelayIDs.remove(route.id)
            relayPairingContexts.removeValue(forKey: route)
        }
        let answerIDs: [String] = pendingAnswers.compactMap { id, answer in
            let route = routeBySession[answer.key] ?? endpoint
            guard let parent = parentByConnection[route],
                  configuredRoutes.contains(where: { $0.id == parent.id }) else { return nil }
            return id
        }
        for id in answerIDs {
            pendingAnswers.removeValue(forKey: id)
            answerTimeoutTasks.removeValue(forKey: id)?.cancel()
        }
        let resumeRequestIDs = resumeAttemptsByRequest.compactMap { requestID, attempt in
            configuredRoutes.contains(where: { $0.id == attempt.parent.id }) ? requestID : nil
        }
        for requestID in resumeRequestIDs {
            finishResume(requestID: requestID, error: nil)
        }
        let machineIDs = Set(configuredRoutes.map(\.id) + [removedMachine?.machineID].compactMap { $0 })
        resumeErrorsBySession = resumeErrorsBySession.filter { !machineIDs.contains($0.key.machineID) }
        if let destination = resumedSessionDestination, machineIDs.contains(destination.machineID) {
            resumedSessionDestination = nil
        }
        let resolvedIDs = recentlyResolvedQuestions.filter { machineIDs.contains($0.machineID) }.map(\.id)
        recentlyResolvedQuestions.removeAll { machineIDs.contains($0.machineID) }
        for id in resolvedIDs {
            resolvedQuestionRemovalTasks.removeValue(forKey: id)?.cancel()
        }
        // Per-session tables are keyed by the machine profile id (`MachineState.id`), the same id
        // `sessionKey(machineID:sessionID:)` resolves to; the route and wire ids are covered too.
        let keyMachineIDs = machineIDs.union([removedMachine?.id].compactMap { $0 })
        let endpoints = parentByConnection.compactMap { connection, parent in
            configuredRoutes.contains(where: { $0.id == parent.id }) ? connection : nil
        }
        for child in endpoints {
            if let generation = connectionGenerations[child] {
                for key in outgoingByGroup.keys {
                    outgoingByGroup[key]?.connectionLost(endpoint: child, connection: generation)
                }
            }
            if let key = brokerKey(child), let generation = connectionGenerations[child] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectionGenerations.removeValue(forKey: child)
            if let connection = connections.removeValue(forKey: child) {
                Task { await connection.stop() }
            }
            parentByConnection[child] = nil
            failedChildConnections.remove(child)
        }
        // Callback/reconnect authority is invalidated before durable forget.
        if let pushStore {
            do {
                if let removedMachine {
                    for room in notificationRooms(for: removedMachine) { try pushStore.forgetMachine(room: room) }
                }
                for pin in configuredRoutes.compactMap(\.relayPin) {
                    try pushStore.forgetMachine(room: RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)))
                }
            } catch {
                latestOperationError = "The relay notification trust could not be removed. Try Forget again."
                if let index = machines.firstIndex(where: {
                    $0.routes.contains(where: { $0.id == endpoint.id })
                }) {
                    machines[index].status = .unavailable(reason: latestOperationError)
                }
                return false
            }
        }
        if let removedMachine, !removedMachine.isSecureProfile, let id = removedMachine.policyMachineID {
            MachineConnectionPolicyFence.shared.remove(machineID: id, owner: removedMachine.policyOwner)
        }
        for route in configuredRoutes {
            connectedRoutes.remove(route); failedDirectRoutes.remove(route); terminalRootStates[route] = nil
        }
        if let removedMachine {
            let retired = currentOutgoingScopes(for: removedMachine)
            if let scope = outgoingProfileScopes.removeValue(forKey: removedMachine.pairingLifetime) { outgoingConsolidatedScopes[scope] = nil }
            outgoingAuthenticatedAuthorities[removedMachine.pairingLifetime] = nil
            for scope in outgoingConsolidatedScopes.keys { outgoingConsolidatedScopes[scope]?.subtract(retired) }
        }
        // A secure profile forgotten in this session is never re-added from an older file (#1641).
        if let forgotten = removedMachine?.secureProfile?.id {
            forgottenSecureProfiles.insert(forgotten)
            // A refusal that names the removed entry no longer applies.
            if let notice = secureDuplicateNotice, notice.profiles.contains(forgotten) {
                if latestOperationError == notice.message { latestOperationError = nil }
                secureDuplicateNotice = nil
            }
            // Forgetting the entry in conflict lets the file's version be read again.
            if secureConflicts.remove(forgotten) != nil, secureConflicts.isEmpty {
                secureConflictIssue = nil
                secureProfilesReconciled = false
                secureReloadAfterConflict = true
                secureSaveDirty = true
            }
        }
        // An error a removed machine's socket sent is withdrawn with the machine (#1641).
        if let removedMachine, let scope = latestErrorScope, scope.lifetime == removedMachine.pairingLifetime
            || removedMachine.routingRoutes.contains(scope.route) {
            latestError = nil
        }
        machines.removeAll { state in state.routingRoutes.contains(where: { $0.id == endpoint.id }) }
        for route in configuredRoutes {
            pushEnabled.remove(route.id)
            helloAcksByEndpoint[route] = nil
        }
        for route in endpoints {
            helloAcksByEndpoint[route] = nil
        }
        for route in endpoints {
            loseStructuredChatTransport(route)
            blockedStructuredChat[route] = nil
            structuredChatReconnects[route] = nil
        }
        routeBySession = routeBySession.filter { _, route in !endpoints.contains(route) }
        sessionByKillRequest = sessionByKillRequest.filter { !keyMachineIDs.contains($0.value.machineID) }
        // Terminal text and partial file bytes go with the machine.
        retireTerminalViews { keyMachineIDs.contains($0.machineID) }
        retireImageAttachments(where: { keyMachineIDs.contains($0.machineID) }, sessionEnded: true)
        cancelActiveImageAdmissions { keyMachineIDs.contains($0.machineID) }
        for (key, ids) in retiredImageCleanupRecordIDs where keyMachineIDs.contains(key.machineID) {
            rehydratedBlockingImageRecordIDs.formUnion(ids)
            retiredImageCleanupRecordIDs[key] = nil
        }
        imageAttachments = imageAttachments.filter { !keyMachineIDs.contains($0.key.machineID) }
        fileDownloads = fileDownloads.filter { !keyMachineIDs.contains($0.key.machineID) }
        transcriptsBySession = transcriptsBySession.filter { !keyMachineIDs.contains($0.key.machineID) }
        userArrivals = userArrivals.filter { !keyMachineIDs.contains($0.key.machineID) }
        transcriptStaging = transcriptStaging.filter { !keyMachineIDs.contains($0.key.machineID) }
        transcriptLoadedOn = transcriptLoadedOn.filter { !keyMachineIDs.contains($0.key.machineID) }
        warmedPrioritizedTargets = warmedPrioritizedTargets.filter { !keyMachineIDs.contains($0.key.machineID) }
        prioritizedTranscripts.removeAll { keyMachineIDs.contains($0.machineID) }
        sessionViewsBySession = sessionViewsBySession.filter { !keyMachineIDs.contains($0.key.machineID) }
        for key in transcriptsLoading where keyMachineIDs.contains(key.machineID) { finishTranscriptLoad(key) }
        for machineID in machineIDs { recentRepositoriesByMachine[machineID] = nil }
        sessionProfileRecords = sessionProfileRecords.filter { !keyMachineIDs.contains($0.key.machineID) }
        forgetUncertainProfileCreates(machineIDs: keyMachineIDs)
        accountProfileSharing = accountProfileSharing.filter { !keyMachineIDs.contains($0.key) }
        return true
    }

    /// Retries a machine that is waiting for local approval a few seconds apart, for a bounded
    /// window, so approving the key on the machine connects without another tap (#1599). The
    /// loop ends when the machine leaves the waiting state, is removed, or the window closes.
    private func startApprovalPolling(for endpoint: MachineEndpoint) {
        guard approvalPollTasks[endpoint] == nil else { return }
        let policy = approvalPollPolicy
        approvalPollTasks[endpoint] = Task { [weak self] in
            let start = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: policy.interval)
                guard !Task.isCancelled, let self else { return }
                guard self.isWaitingForApproval(endpoint),
                      policy.shouldContinue(elapsed: ContinuousClock.now - start)
                else {
                    self.approvalPollTasks[endpoint] = nil
                    return
                }
                self.retryApproval(for: endpoint)
            }
        }
    }

    private func isWaitingForApproval(_ endpoint: MachineEndpoint) -> Bool {
        guard let index = machineIndex(containing: endpoint) else { return false }
        if case .waitingForApproval = machines[index].status { return true }
        return false
    }

    public func retryApproval(for endpoint: MachineEndpoint) {
        guard let connection = connections[endpoint] else { return }
        Task { await connection.retryAfterApproval() }
    }

    public func retryConnection(for endpoint: MachineEndpoint) {
        guard let index = machineIndex(containing: endpoint) else { return }
        guard machines[index].configurationIssue == nil else { return }
        if machines[index].durableMachinePublicKey != nil, !machines[index].isSecureProfile {
            if connections[endpoint] != nil { retryFailedChildren(of: endpoint) }
            recoveryCoordinator?.invalidate()
            for route in machines[index].routingRoutes { terminalRootStates[route] = nil }
            recoveryRequestedLifetimes.insert(machines[index].pairingLifetime)
            recovery().start()
            recovery().trigger(newEpisode: true)
            return
        }
        terminalRootStates[endpoint] = nil
        guard let connection = connections[endpoint] else {
            failedDirectRoutes.subtract(machines[index].routes)
            machines[index].status = .connecting
            startPermittedRoutes(machineIndex: index)
            return
        }
        retryFailedChildren(of: endpoint)
        Task { await connection.retry() }
    }

    private func retryFailedChildren(of endpoint: MachineEndpoint) {
        // A healthy hub does not retry itself. Explicit Retry also replaces its
        // rejected session sockets, preserving their advertising machine pin.
        let children = failedChildConnections.filter { parentByConnection[$0]?.id == endpoint.id }
        for child in children {
            connectionGenerations[child] = nil
            parentByConnection[child] = nil
            failedChildConnections.remove(child)
            if let rejected = connections.removeValue(forKey: child) { Task { await rejected.stop() } }
            connect(child, parent: endpoint)
        }
        if !children.isEmpty, let index = machineIndex(containing: endpoint) {
            machines[index].sessionConnectionIssue = nil
            latestOperationError = nil
        }
    }

    /// Resolves either the stable authenticated ID or the legacy endpoint ID. This keeps
    /// persisted notification/navigation destinations usable across the descriptor transition.
    public func machine(withIdentifier identifier: String) -> MachineState? {
        machines.first { $0.id == identifier || $0.machineID == identifier }
    }

    /// What the person sees when no permitted route reaches the machine.
    nonisolated static func unreachableMessage(layer: String) -> String {
        "Remi could not reach this machine over \(layer). Check that it is running and on the network, or choose another way to connect in the machine's settings."
    }

    /// The hub sends CLOSING while it shuts down (a restart, an update).
    nonisolated static func isExpectedClosure(_ error: ErrorMessage) -> Bool { error.code == "CLOSING" }

    nonisolated static let transcriptNotFoundCopy = "This session's history is not available yet."

    private nonisolated static func hasNonEmptyString(_ value: JSONValue?) -> Bool {
        guard case .string(let text)? = value else { return false }
        return !text.isEmpty
    }

    private nonisolated static func isTranscriptNotFoundError(_ error: ErrorMessage) -> Bool {
        guard error.code == "NOT_FOUND" else { return false }
        if error.message == transcriptNotFoundCopy { return true }
        if error.message.hasPrefix("Transcript for session "), error.message.hasSuffix(" not found") {
            return true
        }
        if error.message.hasPrefix("Subagent transcript not ready: ") { return true }
        return hasNonEmptyString(error.details?["sessionId"])
            || hasNonEmptyString(error.details?["currentSessionId"])
    }

    /// Human-facing copy for daemon errors whose wire message should not be shown verbatim (#1868).
    nonisolated static func displayMessage(for error: ErrorMessage) -> String {
        if isTranscriptNotFoundError(error) {
            return transcriptNotFoundCopy
        }
        return error.message
    }

    /// Maps wire errors to human-facing copy while preserving wire code, id, and structured details.
    nonisolated static func displayError(_ error: ErrorMessage) -> ErrorMessage {
        let message = displayMessage(for: error)
        guard message != error.message else { return error }
        return ErrorMessage(
            type: error.type,
            id: error.id,
            timestamp: error.timestamp,
            code: error.code,
            message: message,
            details: error.details
        )
    }

    public func clearLatestError() {
        latestError = nil
        latestOperationError = nil
        latestOperationNotice = nil
        resumeErrorsBySession.removeAll()
    }

    public func clearRelayNotificationNotice() {
        relayNotificationNotice = nil
    }

    /// The store's key for a session: the machine profile id (a legacy endpoint id is
    /// resolved to it) with the session id.
    public func sessionKey(machineID: String, sessionID: String) -> MachineSessionKey {
        MachineSessionKey(machineID: machine(withIdentifier: machineID)?.id ?? machineID, sessionID: sessionID)
    }

    public func isLoadingTranscript(machineID: String, sessionID: String) -> Bool {
        transcriptsLoading.contains(sessionKey(machineID: machineID, sessionID: sessionID))
    }

    public func transcriptRouteGeneration(machineID: String, sessionID: String) -> UUID? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let route = routeBySession[key], let current = connectionGenerations[route],
              transcriptRouteGenerations[key] == current else { return nil }
        return current
    }

    @discardableResult
    public func loadTranscript(machineID: String, sessionId: String) -> String? {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        guard let connection = connection(for: key) else { return nil }
        if transcriptsLoading.contains(key) || transcriptStaging[key] != nil {
            finishTranscriptLoad(key)
        }
        let request = TranscriptLoadRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId
        )
        transcriptsLoading.insert(key)
        if let route = routeBySession[key] { transcriptLoadStartedOn[key] = connectionGenerations[route] }
        if let previous = transcriptLoadTimers[key] { transcriptKeyByRequest[previous.requestID] = nil }
        transcriptLoadTimers[key]?.task.cancel()
        transcriptKeyByRequest[request.id] = key
        Task { [weak self] in
            do {
                #if DEBUG
                if let send = self?.ownedTranscriptSend { try await send(request); return }
                #endif
                try await connection.send(request)
            } catch { self?.finishTranscriptLoad(key, requestID: request.id) }
        }
        // The completion message is the normal end; this keeps a lost one from showing a spinner forever.
        let timeout = transcriptLoadTimeoutOverride ?? Self.transcriptLoadTimeout
        transcriptLoadTimers[key] = (request.id, Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            self?.finishTranscriptLoad(key, requestID: request.id)
        })
        return request.id
    }

    /// Ends a load. With a request id, only the load that request started: a stale timer or
    /// failure from a replaced request must not end the newer one.
    private func finishTranscriptLoad(_ key: MachineSessionKey, requestID: String? = nil, completed: Bool = false) {
        if let requestID, transcriptLoadTimers[key]?.requestID != requestID { return }
        transcriptLoadTimers.removeValue(forKey: key)?.task.cancel()
        transcriptKeyByRequest = transcriptKeyByRequest.filter { $0.value != key }
        // What arrived is shown even when the load did not finish; only a complete one counts as cached.
        if let staged = transcriptStaging.removeValue(forKey: key) {
            let transcript: RemiOrderedTranscript
            if let published = transcriptsBySession[key] {
                transcript = published
                if completed {
                    transcript.reconcileCompletedReplay(with: staged)
                } else {
                    for message in staged {
                        if transcript.hasEntry(message.entryUuid) {
                            transcript.updateInPlace(message)
                        } else {
                            transcript.apply(message)
                        }
                    }
                }
            } else {
                // A first load can transfer its staged instance without applying every entry again.
                transcript = staged
            }
            // Store the transcript so Observation publishes it: the staged instance on a first load,
            // otherwise the already published reference again, which copies nothing.
            transcriptsBySession[key] = transcript
            reconcileAcceptedOutgoing(for: key)
        }
        transcriptLoadStartedOn[key] = nil
        if completed, let route = routeBySession[key], let generation = connectionGenerations[route],
           isLiveSession(key) {
            transcriptLoadedOn[key] = generation
        }
        transcriptsLoading.remove(key)
    }

    /// Whether the key is a session of its machine's own daemon (listed with source "daemon").
    private func isLiveSession(_ key: MachineSessionKey) -> Bool {
        machines.first { $0.id == key.machineID }?.activeSessions.contains { $0.sessionId == key.sessionID } == true
    }

    /// Loads a session's transcript unless this connection already holds it whole or is loading
    /// it on the current connection. Only a live session of the machine is kept (see
    /// `transcriptLoadedOn`); a subagent or ended session is read again each time. A load that
    /// started on a connection that has since been replaced does not count as loading.
    /// Returns whether a request went out.
    @discardableResult
    public func ensureTranscript(machineID: String, sessionId: String) -> Bool {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        let current = routeBySession[key].flatMap { connectionGenerations[$0] }
        if transcriptsLoading.contains(key), transcriptLoadStartedOn[key] == current { return false }
        if let current, transcriptLoadedOn[key] == current { return false }
        return loadTranscript(machineID: machineID, sessionId: sessionId) != nil
    }

    /// The most loads one `warmActiveTranscripts` call starts, so a machine with many sessions
    /// does not hold them all.
    nonisolated static let warmTranscriptLimit = 24

    /// The order warming visits sessions: one from each machine in turn, so no machine uses up
    /// the limit before the others get a session.
    nonisolated static func warmOrder(_ lists: [(machineID: String, sessionIDs: [String])]) -> [(machineID: String, sessionID: String)] {
        var order: [(machineID: String, sessionID: String)] = []
        var round = 0
        while lists.contains(where: { round < $0.sessionIDs.count }) {
            for list in lists where round < list.sessionIDs.count { order.append((list.machineID, list.sessionIDs[round])) }
            round += 1
        }
        return order
    }

    /// Prioritizes the currently viewed session (and optional subagent conversation) ahead
    /// of the round-robin `warmActiveTranscripts()` batch.
    public func prioritizeTranscript(machineID: String, sessionID: String, conversationID: String? = nil) {
        var prioritized: [(machineID: String, sessionID: String)] = []
        if let conversationID, !conversationID.isEmpty, conversationID != sessionID {
            prioritized.append((machineID: machineID, sessionID: conversationID))
        }
        prioritized.append((machineID: machineID, sessionID: sessionID))
        prioritizedTranscripts = prioritized
        warmedPrioritizedTargets.removeAll()
    }

    public func clearPrioritizedTranscript() {
        prioritizedTranscripts.removeAll()
        warmedPrioritizedTargets.removeAll()
    }

    /// Loads the transcript of live sessions on connected machines that are not loaded yet, in
    /// `warmOrder`, stopping after `warmTranscriptLimit` loads started in this call. Sessions
    /// already loaded or loading do not count toward the limit. Cheap to call again.
    public func warmActiveTranscripts() {
        warmTranscripts(in: machines.filter { $0.status == .connected }.map { ($0.id, $0.activeSessions.map(\.sessionId)) })
    }

    /// The loading half of `warmActiveTranscripts`, over the given machines' session ids.
    func warmTranscripts(in lists: [(machineID: String, sessionIDs: [String])]) {
        var started = 0
        for target in prioritizedTranscripts {
            guard started < Self.warmTranscriptLimit else { return }
            let key = sessionKey(machineID: target.machineID, sessionID: target.sessionID)
            guard machines.first(where: { $0.id == key.machineID })?.status == .connected else { continue }
            guard let route = routeBySession[key], let generation = connectionGenerations[route] else { continue }
            if warmedPrioritizedTargets[key] == generation { continue }
            if ensureTranscript(machineID: key.machineID, sessionId: key.sessionID) {
                warmedPrioritizedTargets[key] = generation
                started += 1
            } else if (transcriptsLoading.contains(key) && transcriptLoadStartedOn[key] == generation)
                        || transcriptLoadedOn[key] == generation {
                warmedPrioritizedTargets[key] = generation
            }
        }
        for (machineID, sessionID) in Self.warmOrder(lists) {
            guard started < Self.warmTranscriptLimit else { return }
            if ensureTranscript(machineID: machineID, sessionId: sessionID) { started += 1 }
        }
    }

    func hasStagedTranscript(for key: MachineSessionKey) -> Bool { transcriptStaging[key] != nil }

    nonisolated static let transcriptLoadTimeout: Duration = .seconds(45)

    public func answer(
        machineID: String,
        sessionId: String,
        questionId: String,
        answer: String,
        claudeSessionId: String? = nil,
        selections: [AnswerSelection]? = nil,
        cancel: Bool? = nil,
        message: String? = nil
    ) {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        guard let connection = connection(for: key) else { return }
        let response = AnswerMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId,
            questionId: questionId,
            answer: answer,
            claudeSessionId: claudeSessionId,
            selections: selections,
            cancel: cancel,
            message: message
        )
        if let route = routeBySession[key], route.relayPin != nil {
            guard pendingAnswers.count < 64 else {
                latestOperationError = "Too many answers are awaiting confirmation. Wait before answering."
                return
            }
            guard !pendingAnswers.values.contains(where: { $0.key == key && $0.questionId == questionId }) else { return }
            pendingAnswers[response.id] = PendingAnswer(machineID: key.machineID, message: response)
            answerTimeoutTasks[response.id] = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                self?.finishAnswer(response.id, outcome: "uncertain")
            }
        }
        Task {
            do { try await connection.send(response) }
            catch { self.finishAnswer(response.id, outcome: "uncertain") }
        }
    }

    public func localQuestionNotification(for destination: RemiNavigationDestination) -> LocalQuestionNotificationPlan? {
        guard let questionID = destination.questionID,
              let machine = machine(withIdentifier: destination.machineID),
              machine.status == .connected, machine.endpoint.relayPin == nil,
              let route = routeBySession[sessionKey(machineID: machine.id, sessionID: destination.sessionID)], route.relayPin == nil,
              parentByConnection[route] == machine.endpoint,
              let generation = connectionGenerations[route],
              let current = machine.question(sessionID: destination.sessionID, questionID: questionID),
              current.question.agentId == destination.agentID else { return nil }
        return LocalQuestionNotificationPlan(machineID: machine.id, message: current, generation: generation)
    }

    public func answerLocalNotification(_ plan: LocalQuestionNotificationPlan,
                                        identifier: String) async -> LocalNotificationAnswerOutcome {
        let destination = plan.destination
        guard let questionID = destination.questionID,
              !Task.isCancelled,
              let machine = machine(withIdentifier: destination.machineID),
              machine.status == .connected, machine.endpoint.relayPin == nil,
              let route = routeBySession[sessionKey(machineID: machine.id, sessionID: destination.sessionID)], route.relayPin == nil,
              parentByConnection[route] == machine.endpoint,
              let generation = connectionGenerations[route], let connection = connections[route],
              let current = machine.question(sessionID: destination.sessionID, questionID: questionID),
              let value = plan.answerValue(identifier: identifier, current: current,
                    machineID: machine.id, generation: generation) else { return .refused }
        guard localNotificationAnswers.count < 8, !localNotificationAnswers.contains(destination) else { return .busy }
        localNotificationAnswers.insert(destination)
        defer { localNotificationAnswers.remove(destination) }
        let response = AnswerMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
            sessionId: current.sessionId, questionId: current.question.id, answer: value,
            claudeSessionId: current.claudeSessionId, selections: nil, cancel: nil, message: nil)
        let permit = RelayRegistrationEpoch(), allowed = permit.capture()
        let lifetimeStore = answerEpoch, lifetime = answerEpoch.capture()
        let validate: @Sendable () throws -> Void = {
            guard permit.matches(allowed), lifetimeStore.matches(lifetime), !Task.isCancelled else {
                throw CancellationError()
            }
        }
        return await withTaskCancellationHandler {
            var attempted = false
            do {
                try Task.checkCancellation()
                #if DEBUG
                try await ownedBeforeLocalAnswerSend?()
                #endif
                try validate()
                attempted = true
                let result = try await connection.exchange(response, id: response.id,
                    expected: .answer(session: response.sessionId, question: response.questionId),
                    until: ContinuousClock.now.advanced(by: .seconds(15)), validate: validate)
                guard case .answer(let receipt) = result else { return .uncertain }
                switch receipt.outcome {
                case "delivered": return .delivered
                case "stale", "stale-binding", "session-not-found": return .stale
                case "busy": return .busy
                default: return .uncertain
                }
            } catch { return attempted ? .uncertain : .refused }
        } onCancel: { permit.replace() }
    }

    public func outgoingMessages(machineID: String, sessionID: String) -> [OutgoingMessage] {
        outgoingBySession[sessionKey(machineID: machineID, sessionID: sessionID)]?.items ?? []
    }

    /// A current Hello can identify Codex before the same session's list row does.
    public func nativeChatHarness(machineID: String, session: DiscoverableSession) -> String? {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        return nativeChatHarness(for: key, listedHarness: session.harness)
    }

    private func nativeChatHarness(for key: MachineSessionKey, listedHarness: String?) -> String? {
        if let endpoint = routeBySession[key] {
            if structuredChatRoutes[endpoint]?.attachments[key.sessionID]?.harness == "codex" { return "codex" }
            if let hello = helloAcksByEndpoint[endpoint], hello.generation == connectionGenerations[endpoint],
               let sessionID = hello.sessionId, WireGuards.same(sessionID, key.sessionID),
               hello.harness?.lowercased() == "codex" {
                return hello.harness
            }
        }
        return listedHarness
    }

    private func isLiveConnectedRoute(_ endpoint: MachineEndpoint) -> Bool {
        guard connections[endpoint] != nil, let generation = connectionGenerations[endpoint] else {
            return false
        }
        return connectedRoutes.contains(endpoint)
            || helloAcksByEndpoint[endpoint]?.generation == generation
    }

    private func resolvedChatMode(
        for key: MachineSessionKey,
        session: DiscoverableSession,
        machine: MachineState?
    ) -> SessionChatMode {
        let harness = nativeChatHarness(for: key, listedHarness: session.harness)?.lowercased()
        let route = routeBySession[key]
        let liveHello: EndpointHelloRecord? = route.flatMap { route in
            guard connections[route] != nil, let generation = connectionGenerations[route],
                  let hello = helloAcksByEndpoint[route], hello.generation == generation,
                  let sid = hello.sessionId, WireGuards.same(sid, key.sessionID) else { return nil }
            return hello
        }
        let structuredEndpoint = machine.flatMap { structuredChatEndpoint(for: key, machine: $0) }
        let liveStructuredState: StructuredChatRouteState? = structuredEndpoint.flatMap { endpoint in
            guard let machine, connections[endpoint] != nil, let generation = connectionGenerations[endpoint],
                  let state = structuredChatRoutes[endpoint],
                  state.lifetime == machine.pairingLifetime,
                  state.connection == generation else { return nil }
            return state
        }
        let childAttachment = liveStructuredState?.attachments[key.sessionID]
        let explicitMode = session.chatMode ?? childAttachment?.chatMode ?? liveHello?.chatMode
        if harness == "agy" {
            return .readOnly
        }
        return explicitMode
            ?? SessionChatMode.legacy(harness: harness, acceptsTypedChat: session.acceptsTypedChat)
    }

    public func composerReadiness(machineID: String, session: DiscoverableSession) -> UnifiedComposerReadiness {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        let harness = nativeChatHarness(for: key, listedHarness: session.harness)?.lowercased()
        let machine = machine(withIdentifier: machineID)
        let route = routeBySession[key]
        let liveHello: EndpointHelloRecord? = route.flatMap { route in
            guard connections[route] != nil, let generation = connectionGenerations[route],
                  let hello = helloAcksByEndpoint[route], hello.generation == generation,
                  let sid = hello.sessionId, WireGuards.same(sid, key.sessionID) else { return nil }
            return hello
        }
        let structuredEndpoint = machine.flatMap { structuredChatEndpoint(for: key, machine: $0) }
        let liveStructuredState: StructuredChatRouteState? = structuredEndpoint.flatMap { endpoint in
            guard let machine, connections[endpoint] != nil, let generation = connectionGenerations[endpoint],
                  let state = structuredChatRoutes[endpoint],
                  state.lifetime == machine.pairingLifetime,
                  state.connection == generation else { return nil }
            return state
        }
        let childAttachment = liveStructuredState?.attachments[key.sessionID]
        let mode = resolvedChatMode(for: key, session: session, machine: machine)
        let routeMode: ComposerRouteMode
        if let route {
            routeMode = route.relayPin != nil ? .relay : .direct
        } else if let machine {
            routeMode = machine.endpoint.relayPin != nil ? .relay : .direct
        } else {
            routeMode = .offline
        }
        let connectionState: ComposerConnectionState
        if let machine {
            switch machine.status {
            case .connecting:
                connectionState = .connecting
            case .connected:
                if let route {
                    if isLiveConnectedRoute(route) {
                        connectionState = .connected
                    } else if connections[route] != nil, connectionGenerations[route] != nil,
                              !failedDirectRoutes.contains(route), !failedChildConnections.contains(route) {
                        connectionState = .connecting
                    } else {
                        connectionState = .offline
                    }
                } else if machine.endpoint.relayPin != nil
                    || session.wsPort == nil
                    || session.wsPort == machine.endpoint.port {
                    connectionState = isLiveConnectedRoute(machine.endpoint) ? .connected : .offline
                } else if let port = session.wsPort {
                    let child = machine.endpoint.sessionChild(port: port)
                    if isLiveConnectedRoute(child) {
                        connectionState = .connected
                    } else if connections[child] != nil, connectionGenerations[child] != nil,
                              !failedChildConnections.contains(child) {
                        connectionState = .connecting
                    } else {
                        connectionState = .offline
                    }
                } else {
                    connectionState = .offline
                }
            default:
                connectionState = .offline
            }
        } else {
            connectionState = .offline
        }
        let isQueued = liveHello?.attachState == "queued" || childAttachment?.attachState == "queued"
        let structuredState = mode == .structured
            ? structuredChatComposerState(machineID: machineID, session: session)
            : nil
        return UnifiedComposerReadiness.project(
            chatMode: mode,
            routeMode: routeMode,
            harness: harness,
            connectionState: connectionState,
            isLiveSession: session.source == "daemon",
            isQueued: isQueued,
            acceptsTypedChat: session.acceptsTypedChat,
            structuredState: structuredState
        )
    }

    public func nativeChatAvailable(machineID: String, session: DiscoverableSession) -> Bool {
        composerReadiness(machineID: machineID, session: session).isReady
    }

    public func structuredChatComposerState(machineID: String, session: DiscoverableSession) -> StructuredChatComposerState? {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        guard nativeChatHarness(for: key, listedHarness: session.harness)?.lowercased() == "codex" else { return nil }
        guard session.source == "daemon", session.canAttach != false,
              let machine = machine(withIdentifier: machineID) else { return .unavailable }
        guard let route = structuredChatEndpoint(for: key, machine: machine) else {
            return machine.status == .connecting ? .connecting : .unavailable
        }
        if structuredChatReconnects[route]?.lifetime == machine.pairingLifetime { return .connecting }
        if blockedStructuredChat[route] == machine.pairingLifetime { return .needsReconnect }
        guard let state = structuredChatRoutes[route], state.lifetime == machine.pairingLifetime,
              state.connection == connectionGenerations[route] else {
            if machine.status == .connecting || (connections[route] != nil && helloAcksByEndpoint[route] == nil
                && !failedChildConnections.contains(route) && machine.status == .connected) { return .connecting }
            return .unavailable
        }
        if state.controller.blocked { return .needsReconnect }
        if state.controller.isSubmitting { return .submitting }
        guard let attachment = state.attachments[key.sessionID] else {
            if route.relayPin != nil, !state.unavailableChildren.contains(key.sessionID) { return .connecting }
            return .unavailable
        }
        guard attachment.supportsChat, state.controller.sequenceRefusal(for: key.sessionID) == nil else { return .unavailable }
        if attachment.threadID == nil { return .waitingForThread }
        return structuredChatContext(for: key, on: route) == nil ? .unavailable : .ready
    }

    private func structuredChatEndpoint(for key: MachineSessionKey, machine: MachineState) -> MachineEndpoint? {
        if let route = routeBySession[key] { return route }
        if machine.endpoint.relayPin != nil { return machine.endpoint }
        guard let port = machine.sessions.first(where: { $0.sessionId == key.sessionID })?.wsPort else { return nil }
        return port == machine.endpoint.port ? machine.endpoint : machine.endpoint.sessionChild(port: port)
    }

    private func structuredChatContext(for key: MachineSessionKey, on endpoint: MachineEndpoint) -> StructuredChatController.Context? {
        guard routeBySession[key] == endpoint, let machine = machine(withIdentifier: key.machineID),
              machine.status == .connected, let state = structuredChatRoutes[endpoint],
              state.connection == connectionGenerations[endpoint], state.lifetime == machine.pairingLifetime,
              let session = machine.sessions.first(where: { $0.sessionId == key.sessionID }),
              session.source == "daemon", session.canAttach != false,
              resolvedChatMode(for: key, session: session, machine: machine) == .structured,
              let threadID = state.attachments[key.sessionID]?.boundThread else { return nil }
        return .init(generation: state.controller.generation, sessionID: key.sessionID, threadID: threadID)
    }

    public func structuredChatTransportID(machineID: String, sessionID: String) -> UUID? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID), machine.endpoint.relayPin != nil,
              let endpoint = structuredChatEndpoint(for: key, machine: machine),
              let state = structuredChatRoutes[endpoint], state.lifetime == machine.pairingLifetime,
              state.connection == connectionGenerations[endpoint] else { return nil }
        return state.controller.generation
    }

    /// Relay attachment is a metadata-only Hello on the already admitted machine channel.
    public func prepareStructuredChat(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { $0.sessionId == sessionID }),
              session.source == "daemon", session.canAttach != false,
              nativeChatHarness(machineID: machineID, session: session) == "codex",
              let route = structuredChatEndpoint(for: key, machine: machine), route.relayPin != nil,
              let connection = connections[route], let state = structuredChatRoutes[route],
              state.connection == connectionGenerations[route], state.lifetime == machine.pairingLifetime,
              blockedStructuredChat[route] != machine.pairingLifetime, !state.controller.blocked,
              state.attachments[sessionID]?.attached != true, !state.requestedChildren.contains(sessionID) else { return }
        structuredChatRoutes[route]?.requestedChildren.insert(sessionID)
        structuredChatRoutes[route]?.unavailableChildren.remove(sessionID)
        let socket = state.controller.generation
        Task { [weak self] in
            guard await !connection.attachRelayStructuredChat(sessionID: sessionID, generation: socket),
                  let self, self.structuredChatRoutes[route]?.controller.generation == socket else { return }
            self.structuredChatRoutes[route]?.unavailableChildren.insert(sessionID)
        }
    }

    public func reconnectStructuredChat(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { $0.sessionId == sessionID }),
              structuredChatComposerState(machineID: machineID, session: session) == .needsReconnect,
              let route = structuredChatEndpoint(for: key, machine: machine),
              let connection = connections[route], let generation = connectionGenerations[route],
              structuredChatReconnects[route] == nil else { return }
        let attempt = StructuredChatReconnect(lifetime: machine.pairingLifetime, connection: generation,
                                             sessionID: sessionID)
        structuredChatReconnects[route] = attempt
        blockedStructuredChat[route] = attempt.lifetime
        Task { [weak self] in
            await connection.stop()
            guard let self, self.connectionIsCurrent(route, generation: generation),
                  self.connections[route] === connection, self.structuredChatReconnects[route]?.id == attempt.id else { return }
            await connection.startIf(structuredChatReconnect: attempt.id) { [weak self] in
                await self?.connectionIsCurrent(route, generation: generation) == true
            }
            do { try await Task.sleep(for: .seconds(35)) } catch { return }
            if self.structuredChatReconnects[route]?.id == attempt.id {
                self.structuredChatReconnects[route] = nil
            }
        }
    }

    private func loseStructuredChatTransport(_ endpoint: MachineEndpoint, blockIfUsed: Bool = false) {
        guard let state = structuredChatRoutes.removeValue(forKey: endpoint) else { return }
        state.controller.transportLost(blockIfUsed: blockIfUsed)
        if state.controller.blocked { blockedStructuredChat[endpoint] = state.lifetime }
    }

    private func revalidateStructuredChat(on endpoint: MachineEndpoint, machineID: String) {
        guard let state = structuredChatRoutes[endpoint], let sessionID = state.controller.pendingSessionID else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        state.controller.updateContext(structuredChatContext(for: key, on: endpoint), sessionID: sessionID)
    }

    private func sendStructuredChat(_ content: String, key: MachineSessionKey, machine: MachineState) -> Bool {
        if let listed = machine.sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) }),
           resolvedChatMode(for: key, session: listed, machine: machine) != .structured {
            setTransientOperationError("This session cannot accept chat on its current connection. Your draft is still here.")
            return false
        }
        guard let endpoint = routeBySession[key], let connection = connections[endpoint],
              let state = structuredChatRoutes[endpoint], blockedStructuredChat[endpoint] != machine.pairingLifetime,
              structuredChatReconnects[endpoint] == nil else {
            setTransientOperationError("Codex chat is unavailable on this connection. Your draft is still here.")
            return false
        }
        let scope = ensureOutgoingScope(for: machine)
        let groupID = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let socket = state.controller.generation
        let origin = OutgoingOrigin(endpoint: endpoint, connection: state.connection, socket: socket)
        var requestID: String?
        let refusal = state.controller.submit(content, in: structuredChatContext(for: key, on: endpoint),
                                               timeout: structuredChatTimeout) { request in
            requestID = request.header.id
            return trackOutgoing(key: key, id: request.header.id, content: request.content, origin: origin,
                                 scope: scope, relayAwaitsAcceptance: false, structured: true)
        } send: { submission in
            await connection.sendStructuredChat(submission, generation: socket)
        } settled: { [weak self] outcome in
            guard let requestID else { return }
            self?.outgoingByGroup[groupID]?.settleStructured(id: requestID, origin: origin, outcome: outcome)
            if case .accepted = outcome { self?.reconcileAcceptedOutgoing(for: key) }
        }
        if let refusal {
            let reason = switch refusal {
            case .malformed: "Enter nonblank Codex chat text of at most 16 KiB without null characters."
            case .busy: "A Codex message is still awaiting a result."
            case .sequence: "The Codex chat sequence is exhausted."
            default: "Codex chat cannot send on this attachment."
            }
            setTransientOperationError("\(reason) Your draft is still here.")
            return false
        }
        return true
    }

    @discardableResult
    public func sendChat(machineID: String, sessionId: String, content: String, claudeSessionId: String? = nil) async -> Bool {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        guard let machine = machine(withIdentifier: key.machineID) else {
            latestOperationError = "Cannot send message: this session is unavailable."
            return false
        }
        let listed = machine.sessions.first { WireGuards.same($0.sessionId, key.sessionID) }
        if let listed {
            let readiness = composerReadiness(machineID: machine.id, session: listed)
            switch readiness.chatMode {
            case .readOnly:
                setTransientOperationError("This session cannot accept chat on its current connection. Your draft is still here.")
                return false
            case .structured:
                return sendStructuredChat(content, key: key, machine: machine)
            case .ptyGuarded:
                break
            }
        } else if nativeChatHarness(for: key, listedHarness: nil)?.lowercased() == "codex" {
            return sendStructuredChat(content, key: key, machine: machine)
        }
        guard let endpoint = routeBySession[key], let generation = connectionGenerations[endpoint],
              let connection = connections[endpoint], let chat = await connection.chatOrigin(for: sessionId),
              connectionGenerations[endpoint] == generation, connections[endpoint] === connection,
              routeBySession[key] == endpoint, let current = self.machine(withIdentifier: key.machineID) else {
            latestOperationError = "Cannot send message: this session is unavailable."
            return false
        }
        let currentSession = current.sessions.first { WireGuards.same($0.sessionId, key.sessionID) }
        let currentHarness = nativeChatHarness(for: key, listedHarness: currentSession?.harness)?.lowercased()
        guard currentHarness != "codex",
              currentSession.map({
                  let readiness = composerReadiness(machineID: current.id, session: $0)
                  return readiness.chatMode == .ptyGuarded && readiness.isReady
              }) ?? (currentHarness == nil) else {
            setTransientOperationError("This session cannot accept chat on its current connection. Your draft is still here.")
            return false
        }
        let scope = ensureOutgoingScope(for: current)
        let groupID = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let origin = OutgoingOrigin(endpoint: endpoint, connection: generation, socket: chat.socket)
        let messageID = UUID().uuidString.lowercased()
        let isEmptyImageOnly = content.isEmpty
        let claim = claimInsertedImageDraftForSend(
            machineID: machine.id,
            sessionID: sessionId,
            messageID: messageID,
            origin: origin,
            contentIsEmpty: isEmptyImageOnly,
            requestedClaudeSessionId: claudeSessionId
        )
        let effectiveClaudeSessionID: String?
        let imageSendPermit: RemiConnection.ImageSendPermit?
        switch claim {
        case .blocked(let reason):
            latestOperationError = reason
            return false
        case .notApplicable:
            effectiveClaudeSessionID = claudeSessionId
            imageSendPermit = nil
        case .claimed(let permit, let bindingID):
            effectiveClaudeSessionID = bindingID
            imageSendPermit = permit
        }
        let message = UserInputMessage(
            id: messageID,
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId,
            content: content,
            claudeSessionId: effectiveClaudeSessionID
        )
        let displayContent = isEmptyImageOnly ? "[Image draft]" : content
        guard trackOutgoing(key: key, id: message.id, content: displayContent, origin: origin, scope: scope,
                            relayAwaitsAcceptance: endpoint.relayPin == nil ? nil : chat.relayAwaitsAcceptance) else {
            finishImageDraftSend(machineID: machine.id, sessionID: sessionId, messageID: message.id, result: .notInvoked)
            latestOperationError = Self.outgoingCapacityMessage
            return false
        }
        // The transport fences the actual invocation to this concrete socket, including a
        // queued relay send, and for claimed image drafts also enforces the revocable permit,
        // direct WSS Claude child binding, and expiry right before the socket write. Returning
        // true transfers draft ownership to this retained row; it is not an acceptance claim and
        // never triggers a retry.
        let sendResult = await connection.sendChat(message, origin: chat.socket, imageSendPermit: imageSendPermit)
        finishImageDraftSend(machineID: machine.id, sessionID: sessionId, messageID: message.id, result: sendResult)
        return recordOutgoingSendResult(sendResult, groupID: groupID, messageID: message.id, origin: origin)
    }

    /// The result reduces into the namespace captured before invocation, even if routing or the
    /// configured profile changes while the transport is suspended.
    func recordOutgoingSendResult(_ result: RemiConnection.ChatSendResult, groupID: OutgoingGroupID,
                                  messageID: String, origin: OutgoingOrigin) -> Bool {
        switch result {
        case .handedOff:
            outgoingByGroup[groupID]?.markHandedOff(id: messageID, origin: origin)
            if let message = outgoingByGroup[groupID]?.message(id: messageID, origin: origin),
               message.awaitsAcceptance, message.delivery == .handedOff {
                let delay = outgoingAcceptanceDelay
                Task { [weak self] in
                    do { try await Task.sleep(for: delay) } catch { return }
                    self?.outgoingByGroup[groupID]?.markUncertain(id: messageID, origin: origin)
                }
            }
        case .uncertain:
            outgoingByGroup[groupID]?.markUncertain(id: messageID, origin: origin)
        case .notInvoked:
            dismissOutgoing(groupID: groupID, messageID: messageID)
            setTransientOperationError("Message was not handed to the connection. Your draft is still here.")
            return false
        }
        return true
    }

    /// How long a "try again" error stays up before it clears itself.
    public nonisolated static let transientErrorDuration: Duration = .seconds(12)

    /// Shows `message` as the latest operation error and clears it after `duration`, unless
    /// something else has replaced it by then. For an error the person can simply retry, like a
    /// message that did not send, which should not sit on screen for good. Other errors keep
    /// needing a dismiss.
    func setTransientOperationError(_ message: String, for duration: Duration = MachineStore.transientErrorDuration) {
        let token = UUID()
        transientOperationErrorToken = token
        latestOperationError = message
        Task { [weak self] in
            try? await Task.sleep(for: duration)
            guard let self, self.transientOperationErrorToken == token,
                  self.latestOperationError == message else { return }
            self.latestOperationError = nil
        }
    }

    private func ensureOutgoingScope(for machine: MachineState) -> OutgoingProfileScope {
        let authority = outgoingAuthenticatedAuthorities[machine.pairingLifetime]
        if let existing = outgoingProfileScopes[machine.pairingLifetime], existing.authenticatedAuthority == authority { return existing }
        if let old = outgoingProfileScopes[machine.pairingLifetime] { outgoingConsolidatedScopes[old] = nil }
        let scope = OutgoingProfileScope(profileLifetime: machine.pairingLifetime, authenticatedAuthority: authority)
        outgoingProfileScopes[machine.pairingLifetime] = scope
        return scope
    }

    private func currentOutgoingScopes(for machine: MachineState) -> Set<OutgoingProfileScope> {
        guard let own = outgoingProfileScopes[machine.pairingLifetime] else { return [] }
        return (outgoingConsolidatedScopes[own] ?? []).union([own])
    }

    private func outgoingItems(in scopes: Set<OutgoingProfileScope>, sessionID: String) -> [OutgoingMessage] {
        outgoingByGroup.filter { scopes.contains($0.key.profile) && $0.key.sessionID == sessionID }
            .flatMap { $0.value.items }.sorted { $0.createdAt < $1.createdAt }
    }

    /// Profiles share a send budget only after actual authenticated route consolidation.
    /// Existing rows above the merged cap survive; further sends wait for explicit dismissal.
    private func quotaScopes(containing scope: OutgoingProfileScope) -> Set<OutgoingProfileScope> {
        var related: Set<OutgoingProfileScope> = [scope]
        for machine in machines {
            let current = currentOutgoingScopes(for: machine)
            if current.contains(scope) { related.formUnion(current) }
        }
        return related
    }

    /// Tracks a single explicit intent. No timer, transcript match or reconnect removes it.
    /// An explicit scope is used by state-only controls without a configured machine.
    @discardableResult
    func trackOutgoing(key: MachineSessionKey, id: String, content: String, origin: OutgoingOrigin,
                       scope suppliedScope: OutgoingProfileScope? = nil,
                       relayAwaitsAcceptance: Bool? = nil, structured: Bool = false) -> Bool {
        let machine = machine(withIdentifier: key.machineID)
        guard let scope = suppliedScope ?? machine.map({ ensureOutgoingScope(for: $0) }) else { return false }
        let groupID = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let related = quotaScopes(containing: scope)
        makeRoomForOutgoing(groupID: groupID, scopes: related, sessionID: key.sessionID)
        let retained = outgoingItems(in: related, sessionID: key.sessionID).count
        guard outgoingCount < Self.outgoingRowLimit, retained < OutgoingMessages.limit,
              outgoingByGroup[groupID] != nil || outgoingByGroup.count < Self.outgoingSessionLimit else { return false }
        let awaitsAcceptance = relayAwaitsAcceptance ??
            (chatAcceptanceGenerations[origin.endpoint] == origin.connection)
        guard outgoingByGroup[groupID, default: OutgoingMessages()].add(
            id: id, content: content, origin: origin, groupID: groupID, awaitsAcceptance: awaitsAcceptance,
            structured: structured, arrivalAtSend: userArrivals[key]?.count ?? 0) else { return false }
        if outgoingLabels[groupID] == nil {
            outgoingLabels[groupID] = (key, machine?.displayName ?? key.machineID,
                machine?.sessions.first { $0.sessionId == key.sessionID }?.name ?? key.sessionID)
        }
        if structured { return true }
        // The receipt deadline covers the wait for the transport handoff. A message that was handed
        // to a daemon that reports acceptance is then governed by the longer acceptance wait,
        // armed at the handoff (`recordOutgoingSendResult`), so the 15 seconds never cuts it short.
        let delay = outgoingUncertaintyDelay
        Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self else { return }
            if let message = self.outgoingByGroup[groupID]?.message(id: id, origin: origin),
               message.awaitsAcceptance, message.delivery == .handedOff { return }
            self.outgoingByGroup[groupID]?.markUncertain(id: id, origin: origin)
        }
        return true
    }

    public func dismissOutgoing(groupID: OutgoingGroupID, messageID: String) {
        outgoingByGroup[groupID]?.dismiss(id: messageID)
        retireOutgoingGroupIfEmpty(groupID)
    }

    /// How far a transcript entry's own clock may precede the app's when it is matched to a message
    /// sent from here. The entry is stamped by the agent's machine and the message by this device;
    /// a larger skew leaves an accepted bubble until it is dismissed, which is harmless.
    nonisolated static let acceptedClockSkew: TimeInterval = 120

    private static let fractionalISO8601: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plainISO8601 = ISO8601DateFormatter()
    private static func parseISO8601(_ text: String) -> Date? {
        fractionalISO8601.date(from: text) ?? plainISO8601.date(from: text)
    }

    /// Removes this session's accepted messages that the transcript now shows: a user entry with the
    /// same text, stamped no earlier than the message was created (less clock skew). This is display
    /// reconciliation only, not a delivery claim: acceptance already came from a daemon result, and
    /// matching text proves nothing about delivery (#1710). Without a loaded transcript nothing
    /// matches and the message stays as an accepted bubble until dismissed or the session ends.
    private func reconcileAcceptedOutgoing(for key: MachineSessionKey) {
        guard var arrivals = userArrivals[key], !arrivals.entries.isEmpty else { return }
        var rows: [(group: OutgoingGroupID, message: OutgoingMessage)] = []
        for groupID in outgoingByGroup.keys where outgoingLabels[groupID]?.key == key {
            rows += (outgoingByGroup[groupID]?.acceptedMessages ?? []).map { (groupID, $0) }
        }
        rows.sort { $0.message.createdAt < $1.message.createdAt }
        var retired: [OutgoingGroupID: Set<String>] = [:]
        for (groupID, message) in rows {
            let text = message.content.trimmingCharacters(in: .whitespacesAndNewlines)
            let earliest = message.createdAt.addingTimeInterval(-Self.acceptedClockSkew)
            // The entry must be one the client first received after this message was tracked, and
            // each entry shows one message, the oldest accepted first, so neither an earlier
            // identical prompt nor one entry for two identical messages can retire a row early.
            guard let entry = arrivals.entries.firstIndex(where: {
                !$0.consumed && $0.sequence > message.arrivalAtSend && $0.text == text
                    && $0.createdAt.map { $0 >= earliest } == true
            }) else { continue }
            arrivals.entries[entry].consumed = true
            retired[groupID, default: []].insert(message.id)
        }
        userArrivals[key] = arrivals
        for (groupID, ids) in retired {
            outgoingByGroup[groupID]?.removeAccepted(ids: ids)
            retireOutgoingGroupIfEmpty(groupID)
        }
    }

    /// The session is gone: its accepted messages were proven delivered and have nothing left to show.
    private func dropAcceptedOutgoing(for key: MachineSessionKey) {
        for groupID in Array(outgoingByGroup.keys) where outgoingLabels[groupID]?.key == key {
            outgoingByGroup[groupID]?.removeAccepted { _ in true }
            retireOutgoingGroupIfEmpty(groupID)
        }
    }

    /// Whether one more message fits under the three bounds: this session's retained rows, all rows,
    /// and the number of sessions with rows.
    private func outgoingFits(_ groups: [OutgoingGroupID: OutgoingMessages], groupID: OutgoingGroupID,
                              scopes: Set<OutgoingProfileScope>, sessionID: String) -> Bool {
        let live = groups.filter { !$0.value.items.isEmpty }
        let total = live.values.reduce(0) { $0 + $1.items.count }
        let retained = live.filter { scopes.contains($0.key.profile) && $0.key.sessionID == sessionID }
            .values.reduce(0) { $0 + $1.items.count }
        return total < Self.outgoingRowLimit && retained < OutgoingMessages.limit
            && (live[groupID] != nil || live.count < Self.outgoingSessionLimit)
    }

    /// An accepted message is given up only when that makes a new send fit: a send that would still
    /// be refused by unsettled rows, or by another bound, evicts nothing (#1818). The eviction is
    /// planned on a copy and committed only if the copy fits.
    private func makeRoomForOutgoing(groupID: OutgoingGroupID, scopes: Set<OutgoingProfileScope>, sessionID: String) {
        guard !outgoingFits(outgoingByGroup, groupID: groupID, scopes: scopes, sessionID: sessionID) else { return }
        var plan = outgoingByGroup
        // Oldest accepted message among `plan`'s groups that `qualifies`, removed from the plan.
        func evict(_ qualifies: (OutgoingGroupID, OutgoingMessages) -> Bool) -> Bool {
            let oldest = plan.compactMap { id, messages in
                qualifies(id, messages) ? messages.oldestAcceptedAt.map { (id, $0) } : nil
            }.min { $0.1 < $1.1 }
            guard let (id, _) = oldest else { return false }
            plan[id]?.evictOldestAccepted()
            return true
        }
        // Each pass fixes one bound; at most three bounds exist.
        for _ in 0..<3 where !outgoingFits(plan, groupID: groupID, scopes: scopes, sessionID: sessionID) {
            let live = plan.filter { !$0.value.items.isEmpty }
            let retained = live.filter { scopes.contains($0.key.profile) && $0.key.sessionID == sessionID }
                .values.reduce(0) { $0 + $1.items.count }
            let total = live.values.reduce(0) { $0 + $1.items.count }
            let evicted: Bool
            if retained >= OutgoingMessages.limit {
                evicted = evict { id, _ in scopes.contains(id.profile) && id.sessionID == sessionID }
            } else if total >= Self.outgoingRowLimit {
                evicted = evict { _, _ in true }
            } else {
                // The session bound: only a session whose last row is accepted frees a slot.
                evicted = evict { _, messages in messages.items.count == 1 }
            }
            if !evicted { return }
        }
        guard outgoingFits(plan, groupID: groupID, scopes: scopes, sessionID: sessionID) else { return }
        let before = outgoingByGroup
        outgoingByGroup = plan
        for id in before.keys where before[id]?.items.count != plan[id]?.items.count { retireOutgoingGroupIfEmpty(id) }
    }

    /// A group with no message left is forgotten, whether its last message was dismissed or accepted.
    private func retireOutgoingGroupIfEmpty(_ groupID: OutgoingGroupID) {
        if outgoingByGroup[groupID]?.items.isEmpty == true {
            outgoingByGroup[groupID] = nil
            outgoingLabels[groupID] = nil
            if !outgoingByGroup.keys.contains(where: { $0.profile == groupID.profile }) {
                for scope in outgoingConsolidatedScopes.keys { outgoingConsolidatedScopes[scope]?.remove(groupID.profile) }
            }
        }
    }

    /// Opaque row identity includes its retained group. A stale screen cannot dismiss a new
    /// profile's message just because it reuses the same endpoint, session or message ID.
    public func dismissOutgoing(presentationID: String) {
        for (groupID, messages) in outgoingByGroup {
            if let message = messages.items.first(where: { $0.presentationID == presentationID }) {
                dismissOutgoing(groupID: groupID, messageID: message.id)
                return
            }
        }
    }

    public func terminateSession(machineID: String, sessionId: String) {
        guard let connection = connection(for: sessionKey(machineID: machineID, sessionID: sessionId)) else {
            latestOperationError = "Cannot exit session: its daemon is unavailable."
            return
        }
        let request = KillSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId
        )
        sessionByKillRequest[request.id] = sessionKey(machineID: machineID, sessionID: sessionId)
        Task {
            do {
                try await connection.sendKillSession(request)
            } catch {
                await MainActor.run {
                    self.sessionByKillRequest[request.id] = nil
                    self.latestOperationError = "Cannot exit session: its daemon is unavailable."
                }
            }
        }
    }

    public func resumeSession(on endpoint: MachineEndpoint, sessionId: String) {
        guard endpoint.relayPin == nil else {
            let reason = "Resume is unavailable over the relay. Resume this session on the machine."
            latestOperationError = reason
            let machineID = machine(withIdentifier: endpoint.id)?.id ?? endpoint.id
            resumeErrorsBySession[ResumeSessionKey(machineID: machineID, sessionID: sessionId)] = reason
            return
        }
        guard let connection = connections[endpoint] else {
            latestOperationError = "Cannot resume session: its machine is unavailable."
            return
        }
        let key = ResumeSessionKey(machineID: machine(withIdentifier: endpoint.id)?.id ?? endpoint.id,
            sessionID: sessionId)
        guard !resumingSessions.contains(key) else { return }

        latestOperationError = nil
        latestOperationNotice = nil
        resumeErrorsBySession[key] = nil
        let request = ResumeSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId
        )
        resumeAttemptsByRequest[request.id] = ResumeAttempt(
            parent: endpoint,
            requestedSessionID: sessionId,
            resolvedSessionID: nil
        )
        resumingSessions.insert(key)
        resumeTimeoutTasks[request.id] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.expireResume(requestID: request.id) }
        }

        Task {
            do {
                try await connection.send(request)
            } catch {
                await MainActor.run {
                    self.finishResume(
                        requestID: request.id,
                        error: "Cannot resume session: its machine is unavailable."
                    )
                }
            }
        }
    }

    public func consumeResumedSessionDestination(id: UUID) {
        guard resumedSessionDestination?.id == id else { return }
        resumedSessionDestination = nil
    }

    public func createSession(
        on endpoint: MachineEndpoint,
        directory: String,
        harness: String,
        args: [String] = [],
        workspace: WorkspaceRequest? = nil
    ) {
        guard let connection = connections[endpoint] else { return }
        latestOperationError = nil
        latestOperationNotice = nil
        let request = CreateSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            directory: directory,
            harness: harness,
            args: args.isEmpty ? nil : args,
            workspace: workspace
        )
        Task {
            do {
                try await connection.send(request)
            } catch {
                await MainActor.run {
                    self.latestOperationError = "Could not create session: the machine is unavailable."
                }
            }
        }
    }

    /// What a successful create does on the machine, whichever sheet asked (#1788 keeps these).
    private func applyCreateSuccess(_ response: CreateSessionResponseMessage, parent: MachineEndpoint) {
        latestOperationNotice = response.notice
        if parent.relayPin != nil { requestSessions(from: parent) }
        else if let port = response.port {
            if port == parent.port { latestOperationError = childAddressCollision }
            else {
                connect(parent.sessionChild(port: port), parent: parent)
                requestSessions(from: parent)
            }
        }
    }

    private func childOwnedByCurrentParent(_ child: MachineEndpoint, parent: MachineEndpoint, index: Int) -> Bool {
        guard let owner = directChildOwners[child], let parentGeneration = connectionGenerations[parent] else { return false }
        if let fence = directParentHelloFences[parent] {
            let snapshot = fence.snapshot()
            guard case .admitted = snapshot.1, owner.parentEpoch == snapshot.0 else { return false }
        }
        return owner.parent == parent && owner.parentGeneration == parentGeneration &&
            owner.lifetime == machines[index].pairingLifetime
    }

    private let childAddressCollision = "This session address is already in use by another machine. Refresh or reconnect that machine before trying again."

    private func childDeferredByAnotherParent(_ child: MachineEndpoint, parent: MachineEndpoint) -> Bool {
        deferredDirectChildren.contains { owner, pending in
            owner != parent && pending.keys.contains(where: { $0.id == child.id })
        }
    }

    private func enqueueDeferredChild(_ child: MachineEndpoint, parent: MachineEndpoint, epoch: UUID) {
        guard let index = machineIndex(containing: parent) else { return }
        if childDeferredByAnotherParent(child, parent: parent) {
            latestOperationError = childAddressCollision
            if let request = resumeRequestByChild[child], resumeAttemptsByRequest[request]?.parent == parent {
                finishResume(requestID: request, error: childAddressCollision)
            }
            return
        }
        var pending = deferredDirectChildren[parent, default: [:]]
        if pending.count >= 256 && pending[child] == nil {
            let reason = "Too many session connections are waiting for the machine. Refresh its session list."
            latestOperationError = reason
            if let request = resumeRequestByChild[child] { finishResume(requestID: request, error: reason) }
        } else {
            if let old = pending[child],
               (old.epoch != epoch || old.lifetime != machines[index].pairingLifetime),
               let request = old.resumeRequestID {
                finishResume(requestID: request, error: "The machine connection changed. Check the session before resuming again.")
            }
            pending[child] = DeferredDirectChild(epoch: epoch, lifetime: machines[index].pairingLifetime,
                resumeRequestID: resumeRequestByChild[child])
            deferredDirectChildren[parent] = pending
        }
    }

    private func deferChildWhileParentAwaitsHello(_ child: MachineEndpoint, parent: MachineEndpoint) -> Bool {
        guard let fence = directParentHelloFences[parent] else { return false }
        let snapshot = fence.snapshot()
        guard case .waiting = snapshot.1 else { return false }
        enqueueDeferredChild(child, parent: parent, epoch: snapshot.0)
        return true
    }

    private func connect(_ endpoint: MachineEndpoint, parent: MachineEndpoint) {
        guard running, let index = machineIndex(containing: parent),
              machines[index].configurationIssue == nil,
              machines[index].connectionPreference.permits(parent),
              let url = endpoint.webSocketURL else { return }
        let isDirectChild = endpoint != parent && parent.relayPin == nil && endpoint.relayPin == nil
        // A secure profile dials only its own secure routes, and a plain one never dials WSS (#1641).
        guard endpoint.secure == parent.secure, machines[index].admitsRoute(parent) else { return }
        if let refusal = SecureDirectIneligibility.routeRefusal(for: parent), !ownedLoopbackFixture {
            // A saved secure entry for this device's own address is stopped before any socket:
            // no dial, no retry and no other route (#1641).
            retireTerminalViews { $0.machineID == machines[index].id }
            machines[index].configurationIssue = refusal.unavailableMessage
            machines[index].status = .unavailable(reason: refusal.unavailableMessage)
            return
        }
        if isDirectChild && childDeferredByAnotherParent(endpoint, parent: parent) {
            latestOperationError = childAddressCollision
            return
        }
        if isDirectChild && deferChildWhileParentAwaitsHello(endpoint, parent: parent) { return }
        let occupied = isDirectChild ? connections.keys.first(where: { $0.id == endpoint.id }) :
            (connections[endpoint] == nil ? nil : endpoint)
        if let occupied {
            if isDirectChild && !childOwnedByCurrentParent(occupied, parent: parent, index: index) {
                latestOperationError = childAddressCollision
            }
            return
        }
        let parentGeneration = isDirectChild ? connectionGenerations[parent] : nil
        if isDirectChild && parentGeneration == nil { return }
        var parentAuthority = directParentAuthorities[parent].flatMap { authority in
            authority.generation == parentGeneration && authority.lifetime == machines[index].pairingLifetime ? authority.key : nil
        }
        var parentEpoch: UUID?
        if isDirectChild, let helloFence = directParentHelloFences[parent] {
            let snapshot = helloFence.snapshot()
            switch snapshot.1 {
            case .waiting:
                enqueueDeferredChild(endpoint, parent: parent, epoch: snapshot.0)
                return
            case .admitted(let key):
                if let key, let saved = machines[index].durableMachinePublicKey,
                   (try? RelayCrypto.unb64(saved)) != key {
                    failClosed(parent, machineIndex: index, reason: "The machine public key does not match the saved identity.")
                    return
                }
                parentAuthority = key?.base64EncodedString()
                parentEpoch = snapshot.0
            }
        }
        // A secure child is signed only under its root's authenticated full key.
        if isDirectChild && endpoint.secure && parentAuthority == nil { return }
        let childFence = isDirectChild ? DirectChildSigningFence() : nil
        let childParentFence = isDirectChild ? directParentHelloFences[parent] : nil
        if let pin = endpoint.relayPin, let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
           suspendedRelayRooms.contains(room) { return }
        let pairing = relayPairingContexts.removeValue(forKey: endpoint)
        if pendingRelayIDs.contains(endpoint.id), pairing == nil {
            if let index = machines.firstIndex(where: { $0.endpoint == endpoint }) {
                machines[index].status = .unavailable(reason: "Pair again with a new relay token.")
            }
            return
        }
        // A secure root that has authenticated once is pinned to that full key on every later
        // socket, so it never signs a challenge from another key (#1641).
        let rootExpectedKey = endpoint.expectedPublicKey ?? (endpoint.secure
            ? machines[index].durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString() : nil)
        let generation = UUID()
        let trustIntent = pushTrustIntents.contains(endpoint)
        let pushGeneration: Int64? = (endpoint.relayPin != nil && trustIntent) ? (try? pushStore?.generation()) : nil
        #if DEBUG
        let beforeParentHello = ownedBeforeParentHello
        let beforeParentReconnectState = ownedBeforeParentReconnectState
        #endif
        connectionGenerations[endpoint] = generation
        parentByConnection[endpoint] = parent
        let parentHelloReference = endpoint == parent && endpoint.relayPin == nil ? DirectParentHelloReference() : nil
        if let childFence, let parentGeneration {
            directChildOwners[endpoint] = DirectChildOwner(parent: parent, parentGeneration: parentGeneration,
                lifetime: machines[index].pairingLifetime, key: parentAuthority, parentEpoch: parentEpoch, signingFence: childFence)
        }
        let connection = RemiConnection(
            configuration: RemiConnectionConfiguration(
                url: url,
                clientVersion: clientVersion,
                clientId: clientId,
                deviceId: clientId,
                expectedServerFingerprint: endpoint.expectedFingerprint,
                expectedServerPublicKey: isDirectChild ? parentAuthority : rootExpectedKey,
                pairingNonce: endpoint.pairingNonce,
                pairingLabel: endpoint.pairingLabel,
                expectedMachineID: machineIndex(containing: parent)
                    .flatMap { machines[$0].durableMachineID },
                relayPin: endpoint.relayPin,
                secureTransport: endpoint.secure
            ),
            identity: identity,
            relayPairingSecret: pairing?.0,
            relayPairingExpiresAt: pairing?.1,
            readyHandler: { [weak self] in
                try await self?.commitPushReady(endpoint, connection: generation,
                    explicit: trustIntent, ledgerGeneration: pushGeneration)
            },
            stateHandler: { [weak self] state in
                let epoch = parentHelloReference?.snapshot()?.0
                let publish = { @MainActor [weak self] in
                    if let epoch, parentHelloReference?.isCurrent(epoch) != true { return }
                    self?.receive(state, from: endpoint, generation: generation)
                }
                #if DEBUG
                if endpoint == parent, let beforeParentReconnectState {
                    switch state {
                    case .reachabilityFailed, .retrying:
                        Task { @MainActor in await beforeParentReconnectState(); publish() }
                        return
                    default: break
                    }
                }
                #endif
                // The actor emits state and wire events in order. Deliver both through the
                // same serial queue so an old close cannot retire a newer admission.
                DispatchQueue.main.async { publish() }
            },
            eventHandler: { [weak self] event in
                let epoch = parentHelloReference?.snapshot()?.0
                let publish = { @MainActor [weak self] in
                    if case .hello = event, let epoch, parentHelloReference?.isCurrent(epoch) != true { return }
                    self?.receive(event, from: endpoint, generation: generation, callbackEpoch: epoch)
                }
                #if DEBUG
                if endpoint == parent, case .hello = event, let beforeParentHello {
                    Task { @MainActor in await beforeParentHello(); publish() }
                    return
                }
                #endif
                DispatchQueue.main.async { publish() }
            }
        )
        if let parentHelloReference {
            parentHelloReference.bind(connection.directParentHelloFence)
            directParentHelloFences[endpoint] = connection.directParentHelloFence
        }
        connections[endpoint] = connection
        #if DEBUG
        ownedDialedEndpoints.append(endpoint)
        let session = ownedTestSession
        let beforeChildSignature = ownedBeforeChildSignature
        #endif
        let imagePolicy = paneTransportPolicy
        Task {
            await connection.setImageTransportPolicy(imagePolicy)
            if let childFence {
                do { try await connection.configureChildSigningFence(childFence,
                    parent: childParentFence, parentEpoch: parentEpoch) }
                catch { await connection.stop(); return }
            }
            #if DEBUG
            if let session { try? await connection.useOwnedTestSession(session) }
            if childFence != nil, let beforeChildSignature {
                do { try await connection.beforeOwnedChildSignature(beforeChildSignature) }
                catch { await connection.stop(); return }
            }
            #endif
            launchConnection(connection, endpoint: endpoint, generation: generation)
        }
    }

    private func retireChildrenWithOldAuthority(parent: MachineEndpoint, key: String?, parentEpoch: UUID? = nil,
                                                retireAll: Bool = false, machineIndex: Int) {
        let children = directChildOwners.filter {
            $0.value.parent == parent && (retireAll || $0.value.key != key || (parentEpoch != nil && $0.value.parentEpoch != parentEpoch))
        }.map(\.key)
        guard !children.isEmpty else { return }
        let retired = Set(children)
        for answer in Array(pendingAnswers.values) where routeBySession[answer.key].map(retired.contains) == true {
            finishAnswer(answer.id, outcome: "uncertain")
        }
        let machineID = machines[machineIndex].id
        retireTerminalViews { key in
            key.machineID == machineID && routeBySession[key].map(retired.contains) == true
        }
        for child in children {
            helloAcksByEndpoint[child] = nil
            if let request = resumeRequestByChild[child], deferredDirectChildren[parent]?[child]?.resumeRequestID != request {
                finishResume(requestID: request, error: "The machine identity changed. Check the session before resuming again.")
            }
            if let generation = connectionGenerations[child] {
                for group in outgoingByGroup.keys {
                    outgoingByGroup[group]?.connectionLost(endpoint: child, connection: generation)
                }
            }
            connectionGenerations[child] = nil
            parentByConnection[child] = nil
            failedChildConnections.remove(child)
            if let connection = connections.removeValue(forKey: child) { Task { await connection.stop() } }
        }
        machines[machineIndex].sessionActivity = machines[machineIndex].sessionActivity.filter { !retired.contains($0.value.origin) }
        routeBySession = routeBySession.filter { !retired.contains($0.value) }
        transcriptRouteGenerations = transcriptRouteGenerations.filter { routeBySession[$0.key] != nil }
    }

    private func resumeDeferredChildren(parent: MachineEndpoint, machineIndex: Int) {
        guard let deferred = deferredDirectChildren.removeValue(forKey: parent) else { return }
        for (child, intent) in deferred {
            guard directParentHelloFences[parent]?.isCurrent(intent.epoch) == true,
                  machines[machineIndex].pairingLifetime == intent.lifetime else {
                let reason = "The machine connection changed. Refresh its session list before trying again."
                latestOperationError = reason
                if let request = intent.resumeRequestID { finishResume(requestID: request, error: reason) }
                continue
            }
            if let request = intent.resumeRequestID, resumeAttemptsByRequest[request] == nil { continue }
            if let request = intent.resumeRequestID,
               let occupied = connections.keys.first(where: { $0.id == child.id }) {
                guard childOwnedByCurrentParent(occupied, parent: parent, index: machineIndex) else {
                    finishResume(requestID: request, error: childAddressCollision)
                    continue
                }
                requestSessions(from: occupied)
            } else {
                connect(child, parent: parent)
            }
        }
    }

    private func brokerKey(_ endpoint: MachineEndpoint) -> String? {
        guard let pin = endpoint.relayPin, let machine = try? RelayCrypto.unb64(pin.machinePublicKey) else { return nil }
        return RelayChannelBroker.key(device: identity.publicKeyRaw, room: RelayCrypto.room(machine))
    }
    private func launchConnection(_ connection: RemiConnection, endpoint: MachineEndpoint, generation: UUID) {
        guard running, connectionGenerations[endpoint] == generation else { Task { await connection.stop() }; return }
        #if DEBUG
        if ownedSuppressConnectionStart { return }
        #endif
        guard let key = brokerKey(endpoint) else {
            Task { [weak self] in
                await connection.startIf { [weak self] in
                    await self?.connectionIsCurrent(endpoint, generation: generation) == true
                }
            }
            return
        }
        let adopted = RelayChannelBroker.shared.adopt(key: key, id: generation, connection: connection,
            current: { [weak self] in await self?.connectionIsCurrent(endpoint, generation: generation) == true },
            resume: { [weak self] in await self?.resumeRetiredForeground(endpoint, generation: generation) })
        if adopted == nil { connections[endpoint] = nil; connectionGenerations[endpoint] = nil; parentByConnection[endpoint] = nil }
    }
    private func connectionIsCurrent(_ endpoint: MachineEndpoint, generation: UUID) -> Bool {
        running && connectionGenerations[endpoint] == generation
    }
    private func resumeRetiredForeground(_ endpoint: MachineEndpoint, generation: UUID) {
        guard connectionIsCurrent(endpoint, generation: generation), !suspendedRelayRooms.contains(
            (try? RelayCrypto.room(RelayCrypto.unb64(endpoint.relayPin?.machinePublicKey ?? ""))) ?? Data()) else { return }
        connections[endpoint] = nil; connectionGenerations[endpoint] = nil; parentByConnection[endpoint] = nil
        connect(endpoint, parent: endpoint)
    }

    private func machineIndex(containing route: MachineEndpoint) -> Int? {
        machines.firstIndex { $0.routingRoutes.contains(where: { $0.id == route.id }) }
    }

    private func publishPolicy(machineIndex index: Int) {
        // A secure profile has no relay route and never shares the relay policy fence (#1641).
        guard !machines[index].isSecureProfile,
              machines[index].configurationIssue == nil, let id = machines[index].policyMachineID else { return }
        MachineConnectionPolicyFence.shared.publish(machines[index].connectionPreference,
            machineID: id, owner: machines[index].policyOwner)
    }

    /// Grouping is reached only after RemiConnection has verified the descriptor
    /// against this route's authenticated key (#1531). Names and addresses never enter it.
    /// Returns nil when the route was refused as a duplicate secure identity.
    private func consolidateRoute(_ endpoint: MachineEndpoint, parent: MachineEndpoint,
                                  descriptor: MachineDescriptor, fallbackIndex: Int) -> Int? {
        // Secure and plain entries for one machine stay separate (#1641, J1). Two secure entries
        // for one machine key are a duplicate identity, refused rather than merged.
        let secure = machines[fallbackIndex].isSecureProfile
        guard let other = machines.firstIndex(where: {
            $0.durableMachineID == descriptor.id && !$0.routes.contains(where: { $0.id == endpoint.id })
                && $0.isSecureProfile == secure
        }), other != fallbackIndex else { return fallbackIndex }
        if secure {
            refuseDuplicateSecureProfile(machineIndex: fallbackIndex, parent: parent)
            return nil
        }

        // A merged profile is a different lifetime. Existing child signers
        // must not survive under its old owner, even when the routes match.
        retireTerminalViews { $0.machineID == machines[fallbackIndex].id }
        for route in machines[fallbackIndex].routingRoutes {
            helloAcksByEndpoint[route] = nil
            retireChildrenWithOldAuthority(parent: route, key: nil, retireAll: true, machineIndex: fallbackIndex)
        }
        var target = machines[other]
        let source = machines[fallbackIndex]
        if let sourceKey = outgoingAuthenticatedAuthorities[source.pairingLifetime],
           outgoingAuthenticatedAuthorities[target.pairingLifetime] == sourceKey {
            let targetScope = ensureOutgoingScope(for: target)
            let inherited = currentOutgoingScopes(for: source).filter { candidate in
                candidate.authenticatedAuthority == sourceKey && outgoingByGroup.keys.contains { $0.profile == candidate }
            }
            outgoingConsolidatedScopes[targetScope, default: []].formUnion(inherited)
        }
        // A previously unauthenticated target may inherit the live route's identity, but not
        // its legacy text namespace. This is also needed when a session-list descriptor, rather
        // than Hello, triggers the route merge. Without two independent proofs, prior groups
        // remain recoverable only in history.
        if let sourceKey = outgoingAuthenticatedAuthorities[source.pairingLifetime],
           outgoingAuthenticatedAuthorities[target.pairingLifetime] != sourceKey {
            outgoingAuthenticatedAuthorities[target.pairingLifetime] = sourceKey
            _ = ensureOutgoingScope(for: target)
        }
        // The source profile ceases to be configured, but its immutable retained groups survive.
        if let sourceScope = outgoingProfileScopes.removeValue(forKey: source.pairingLifetime) {
            outgoingConsolidatedScopes[sourceScope] = nil
        }
        outgoingAuthenticatedAuthorities[source.pairingLifetime] = nil
        target.policyOwner = max(target.policyOwner, source.policyOwner)
        for route in source.routes { target.addRoute(route) }
        if target.connectionPreference == .automatic { target.connectionPreference = source.connectionPreference }
        if target.durableMachinePublicKey == nil, let encoded = source.durableMachinePublicKey,
           let key = try? RelayCrypto.unb64(encoded) { target.bindAuthenticatedPublicKey(key) }
        if !target.usesConfiguredDisplayName && source.usesConfiguredDisplayName {
            target.displayName = source.displayName
            target.usesConfiguredDisplayName = true
        }
        target.sessions = mergeSessions(target.sessions, with: source.sessions)
        target.sessionActivity.merge(source.sessionActivity) { current, _ in current }
        for question in source.questions where target.questionIndex(
            sessionID: question.sessionId,
            questionID: question.question.id
        ) == nil {
            target.questions.append(question)
        }
        if endpoint == parent, target.connectionPreference.permits(endpoint),
           (!target.connectionPreference.permits(target.endpoint) || endpoint.connectionLayer <= target.endpoint.connectionLayer) {
            target.activate(endpoint)
        }
        if target.lastHealthyRouteID == nil, let sourceHealthy = source.lastHealthyRouteID,
           target.routes.contains(where: { $0.id == sourceHealthy && target.connectionPreference.permits($0) }) {
            target.lastHealthyRouteID = sourceHealthy
        } else if let currentHealthy = target.lastHealthyRouteID,
                  !target.routes.contains(where: { $0.id == currentHealthy && target.connectionPreference.permits($0) }) {
            target.lastHealthyRouteID = nil
        }
        machines[other] = target
        let removed = fallbackIndex
        machines.remove(at: removed)
        let finalIndex = other > removed ? other - 1 : other
        // #1561: both profiles' routes are retained. Keep each socket's actual
        // owning route so child discovery and dispatch follow that transport.
        return finalIndex
    }

    private func retireDisallowedRoutes(machineIndex: Int) {
        defer { invalidateLocalConfigIfStale() }
        if let lastHealthyRouteID = machines[machineIndex].lastHealthyRouteID,
           !machines[machineIndex].routes.contains(where: {
               $0.id == lastHealthyRouteID && machines[machineIndex].connectionPreference.permits($0)
           }) {
            machines[machineIndex].lastHealthyRouteID = nil
        }
        let forbidden = Set(machines[machineIndex].routingRoutes.filter {
            !machines[machineIndex].connectionPreference.permits($0)
        })
        let machineID = machines[machineIndex].id
        let routes = parentByConnection.filter({ forbidden.contains($0.value) }).map(\.key)
        let routeSet = Set(routes)
        retireTerminalViews { key in
            key.machineID == machineID && routeBySession[key].map(routeSet.contains) == true
        }
        for route in routes {
            helloAcksByEndpoint[route] = nil
            machines[machineIndex].sessionActivity = machines[machineIndex].sessionActivity.filter { $0.value.origin != route }
            if let key = brokerKey(route), let generation = connectionGenerations[route] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectedRoutes.remove(route)
            connectionGenerations[route] = nil
            parentByConnection[route] = nil
            if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
        }
    }

    private func routeDidConnect(_ endpoint: MachineEndpoint, machineIndex: Int) {
        connectedRoutes.insert(endpoint)
        terminalRootStates[endpoint] = nil
        failedDirectRoutes.remove(endpoint)
        let permitted = machines[machineIndex].connectionPreference.orderedRoutes(machines[machineIndex].routingRoutes)
        guard let first = permitted.first(where: { connectedRoutes.contains($0) }) else { return }
        let current = machines[machineIndex].endpoint
        let selected = connectedRoutes.contains(current) && current.connectionLayer == first.connectionLayer
            ? current : first
        machines[machineIndex].activate(selected)
        if machines[machineIndex].routes.contains(where: { $0.id == selected.id }) {
            machines[machineIndex].lastHealthyRouteID = selected.id
        }
        guard selected.relayPin == nil else { return }
        // Once direct is authenticated, retire the relay generation before closing it;
        // late relay events therefore cannot duplicate state or operations.
        for relay in machines[machineIndex].routes where relay.relayPin != nil {
            helloAcksByEndpoint[relay] = nil
            retireTerminalViews { routeBySession[$0] == relay }
            connectedRoutes.remove(relay)
            guard let connection = connections.removeValue(forKey: relay) else { continue }
            if let key = brokerKey(relay), let generation = connectionGenerations[relay] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectionGenerations[relay] = nil
            parentByConnection[relay] = nil
            Task { await connection.stop() }
        }
    }

    private func directRouteBecameUnreachable(_ endpoint: MachineEndpoint, machineIndex: Int) {
        guard endpoint.relayPin == nil else { return }
        connectedRoutes.remove(endpoint)
        failedDirectRoutes.insert(endpoint)
        if machines[machineIndex].isSecureProfile {
            // The connection keeps retrying the same wss:// URL with backoff and its states set the
            // status; a later signed Hello reconnects. No fallback: no other route, discovery,
            // recovery probe or relay is tried for a secure profile (#1641).
            let tls = connections[endpoint]?.secureNegotiation.value == true
            machines[machineIndex].status = .unavailable(reason: tls
                ? RemiConnection.secureNegotiationDescription : SecureDirectProfileStore.unreachableMessage)
            return
        }
        if machines[machineIndex].durableMachinePublicKey != nil {
            // A configured authentication/approval stop survives later socket
            // failures. Discovery cannot reinterpret it as permission to fall back.
            if let terminal = recoveryTerminalRoot(for: machines[machineIndex]),
               exposeTerminalState(terminal, machineIndex: machineIndex) { return }
            recoveryRequestedLifetimes.insert(machines[machineIndex].pairingLifetime)
            if machines[machineIndex].status != .connected || machines[machineIndex].endpoint.id == endpoint.id {
                retireProfileConnections(machineIndex: machineIndex,
                    reason: "The connection was lost. Delivery may be uncertain; check the session before trying again.")
                machines[machineIndex].status = .unavailable(reason: "The saved route is unreachable. Checking permitted routes.")
            }
            recovery().start(); recovery().trigger(newEpisode: false)
            return
        }
        let permitted = machines[machineIndex].connectionPreference.orderedRoutes(machines[machineIndex].routes)
        if let connected = permitted.first(where: { connectedRoutes.contains($0) }) {
            machines[machineIndex].activate(connected)
            machines[machineIndex].status = .connected
            return
        }
        if let next = permitted.first(where: { $0.relayPin == nil && !failedDirectRoutes.contains($0) }) {
            machines[machineIndex].activate(next)
            if exposeTerminalState(next, machineIndex: machineIndex) { return }
            machines[machineIndex].status = .connecting
            connect(next, parent: next)
            return
        }
        guard let relay = permitted.first(where: { $0.relayPin != nil }) else {
            let layer = machines[machineIndex].connectionPreference.title
            machines[machineIndex].status = .unavailable(reason: Self.unreachableMessage(layer: layer))
            return
        }
        machines[machineIndex].activate(relay)
        if exposeTerminalState(relay, machineIndex: machineIndex) { return }
        machines[machineIndex].status = .connecting
        connect(relay, parent: relay)
    }

    private func exposeTerminalState(_ endpoint: MachineEndpoint, machineIndex: Int) -> Bool {
        switch terminalRootStates[endpoint] {
        case .rejected(let reason): failClosed(endpoint, machineIndex: machineIndex, reason: reason)
        case .awaitingLocalApproval(let fingerprint): machines[machineIndex].status = .waitingForApproval(fingerprint: fingerprint)
        case .awaitingRelayConfirmation(let fingerprint): machines[machineIndex].status = .waitingForRelayConfirmation(fingerprint: fingerprint)
        default: return false
        }
        return true
    }

    private func failClosed(_ endpoint: MachineEndpoint, machineIndex: Int, reason: String) {
        defer { invalidateLocalConfigIfStale() }
        let machineID = machines[machineIndex].id
        machines[machineIndex].status = .unavailable(reason: reason)
        machines[machineIndex].sessionActivity.removeAll()
        machines[machineIndex].helloAck = nil
        machines[machineIndex].capabilities = []
        retireTerminalViews { $0.machineID == machineID }
        retireImageAttachments(where: { $0.machineID == machineID })
        fileDownloads = fileDownloads.filter { $0.key.machineID != machineID }
        let roots = Set(machines[machineIndex].routingRoutes)
        for root in roots {
            helloAcksByEndpoint[root] = nil
        }
        for route in parentByConnection.filter({ roots.contains($0.value) }).map(\.key) {
            helloAcksByEndpoint[route] = nil
            if let key = brokerKey(route), let generation = connectionGenerations[route] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectedRoutes.remove(route)
            if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
            connectionGenerations[route] = nil
            parentByConnection[route] = nil
        }
    }

    func receive(_ state: RemiConnectionState, from endpoint: MachineEndpoint, generation: UUID) {
        guard connectionGenerations[endpoint] == generation, let parent = parentByConnection[endpoint],
              let index = machineIndex(containing: parent)
        else { return }
        defer { if endpoint == parent { invalidateLocalConfigIfStale() } }
        if case .connected = state {
            // A new socket generation invalidates the previous attach snapshot before child-state handling can return.
            machines[index].questionConnectionGenerations[endpoint.id] = .init(
                generation: generation,
                hasAttachState: false
            )
            noteNotificationAdmission(endpoint, generation: generation)
        } else if admittedSockets[endpoint] == generation {
            // The socket closed; its next `.connected`, on this connection or another, is a new admission.
            admittedSockets[endpoint] = nil
        }
        if case .connected = state {} else {
            loseStructuredChatTransport(endpoint)
            if helloAcksByEndpoint[endpoint]?.generation == generation {
                helloAcksByEndpoint[endpoint] = nil
            }
            // The socket a takeover went out on is gone: its result cannot arrive (M2).
            for (requestID, pending) in pendingSubagentControls
            where pending.endpoint == endpoint && pending.generation == generation {
                finishSubagentControl(requestID, outcome: .uncertain, humanActive: nil)
            }
            if profileAdmissions[endpoint]?.generation == generation { profileAdmissions[endpoint] = nil }
            failAccountProfileRequests { $0.endpoint == endpoint && $0.generation == generation }
            switch state {
            case .rejected, .awaitingLocalApproval, .awaitingRelayConfirmation:
                let machineID = machines[index].id
                retireTerminalViews { $0.machineID == machineID && routeBySession[$0] == endpoint }
                retireImageAttachments(where: { $0.machineID == machineID && routeBySession[$0] == endpoint })
            default:
                panesConnectionLost(endpoint)
                imageAttachmentsConnectionLost(endpoint)
            }
            for key in outgoingByGroup.keys {
                outgoingByGroup[key]?.connectionLost(endpoint: endpoint, connection: generation)
            }
        }
        if case .connected = state {} else {
            machines[index].sessionActivity = machines[index].sessionActivity.filter { $0.value.origin != endpoint }
            transcriptRouteGenerations = transcriptRouteGenerations.filter { routeBySession[$0.key] != endpoint }
            // A lost child does not disconnect its hub. Apply the same conservative idle
            // display as a lost machine, instead of reviving a stale "active" list entry.
            if endpoint.id != parent.id {
                for session in machines[index].activeSessions where
                    routeBySession[MachineSessionKey(machineID: machines[index].id, sessionID: session.sessionId)] == endpoint {
                    machines[index].sessionActivity[session.sessionId] = .init(status: "idle", origin: endpoint)
                }
                // The session's own connection ended (it exited, or its daemon went away): the
                // accepted messages were proven delivered and have no transcript left to show them
                // in, so they go, as they do when the session is killed (#1818).
                for key in Array(routeBySession.keys) where routeBySession[key] == endpoint && key.machineID == machines[index].id {
                    dropAcceptedOutgoing(for: key)
                }
                // While the machine itself stays connected, a session daemon whose socket ends
                // takes its profile evidence with it (#1788). An offline machine keeps its last census.
                if machines[index].status == .connected {
                    forgetSessionProfiles(from: endpoint, machineIndex: index)
                }
            }
        }

        // Session sockets do not describe the machine route's reachability, but
        // terminal failures still need an explicit retry path (#1561).
        if endpoint.id != parent.id {
            guard machines[index].endpoint.id == parent.id else { return }
            let issue: String
            switch state {
            case .rejected(let reason):
                issue = "A session connection failed: \(reason) Use Retry connection in machine settings."
            case .awaitingLocalApproval(let fingerprint):
                issue = "A session daemon needs local approval for device \(fingerprint). Authorize it on the machine, then use Retry connection in machine settings."
            case .connected:
                failedChildConnections.remove(endpoint)
                if !failedChildConnections.contains(where: { parentByConnection[$0]?.id == parent.id }) {
                    machines[index].sessionConnectionIssue = nil
                }
                return
            default: return
            }
            failedChildConnections.insert(endpoint)
            machines[index].sessionConnectionIssue = issue
            latestOperationError = issue
            return
        }
        switch state {
        case .rejected, .awaitingLocalApproval, .awaitingRelayConfirmation:
            connectedRoutes.remove(endpoint)
            terminalRootStates[endpoint] = state
            machines[index].recoveryProgress = nil
            recoveryRequestedLifetimes.remove(machines[index].pairingLifetime)
            recoveryCoordinator?.configuredRootStopped(profileID: machines[index].id)
        default: break
        }
        if machines[index].endpoint.id != endpoint.id {
            switch state {
            case .connected, .reachabilityFailed: break
            default: return
            }
        }

        switch state {
        case .stopped:
            machines[index].status = .disconnected
        case .connecting, .authenticating, .retrying:
            if machines[index].recoveryProgress?.phase == .recovered { machines[index].recoveryProgress = nil }
            if machines[index].endpoint == endpoint {
                if case .unavailable = machines[index].status { break }
                // A quiet approval retry must not flash the row between waiting and connecting.
                var quietApprovalRetry = false
                if approvalPollTasks[endpoint] != nil, case .waitingForApproval = machines[index].status {
                    quietApprovalRetry = true
                }
                if !quietApprovalRetry { machines[index].status = .connecting }
            }
            if case .retrying = state, machines[index].durableMachinePublicKey != nil {
                recoveryRequestedLifetimes.insert(machines[index].pairingLifetime)
                recovery().start(); recovery().trigger(newEpisode: false)
            }
        case .connected:
            routeDidConnect(endpoint, machineIndex: index)
            machines[index].status = .connected
            if !machines[index].needsRouteRecovery { machines[index].recoveryProgress = nil }
            resumePendingRelayEnable(endpoint, generation: generation)
        case .awaitingLocalApproval(let fingerprint):
            machines[index].status = .waitingForApproval(fingerprint: fingerprint)
            startApprovalPolling(for: endpoint)
        case .awaitingRelayConfirmation(let fingerprint):
            machines[index].status = .waitingForRelayConfirmation(fingerprint: fingerprint)
        case .rejected(let reason):
            failClosed(endpoint, machineIndex: index, reason: reason)
        case .reachabilityFailed:
            directRouteBecameUnreachable(endpoint, machineIndex: index)
        }
    }

    func receive(_ event: RemiInboundEvent, from endpoint: MachineEndpoint, generation: UUID, callbackEpoch: UUID? = nil) {
        guard connectionGenerations[endpoint] == generation, let parent = parentByConnection[endpoint],
              let initialIndex = machineIndex(containing: parent)
        else { return }

        var index = initialIndex
        let currentParentSocket = callbackEpoch.map { directParentHelloFences[parent]?.isCurrent($0) == true } ?? true

        if machines[index].machineDescriptor != nil,
           machines[index].endpoint.id != parent.id {
            switch event {
            case .hello, .sessions:
                break
            default:
                return
            }
        }

        defer {
            switch event {
            case .sessions, .sessionUpdate, .detachSessionAck, .killSessionResponse, .hello:
                if machines.indices.contains(index) {
                    for route in Array(structuredChatRoutes.keys) where parentByConnection[route] == parent {
                        revalidateStructuredChat(on: route, machineID: machines[index].id)
                    }
                }
            default: break
            }
            if endpoint == parent {
                switch event {
                case .hello, .sessions: invalidateLocalConfigIfStale()
                default: break
                }
            }
        }
        switch event {
        case .structuredChatAdmission(let socket, let reconnectID):
            guard currentParentSocket || endpoint != parent, let connection = connectionGenerations[endpoint] else { return }
            if structuredChatRoutes[endpoint]?.controller.generation != socket {
                loseStructuredChatTransport(endpoint)
                structuredChatRoutes[endpoint] = .init(lifetime: machines[index].pairingLifetime, connection: connection,
                                                      controller: .init(generation: socket))
            }
            if let reconnect = structuredChatReconnects[endpoint], reconnect.id == reconnectID,
               reconnect.connection == generation, reconnect.lifetime == machines[index].pairingLifetime {
                structuredChatReconnects[endpoint] = nil
                blockedStructuredChat[endpoint] = nil
                prepareStructuredChat(machineID: machines[index].id, sessionID: reconnect.sessionID)
            }
        case .structuredChatAttachment(let sessionID, let attachment, let socket):
            guard let state = structuredChatRoutes[endpoint], state.controller.generation == socket else { return }
            structuredChatRoutes[endpoint]?.attachments[sessionID] = attachment
            if let attachment {
                applyChatMetadata(
                    sessionID: sessionID,
                    acceptsTypedChat: attachment.acceptsTypedChat,
                    chatMode: attachment.chatMode,
                    machineIndex: index
                )
            }
            if attachment == nil || attachment?.attached == false {
                structuredChatRoutes[endpoint]?.unavailableChildren.insert(sessionID)
                structuredChatRoutes[endpoint]?.requestedChildren.remove(sessionID)
            }
            revalidateStructuredChat(on: endpoint, machineID: machines[index].id)
        case .structuredChatResult(let result, let socket):
            let key = MachineSessionKey(machineID: machines[index].id, sessionID: result.header.sessionId)
            structuredChatRoutes[endpoint]?.controller.receive(result, generation: socket,
                current: structuredChatContext(for: key, on: endpoint))
        case .hubStatus(let status):
            guard endpoint == parent, endpoint.isThisMacProbeRoute,
                  machines[index].endpoint == endpoint, currentParentSocket, let callbackEpoch,
                  let hello = helloAcksByEndpoint[endpoint], hello.generation == generation,
                  hello.socketEpoch == callbackEpoch, hello.isSessionlessHub,
                  hello.authorityKey != nil else { return }
            helloAcksByEndpoint[endpoint]?.localHubStatus = status
        case .hubConfigRead(let response):
            guard endpoint == parent, let route = currentLocalConfigRoute(endpoint, generation, callbackEpoch),
                  case .read? = localConfig.pending?.work,
                  localConfig.take(response.requestId, on: route) != nil else { return }
            finishLocalConfigRequest()
            localConfig.snapshot = response.snapshot
            if response.snapshot == nil {
                localConfig.notice = LocalHubConfigState.notice(response.error, key: nil,
                    fallback: "Could not read this Mac's settings.")
            }
        case .hubConfigWrite(let response):
            guard endpoint == parent, let route = currentLocalConfigRoute(endpoint, generation, callbackEpoch),
                  case .write(let change, let revision, let dryRun)? = localConfig.pending?.work,
                  localConfig.take(response.requestId, on: route) != nil else { return }
            finishLocalConfigRequest()
            if response.ok {
                guard response.dryRun == dryRun, response.confirms(change),
                      !dryRun || response.revision == revision else {
                    recoverLocalConfig(route, key: change.key, message: "The hub returned an unexpected result. Check the current settings.")
                    return
                }
                if dryRun {
                    // The validated change must still fit the snapshot it was made against; if it no
                    // longer does, say so and reread rather than commit or leave the editor silent.
                    guard localConfig.permits(change, revision: revision) else {
                        recoverLocalConfig(route, key: change.key,
                            message: "The settings changed before this change was saved. Review the current settings before trying again.")
                        return
                    }
                    sendLocalConfig(.write(change: change, revision: revision, dryRun: false), on: route)
                } else {
                    rereadLocalConfig(route)
                }
            } else {
                let problem = response.errors.first
                localConfig.notice = LocalHubConfigState.notice(problem, key: change.key,
                    fallback: "The hub did not accept this change.")
                if response.errors.contains(where: {
                    ["CONFIG_CONFLICT", "CONFIG_NOT_PERMITTED", "CONFIG_FILE_INVALID"].contains($0.code)
                }) { rereadLocalConfig(route) }
            }
        case .sessionUpdate(let message):
            machines[index].sessionActivity[message.session.id] = .init(status: message.session.status, origin: endpoint)
            // An ended session is no longer this socket's attachment (M2).
            if message.session.endedAt != nil {
                endBoardAttachment(message.session.id, on: endpoint)
                dropAcceptedOutgoing(for: MachineSessionKey(machineID: machines[index].id, sessionID: message.session.id))
            }
        case .detachSessionAck(let message):
            // A detach, possibly by another client, leaves this socket open but unattached (M2).
            if message.success { endBoardAttachment(message.sessionId, on: endpoint) }
        case .remiStatus(let message):
            machines[index].sessionActivity[message.sessionId] = .init(status: message.status.sessionStatus, origin: endpoint)
        case .terminalView(let message):
            receiveTerminalView(message, from: endpoint, machineIndex: index)
        case .fileFetch(let message):
            receiveFileFetch(message, from: endpoint, machineIndex: index)
        case .relayStreamEnded(let clean):
            // Child-owner loss closes the machine channel with an authenticated BYE.
            loseStructuredChatTransport(endpoint, blockIfUsed: true)
            if !clean { latestOperationError = "The relay closed without an authenticated ending. Check the session for uncertain delivery." }
        case .relayReady:
            pendingRelayIDs.remove(parent.id)
            if pushEnabled.contains(endpoint.id) { Task { await refreshRelayRegistration(on: endpoint, generation: generation) } }
        case .answerResult(let result):
            guard let pending = pendingAnswers[result.requestId],
                  routeBySession[pending.key] == endpoint,
                  pending.sessionId == result.sessionId, pending.questionId == result.questionId else { return }
            finishAnswer(result.requestId, outcome: result.outcome)
        case .hello(let acknowledgment, let authority):
            if endpoint.relayPin == nil, acknowledgment.capabilities?.contains(where: {
                WireGuards.same($0, HubCapability.chatAcceptance.rawValue)
            }) == true {
                chatAcceptanceGenerations[endpoint] = generation
            }
            if let connection = machines[index].questionConnectionGenerations[endpoint.id],
               connection.generation == generation {
                // Query and legacy acks lack attachState, so a later live snapshot cannot seed a baseline.
                machines[index].questionConnectionGenerations[endpoint.id] = .init(
                    generation: generation,
                    hasAttachState: acknowledgment.attachState == "attached" || acknowledgment.attachState == "queued"
                )
            }
            outgoingAuthenticatedAuthorities[machines[index].pairingLifetime] = authority
            _ = ensureOutgoingScope(for: machines[index])
            if endpoint == parent { connectedRoutes.insert(endpoint) }
            if let descriptor = acknowledgment.machine {
                guard let merged = consolidateRoute(endpoint, parent: parent, descriptor: descriptor, fallbackIndex: index) else { return }
                index = merged
                machines[index].apply(descriptor)
            }
            if machines[index].isSecureProfile {
                // Signed Hello on this socket is required; an unsigned one never reaches here
                // (RemiConnection refuses it), and a key held by another secure entry is a duplicate.
                guard let authority else {
                    failClosed(parent, machineIndex: index, reason: SecureDirectProfileStore.unsignedMessage)
                    return
                }
                let encoded = RelayCrypto.b64(authority)
                if machines.indices.contains(where: { $0 != index && machines[$0].isSecureProfile
                    && machines[$0].durableMachinePublicKey == encoded }) {
                    refuseDuplicateSecureProfile(machineIndex: index, parent: parent)
                    return
                }
            }
            if endpoint == parent, parent.relayPin == nil, let authority {
                if let saved = machines[index].durableMachinePublicKey,
                   (try? RelayCrypto.unb64(saved)) != authority {
                    failClosed(parent, machineIndex: index, reason: "The machine public key does not match the saved identity.")
                    return
                }
                let key = authority.base64EncodedString()
                directParentAuthorities[parent] = DirectParentAuthority(generation: generation,
                    lifetime: machines[index].pairingLifetime, key: key)
                retireChildrenWithOldAuthority(parent: parent, key: key,
                    parentEpoch: directParentHelloFences[parent]?.snapshot().0, machineIndex: index)
            } else if endpoint == parent, parent.relayPin == nil {
                directParentAuthorities[parent] = nil
                retireChildrenWithOldAuthority(parent: parent, key: nil,
                    parentEpoch: directParentHelloFences[parent]?.snapshot().0, machineIndex: index)
            }
            if let authority { machines[index].bindAuthenticatedPublicKey(authority) }
            outgoingAuthenticatedAuthorities[machines[index].pairingLifetime] = authority
            _ = ensureOutgoingScope(for: machines[index])
            publishPolicy(machineIndex: index)
            retireDisallowedRoutes(machineIndex: index)
            guard machines[index].connectionPreference.permits(parent) else { return }
            let supportAck = HubSupportAck(acknowledgment)
            let supportsTerminal = HubSupport.check(supportAck, needs: [.terminalView]).isSupported
            let supportsNativeImages = HubSupport.check(supportAck, needs: [
                HubCapability.imageStaging.rawValue,
                HubCapability.imageInsertion.rawValue,
                PaneTransportPolicy.nativeImageIngressCapability,
            ]).isSupported
            let previousHello = helloAcksByEndpoint[endpoint]
            let identityChanged = previousHello.map { prev in
                prev.authorityKey != authority
                    || prev.sessionId != acknowledgment.sessionId
                    || prev.harness != acknowledgment.harness
                    || prev.harnessSessionId != acknowledgment.harnessSessionId
            } ?? false
            if !supportsTerminal || identityChanged {
                let machineID = machines[index].id
                retireTerminalViews { $0.machineID == machineID && routeBySession[$0] == endpoint }
            }
            if !supportsNativeImages || identityChanged {
                let machineID = machines[index].id
                retireImageAttachments(where: { $0.machineID == machineID && routeBySession[$0] == endpoint })
            }
            helloAcksByEndpoint[endpoint] = EndpointHelloRecord(
                generation: generation,
                ack: supportAck,
                harness: acknowledgment.harness,
                harnessSessionId: acknowledgment.harnessSessionId,
                sessionId: acknowledgment.sessionId,
                chatMode: acknowledgment.chatMode,
                attachState: acknowledgment.attachState,
                authorityKey: authority,
                socketEpoch: callbackEpoch,
                isSessionlessHub: acknowledgment.isSessionlessHub,
                localHubStatus: previousHello?.socketEpoch == callbackEpoch && !identityChanged && acknowledgment.isSessionlessHub
                    ? previousHello?.localHubStatus : nil,
                attachedSessionID: acknowledgment.attachState == "attached" ? acknowledgment.sessionId : nil
            )
            applyAckChatAcceptance(acknowledgment, machineIndex: index)
            // A Hello does not settle a takeover in flight (M2): the daemon sends another
            // `hello_ack` on the same socket when its readiness changes, while the request may
            // still be queued there. A request is lost only with its socket (the non-connected
            // states, a new generation), and only its own socket's result settles it.
            applyAckSubagentState(acknowledgment, machineIndex: index)
            if endpoint == parent {
                routeDidConnect(endpoint, machineIndex: index)
                machines[index].status = .connected
                }
            if endpoint == parent && machines[index].endpoint.id == endpoint.id {
                machines[index].capabilities = acknowledgment.capabilities ?? []
                machines[index].helloAck = supportAck
                profileAdmissions[endpoint] = AccountProfileAdmission(generation: generation, id: UUID())
                // A new admission starts from no evidence; its census and lookups supply it again.
                accountProfileSharing[machines[index].id] = nil
                let admittedMachine = machines[index].id
                sessionProfileRecords = sessionProfileRecords.filter { $0.key.machineID != admittedMachine }
                forgetUncertainProfileCreates(machineIDs: [admittedMachine])
                machines[index].harnesses = acknowledgment.harnesses ?? ["claude"]
                if machines[index].capabilities.contains("workspaces") {
                    requestRecentRepositories(from: endpoint)
                }
            }
            if let requestID = resumeRequestByChild.removeValue(forKey: endpoint),
               let attempt = resumeAttemptsByRequest[requestID] {
                let sessionID = attempt.resolvedSessionID ?? acknowledgment.sessionId
                    ?? attempt.requestedSessionID
                assignSessionRoute(endpoint, for: MachineSessionKey(machineID: machines[index].id, sessionID: sessionID))
                completeResume(requestID: requestID, sessionID: sessionID)
            }
            if endpoint != parent, let sessionID = acknowledgment.sessionId, let profile = acknowledgment.profile {
                noteSessionProfile(profile, machineIndex: index, sessionID: sessionID, origin: endpoint)
            }
            if endpoint == parent { resumeDeferredChildren(parent: parent, machineIndex: index) }
            requestSessions(from: endpoint)
        case .sessions(let response):
            #if DEBUG
            if ownedSessionListReceipts.count < 128 { ownedSessionListReceipts.insert(response.requestId) }
            #endif
            if let descriptor = response.machine {
                guard let merged = consolidateRoute(endpoint, parent: parent, descriptor: descriptor, fallbackIndex: index) else { return }
                index = merged
                machines[index].apply(descriptor)
            }
            publishPolicy(machineIndex: index)
            retireDisallowedRoutes(machineIndex: index)
            guard machines[index].connectionPreference.permits(parent) else { return }
            let activeOrigin = machines[index].endpoint.id == parent.id
            let machineID = machines[index].id
            var oldBindings: [MachineSessionKey: AttachedBinding?] = [:]
            for key in Set(terminalViews.keys)
                .union(abandonedTerminalOpenRequestIDs.keys)
                .union(imageAttachmentRuntimes.keys)
                .union(activeImageAdmissions.values.map(\.key)) where key.machineID == machineID {
                oldBindings[key] = attachedBinding(of: machines[index], sessionID: key.sessionID)
            }
            if activeOrigin {
                for session in response.sessions {
                    let key = MachineSessionKey(machineID: machineID, sessionID: session.sessionId)
                    // Siblings list the same on-disk transcripts. Keep a ready reader so
                    // an unrelated census cannot retrigger the selected history task.
                    if session.source != "daemon", let owner = routeBySession[key],
                       let ready = transcriptRouteGenerations[key], connectionGenerations[owner] == ready {
                        continue
                    }
                    assignSessionRoute(endpoint, for: key)
                    transcriptRouteGenerations[key] = generation
                }
            }
            let sessionsBeforeMerge = machines[index].sessions
            machines[index].sessions = mergeSessions(
                machines[index].sessions,
                with: response.sessions
            )
            clearUnlistedSubagentState(from: endpoint, listed: response.sessions, machineIndex: index)
            noteSubagentChanges(from: sessionsBeforeMerge, machineIndex: index)
            for (key, previousBinding) in oldBindings {
                let currentBinding = attachedBinding(of: machines[index], sessionID: key.sessionID)
                if currentBinding == nil || currentBinding != previousBinding {
                    retireTerminalViews { $0 == key }
                    retireImageAttachments(where: { $0 == key }, sessionEnded: currentBinding == nil)
                }
            }
            if activeOrigin {
                for session in response.sessions where session.source == "daemon" {
                    rehydrateImageRecoveryIfNeeded(machineID: machineID, sessionID: session.sessionId)
                }
            }
            if endpoint != parent {
                let liveSessionIDs = Set(response.sessions.filter { $0.source == "daemon" }.map(\.sessionId))
                retireTerminalViews { key in
                    key.machineID == machineID && routeBySession[key] == endpoint && !liveSessionIDs.contains(key.sessionID)
                }
                retireImageAttachments(where: { key in
                    key.machineID == machineID && routeBySession[key] == endpoint && !liveSessionIDs.contains(key.sessionID)
                }, sessionEnded: true)
            }
            // Every route's own list is census for what it lists: in hub mode the hub lists no
            // sessions and each session daemon lists its own (#1788, J10 finding V1).
            if activeOrigin && currentParentSocket {
                applyProfileCensus(response.sessions, from: endpoint, machineIndex: index)
            }
            if endpoint == parent && activeOrigin {
                machines[index].hasLoadedSessions = true
            }
            if endpoint == parent && activeOrigin && currentParentSocket, parent.relayPin == nil,
               let ports = response.daemonPorts {
                // A session daemon the hub no longer names is gone, and so is its evidence.
                let named = Set(ports)
                sessionProfileRecords = sessionProfileRecords.filter { key, record in
                    key.machineID != machineID || record.origin.host != parent.host
                        || record.origin.port == parent.port || named.contains(record.origin.port)
                }
                let retiredChildren = Set(routeBySession.compactMap { key, route in
                    key.machineID == machineID && route.host == parent.host && route.port != parent.port
                        && !named.contains(route.port) ? key : nil
                })
                if !retiredChildren.isEmpty {
                    retireTerminalViews { retiredChildren.contains($0) }
                    retireImageAttachments(where: { retiredChildren.contains($0) }, sessionEnded: true)
                    let rowsBeforeRetire = machines[index].sessions
                    for row in machines[index].sessions.indices
                    where retiredChildren.contains(MachineSessionKey(machineID: machineID,
                                                                     sessionID: machines[index].sessions[row].sessionId)) {
                        // A session daemon the hub no longer names is no delegated worker (M2).
                        machines[index].sessions[row].parentSessionId = nil
                        machines[index].sessions[row].humanActive = nil
                    }
                    noteSubagentChanges(from: rowsBeforeRetire, machineIndex: index)
                    for key in retiredChildren {
                        if let oldRoute = routeBySession.removeValue(forKey: key) {
                            helloAcksByEndpoint[oldRoute] = nil
                        }
                    }
                }
            }
            if activeOrigin && currentParentSocket {
                for port in response.daemonPorts ?? [] where port != parent.port && parent.relayPin == nil {
                    connect(parent.sessionChild(port: port), parent: parent)
                }
            }
            if currentParentSocket, let requestID = resumeRequestByChild[endpoint],
               let attempt = resumeAttemptsByRequest[requestID] {
                let sessionID = attempt.resolvedSessionID ?? attempt.requestedSessionID
                if response.sessions.contains(where: { $0.sessionId == sessionID }) {
                    resumeRequestByChild[endpoint] = nil
                    completeResume(requestID: requestID, sessionID: sessionID)
                }
            }
        case .question(let message):
            assignSessionRoute(
                endpoint,
                for: MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId))
            if let existingIndex = machines[index].questionIndex(
                sessionID: message.sessionId,
                questionID: message.question.id
            ) {
                machines[index].questions[existingIndex] = message
            } else {
                machines[index].questions.append(message)
            }
            revokeQueuedImageSend(for: MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId))
            let resolvedID = Self.resolvedQuestionID(
                machineID: machines[index].id,
                sessionID: message.sessionId,
                questionID: message.question.id
            )
            recentlyResolvedQuestions.removeAll { $0.id == resolvedID }
            resolvedQuestionRemovalTasks.removeValue(forKey: resolvedID)?.cancel()
        case .questionResolved(let message):
            resolveQuestion(message, machineIndex: index, machineID: machines[index].id)
        case .questionSnapshot(let snapshot):
            let previousSnapshot = machines[index].questionConnectionSnapshots[snapshot.sessionId]
            if previousSnapshot?.generation != generation || previousSnapshot?.endpointID != endpoint.id {
                machines[index].questionConnectionSnapshots[snapshot.sessionId] = MachineQuestionConnectionSnapshot(
                    endpointID: endpoint.id,
                    generation: generation,
                    questionIDs: Set(snapshot.questionIds)
                )
            }
            assignSessionRoute(
                endpoint,
                for: MachineSessionKey(machineID: machines[index].id, sessionID: snapshot.sessionId))
            machines[index] = Self.reconcilingQuestionSnapshot(
                in: machines[index],
                sessionId: snapshot.sessionId,
                liveQuestionIDs: Set(snapshot.questionIds)
            )
            if !snapshot.questionIds.isEmpty {
                revokeQueuedImageSend(for: MachineSessionKey(machineID: machines[index].id, sessionID: snapshot.sessionId))
            }
        case .transcript(let message):
            let key = MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId)
            // A row the delegating agent sent (M2) never stands in for a message the person sent,
            // even with identical text: identity is the entry, never the text.
            if message.role == "user", !message.isFromDelegatingAgent {
                userArrivals[key, default: UserEntryArrivals()].note(
                    uuid: message.entryUuid, text: message.content.trimmingCharacters(in: .whitespacesAndNewlines),
                    createdAt: Self.parseISO8601(message.message.createdAt))
            }
            if transcriptsLoading.contains(key) {
                let transcript = transcriptStaging[key] ?? RemiOrderedTranscript()
                transcript.apply(message)
                transcriptStaging[key] = transcript
            } else {
                let transcript = transcriptsBySession[key] ?? RemiOrderedTranscript()
                transcript.apply(message)
                // Store the transcript so Observation publishes the change: a new instance when none
                // was published, otherwise the published reference again, which copies nothing.
                transcriptsBySession[key] = transcript
                if message.role == "user" { reconcileAcceptedOutgoing(for: key) }
            }
        case .sessionViews(let message):
            sessionViewsBySession[MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId)] = message.subagents.sorted {
                if $0.active != $1.active { return $0.active && !$1.active }
                return $0.agentType.localizedCaseInsensitiveCompare($1.agentType) == .orderedAscending
            }
            for subagent in message.subagents {
                let key = MachineSessionKey(machineID: machines[index].id, sessionID: subagent.agentId)
                assignSessionRoute(endpoint, for: key)
                transcriptRouteGenerations[key] = generation
            }
        case .recentRepositories(let response):
            guard endpoint == parent else { return }
            recentRepositoriesByMachine[machines[index].id] = response.repositories
        case .createSessionResponse(let response):
            if receiveProfileCreateResponse(response, from: endpoint, generation: generation,
                                            parent: parent, machineIndex: index,
                                            currentParentSocket: currentParentSocket) { return }
            guard currentParentSocket else {
                latestOperationError = "The connection changed while creating the session. Refresh the session list before trying again."
                return
            }
            if response.success {
                applyCreateSuccess(response, parent: parent)
            } else if !response.success {
                latestOperationError = "Could not create session: \(response.error ?? "Unknown daemon error")"
            }
        case .sessionProfiles(let response):
            receiveProfileLookupResponse(response, from: endpoint, generation: generation,
                                         machineIndex: index, currentParentSocket: currentParentSocket)
        case .resumeSessionResponse(let response):
            guard currentParentSocket else {
                finishResume(requestID: response.requestId,
                    error: "The connection changed while resuming. Refresh the session list before trying again.")
                return
            }
            handleResumeResponse(response, from: endpoint, parent: parent)
        case .killSessionResponse(let response):
            guard let killedKey = sessionByKillRequest.removeValue(forKey: response.requestId) else {
                return
            }
            if response.success {
                if let route = routeBySession[killedKey], let generation = connectionGenerations[route] {
                    if let machine = machine(withIdentifier: killedKey.machineID) {
                        let scopes = currentOutgoingScopes(for: machine)
                        for groupID in outgoingByGroup.keys where scopes.contains(groupID.profile) && groupID.sessionID == killedKey.sessionID {
                            outgoingByGroup[groupID]?.connectionLost(endpoint: route, connection: generation)
                        }
                    }
                }
                let sessionId = killedKey.sessionID
                let questionEndpointID = machines[index].questionConnectionSnapshots[sessionId]?.endpointID
                    ?? routeBySession[killedKey]?.id
                machines[index].sessions.removeAll { $0.sessionId == sessionId }
                sessionProfileRecords[killedKey] = nil
                machines[index].sessionActivity[sessionId] = nil
                machines[index].questions.removeAll { $0.sessionId == sessionId }
                machines[index].questionConnectionSnapshots.removeValue(forKey: sessionId)
                transcriptsBySession[killedKey] = nil
                dropAcceptedOutgoing(for: killedKey)
                userArrivals[killedKey] = nil
                transcriptRouteGenerations[killedKey] = nil
                sessionViewsBySession[killedKey] = nil
                subagentAttention[killedKey] = nil
                subagentControlNotices[killedKey] = nil
                if let route = routeBySession[killedKey] { endBoardAttachment(sessionId, on: route) }
                routeBySession[killedKey] = nil
                if let questionEndpointID,
                   !machines[index].questionConnectionSnapshots.values.contains(where: { $0.endpointID == questionEndpointID }),
                   !routeBySession.values.contains(where: { $0.id == questionEndpointID }) {
                    machines[index].questionConnectionGenerations.removeValue(forKey: questionEndpointID)
                }
                retireTerminalViews { $0 == killedKey }
                retireImageAttachments(where: { $0 == killedKey }, sessionEnded: true)
                fileDownloads[killedKey] = nil
                requestSessions(from: parent)
            } else {
                latestOperationError = "Could not exit session: \(response.error ?? "Unknown daemon error")"
            }
        case .userInputResult(let result, let socket):
            // The same origin rule as an error naming a message: only the authenticated socket
            // that sent it can settle it (#1818).
            guard let socket else { break }
            let origin = OutgoingOrigin(endpoint: endpoint, connection: generation, socket: socket)
            for groupID in outgoingByGroup.keys where groupID.sessionID == result.sessionId {
                if outgoingByGroup[groupID]?.receive(result, sessionID: result.sessionId, origin: origin) == true,
                   let key = outgoingLabels[groupID]?.key {
                    // The transcript may already show it; otherwise it waits for the entry.
                    reconcileAcceptedOutgoing(for: key)
                }
            }
        case .error(let error, let socket):
            // The attached session ended under this socket (M2).
            if error.code == "SESSION_ENDED", let attached = helloAcksByEndpoint[endpoint]?.attachedSessionID {
                endBoardAttachment(attached, on: endpoint)
            }
            if let socket, case .string(let sessionID)? = error.details?["sessionId"] {
                let origin = OutgoingOrigin(endpoint: endpoint, connection: generation, socket: socket)
                for groupID in outgoingByGroup.keys where groupID.sessionID == sessionID {
                    outgoingByGroup[groupID]?.receive(error, sessionID: sessionID, origin: origin)
                }
                receiveImageSendError(error, sessionID: sessionID, origin: origin)
            }
            // A hub announcing that it is closing is expected, not an error: the machine's own
            // offline row says what the person needs to know (#1603).
            if !Self.isExpectedClosure(error) {
                latestError = Self.displayError(error)
                latestErrorScope = (machines[index].pairingLifetime, parentByConnection[endpoint] ?? endpoint)
            }
            finishTranscriptLoadFailed(by: error, machineID: machines[index].id)
            if error.code == "AUTH_REQUIRED" {
                let requestIDs = resumeAttemptsByRequest.compactMap { requestID, attempt in
                    attempt.parent == endpoint ? requestID : nil
                }
                for requestID in requestIDs {
                    finishResume(requestID: requestID, error: error.message)
                }
            }
        case .transcriptComplete(let complete):
            finishTranscriptLoad(
                MachineSessionKey(machineID: machines[index].id, sessionID: complete.sessionId),
                completed: true
            )
        case .subagentSessionState(let message):
            receiveSubagentState(message, from: endpoint, machineIndex: index)
        case .subagentControlResult(let result, let socket):
            guard let socket, let pending = pendingSubagentControls[result.requestId],
                  pending.endpoint == endpoint, pending.generation == generation, pending.socket == socket,
                  pending.key == MachineSessionKey(machineID: machines[index].id, sessionID: result.sessionId)
            else { return }
            finishSubagentControl(result.requestId, outcome: result.knownOutcome, humanActive: result.humanActive)
        case .subagentAttention(let message):
            receiveSubagentAttention(message, from: endpoint, machineIndex: index)
        case .unsupported, .pushRegistration:
            break
        }
    }

    /// An error that names a transcript request (`details.requestId`, as the relay's delivery
    /// errors do) or a session (`details.sessionId`) ends that load, so a refused request does
    /// not leave a spinner until the timeout. No other wire field is read.
    private func finishTranscriptLoadFailed(by error: ErrorMessage, machineID: String) {
        if case .string(let requestID)? = error.details?["requestId"],
           let key = transcriptKeyByRequest[requestID], key.machineID == machineID {
            finishTranscriptLoad(key, requestID: requestID)
        }
        if case .string(let sessionID)? = error.details?["sessionId"] {
            finishTranscriptLoad(MachineSessionKey(machineID: machineID, sessionID: sessionID))
        }
    }

    private func finishAnswer(_ requestID: String, outcome: String) {
        guard pendingAnswers.removeValue(forKey: requestID) != nil else { return }
        answerTimeoutTasks.removeValue(forKey: requestID)?.cancel()
        switch outcome {
        case "delivered": latestOperationNotice = "Answer delivered."
        case "stale", "stale-binding", "session-not-found":
            latestOperationError = "The question is no longer available. Refresh before answering."
        default:
            latestOperationError = "Answer delivery is uncertain. Check the session before trying again."
        }
    }

    private func handleResumeResponse(
        _ response: ResumeSessionResponseMessage,
        from endpoint: MachineEndpoint,
        parent: MachineEndpoint
    ) {
        guard var attempt = resumeAttemptsByRequest[response.requestId], endpoint == attempt.parent else {
            return
        }
        guard response.success else {
            finishResume(
                requestID: response.requestId,
                error: response.error ?? "The daemon could not resume this session."
            )
            return
        }

        let sessionID = response.sessionId ?? attempt.requestedSessionID
        attempt.resolvedSessionID = sessionID
        resumeAttemptsByRequest[response.requestId] = attempt
        requestSessions(from: parent)
        guard let port = response.port else {
            let machineID = machine(withIdentifier: parent.id)?.id ?? parent.id
            assignSessionRoute(endpoint, for: MachineSessionKey(machineID: machineID, sessionID: sessionID))
            completeResume(requestID: response.requestId, sessionID: sessionID)
            return
        }

        let child = parent.sessionChild(port: port)
        if childDeferredByAnotherParent(child, parent: parent) {
            finishResume(requestID: response.requestId, error: childAddressCollision)
            return
        }
        resumeRequestByChild[child] = response.requestId
        if deferChildWhileParentAwaitsHello(child, parent: parent) { return }
        if let occupied = connections.keys.first(where: { $0.id == child.id }),
           let index = machineIndex(containing: parent),
           !childOwnedByCurrentParent(occupied, parent: parent, index: index) {
            latestOperationError = childAddressCollision
            finishResume(requestID: response.requestId, error: childAddressCollision)
            return
        }
        if connections[child] == nil {
            connect(child, parent: parent)
        } else {
            requestSessions(from: child)
        }
    }

    private func completeResume(requestID: String, sessionID: String) {
        guard let attempt = resumeAttemptsByRequest[requestID] else { return }
        resumedSessionDestination = ResumedSessionDestination(
            id: UUID(),
            machineID: machine(withIdentifier: attempt.parent.id)?.id ?? attempt.parent.id,
            requestedSessionID: attempt.requestedSessionID,
            sessionID: sessionID
        )
        finishResume(requestID: requestID, error: nil)
    }

    private func expireResume(requestID: String) {
        finishResume(
            requestID: requestID,
            error: "The resumed session did not become available within 30 seconds."
        )
    }

    private func finishResume(requestID: String, error: String?) {
        guard let attempt = resumeAttemptsByRequest.removeValue(forKey: requestID) else { return }
        resumeTimeoutTasks.removeValue(forKey: requestID)?.cancel()
        resumeRequestByChild = resumeRequestByChild.filter { $0.value != requestID }
        let key = ResumeSessionKey(
            machineID: machine(withIdentifier: attempt.parent.id)?.id ?? attempt.parent.id,
            sessionID: attempt.requestedSessionID
        )
        resumingSessions.remove(key)
        if let error {
            latestOperationError = error
            resumeErrorsBySession[key] = error
        }
    }

    static func resolvingQuestion(
        in states: [MachineState],
        sessionId: String,
        questionId: String
    ) -> [MachineState] {
        states.map { state in
            var state = state
            while let questionIndex = state.questionIndex(sessionID: sessionId, questionID: questionId) {
                state.questions.remove(at: questionIndex)
            }
            return state
        }
    }

    private func resolveQuestion(
        _ resolution: QuestionResolvedMessage,
        machineIndex: Int,
        machineID: String
    ) {
        guard let questionIndex = machines[machineIndex].questionIndex(
            sessionID: resolution.sessionId,
            questionID: resolution.questionId
        ) else { return }
        let message = machines[machineIndex].questions[questionIndex]
        while let questionIndex = machines[machineIndex].questionIndex(
            sessionID: resolution.sessionId,
            questionID: resolution.questionId
        ) {
            machines[machineIndex].questions.remove(at: questionIndex)
        }
        let id = Self.resolvedQuestionID(
            machineID: machineID,
            sessionID: resolution.sessionId,
            questionID: resolution.questionId
        )
        recentlyResolvedQuestions.removeAll { $0.id == id }
        recentlyResolvedQuestions.append(ResolvedQuestionRecord(
            id: id,
            machineID: machineID,
            message: message,
            resolvedBy: resolution.resolvedBy,
            reason: resolution.reason
        ))
        resolvedQuestionRemovalTasks.removeValue(forKey: id)?.cancel()
        resolvedQuestionRemovalTasks[id] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self?.recentlyResolvedQuestions.removeAll { $0.id == id }
                self?.resolvedQuestionRemovalTasks[id] = nil
            }
        }
    }

    private static func resolvedQuestionID(
        machineID: String,
        sessionID: String,
        questionID: String
    ) -> String {
        "\(machineID)|\(sessionID)|\(questionID)"
    }

    static func reconcilingQuestionSnapshot(
        in state: MachineState,
        sessionId: String,
        liveQuestionIDs: Set<String>
    ) -> MachineState {
        var state = state
        state.questions.removeAll {
            $0.sessionId == sessionId && !liveQuestionIDs.contains($0.question.id)
        }
        return state
    }

    @discardableResult private func requestSessions(from endpoint: MachineEndpoint) -> String? {
        guard let connection = connections[endpoint] else { return nil }
        let request = SessionListRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            includeExternal: true
        )
        Task { try? await connection.send(request) }
        return request.id
    }

    private func requestRecentRepositories(from endpoint: MachineEndpoint) {
        guard let connection = connections[endpoint] else { return }
        let request = RecentRepositoriesRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            limit: 10
        )
        Task { try? await connection.send(request) }
    }

    /// The connection that holds this session on this machine. There is deliberately no
    /// session-id-only lookup: two machines can hold the same id (#1601).
    func connection(for key: MachineSessionKey) -> RemiConnection? {
        routeBySession[key].flatMap { connections[$0] }
    }

    /// Applies an admitted ack's `acceptsTypedChat` and `chatMode` to the row of the session it
    /// names (#1881 P2). Both fields describe the session's composer mode, so a reconnect ack
    /// restores them before (or without) the list response that would otherwise carry them. A row
    /// not listed yet takes the fields from its own list entry.
    private func applyAckChatAcceptance(_ acknowledgment: HelloAckMessage, machineIndex index: Int) {
        guard let sessionID = acknowledgment.sessionId else { return }
        applyChatMetadata(
            sessionID: sessionID,
            acceptsTypedChat: acknowledgment.acceptsTypedChat,
            chatMode: acknowledgment.chatMode,
            machineIndex: index
        )
    }

    private func applyChatMetadata(
        sessionID: String,
        acceptsTypedChat: Bool?,
        chatMode: SessionChatMode?,
        machineIndex index: Int
    ) {
        guard let row = machines[index].sessions.firstIndex(where: { $0.sessionId == sessionID }) else { return }
        if let accepts = acceptsTypedChat,
           machines[index].sessions[row].acceptsTypedChat != accepts {
            machines[index].sessions[row].acceptsTypedChat = accepts
        }
        if let mode = chatMode,
           machines[index].sessions[row].chatMode != mode {
            machines[index].sessions[row].chatMode = mode
        }
    }

    /// Merges a list response into the stored rows. An entry that omits `acceptsTypedChat` or
    /// `chatMode` (a hub listing a session another daemon hosts, or an older daemon) keeps the
    /// value a list entry or ack already gave the same session (#1881 P2).
    private func mergeSessions(
        _ existing: [DiscoverableSession],
        with incoming: [DiscoverableSession]
    ) -> [DiscoverableSession] {
        var sessions = Dictionary(uniqueKeysWithValues: existing.map { ($0.sessionId, $0) })
        for var session in incoming {
            if session.acceptsTypedChat == nil {
                session.acceptsTypedChat = sessions[session.sessionId]?.acceptsTypedChat
            }
            if session.chatMode == nil {
                session.chatMode = sessions[session.sessionId]?.chatMode
            }
            // Only a session's own daemon (its `source: "daemon"` entry) states its delegation
            // (M2), and there an absent field clears it; any other entry keeps what is known.
            if session.source != "daemon", let known = sessions[session.sessionId] {
                session.parentSessionId = known.parentSessionId
                session.humanActive = known.humanActive
            }
            sessions[session.sessionId] = session
        }
        return sessions.values.sorted { $0.projectPath < $1.projectPath }
    }
}

/// User transcript entries a session's client received, in arrival order. An entry is first seen
/// once, even when the daemon re-sends it as an update, and retires at most one accepted message.
private struct UserEntryArrivals {
    struct Entry {
        let uuid: String
        let sequence: Int
        let text: String
        let createdAt: Date?
        var consumed = false
    }

    static let limit = 256
    private(set) var count = 0
    var entries: [Entry] = []

    mutating func note(uuid: String, text: String, createdAt: Date?) {
        guard !entries.contains(where: { $0.uuid == uuid }) else { return }
        count += 1
        entries.append(Entry(uuid: uuid, sequence: count, text: text, createdAt: createdAt))
        if entries.count > Self.limit { entries.removeFirst(entries.count - Self.limit) }
    }
}

/// An answer awaiting its receipt, with the machine it was sent to.
private struct PendingAnswer {
    let machineID: String
    let message: AnswerMessage
    var id: String { message.id }
    var sessionId: String { message.sessionId }
    var questionId: String { message.questionId }
    var key: MachineSessionKey { MachineSessionKey(machineID: machineID, sessionID: message.sessionId) }
}

private struct ResumeAttempt {
    let parent: MachineEndpoint
    let requestedSessionID: String
    var resolvedSessionID: String?
}

// MARK: - Account profiles (#1788, ADR 0051 A5)

/// One admission of a route: a reconnect on the same connection is a new admission.
struct AccountProfileAdmission: Equatable {
    let generation: UUID
    let id: UUID
}

/// The admitted, active machine route a profile lookup or create is bound to. Two values are
/// equal only for the same machine lifetime, route, connection generation and admission.
public struct AccountProfileRoute: Sendable, Equatable {
    public let machineID: String
    public let endpoint: MachineEndpoint
    let lifetime: UUID
    let generation: UUID
    let admission: UUID
}

/// Whether a machine can take a profile lookup or a create in a chosen profile right now.
public enum AccountProfileSupport: Sendable, Equatable {
    case capable(AccountProfileRoute)
    /// The admitted route's `hello_ack` lacks `session_profiles`; `message` is `HubSupport`'s.
    case incapable(message: String)
    /// No admitted, active route: offline, connecting, or still waiting for its hello.
    case unavailable

    public var route: AccountProfileRoute? {
        if case .capable(let route) = self { return route }
        return nil
    }
}

public enum AccountProfileLookupFailure: Sendable, Equatable {
    /// The request never reached the socket.
    case notSent
    /// The connection or its admission changed before the answer arrived.
    case connectionLost
    case timedOut

    public var message: String {
        switch self {
        case .notSent: AccountProfileCopy.lookupFailed
        case .connectionLost: AccountProfileCopy.connectionClosed
        case .timedOut: AccountProfileCopy.lookupTimedOut
        }
    }
}

public enum AccountProfileLookupOutcome: Sendable, Equatable {
    case response(SessionProfilesResponseMessage)
    case failed(AccountProfileLookupFailure)
}

public struct AccountProfileLookupTicket: Sendable, Equatable {
    public let requestID: String
    public let route: AccountProfileRoute
    /// Nil asks about the machine's home directory.
    public let directory: String?
}

public enum AccountProfileCreateOutcome: Sendable, Equatable {
    /// The matching success. The session id is the machine's, when it sent one.
    case created(sessionID: String?)
    /// The machine's own refusal text, unescaped; the view escapes it.
    case refused(String)
    /// Proven not to have reached the socket; nothing was started.
    case notSent
    /// The request may have reached the machine before the connection was lost or the wait ended.
    case uncertain
    /// The route changed before sending; nothing was sent.
    case routeChanged
}

/// Where a session's profile record came from. Only a census is authoritative.
public struct SessionProfileRecord: Sendable, Equatable {
    public enum Source: Sendable, Equatable { case census, createResult, attach }
    /// Nil when the census lists the session without a profile: the default, or a hidden one.
    public let profile: SessionProfileRef?
    public let source: Source
    /// The route that reported it: the session daemon whose list, hello or create port named it.
    public let origin: MachineEndpoint
}

/// Whether a machine shares a profile other than the default, from its lookups. Census, create
/// and attach evidence is read from `sessionProfileRecords`.
public struct AccountProfileSharing: Sendable, Equatable {
    public var byLookup = false
}

/// What the badge of one session may say, from the machine's current capability and evidence.
public struct SessionProfileEvidence: Sendable, Equatable {
    public let capable: Bool
    public let sharesNondefault: Bool
    public let profile: SessionProfileRef?

    public init(capable: Bool, sharesNondefault: Bool, profile: SessionProfileRef?) {
        self.capable = capable
        self.sharesNondefault = sharesNondefault
        self.profile = profile
    }

    public static let hidden = SessionProfileEvidence(capable: false, sharesNondefault: false, profile: nil)
}

/// Holds an answer that arrives before its caller has installed the request: a send that fails
/// at once answers synchronously, before the caller has its ticket (#1788).
@MainActor
public final class AccountProfileReplyGate<Outcome: Sendable> {
    private var target: ((Outcome) -> Void)?
    private var early: Outcome?

    public init() {}

    public func deliver(_ outcome: Outcome) {
        if let target { target(outcome) } else { early = outcome }
    }

    public func install(_ target: @escaping (Outcome) -> Void) {
        self.target = target
        if let early {
            self.early = nil
            target(early)
        }
    }
}

struct PendingAccountProfileLookup {
    let route: AccountProfileRoute
    let onResult: @MainActor (AccountProfileLookupOutcome) -> Void
    let timeout: Task<Void, Never>?
}

struct PendingAccountProfileCreate {
    let route: AccountProfileRoute
    let onResult: @MainActor (AccountProfileCreateOutcome) -> Void
    let timeout: Task<Void, Never>?
}

extension MachineStore {
    /// Whether `machineID` can take a profile lookup or create now, read from the live store:
    /// the active route must be connected and admitted, and its current `hello_ack` must list
    /// `session_profiles` (`HubSupport.check`).
    public func accountProfileSupport(machineID: String) -> AccountProfileSupport {
        guard let machine = machine(withIdentifier: machineID) else { return .unavailable }
        let endpoint = machine.endpoint
        guard machine.status == .connected, let generation = connectionGenerations[endpoint],
              connections[endpoint] != nil, let admission = profileAdmissions[endpoint],
              admission.generation == generation, let ack = machine.helloAck
        else { return .unavailable }
        let support = HubSupport.check(ack, needs: [HubCapability.sessionProfiles])
        guard support.isSupported else { return .incapable(message: support.message ?? "") }
        return .capable(AccountProfileRoute(machineID: machine.id, endpoint: endpoint,
            lifetime: machine.pairingLifetime, generation: generation, admission: admission.id))
    }

    /// Whether the machine's latest admitted `hello_ack` lists `session_profiles`. Session surfaces
    /// show no profile UI without it (ADR 0051 A5, PR #1835).
    public func sessionProfilesCapable(_ machine: MachineState) -> Bool {
        machine.helloAck.map { HubSupport.check($0, needs: [HubCapability.sessionProfiles]).isSupported } ?? false
    }

    /// The evidence a session's profile badge is drawn from. Hidden without the capability.
    /// Badges read the machine's latest admitted hello and last known census, so an offline
    /// machine's sessions keep the labels last seen; the picker and a profile create need the
    /// live, admitted route (`accountProfileSupport`), never this.
    public func sessionProfileEvidence(machineID: String, sessionID: String) -> SessionProfileEvidence {
        guard let machine = machine(withIdentifier: machineID), sessionProfilesCapable(machine) else { return .hidden }
        let key = MachineSessionKey(machineID: machine.id, sessionID: sessionID)
        return SessionProfileEvidence(capable: true, sharesNondefault: sharesNondefaultProfile(machine),
            profile: sessionProfileRecords[key]?.profile)
    }

    /// A profile other than the default is evidenced by a successful lookup, or by any current
    /// record: a session's census entry, or its create result or attach no census has replaced.
    public func sharesNondefaultProfile(_ machine: MachineState) -> Bool {
        if accountProfileSharing[machine.id]?.byLookup == true { return true }
        return sessionProfileRecords.contains { key, record in
            key.machineID == machine.id && record.profile.map { $0.id != AccountProfileID.builtInDefault } == true
        }
    }

    /// Asks the machine which profiles a device may start a session in, for `directory` (nil is
    /// the home directory). Nil when the machine cannot take the request now: nothing was sent.
    /// `onResult` runs once, on the main actor, for the matching reply, a failure or the timeout.
    @discardableResult
    public func requestAccountProfiles(
        machineID: String,
        directory: String?,
        onResult: @escaping @MainActor (AccountProfileLookupOutcome) -> Void
    ) -> AccountProfileLookupTicket? {
        guard let route = accountProfileSupport(machineID: machineID).route else { return nil }
        let request = SessionProfilesRequestMessage(id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(), directory: directory)
        let timeout = profileLookupTimeout
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.finishProfileLookup(request.id, .failed(.timedOut)) }
        }
        pendingProfileLookups[request.id] = PendingAccountProfileLookup(route: route, onResult: onResult, timeout: timer)
        sendProfileFrame(request, on: route) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked: self?.finishProfileLookup(request.id, .failed(.notSent))
            // A lookup changes nothing on the machine, so an unknown send is simply lost.
            case .uncertain: self?.finishProfileLookup(request.id, .failed(.connectionLost))
            }
        }
        return AccountProfileLookupTicket(requestID: request.id, route: route, directory: directory)
    }

    /// Sends one create in `profileID` on `route`, only while `route` is still the machine's
    /// current capable route. Never replayed: `onResult` reports the matching reply, the machine's
    /// refusal, or uncertainty when the request may have reached the machine. Returns the request id.
    @discardableResult
    public func createSessionInProfile(
        _ submission: NewSessionDraft.Submission,
        profileID: String,
        route: AccountProfileRoute,
        onResult: @escaping @MainActor (AccountProfileCreateOutcome) -> Void
    ) -> String? {
        guard accountProfileSupport(machineID: route.machineID) == .capable(route) else {
            onResult(.routeChanged)
            return nil
        }
        let request = CreateSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            directory: submission.directory,
            harness: submission.harness,
            args: submission.arguments.isEmpty ? nil : submission.arguments,
            workspace: submission.workspace,
            profile: profileID
        )
        let timeout = profileCreateTimeout
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.finishProfileCreate(request.id, .uncertain) }
        }
        pendingProfileCreates[request.id] = PendingAccountProfileCreate(route: route, onResult: onResult, timeout: timer)
        sendProfileFrame(request, on: route) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked: self?.finishProfileCreate(request.id, .notSent)
            case .uncertain: self?.finishProfileCreate(request.id, .uncertain)
            }
        }
        return request.id
    }

    /// Whether a profile create on this machine may have started a session nobody checked yet.
    public func profileCreateIsUncertain(machineID: String) -> Bool {
        guard let machine = machine(withIdentifier: machineID) else { return false }
        return uncertainProfileCreateMachines.contains(machine.id)
    }

    /// The person checked the session list: Create is offered again on this machine.
    public func acknowledgeUncertainProfileCreate(machineID: String) {
        guard let machine = machine(withIdentifier: machineID) else { return }
        uncertainProfileCreateMachines.remove(machine.id)
    }

    func forgetUncertainProfileCreates(machineIDs: Set<String>) {
        uncertainProfileCreateMachines.subtract(machineIDs)
        uncertainProfileCreates = uncertainProfileCreates.filter { !machineIDs.contains($0.value.machineID) }
        uncertainProfileCreateOrder.removeAll { uncertainProfileCreates[$0] == nil }
    }

    private func sendProfileFrame<T: Encodable & Sendable>(
        _ message: T,
        on route: AccountProfileRoute,
        completion: @escaping @MainActor (RemiConnection.ChatSendResult) -> Void
    ) {
        #if DEBUG
        if let profileFrameSender {
            guard let data = try? JSONEncoder().encode(message) else { completion(.notInvoked); return }
            completion(profileFrameSender(data))
            return
        }
        #endif
        guard let connection = connections[route.endpoint] else { completion(.notInvoked); return }
        Task {
            // Bind the send to the socket admitted when the route is checked, as chat does.
            guard let origin = await connection.chatOrigin(),
                  connections[route.endpoint] === connection,
                  accountProfileSupport(machineID: route.machineID) == .capable(route)
            else {
                completion(.notInvoked)
                return
            }
            let result = await connection.sendOnce(message, origin: origin)
            completion(result)
        }
    }

    private func finishProfileLookup(_ requestID: String, _ outcome: AccountProfileLookupOutcome) {
        guard let pending = pendingProfileLookups.removeValue(forKey: requestID) else { return }
        pending.timeout?.cancel()
        pending.onResult(outcome)
    }

    private func finishProfileCreate(_ requestID: String, _ outcome: AccountProfileCreateOutcome) {
        guard let pending = pendingProfileCreates.removeValue(forKey: requestID) else { return }
        pending.timeout?.cancel()
        if outcome == .uncertain {
            uncertainProfileCreates[requestID] = pending.route
            uncertainProfileCreateOrder.append(requestID)
            while uncertainProfileCreateOrder.count > uncertainProfileCreateLimit {
                uncertainProfileCreates[uncertainProfileCreateOrder.removeFirst()] = nil
            }
            uncertainProfileCreateMachines.insert(pending.route.machineID)
        }
        pending.onResult(outcome)
    }

    /// Fails every pending profile request whose route matches: a lookup as lost, a create as
    /// uncertain, because it may already have reached the machine.
    func failAccountProfileRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in pendingProfileLookups where matches(pending.route) {
            finishProfileLookup(id, .failed(.connectionLost))
        }
        for (id, pending) in pendingProfileCreates where matches(pending.route) {
            finishProfileCreate(id, .uncertain)
        }
    }

    func receiveProfileLookupResponse(
        _ response: SessionProfilesResponseMessage,
        from endpoint: MachineEndpoint,
        generation: UUID,
        machineIndex index: Int,
        currentParentSocket: Bool
    ) {
        // Only the socket the lookup went out on may answer it; anything else is ignored.
        guard let pending = pendingProfileLookups[response.requestId],
              pending.route.endpoint == endpoint, pending.route.generation == generation,
              pending.route.machineID == machines[index].id
        else { return }
        guard currentParentSocket, accountProfileSupport(machineID: pending.route.machineID) == .capable(pending.route) else {
            finishProfileLookup(response.requestId, .failed(.connectionLost))
            return
        }
        // A refusal is no evidence either way; within one admission a lookup's evidence stays.
        if response.offersNondefaultProfile {
            accountProfileSharing[machines[index].id, default: AccountProfileSharing()].byLookup = true
        }
        finishProfileLookup(response.requestId, .response(response))
    }

    /// Handles a create reply that answers a profile create. False when it answers none, so the
    /// legacy path handles it as before.
    func receiveProfileCreateResponse(
        _ response: CreateSessionResponseMessage,
        from endpoint: MachineEndpoint,
        generation: UUID,
        parent: MachineEndpoint,
        machineIndex index: Int,
        currentParentSocket: Bool
    ) -> Bool {
        if let route = uncertainProfileCreates[response.requestId], route.endpoint == endpoint,
           route.generation == generation, route.machineID == machines[index].id {
            // A late reply to a create already reported uncertain: the session list shows the
            // outcome; the sheet is not told again and no banner is raised.
            uncertainProfileCreates[response.requestId] = nil
            uncertainProfileCreateOrder.removeAll { $0 == response.requestId }
            if response.success, currentParentSocket {
                applyCreateSuccess(response, parent: parent)
                if let sessionID = response.sessionId, let profile = response.profile {
                    noteSessionProfile(profile, machineIndex: index, sessionID: sessionID, source: .createResult,
                        origin: createdOrigin(response, parent: parent))
                }
            }
            return true
        }
        guard let pending = pendingProfileCreates[response.requestId],
              pending.route.endpoint == endpoint, pending.route.generation == generation,
              pending.route.machineID == machines[index].id
        else { return false }
        guard currentParentSocket, accountProfileSupport(machineID: pending.route.machineID) == .capable(pending.route) else {
            finishProfileCreate(response.requestId, .uncertain)
            return true
        }
        if response.success {
            applyCreateSuccess(response, parent: parent)
            if let sessionID = response.sessionId, let profile = response.profile {
                noteSessionProfile(profile, machineIndex: index, sessionID: sessionID, source: .createResult,
                    origin: createdOrigin(response, parent: parent))
            }
            finishProfileCreate(response.requestId, .created(sessionID: response.sessionId))
        } else {
            // Shown in the sheet, not as a second, global banner.
            finishProfileCreate(response.requestId, .refused(response.error ?? AccountProfileCopy.genericRefusal))
        }
        return true
    }

    /// Records a session's profile from its attach or create result, unless a census has listed
    /// that session: a census is authoritative, and a late or cached ref never overrides it.
    func noteSessionProfile(_ profile: SessionProfileRef, machineIndex index: Int, sessionID: String,
                            source: SessionProfileRecord.Source = .attach, origin: MachineEndpoint) {
        let key = MachineSessionKey(machineID: machines[index].id, sessionID: sessionID)
        if sessionProfileRecords[key]?.source == .census { return }
        sessionProfileRecords[key] = SessionProfileRecord(profile: profile, source: source, origin: origin)
    }

    /// Drops every record a route reported, when that route's session daemon has gone.
    func forgetSessionProfiles(from endpoint: MachineEndpoint, machineIndex index: Int) {
        let machineID = machines[index].id
        sessionProfileRecords = sessionProfileRecords.filter { $0.key.machineID != machineID || $0.value.origin != endpoint }
    }

    /// The session daemon a create result names: the child on the returned port, or the parent
    /// itself (a relay, or a daemon that runs the session).
    private func createdOrigin(_ response: CreateSessionResponseMessage, parent: MachineEndpoint) -> MachineEndpoint {
        guard parent.relayPin == nil, let port = response.port, port != parent.port else { return parent }
        return parent.sessionChild(port: port)
    }

    /// A route's own list replaces the record of each daemon session it lists, an absent ref
    /// included. A transcript-only entry never replaces a record, since another daemon may own it.
    func applyProfileCensus(_ sessions: [DiscoverableSession], from endpoint: MachineEndpoint, machineIndex index: Int) {
        let machineID = machines[index].id
        let listed = Set(sessions.map(\.sessionId))
        // A record this route reported (census, create or attach) goes once it stops listing it.
        sessionProfileRecords = sessionProfileRecords.filter { key, record in
            key.machineID != machineID || record.origin != endpoint || listed.contains(key.sessionID)
        }
        for session in sessions {
            let key = MachineSessionKey(machineID: machineID, sessionID: session.sessionId)
            if session.source != "daemon", sessionProfileRecords[key] != nil { continue }
            sessionProfileRecords[key] = SessionProfileRecord(profile: session.profile, source: .census, origin: endpoint)
        }
    }
}

/// Copy shared by the profile picker, the create flow and the read-only list (web PR #1835).
public enum AccountProfileCopy {
    public static let genericRefusal = "The machine refused this request."
    public static let chooseRequired = "Choose a profile first."
    public static let lookupFailed = "Unable to load profiles from this machine."
    public static let connectionClosed = "The connection to this machine closed. Try again."
    public static let lookupTimedOut = "This machine did not answer in time. Try again."
    public static let uncertainCreate = "The connection was lost after the request was sent, so the machine may have started this session. Check the session list before you try again."
    public static let notSent = "The request could not be sent. Nothing was started. Try again."
    public static let routeChanged = "The connection to this machine changed. The profile is being checked again; try again when it is ready."
    public static let defaultSignIn = "Default sign-in"
    public static let changedNote = "This profile's settings changed after the session started; the session keeps the settings it started with"
    public static let guideTitle = "How a new session picks a profile"
    public static let guideURL = URL(string: "https://docs.yooz.live/tools/remi/guides/profiles#how-a-new-session-picks-a-profile")!
}

// MARK: - Secure direct profiles (#1641)

extension MachineStore {
    /// Reads the secure profile file and adds its entries before any of them is dialed. A file
    /// that is torn, foreign, duplicated or conflicting is left as it is and nothing secure is
    /// dialed or saved; `secureProfileIssue` says so. Call it at launch and again whenever the
    /// scene becomes active or protected data becomes available: a failed read is retried, an
    /// unsaved change is saved, and after another process wrote the file it is read again without
    /// restoring anything forgotten in this session.
    public func reconcileSecureProfiles(from store: SecureDirectProfileStore) {
        guard !secureProfilesReconciled else {
            if secureSaveDirty { persistSecureProfiles() }
            return
        }
        let snapshot: SecureDirectProfileSnapshot
        do {
            snapshot = try store.load()
        } catch {
            secureProfileIssue = SecureDirectProfileStore.message(for: error)
            secureProfileRecoveryAvailable = SecureDirectProfileStore.needsPersonToResolve(error)
            return
        }
        secureProfileRecoveryAvailable = false
        // Three-way merge after another writer, field by field against this session's last save.
        let base = lastSavedSecureRecords ?? []
        let current = secureProfileRecords
        secureProfileStore = store
        secureRevision = snapshot.revision
        secureIncarnationFloor = max(secureIncarnationFloor, snapshot.incarnationFloor)
        lastSavedSecureRecords = snapshot.profiles
        secureProfileIssue = nil
        secureProfilesReconciled = true
        let fileIDs = Set(snapshot.profiles.map(\.identity.id))
        // M1: an entry this session saved and has not changed since, now missing from the file,
        // was forgotten by the other writer. It is forgotten here too, never written back.
        for mine in current where !fileIDs.contains(mine.identity.id) && base.contains(mine) {
            if let endpoint = machines.first(where: { $0.secureProfile?.id == mine.identity.id })?.endpoint {
                removeMachine(endpoint)
            }
        }
        for record in snapshot.profiles {
            let endpoint = record.endpoint
            if forgottenSecureProfiles.contains(record.identity.id) { secureSaveDirty = true; continue }
            if let index = machines.firstIndex(where: { $0.secureProfile?.id == record.identity.id }) {
                let mine = current.first { $0.identity == record.identity }
                let old = base.first { $0.identity == record.identity }
                if mine?.displayName == old?.displayName, mine?.displayName != record.displayName {
                    machines[index].usesConfiguredDisplayName = record.displayName != nil
                    machines[index].displayName = record.displayName ?? machines[index].endpoint.displayAddress
                }
                if mine?.connectionPreference == old?.connectionPreference,
                   machines[index].connectionPreference != record.connectionPreference {
                    setConnectionPreference(record.connectionPreference, for: machines[index].endpoint)
                }
                // M2: an authenticated machine key is never dropped or replaced by a merge.
                switch (mine?.machinePublicKey, record.machinePublicKey) {
                case (nil, let file?):
                    if let key = Data(base64Encoded: file) { machines[index].bindAuthenticatedPublicKey(key) }
                case (let here?, let file?) where here != file:
                    holdSecureConflict(machineIndex: index, reason: SecureDirectProfileStore.keyConflictMessage(machines[index].displayName))
                default: break
                }
                continue
            }
            // A record new to this session must not duplicate a current entry's address or key.
            if let index = machines.firstIndex(where: { machine in
                guard machine.isSecureProfile, let route = machine.routes.first else { return false }
                let key = machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString()
                return route.pairingAddressIdentity == endpoint.pairingAddressIdentity
                    || (key != nil && key == record.machinePublicKey)
            }) {
                holdSecureConflict(machineIndex: index, reason: SecureDirectProfileStore.collisionMessage(machines[index].displayName))
                continue
            }
            guard machineIndex(containing: endpoint) == nil else { continue }
            var state = MachineState(endpoint: endpoint, displayName: record.displayName ?? endpoint.displayAddress,
                configuredDisplayName: record.displayName != nil)
            state.secureProfile = record.identity
            state.connectionPreference = record.connectionPreference
            if let encoded = record.machinePublicKey, let key = Data(base64Encoded: encoded) {
                state.bindAuthenticatedPublicKey(key)
            }
            machines.append(state)
            if running { startPermittedRoutes(machineIndex: machines.count - 1) }
        }
        if !secureConflicts.isEmpty {
            secureProfileIssue = secureConflictIssue
        } else if secureSaveDirty || secureProfileRecords != snapshot.profiles {
            persistSecureProfiles()
        }
    }

    /// A conflict between this session and the file: the entry is stopped (nothing is dialed for
    /// it), no save runs, and the file is left as the other writer wrote it until the person
    /// Forgets the entry here (#1641).
    private func holdSecureConflict(machineIndex index: Int, reason: String) {
        guard let id = machines[index].secureProfile?.id else { return }
        secureConflicts.insert(id)
        secureConflictIssue = reason
        failClosed(machines[index].endpoint, machineIndex: index, reason: reason)
        machines[index].configurationIssue = reason
        secureProfileIssue = reason
    }

    /// The person's explicit recovery from an unreadable secure file: it is moved aside unchanged
    /// and Remi starts with no secure entries. Returns false when nothing was moved.
    @discardableResult
    public func setAsideUnreadableSecureProfiles(from store: SecureDirectProfileStore) -> Bool {
        guard !secureProfilesReconciled, secureProfileRecoveryAvailable else { return false }
        do {
            try store.setAsideUnreadable()
        } catch {
            secureProfileIssue = SecureDirectProfileStore.message(for: error)
            return false
        }
        secureProfileRecoveryAvailable = false
        secureProfileIssue = nil
        reconcileSecureProfiles(from: store)
        return secureProfilesReconciled
    }

    func nextSecureIncarnation() -> UInt64 {
        secureIncarnationFloor += 1
        return secureIncarnationFloor
    }

    /// What the secure file should hold now. Observe it to save changes, as the legacy profiles are.
    public var secureProfileRecords: [SecureDirectProfileRecord] {
        machines.compactMap { machine in
            guard let identity = machine.secureProfile, let route = machine.routes.first, route.secure else { return nil }
            let name = machine.usesConfiguredDisplayName && !machine.displayName.isEmpty
                && machine.displayName.utf8.count <= 256 ? machine.displayName : nil
            // The file keeps the wire's standard base64; the store's durable form is base64url.
            let key = machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString()
            return SecureDirectProfileRecord(identity: identity, host: route.host, port: route.port, displayName: name,
                connectionPreference: machine.connectionPreference, machinePublicKey: key)
        }
    }

    /// Commits the secure records when they changed. A newer file written elsewhere is never
    /// overwritten: the store stops saving and reports the conflict.
    @discardableResult
    public func persistSecureProfiles() -> Bool {
        if !secureProfilesReconciled, secureReloadAfterConflict, let store = secureProfileStore {
            // The conflicting entry was forgotten: read the file again and save what remains.
            secureReloadAfterConflict = false
            reconcileSecureProfiles(from: store)
            return secureProfilesReconciled && !secureSaveDirty
        }
        guard secureProfilesReconciled, let store = secureProfileStore else { return false }
        guard secureConflicts.isEmpty else {
            secureSaveDirty = true
            secureProfileIssue = secureConflictIssue
            return false
        }
        let records = secureProfileRecords
        if records == lastSavedSecureRecords { secureSaveDirty = false; return true }
        do {
            let saved = try store.save(records, incarnationFloor: secureIncarnationFloor, expectedRevision: secureRevision)
            secureRevision = saved.revision
            lastSavedSecureRecords = records
            secureSaveDirty = false
            secureProfileIssue = nil
            return true
        } catch SecureDirectProfileStore.Failure.staleRevision {
            secureSaveDirty = true
            secureProfilesReconciled = false
            secureProfileIssue = SecureDirectProfileStore.saveMessage(for: SecureDirectProfileStore.Failure.staleRevision)
            return false
        } catch {
            secureSaveDirty = true
            secureProfileIssue = SecureDirectProfileStore.saveMessage(for: error)
            return false
        }
    }

    func refuseDuplicateSecureProfile(machineIndex index: Int, parent: MachineEndpoint) {
        failClosed(parent, machineIndex: index, reason: SecureDirectProfileStore.duplicateMessage)
        machines[index].configurationIssue = SecureDirectProfileStore.duplicateMessage
        latestOperationError = SecureDirectProfileStore.duplicateMessage
        if let id = machines[index].secureProfile?.id {
            secureDuplicateNotice = (SecureDirectProfileStore.duplicateMessage, [id])
        }
    }

    /// The refusal for adding `endpoint` as a secure entry when its address, after
    /// normalization (case, IPv6 spelling, IPv4-mapped form, never DNS), is already saved as a
    /// secure entry; nil when it may be added. The Add sheet checks it before submitting.
    public func secureAddressConflict(_ endpoint: MachineEndpoint) -> String? {
        guard endpoint.secure, let existing = machines.first(where: { machine in
            machine.isSecureProfile && machine.routes.contains { $0.pairingAddressIdentity == endpoint.pairingAddressIdentity }
        }) else { return nil }
        return SecureDirectProfileStore.duplicateAddressMessage(existing.displayName)
    }

    /// Owned tests run their TLS fixture on loopback with an owned CA; only they may dial it.
    private var ownedLoopbackFixture: Bool {
        #if DEBUG
        ownedTestSession != nil || ownedLoopbackDialControl
        #else
        false
        #endif
    }

    /// Admits one session on a secure profile, or says why it cannot be. It enables nothing.
    public func secureDirectAdmission(machineID: String, sessionID: String) -> Result<SecureDirectAdmission, SecureDirectIneligibility> {
        guard let observed = secureObservation(machineID: machineID, sessionID: sessionID) else { return .failure(.profileChanged) }
        return SecureDirectAdmissionDecision.evaluate(observed)
    }

    /// Nil while the admission still holds on the same profile, sockets and key; the reason otherwise.
    public func revalidateSecureDirectAdmission(_ admission: SecureDirectAdmission) -> SecureDirectIneligibility? {
        switch secureDirectAdmission(machineID: admission.machineID, sessionID: admission.sessionID) {
        case .failure(let reason): return reason
        case .success(let current): return current == admission ? nil : .replaced
        }
    }

    private func secureObservation(machineID: String, sessionID: String) -> SecureDirectObservation? {
        guard let machine = machines.first(where: { $0.id == machineID }) else { return nil }
        func socket(_ endpoint: MachineEndpoint) -> SecureDirectObservation.Socket? {
            guard let generation = connectionGenerations[endpoint], let connection = connections[endpoint] else { return nil }
            let (epoch, admission) = connection.directParentHelloFence.snapshot()
            guard case .admitted(let key) = admission else {
                return .init(endpoint: endpoint, generation: generation, epoch: epoch, admittedKey: nil)
            }
            return .init(endpoint: endpoint, generation: generation, epoch: epoch, admittedKey: key)
        }
        let root = machine.endpoint
        let rootSocket = parentByConnection[root] == root && machine.status == .connected ? socket(root) : nil
        let child = routeBySession[MachineSessionKey(machineID: machine.id, sessionID: sessionID)]
        let owner = child.flatMap { directChildOwners[$0] }
        var observation = SecureDirectObservation(profile: machine.secureProfile, machineID: machine.id, sessionID: sessionID,
            lifetime: machine.pairingLifetime, configurationIssue: machine.configurationIssue != nil,
            savedKey: machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) },
            root: rootSocket, child: child.flatMap { parentByConnection[$0] == root ? socket($0) : nil },
            childParent: owner?.parent, childParentGeneration: owner?.parentGeneration, childExpectedKey: owner?.key,
            fixtureTrust: false)
        #if DEBUG
        observation.fixtureTrust = ownedTestSession != nil && !ownedSecureFixtureAdmissionControl
        observation.loopbackPermittedForOwnedFixture = ownedSecureFixtureAdmissionControl
        #endif
        return observation
    }
}

// MARK: - This Mac (#1805)

private extension MachineEndpoint {
    var isThisMacProbeRoute: Bool {
        relayPin == nil && !secure && (host == "127.0.0.1" || host.lowercased() == "localhost")
    }
}

extension MachineStore {
    public func localHubMatch(_ responder: LocalHubResponder) -> LocalHubMatch {
        guard responder.canAdd, let fingerprint = responder.fingerprint else { return .unsaved }
        let localMachines = machines.filter { $0.routingRoutes.contains(where: \.isThisMacProbeRoute) }
        if let saved = localMachines.first(where: { localRoute(in: $0, port: responder.port) != nil }),
           let route = localRoute(in: saved, port: responder.port) {
            if let expected = localFingerprint(of: saved, route: route), expected != fingerprint {
                return .changed(machineID: saved.id, savedFingerprint: expected)
            }
            let active = saved.endpoint
            var admission: LocalHubMatch.Admission?
            if let hello = matchedLocalHello(responder, machine: saved) {
                admission = hello.isSessionlessHub
                    ? .hub(support: HubSupport.check(hello.ack), facts: hello.localHubStatus)
                    : .standalone
            }
            return .saved(machineID: saved.id, status: active.isThisMacProbeRoute && active.port == responder.port
                ? saved.status : .disconnected, admission: admission)
        }
        if let saved = localMachines.first(where: { machine in
            machine.routes.contains { $0.isThisMacProbeRoute && localFingerprint(of: machine, route: $0) == fingerprint }
        }) {
            return .moved(machineID: saved.id, allowsLocalConnection: saved.configurationIssue == nil
                && saved.durableMachinePublicKey != nil && saved.connectionPreference.permits(responder.endpoint))
        }
        return .unsaved
    }

    private func matchedLocalHello(_ responder: LocalHubResponder, machine: MachineState) -> EndpointHelloRecord? {
        let active = machine.endpoint
        guard machine.status == .connected, active.isThisMacProbeRoute, active.port == responder.port,
              let hello = helloAcksByEndpoint[active], connectionGenerations[active] == hello.generation,
              let epoch = hello.socketEpoch, let fence = directParentHelloFences[active],
              let key = hello.authorityKey, let fingerprint = responder.fingerprint,
              ClientIdentity.fingerprint(ofPublicKeyRaw: key) == fingerprint else { return nil }
        let current = fence.snapshot()
        guard current.0 == epoch, case .admitted(let liveKey) = current.1, liveKey == key else { return nil }
        return hello
    }

    public func localHubLevel1(_ responder: LocalHubResponder?) -> LocalHubStatus.Level1 {
        guard let responder, case .saved(let id, .connected, .hub) = localHubMatch(responder),
              let machine = machine(withIdentifier: id), let hello = matchedLocalHello(responder, machine: machine),
              HubSupport.check(hello.ack, needs: [HubConfigCapability.keepAwake]).isSupported else { return .unknown }
        return hello.localHubStatus?.keepAwake?.level1 ?? .unknown
    }

    public func localHubConfigRoute(_ responder: LocalHubResponder?) -> LocalHubConfigRoute? {
        guard let responder, let fingerprint = responder.fingerprint, LocalHubProbe.ports.contains(responder.port),
              case .saved(let id, .connected, .hub) = localHubMatch(responder),
              let machine = machine(withIdentifier: id),
              let hello = matchedLocalHello(responder, machine: machine),
              HubSupport.check(hello.ack, needs: [HubConfigCapability.settings]).isSupported,
              let key = hello.authorityKey, let epoch = hello.socketEpoch,
              localFingerprint(of: machine, route: machine.endpoint) == fingerprint else { return nil }
        return .init(endpoint: machine.endpoint, generation: hello.generation, epoch: epoch,
            lifetime: machine.pairingLifetime, key: key)
    }

    public func localHubConfig(_ responder: LocalHubResponder?) -> LocalHubConfigState {
        guard let route = localHubConfigRoute(responder), localConfig.route == route else { return .init() }
        return localConfig
    }

    /// The Mac settings page supplies the currently visible discovery match.
    public func selectLocalHubConfig(_ responder: LocalHubResponder?) {
        localConfigResponder = responder
        let route = localHubConfigRoute(responder)
        guard localConfig.route != route else { return }
        finishLocalConfigRequest()
        localConfig.select(route)
        if let route { rereadLocalConfig(route) }
    }

    public func refreshLocalHubConfig(_ responder: LocalHubResponder?) {
        let prior = localConfig.route
        selectLocalHubConfig(responder)
        guard let route = localConfig.route, route == prior, !localConfig.isBusy else { return }
        localConfig.notice = nil
        rereadLocalConfig(route)
    }

    public func editLocalHubConfig(_ change: HubConfigChange, revision: String, responder: LocalHubResponder?) {
        guard let route = localHubConfigRoute(responder), route == localConfig.route, !localConfig.isBusy,
              localConfig.permits(change, revision: revision), (1...64).contains(change.key.utf8.count) else { return }
        localConfig.notice = nil
        sendLocalConfig(.write(change: change, revision: revision, dryRun: true), on: route)
    }

    private func invalidateLocalConfigIfStale() {
        guard localConfig.route != nil, localHubConfigRoute(localConfigResponder) != localConfig.route else { return }
        finishLocalConfigRequest()
        localConfig.select(nil)
    }

    private func currentLocalConfigRoute(_ endpoint: MachineEndpoint, _ generation: UUID,
                                         _ epoch: UUID?) -> LocalHubConfigRoute? {
        guard let route = localHubConfigRoute(localConfigResponder), route == localConfig.route,
              route.endpoint == endpoint, route.generation == generation, route.epoch == epoch else { return nil }
        return route
    }

    private func finishLocalConfigRequest() {
        localConfigSend?.cancel()
        localConfigTimeout?.cancel()
        localConfigSend = nil
        localConfigTimeout = nil
    }

    private func rereadLocalConfig(_ route: LocalHubConfigRoute) {
        localConfig.snapshot = nil
        sendLocalConfig(.read, on: route)
    }

    private func recoverLocalConfig(_ route: LocalHubConfigRoute, key: String?, message: String) {
        localConfig.notice = .init(key: key, message: message)
        rereadLocalConfig(route)
    }

    private func sendLocalConfig(_ work: LocalHubConfigState.Work, on route: LocalHubConfigRoute) {
        guard localHubConfigRoute(localConfigResponder) == route, let connection = connections[route.endpoint] else {
            // A reread clears the snapshot before it sends; never leave that blank without a reason.
            let notice: LocalHubConfigState.Notice = if case .write(let change, _, _) = work {
                .init(key: change.key, message: "This Mac's hub connection changed, so the change was not sent. Reconnect, then refresh.")
            } else {
                .init(key: nil, message: "This Mac's hub connection changed, so settings could not be read. Reconnect, then refresh.")
            }
            localConfig.notice = localConfig.notice ?? notice
            return
        }
        let pending = localConfig.begin(work)
        localConfigSend = Task { [weak self] in
            guard !Task.isCancelled, self?.localHubConfigRoute(self?.localConfigResponder) == route else { return }
            let timestamp = Date().ISO8601Format()
            let result: RemiConnection.ChatSendResult
            switch work {
            case .read:
                result = await connection.sendHubConfig(HubConfigReadRequest(id: pending.id, timestamp: timestamp), on: route)
            case .write(let change, let revision, let dryRun):
                let request = HubConfigWriteRequest(id: pending.id, timestamp: timestamp, revision: revision,
                    dryRun: dryRun, changes: [change])
                result = await connection.sendHubConfig(request, on: route)
            }
            if result != .handedOff, !Task.isCancelled {
                self?.expireLocalConfig(pending, on: route, notInvoked: result == .notInvoked)
            }
        }
        localConfigTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            self?.expireLocalConfig(pending, on: route, notInvoked: false)
        }
    }

    private func expireLocalConfig(_ pending: LocalHubConfigState.Pending, on route: LocalHubConfigRoute, notInvoked: Bool) {
        guard localHubConfigRoute(localConfigResponder) == route,
              let work = localConfig.take(pending.id, on: route) else { return }
        finishLocalConfigRequest()
        switch work {
        case .read:
            localConfig.notice = localConfig.notice ?? .init(key: nil, message: "Could not read settings. Refresh to try again.")
        case .write(let change, _, let dryRun):
            let message = dryRun || notInvoked
                ? "The change could not be sent or validated. Review the current settings before trying again."
                : "The hub did not confirm the change. Check the current value before trying again."
            recoverLocalConfig(route, key: change.key, message: message)
        }
    }

    /// This is only called by the person's Add action. Recheck address ownership at the point of use.
    @discardableResult
    public func addThisMac(_ responder: LocalHubResponder) -> Bool {
        guard LocalHubProbe.ports.contains(responder.port), responder.canAdd, localHubMatch(responder) == .unsaved else { return false }
        addMachine(responder.endpoint)
        return true
    }

    /// An explicit port change uses the same configured profile and its existing pin and policy.
    @discardableResult
    public func connectToMovedLocalHub(_ responder: LocalHubResponder) -> Bool {
        guard LocalHubProbe.ports.contains(responder.port), case .moved(let id, true) = localHubMatch(responder),
              let index = machines.firstIndex(where: { $0.id == id }),
              let encoded = machines[index].durableMachinePublicKey,
              let key = try? RelayCrypto.unb64(encoded) else { return false }
        let route = MachineEndpoint(host: responder.endpoint.host, port: responder.port,
            expectedFingerprint: responder.fingerprint, expectedPublicKey: key.base64EncodedString())
        // Refuse before retiring anything, so a refused route leaves the profile connected as it was.
        guard machines[index].admitsRoute(route), !machines[index].routes.contains(where: { $0.id == route.id }) else { return false }
        if pairingOriginLifetime == machines[index].pairingLifetime { pairingCoordinator?.cancel() }
        recoveryCoordinator?.invalidate()
        machines[index].recoveryRevision &+= 1
        retireProfileConnections(machineIndex: index,
            reason: "This Mac's connection changed. Check the session before trying again.")
        machines[index].preferNewLocalRoute(route)
        machines[index].activate(route)
        machines[index].lastHealthyRouteID = nil
        machines[index].status = .connecting
        machines[index].recoveryProgress = nil
        machines[index].sessionConnectionIssue = nil
        running = true
        connect(route, parent: route)
        return true
    }

    private func localRoute(in machine: MachineState, port: Int) -> MachineEndpoint? {
        machine.routingRoutes.first { $0.isThisMacProbeRoute && $0.port == port }
    }

    private func localFingerprint(of machine: MachineState, route: MachineEndpoint) -> String? {
        let key = machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }
            ?? route.expectedPublicKey.flatMap { Data(base64Encoded: $0) }
        return key.map(ClientIdentity.fingerprint(ofPublicKeyRaw:)) ?? route.expectedFingerprint
    }
}

// MARK: - Board delegated workers (M2, `subagent_board`)

extension MachineStore {
    /// Whether the person can take over or hand back this delegated worker now, and if not, why.
    /// The request must go on the connection attached to the worker: a signed direct route whose
    /// current admission attached the worker (`attachState: attached`, not ended since) and lists
    /// `subagent_board`. The daemon refuses every
    /// other route, so the app never offers one.
    public func subagentControlAvailability(machineID: String, sessionID: String) -> SubagentControlAvailability {
        guard let machine = machine(withIdentifier: machineID),
              let row = machine.sessions.first(where: { $0.sessionId == sessionID }),
              row.source == "daemon", let humanActive = row.humanActive
        else { return .notDelegated }
        let key = sessionKey(machineID: machine.id, sessionID: sessionID)
        let action: SubagentControlAction = humanActive ? .handBack : .takeOver
        if let pending = subagentControlPending[key] { return .pending(pending) }
        guard machine.status == .connected, let route = routeBySession[key], connections[route] != nil,
              let generation = connectionGenerations[route]
        else { return .readOnly(action, reason: SubagentControlCopy.offline) }
        guard route.relayPin == nil else { return .readOnly(action, reason: SubagentControlCopy.relay) }
        guard let hello = helloAcksByEndpoint[route], hello.generation == generation
        else { return .readOnly(action, reason: SubagentControlCopy.offline) }
        guard HubSupport.check(hello.ack, needs: [.subagentBoard]).isSupported
        else { return .readOnly(action, reason: SubagentControlCopy.olderDaemon) }
        guard hello.authorityKey != nil else { return .readOnly(action, reason: SubagentControlCopy.unsigned) }
        guard hello.attachedSessionID == sessionID else { return .readOnly(action, reason: SubagentControlCopy.notAttached) }
        return .available(action)
    }

    /// The session ended on `endpoint`: its socket no longer holds an attachment to it (M2).
    func endBoardAttachment(_ sessionID: String, on endpoint: MachineEndpoint) {
        guard helloAcksByEndpoint[endpoint]?.attachedSessionID == sessionID else { return }
        helloAcksByEndpoint[endpoint]?.attachedSessionID = nil
    }

    /// Asks the worker's daemon to take it over or hand it back. `action` is the one the person
    /// saw; when the state moved on since, nothing is sent. Returns whether the request went out.
    /// The result settles it; an uncertain result, a lost route or the timeout reads the state
    /// again and never retries.
    @discardableResult
    public func requestSubagentControl(machineID: String, sessionID: String, action: SubagentControlAction) async -> Bool {
        guard case .available(let current) = subagentControlAvailability(machineID: machineID, sessionID: sessionID),
              current == action else { return false }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let endpoint = routeBySession[key], let generation = connectionGenerations[endpoint],
              let connection = connections[endpoint] else { return false }
        var socket = await connection.signedBoardOrigin()
        #if DEBUG
        if let owned = ownedSubagentSocket { socket = owned }
        #endif
        // Everything may have moved while the connection answered.
        guard let socket, connectionGenerations[endpoint] == generation, connections[endpoint] === connection,
              routeBySession[key] == endpoint, subagentControlPending[key] == nil,
              case .available(action) = subagentControlAvailability(machineID: machineID, sessionID: sessionID)
        else {
            if subagentControlPending[key] == nil { showSubagentNotice(SubagentControlCopy.notSent, for: key) }
            return false
        }
        let request = SubagentControlRequestMessage(
            id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
            sessionId: sessionID, action: action)
        pendingSubagentControls[request.id] = PendingSubagentControl(
            requestID: request.id, key: key, action: action, endpoint: endpoint, generation: generation,
            socket: socket, stateVersion: subagentStateVersions[key, default: 0])
        subagentControlPending[key] = action
        subagentControlNotices[key] = nil
        let timeout = subagentControlTimeout
        subagentControlTimers[request.id] = Task { [weak self] in
            guard (try? await Task.sleep(for: timeout)) != nil else { return }
            self?.finishSubagentControl(request.id, outcome: .uncertain, humanActive: nil)
        }
        #if DEBUG
        if ownedSubagentSocket != nil {
            ownedSubagentRequests.append(request)
            return true
        }
        #endif
        do {
            try await connection.sendSubagentControl(request, origin: socket)
        } catch {
            // Written or not, the outcome is unknown: read the state again, never resend.
            finishSubagentControl(request.id, outcome: .uncertain, humanActive: nil)
        }
        return true
    }

    /// The short message a refused or uncertain request left, until it times out or is dismissed.
    public func subagentControlNotice(machineID: String, sessionID: String) -> String? {
        subagentControlNotices[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    public func dismissSubagentControlNotice(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        subagentControlNotices[key] = nil
        subagentNoticeTokens[key] = nil
    }

    /// The worker attention a parent session shows until the person opens it.
    public func subagentAttention(machineID: String, sessionID: String) -> SubagentAttentionMark? {
        subagentAttention[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    /// The person opened the parent: its attention indication is seen.
    public func acknowledgeSubagentAttention(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if subagentAttention[key] != nil { subagentAttention[key] = nil }
    }

    /// Settles one request. Only the first settlement counts; a later result, timeout or lost
    /// route for the same id finds nothing.
    func finishSubagentControl(_ requestID: String, outcome: SubagentControlOutcome, humanActive: Bool?) {
        guard let pending = pendingSubagentControls.removeValue(forKey: requestID) else { return }
        subagentControlTimers.removeValue(forKey: requestID)?.cancel()
        let key = pending.key
        if subagentControlPending[key] == pending.action,
           !pendingSubagentControls.values.contains(where: { $0.key == key }) {
            subagentControlPending[key] = nil
        }
        switch outcome {
        case .applied:
            guard let humanActive else {
                // Applied without the latch: read it rather than guess.
                refreshSubagentState(key)
                return
            }
            // A state that arrived after the send is newer than this result and stays.
            guard subagentStateVersions[key, default: 0] == pending.stateVersion,
                  let machineIndex = machines.firstIndex(where: { $0.id == key.machineID }),
                  let row = machines[machineIndex].sessions.firstIndex(where: { $0.sessionId == key.sessionID }),
                  machines[machineIndex].sessions[row].isDelegatedWorker,
                  machines[machineIndex].sessions[row].humanActive != humanActive
            else { return }
            machines[machineIndex].sessions[row].humanActive = humanActive
            subagentStateVersions[key, default: 0] += 1
        case .refused:
            showSubagentNotice(SubagentControlCopy.refused, for: key)
        case .uncertain:
            showSubagentNotice(SubagentControlCopy.uncertain, for: key)
            refreshSubagentState(key)
        }
    }

    /// A fresh read of the worker's own list, the authority on its delegation fields.
    private func refreshSubagentState(_ key: MachineSessionKey) {
        #if DEBUG
        ownedSubagentRefreshes.append(key)
        #endif
        guard let route = routeBySession[key], connections[route] != nil else { return }
        requestSessions(from: route)
    }

    private func showSubagentNotice(_ text: String, for key: MachineSessionKey) {
        let token = UUID()
        subagentNoticeTokens[key] = token
        subagentControlNotices[key] = text
        Task { [weak self] in
            try? await Task.sleep(for: MachineStore.transientErrorDuration)
            guard let self, self.subagentNoticeTokens[key] == token else { return }
            self.subagentNoticeTokens[key] = nil
            self.subagentControlNotices[key] = nil
        }
    }

    /// A session-bearing ack from a daemon that lists `subagent_board` states the session's
    /// delegation as its list entry does: absent fields clear it.
    func applyAckSubagentState(_ acknowledgment: HelloAckMessage, machineIndex index: Int) {
        guard let sessionID = acknowledgment.sessionId,
              acknowledgment.capabilities?.contains(where: { WireGuards.same($0, SubagentBoard.capability) }) == true,
              let row = machines[index].sessions.firstIndex(where: { $0.sessionId == sessionID })
        else { return }
        setSubagentFields(parent: acknowledgment.parentSessionId, humanActive: acknowledgment.humanActive,
                          row: row, machineIndex: index)
    }

    /// `subagent_session_state` from the worker's own route (or before any route is known).
    func receiveSubagentState(_ message: SubagentSessionStateMessage, from endpoint: MachineEndpoint, machineIndex index: Int) {
        let key = MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId)
        guard routeBySession[key] == nil || routeBySession[key] == endpoint,
              let row = machines[index].sessions.firstIndex(where: { $0.sessionId == message.sessionId })
        else { return }
        setSubagentFields(parent: message.parentSessionId, humanActive: message.humanActive,
                          row: row, machineIndex: index)
    }

    /// `subagent_attention` on the parent, shown once per event id.
    func receiveSubagentAttention(_ message: SubagentAttentionMessage, from endpoint: MachineEndpoint, machineIndex index: Int) {
        let key = MachineSessionKey(machineID: machines[index].id, sessionID: message.parentSessionId)
        guard routeBySession[key] == nil || routeBySession[key] == endpoint,
              subagentAttentionEvents.insert("\(machines[index].id)|\(message.eventId)")
        else { return }
        subagentAttention[key] = SubagentAttentionMark(
            workerSessionID: message.sessionId, reason: message.knownReason, eventID: message.eventId)
    }

    private func setSubagentFields(parent: String?, humanActive: Bool?, row: Int, machineIndex index: Int) {
        let current = machines[index].sessions[row]
        guard current.parentSessionId != parent || current.humanActive != humanActive else { return }
        machines[index].sessions[row].parentSessionId = parent
        machines[index].sessions[row].humanActive = humanActive
        subagentStateVersions[MachineSessionKey(machineID: machines[index].id, sessionID: current.sessionId),
                              default: 0] += 1
    }

    /// A route's complete list no longer names a session it hosted: that session is no delegated
    /// worker any more, so a reconnect cannot leave a stale badge or control. A session the list
    /// names as a transcript keeps its fields (a sibling daemon can list another's transcript); it
    /// is no live daemon row, so no badge or control reads them.
    func clearUnlistedSubagentState(from endpoint: MachineEndpoint, listed: [DiscoverableSession], machineIndex index: Int) {
        let machineID = machines[index].id
        let listedIDs = Set(listed.map(\.sessionId))
        for row in machines[index].sessions.indices {
            let session = machines[index].sessions[row]
            guard session.isDelegatedWorker, !listedIDs.contains(session.sessionId),
                  routeBySession[MachineSessionKey(machineID: machineID, sessionID: session.sessionId)] == endpoint
            else { continue }
            machines[index].sessions[row].parentSessionId = nil
            machines[index].sessions[row].humanActive = nil
        }
    }

    /// Counts a change of delegation fields made by a list merge, so a late result cannot undo it.
    func noteSubagentChanges(from previous: [DiscoverableSession], machineIndex index: Int) {
        let before = Dictionary(previous.map { ($0.sessionId, $0) }, uniquingKeysWith: { first, _ in first })
        for session in machines[index].sessions {
            let old = before[session.sessionId]
            guard old?.parentSessionId != session.parentSessionId || old?.humanActive != session.humanActive
            else { continue }
            subagentStateVersions[MachineSessionKey(machineID: machines[index].id, sessionID: session.sessionId),
                                  default: 0] += 1
        }
    }
}
