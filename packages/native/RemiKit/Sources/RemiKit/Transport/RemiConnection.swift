import CryptoKit
import Foundation
import os

/// Outcome of attempting to write one `chat_media_*` frame on the wire (ADR 0054).
public enum ChatMediaSendOutcome: Sendable, Equatable {
    case sent
    case deferredForPriority
    case cancelled
    case failed
}

/// Lock-based write-boundary priority gate for chat media on one connection.
/// Checked right before sealing/writing so an in-flight answer, "No", or message goes first.
final class ChatMediaWriteGate: @unchecked Sendable {
    private struct State {
        var priorityCount = 0
        var onDrained: (@Sendable () -> Void)?
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    var isPriorityActive: Bool {
        lock.withLock { $0.priorityCount > 0 }
    }

    func beginPriority() {
        lock.withLock { $0.priorityCount += 1 }
    }

    func endPriority() {
        let callback = lock.withLock { state -> (@Sendable () -> Void)? in
            state.priorityCount = max(0, state.priorityCount - 1)
            return state.priorityCount == 0 ? state.onDrained : nil
        }
        callback?()
    }

    func setOnDrained(_ callback: (@Sendable () -> Void)?) {
        lock.withLock { $0.onDrained = callback }
    }
}

private struct ChatMediaDeferredForPriority: Error {}
private struct ChatMediaCancelledAtWrite: Error {}

/// The socket actor updates admission before any callback can be delayed.
final class DirectParentHelloFence: @unchecked Sendable {
    enum Admission { case waiting, admitted(Data?) }
    private let lock = NSLock()
    private var epoch = UUID()
    private var admission: Admission = .waiting

    func reset() -> UUID {
        lock.lock(); defer { lock.unlock() }
        epoch = UUID(); admission = .waiting
        return epoch
    }
    func observeHello(_ key: Data?) -> UUID {
        lock.lock(); defer { lock.unlock() }
        admission = .admitted(key)
        return epoch
    }
    func snapshot() -> (UUID, Admission) {
        lock.lock(); defer { lock.unlock() }
        return (epoch, admission)
    }
    func isCurrent(_ expected: UUID) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return epoch == expected
    }
    func withAdmission<T>(_ expected: UUID, _ body: () throws -> T) throws -> T {
        lock.lock(); defer { lock.unlock() }
        guard epoch == expected, case .admitted = admission else { throw RelayFailure.closed }
        return try body()
    }
}

/// Set while a secure socket's latest failure was a TLS handshake that did not complete, so the
/// Store can say so while the connection keeps retrying the same `wss://` URL (#1641).
final class SecureNegotiationNote: @unchecked Sendable {
    private let lock = NSLock()
    private var failed = false
    func set(_ value: Bool) { lock.lock(); failed = value; lock.unlock() }
    var value: Bool { lock.lock(); defer { lock.unlock() }; return failed }
}

/// A callback can be constructed before its connection, but is bound before start.
final class DirectParentHelloReference: @unchecked Sendable {
    private let lock = NSLock()
    private var value: DirectParentHelloFence?
    func bind(_ fence: DirectParentHelloFence) {
        lock.lock(); defer { lock.unlock() }
        precondition(value == nil)
        value = fence
    }
    func snapshot() -> (UUID, DirectParentHelloFence.Admission)? {
        lock.lock(); let fence = value; lock.unlock()
        return fence?.snapshot()
    }
    func isCurrent(_ epoch: UUID) -> Bool {
        lock.lock(); let fence = value; lock.unlock()
        return fence?.isCurrent(epoch) == true
    }
}

/// Revocation and synchronous signing share one linearization point. The
/// lock is never held while waiting on an actor or a network operation.
final class DirectChildSigningFence: @unchecked Sendable {
    private let lock = NSLock()
    private var retired = false

    func withSigning<T>(_ sign: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        guard !retired else { throw RelayFailure.closed }
        return try sign()
    }

    func retire() {
        lock.lock()
        retired = true
        lock.unlock()
    }
}

public enum DirectRetryPolicy: Sendable, Equatable {
    case runtime
    /// The initial-pairing owner advances candidates only on reachability failure.
    case coordinatedPairing
    /// A quarantined saved-profile probe gets exactly one socket attempt.
    case recoveryProbe
}

public struct RemiConnectionConfiguration: Sendable, Equatable {
    public let url: URL
    public let clientVersion: String
    public let clientId: String
    public let deviceId: String?
    public let expectedServerFingerprint: String?
    public let expectedServerPublicKey: String?
    public let pairingNonce: String?
    public let pairingLabel: String?
    /// Child connections must authenticate as the Mac that advertised their port.
    public let expectedMachineID: String?
    public let relayPin: RelayMachinePin?
    public let directConnectTimeout: Duration
    public let directAuthenticationTimeout: Duration
    public let directHelloTimeout: Duration
    public let directRetryPolicy: DirectRetryPolicy
    /// A secure profile's socket (#1641): only `wss://` is dialed, with the session's normal OS
    /// certificate and hostname validation, and admission needs a signed Hello on that socket.
    public let secureTransport: Bool
    /// Explicit chat media capability opt-in; enabled only on the encrypted relay or WSS.
    public let advertiseChatMedia: Bool
    /// A relay channel beside a direct connection, for terminal pictures alone (ADR 0047). It asks for
    /// nothing else, sends nothing else, and drops everything else that arrives, so chat, answers and
    /// their order stay with the connection that carries them.
    let terminalOnly: Bool

    public init(
        url: URL,
        clientVersion: String,
        clientId: String,
        deviceId: String? = nil,
        expectedServerFingerprint: String? = nil,
        expectedServerPublicKey: String? = nil,
        pairingNonce: String? = nil,
        pairingLabel: String? = nil,
        expectedMachineID: String? = nil,
        relayPin: RelayMachinePin? = nil,
        directConnectTimeout: Duration = .seconds(5),
        directAuthenticationTimeout: Duration = .seconds(30),
        directHelloTimeout: Duration = .seconds(5),
        directRetryPolicy: DirectRetryPolicy = .runtime,
        secureTransport: Bool = false,
        advertiseChatMedia: Bool = false
    ) {
        self.init(url: url, clientVersion: clientVersion, clientId: clientId, deviceId: deviceId,
            expectedServerFingerprint: expectedServerFingerprint, expectedServerPublicKey: expectedServerPublicKey,
            pairingNonce: pairingNonce, pairingLabel: pairingLabel, expectedMachineID: expectedMachineID,
            relayPin: relayPin, directConnectTimeout: directConnectTimeout,
            directAuthenticationTimeout: directAuthenticationTimeout, directHelloTimeout: directHelloTimeout,
            directRetryPolicy: directRetryPolicy, secureTransport: secureTransport, terminalOnly: false,
            advertiseChatMedia: advertiseChatMedia)
    }

    /// The connection of a terminal picture: always an enrolled relay route.
    static func terminalPictures(over relay: RelayMachinePin, url: URL, clientVersion: String, clientId: String,
                                 expectedMachineID: String?) -> Self {
        Self(url: url, clientVersion: clientVersion, clientId: clientId, deviceId: clientId,
            expectedServerFingerprint: nil, expectedServerPublicKey: nil, pairingNonce: nil, pairingLabel: nil,
            expectedMachineID: expectedMachineID, relayPin: relay, directConnectTimeout: .seconds(5),
            directAuthenticationTimeout: .seconds(30), directHelloTimeout: .seconds(5),
            directRetryPolicy: .runtime, secureTransport: false, terminalOnly: true, advertiseChatMedia: false)
    }

    private init(
        url: URL, clientVersion: String, clientId: String, deviceId: String?, expectedServerFingerprint: String?,
        expectedServerPublicKey: String?, pairingNonce: String?, pairingLabel: String?, expectedMachineID: String?,
        relayPin: RelayMachinePin?, directConnectTimeout: Duration, directAuthenticationTimeout: Duration,
        directHelloTimeout: Duration, directRetryPolicy: DirectRetryPolicy, secureTransport: Bool, terminalOnly: Bool,
        advertiseChatMedia: Bool
    ) {
        self.terminalOnly = terminalOnly && relayPin != nil
        self.url = url
        self.clientVersion = clientVersion
        self.clientId = clientId
        self.deviceId = deviceId
        self.expectedServerFingerprint = expectedServerFingerprint
        self.expectedServerPublicKey = expectedServerPublicKey
        self.pairingNonce = pairingNonce
        self.pairingLabel = pairingLabel
        self.expectedMachineID = expectedMachineID
        self.relayPin = relayPin
        self.directConnectTimeout = min(.seconds(30), max(.milliseconds(100), directConnectTimeout))
        self.directAuthenticationTimeout = min(.seconds(60), max(.milliseconds(100), directAuthenticationTimeout))
        self.directHelloTimeout = min(.seconds(30), max(.milliseconds(100), directHelloTimeout))
        self.directRetryPolicy = directRetryPolicy
        self.secureTransport = secureTransport && relayPin == nil
        self.advertiseChatMedia = advertiseChatMedia && !terminalOnly
            && (relayPin != nil || url.scheme?.lowercased() == "wss")
    }

    func admittedConfiguration() -> Self {
        Self(url: url, clientVersion: clientVersion, clientId: clientId, deviceId: deviceId,
            expectedServerFingerprint: expectedServerFingerprint, expectedServerPublicKey: expectedServerPublicKey,
            pairingNonce: nil, pairingLabel: nil, expectedMachineID: expectedMachineID, relayPin: relayPin,
            directConnectTimeout: directConnectTimeout, directAuthenticationTimeout: directAuthenticationTimeout,
            directHelloTimeout: directHelloTimeout, directRetryPolicy: .runtime, secureTransport: secureTransport,
            terminalOnly: terminalOnly, advertiseChatMedia: advertiseChatMedia)
    }
}

public enum RemiConnectionState: Sendable, Equatable {
    case stopped
    case connecting(attempt: Int)
    case authenticating(serverFingerprint: String)
    case awaitingLocalApproval(fingerprint: String)
    case awaitingRelayConfirmation(fingerprint: String)
    case connected(sessionId: String?)
    case retrying(attempt: Int, delaySeconds: Double)
    /// The socket could not be reached after bounded attempts. Authentication and
    /// identity failures use `rejected` and must never be treated as reachability.
    case reachabilityFailed(attempt: Int)
    case rejected(reason: String)
}

public enum RemiInboundEvent: Sendable, Equatable {
    case hello(HelloAckMessage, authorityPublicKey: Data? = nil)
    case hubStatus(LocalHubStatus)
    case hubConfigRead(HubConfigReadResponse)
    case hubConfigWrite(HubConfigWriteResponse)
    case sessions(SessionListResponse)
    case question(QuestionMessage)
    case questionResolved(QuestionResolvedMessage)
    case questionSnapshot(QuestionSnapshotMessage)
    case transcript(TranscriptContentMessage)
    case transcriptComplete(TranscriptLoadCompleteMessage)
    case sessionViews(SessionViewsMessage)
    case recentRepositories(RecentRepositoriesResponseMessage)
    case createSessionResponse(CreateSessionResponseMessage)
    /// The answer to a `session_profiles_request` (#1749, #1788).
    case sessionProfiles(SessionProfilesResponseMessage)
    /// The answer to a `session_choices_request` (ADR 0056).
    case sessionChoices(SessionChoicesResponseMessage)
    /// A `session_choices_response` whose shape this app could not read; carries its requestId so the
    /// waiting request settles as unavailable without closing the socket.
    case sessionChoicesUnreadable(requestID: String)
    case sessionActionResult(SessionActionResult, socket: UUID)
    case sessionControlsUpdateResult(SessionControlsUpdateResult, socket: UUID)
    case sessionContextUsage(sessionID: String, usage: SessionContextUsage?)
    /// Configured model and effort reported on a relay child session's `hello_ack` (ADR 0056).
    case sessionControls(sessionID: String, controls: SessionControls?)
    /// The answer to a profile status, check, settings or guide request (#1789).
    case profileStatus(ProfileStatusReply)
    case profileUsageResponse(ProfileUsageResponseMessage)
    case profileUsageUpdate(ProfileUsageUpdateMessage)
    case profileUsageUnreadable(String)
    case resumeSessionResponse(ResumeSessionResponseMessage)
    case killSessionResponse(KillSessionResponseMessage)
    case sessionUpdate(SessionUpdateMessage)
    case sessionRotated(SessionRotatedMessage)
    case remiStatus(RemiStatusMessage)
    case error(ErrorMessage, chatOrigin: UUID? = nil, boardOrigin: UUID? = nil)
    case relayReady
    case answerResult(AnswerResultMessage)
    /// `chatOrigin` is the authenticated socket that received it, the same rule as `error` (#1818).
    case userInputResult(UserInputResultMessage, chatOrigin: UUID? = nil)
    case structuredChatAdmission(UUID, reconnect: UUID? = nil)
    case structuredChatAttachment(sessionID: String, StructuredChatAttachment?, generation: UUID)
    case structuredChatResult(StructuredChatResult, generation: UUID)
    /// A socket or relay channel was admitted (ADR 0053). `hub` is the hub's own ack on the relay and
    /// nil on a direct connection. It comes once per socket, before every attachment on it.
    case composerAdmission(socket: UUID, hub: HubSupportAck?, reconnect: UUID? = nil)
    /// What a session's own `hello_ack` on this socket says; nil once the session is not attached.
    case composerAttachment(sessionID: String, ComposerAttachment?, socket: UUID)
    case composerResult(ComposerResult, socket: UUID)
    case composerClearResult(ComposerClearResult, socket: UUID)
    /// Chat media admission on a socket or relay channel (ADR 0054).
    case chatMediaAdmission(socket: UUID, isRelay: Bool, hub: HubSupportAck?, authorityKey: Data?)
    /// Chat media capability and conversation binding from a session's own `hello_ack`.
    case chatMediaSession(sessionID: String, ack: HubSupportAck?, binding: ChatMediaBinding?, attachState: String?, socket: UUID)
    /// Strictly decoded inbound `chat_media_*` response frame (ADR 0054).
    case chatMedia(ChatMediaMessage, socket: UUID)
    case pushRegistration(RelayPushResponse)
    case relayStreamEnded(clean: Bool)
    /// A strictly decoded `session_terminal_*` answer (ADR 0047).
    case terminalView(TerminalViewMessage)
    /// A strictly decoded `file_fetch_*` answer (ADR 0045). File UI and outgoing requests stay disabled.
    case fileFetch(FileFetchMessage)
    /// A delegated worker's Board state (M2), from a connection that opted into `subagent_board`.
    case subagentSessionState(SubagentSessionStateMessage)
    /// The outcome of a take-over or hand-back request (M2). `chatOrigin` is the signed socket's
    /// Board id (`signedBoardOrigin`), so only the socket that sent the request can settle it.
    case subagentControlResult(SubagentControlResultMessage, chatOrigin: UUID? = nil)
    /// One of a parent's delegated workers needs a look (M2).
    case subagentAttention(SubagentAttentionMessage)
    /// A detach of a session on this socket, by this app or another client (M2).
    case detachSessionAck(DetachSessionAckMessage)
    case unsupported(type: String)
}

public enum RemiConnectionError: Error, Sendable, Equatable {
    case nonTextFrame
    case malformedMessage
    case imageIngressViolation
    case structuredChatViolation
    case composerViolation
    case chatMediaViolation
    case authentication(String)
    /// A secure profile's socket was asked to dial something other than `wss://` (#1641).
    case insecureTransport
    /// A secure profile's peer sent Hello without the signed authentication it requires.
    case unsignedSecureHello
    /// A terminal-view or file-fetch frame exceeded its own bound (ADR 0045, 0047).
    case paneFrameOversize
}

/// A value minted only by the owning connection for one authenticated child socket.
/// It is not a profile-lifetime grant or a replacement for the production route gate.
struct ImageBeginAuthority: Sendable, Equatable {
    fileprivate let socketID: UUID
    fileprivate let machineKey: Data
    fileprivate let sessionID: String
    fileprivate let bindingID: String

    static func == (left: Self, right: Self) -> Bool {
        left.socketID == right.socketID && left.machineKey == right.machineKey &&
            WireGuards.same(left.sessionID, right.sessionID) && WireGuards.same(left.bindingID, right.bindingID)
    }
}

/// Pinned relay broadcasts can arrive between READY and application Hello.
/// Keep them bounded and invisible until Hello verifies the machine descriptor.
struct RelayHelloBuffer {
    private var frames: [Data] = []
    private var bytes = 0

    mutating func append(_ data: Data) throws {
        guard frames.count < 32, data.count <= 1_048_576 - bytes else { throw RelayFailure.oversize }
        frames.append(data)
        bytes += data.count
    }

    mutating func drain() -> [Data] {
        defer { frames.removeAll(); bytes = 0 }
        return frames
    }
}

/// One authenticated daemon connection with bounded exponential reconnect.
/// Unknown client keys pause in `awaitingLocalApproval` until a manual retry is requested.
public actor RemiConnection {
    public typealias StateHandler = @Sendable (RemiConnectionState) -> Void
    public typealias EventHandler = @Sendable (RemiInboundEvent) -> Void
    public typealias ReadyHandler = @Sendable () async throws -> Void

    /// Shared with the owning Store or adoption bridge. Socket transitions
    /// update it inside this actor before callbacks can be queued or delayed.
    nonisolated let directParentHelloFence = DirectParentHelloFence()
    nonisolated let secureNegotiation = SecureNegotiationNote()
    nonisolated let chatMediaGate: ChatMediaWriteGate?

    private var configuration: RemiConnectionConfiguration
    private nonisolated let expectedMachineID: String?
    private let authenticationRetryHandler: @Sendable (String) -> Void
    private let identity: ClientIdentity
    private let stateHandler: StateHandler
    private let eventHandler: EventHandler
    private let readyHandler: ReadyHandler?
    private var childSigningFence: DirectChildSigningFence?
    private var childParentAdmission: (DirectParentHelloFence, UUID)?
    private var session = URLSession.shared
    private var singleAttempt = false
    private var applicationHello = true
    #if DEBUG
    private var ownedChatBeforeSend: (@Sendable () async throws -> Void)?
    func ownedSetChatBeforeSend(_ callback: (@Sendable () async throws -> Void)?) { ownedChatBeforeSend = callback }
    private var ownedChatSendReturn: (@Sendable () async throws -> Void)?
    func ownedSetChatSendReturn(_ callback: (@Sendable () async throws -> Void)?) { ownedChatSendReturn = callback }
    private var ownedBeforeH2: (@Sendable () async throws -> Void)?
    private var ownedImageFixture = false
    private var ownedImageBeforeSend: (@Sendable () async throws -> Void)?
    private var ownedImageAfterSend: (@Sendable () async throws -> Void)?
    private var ownedBeforeChildSignature: (@Sendable () async throws -> Void)?
    private var ownedBeforeRelayWrite: (@Sendable (Data) async -> Void)?
    func ownedSetBeforeRelayWrite(_ hook: (@Sendable (Data) async -> Void)?) { ownedBeforeRelayWrite = hook }
    var ownedRelayQueue: (ordinary: Int, media: Int, pongs: Int) { (pendingSends, pendingRelayMedia, pendingRelayPongs) }
    var ownedBoardSocketID: UUID? { boardSocketID }
    private var ownedPongsToLose = 0
    private var ownedBeforeStop: (@Sendable () async throws -> Void)?
    #endif
    private var ready = false
    private var readyWaiters: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var rpcWaiters: [String: RelayRPCWaiter] = [:]
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var state: RemiConnectionState = .stopped
    private var socket: URLSessionWebSocketTask?
    private var runTask: Task<Void, Never>?
    private var pendingAuthentication: PendingAuthentication?
    /// The key that authenticated this direct connection. Relay authority comes from the pin.
    private var authenticatedServerPublicKey: Data?
    private var learnedDirectServerPublicKey: String?
    private let notificationAuthorityEpoch = RelayRegistrationEpoch()
    private var applicationAdmitted = false
    private var relayAdmittedAt: ContinuousClock.Instant?
    private var chatSocketID: UUID?
    /// One id per admitted socket (M2): set by the socket's first admitted Hello and kept across a
    /// readiness refresh (another `hello_ack` on the same socket), unlike `chatSocketID`; cleared
    /// only when the socket is replaced or closed. A takeover result settles only its own socket, and
    /// so do a composer result and a staged image (ADR 0053).
    private var boardSocketID: UUID?
    private var chatSocketAuthenticated = false
    private var relayChatAcceptanceSessions: Set<Data> = []
    private var relayKillRequests: [String: Data] = [:]
    /// Absolute bounded direct WebSocket receive limit (#1313): preserves valid ordinary
    /// transcript frames while bounding direct transport buffering before any frame decoding.
    /// Image and pane frames remain separately capped at `ImageStagingLimits.frameBytes` (65,536 B).
    static let directMaximumMessageSize = 1_048_576

    private var admittedHello: HelloAckMessage?
    private var structuredChatGeneration: UUID?
    private var structuredChatReconnectID: UUID?
    private var knownCodexSessions: Set<String> = []
    private var structuredChatAttachments: [String: StructuredChatAttachment] = [:]
    private var relayStructuredChatChildren: Set<String> = []
    /// The composer's facts on this socket; nil before its first Hello.
    private var composerPaths: ComposerPaths?
    private var composerAttachments: [String: ComposerAttachment] = [:]
    private var chatMediaHubSupported = false
    private var chatMediaSessions: Set<String> = []
    private var pendingRelayPongs = 0
    private var pendingRelayMedia = 0
    private static let relayQueueForMedia = 8
    private var relayQueueLength: Int { pendingSends + pendingRelayPongs + pendingRelayMedia }
    private var imageBeginOperation: ImageBeginOperation?
    private var imageProgressWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var imageTransportPolicy: PaneTransportPolicy = .current
    /// Tests may read pictures under another policy; the app never changes it.
    private var terminalPolicy: PaneTransportPolicy { imageTransportPolicy }
    private var relayHelloBuffer = RelayHelloBuffer()
    private var initialDirectHelloPending = false
    private var directOpeningCompleted = false
    private var shouldRun = false
    private var hasStopped = false
    private var relayHandshake: RelayHandshake?
    private var relayChannel: RelayChannel?
    private var relaySecret: Data?
    private let relayPairingExpiresAt: UInt64?
    private var relayEnrolled: Bool
    private var relayDeadline: Task<Void, Never>?
    private var directDeadline: Task<Void, Never>?
    /// One absolute authentication budget per socket, never extended by a late challenge (#1574).
    private var directAuthenticationDeadline: ContinuousClock.Instant?
    private enum DirectDeadlineFailure: Equatable { case unreachable, authentication }
    private var directDeadlineFailure: DirectDeadlineFailure?
    private var sendTail: Task<Void, Never>?
    private var pendingSends = 0
    private var relayClosing = false
    private var stopEpoch: UInt64 = 0
    private var stopTask: Task<Void, Never>?

    public init(
        configuration: RemiConnectionConfiguration,
        identity: ClientIdentity,
        relayPairingSecret: Data? = nil,
        relayPairingExpiresAt: UInt64? = nil,
        readyHandler: ReadyHandler? = nil,
        authenticationRetryHandler: @escaping @Sendable (String) -> Void = { _ in },
        stateHandler: @escaping StateHandler,
        eventHandler: @escaping EventHandler
    ) {
        self.configuration = configuration
        chatMediaGate = configuration.advertiseChatMedia && !configuration.terminalOnly ? ChatMediaWriteGate() : nil
        expectedMachineID = configuration.expectedMachineID
        self.authenticationRetryHandler = authenticationRetryHandler
        self.identity = identity
        self.relaySecret = relayPairingSecret
        self.relayPairingExpiresAt = relayPairingExpiresAt
        relayEnrolled = relayPairingSecret == nil
        self.stateHandler = stateHandler
        self.eventHandler = eventHandler
        self.readyHandler = readyHandler
    }

    /// Keeps the verified socket and all pins/deadlines, clearing transient claims
    /// before runtime ownership. A probe never becomes a background one-shot RPC.
    func completeCoordinatedAdmission() throws {
        let policy = configuration.directRetryPolicy
        let direct = configuration.relayPin == nil && authenticatedServerPublicKey != nil
        let enrolledRelay = policy == .recoveryProbe && configuration.relayPin != nil && relayEnrolled && ready
        guard policy == .coordinatedPairing || policy == .recoveryProbe,
              direct || enrolledRelay, applicationAdmitted, socket != nil, shouldRun,
              case .connected = state else { throw RelayFailure.closed }
        configuration = configuration.admittedConfiguration()
    }

    func configureOneShot() throws {
        guard !shouldRun else { throw RelayFailure.state }
        singleAttempt = true; applicationHello = false
    }

    func configureChildSigningFence(_ fence: DirectChildSigningFence,
                                    parent: DirectParentHelloFence?, parentEpoch: UUID?) throws {
        guard !shouldRun else { throw RelayFailure.state }
        childSigningFence = fence
        if let parent, let parentEpoch { childParentAdmission = (parent, parentEpoch) }
    }

    /// The live direct handshake supplies bootstrap authority, never response fields.
    func notificationHostKey() throws -> Data {
        guard configuration.relayPin == nil, applicationAdmitted,
              case .connected = state, let key = authenticatedServerPublicKey else { throw RelayFailure.closed }
        return key
    }

    func notificationHostPermit() throws -> (Data, @Sendable () throws -> Void) {
        let key = try notificationHostKey()
        let epoch = notificationAuthorityEpoch, captured = epoch.capture()
        return (key, { guard epoch.matches(captured) else { throw RelayFailure.closed } })
    }
    #if DEBUG
    nonisolated var ownedExpectedMachineID: String? { expectedMachineID }
    var ownedConfiguration: RemiConnectionConfiguration { configuration }
    var ownedCurrentState: RemiConnectionState { state }
    var ownedShouldRun: Bool { shouldRun }
    /// Owned integration sessions only; production always uses normal URLSession trust.
    func useOwnedTestSession(_ session: URLSession) throws {
        guard !shouldRun else { throw RelayFailure.state }
        self.session = session
    }
    /// Owned unit tests only: seeds an admitted direct `hello_ack` with an unstarted WebSocket task
    /// so tests can exercise `sendEncodedFrame`, `admitsTerminalExtension`, and `handle(_:on:)`.
    func ownedAdmitDirectHelloForTesting(serverPublicKey: Data, hello: HelloAckMessage) {
        let task = session.webSocketTask(with: configuration.url)
        socket = task
        authenticatedServerPublicKey = serverPublicKey
        admittedHello = hello
        applicationAdmitted = true
    }
    /// Owned unit tests only: seeds an admitted connection with a board socket and attached session
    /// so tests can exercise `sendSessionControlsUpdate` guard checks inside `validateChatOrigin`.
    func ownedAdmitSessionControlsForTesting(
        serverPublicKey: Data,
        hubOrSessionHello: HelloAckMessage,
        attachmentHello: HelloAckMessage,
        socketID: UUID
    ) {
        let task = session.webSocketTask(with: configuration.url)
        socket = task
        authenticatedServerPublicKey = serverPublicKey
        admittedHello = hubOrSessionHello
        applicationAdmitted = true
        boardSocketID = socketID
        if let sessionID = attachmentHello.sessionId {
            composerAttachments[sessionID] = ComposerAttachment(attachmentHello)
        }
    }
    /// Owned unit tests only: delivers raw inbound bytes through `handle(_:on:)` on the seeded task.
    func ownedDeliverInboundForTesting(_ data: Data) async throws {
        guard let task = socket else { throw RelayFailure.closed }
        try await handle(data, on: task)
    }
    /// Test-only loopback WSS fixture; no app caller or release build can enable this seam.
    func enableOwnedImageFixture() throws {
        guard !shouldRun, configuration.relayPin == nil, configuration.url.scheme == "wss",
              configuration.url.host == "127.0.0.1", configuration.expectedServerPublicKey != nil,
              session !== URLSession.shared else { throw RelayFailure.state }
        ownedImageFixture = true
    }
    func ownedSetImageBeforeSend(_ callback: (@Sendable () async throws -> Void)?) throws {
        guard ownedImageFixture else { throw RelayFailure.state }
        ownedImageBeforeSend = callback
    }
    func ownedSetImageAfterSend(_ callback: (@Sendable () async throws -> Void)?) throws {
        guard ownedImageFixture else { throw RelayFailure.state }
        ownedImageAfterSend = callback
    }
    func beforeOwnedH2(_ callback: @escaping @Sendable () async throws -> Void) throws {
        guard !shouldRun else { throw RelayFailure.state }; ownedBeforeH2 = callback
    }
    func beforeOwnedChildSignature(_ callback: @escaping @Sendable () async throws -> Void) throws {
        guard !shouldRun else { throw RelayFailure.state }; ownedBeforeChildSignature = callback
    }
    func loseOwnedPongs(_ count: Int) { ownedPongsToLose = count }
    func beforeOwnedStop(_ callback: @escaping @Sendable () async throws -> Void) {
        ownedBeforeStop = callback
    }
    #endif

    func waitForRelayReady(until deadline: ContinuousClock.Instant) async throws {
        if ready { return }
        guard shouldRun, !Task.isCancelled else {
            throw Task.isCancelled ? CancellationError() : RelayFailure.closed
        }
        guard deadline > .now else { throw RelayFailure.expired }
        let id = UUID()
        let timeout = Task {
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            self.expireReady(id)
        }
        defer { timeout.cancel() }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { readyWaiters[id] = $0 }
        } onCancel: { Task { await self.expireReady(id) } }
    }
    private func expireReady(_ id: UUID) { readyWaiters.removeValue(forKey: id)?.resume(throwing: RelayFailure.closed) }

    func exchange<T: Encodable & Sendable>(_ message: T, id: String, expected: RelayRPCExpected,
        until deadline: ContinuousClock.Instant, validate: @escaping @Sendable () throws -> Void) async throws -> RelayRPCResult {
        let admitted: Bool
        if configuration.relayPin != nil { admitted = ready }
        else if case .connected = state { admitted = true }
        else { admitted = false }
        guard admitted, rpcWaiters.count < 8, rpcWaiters[id] == nil, deadline > .now else { throw RelayFailure.closed }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let timeout = Task {
                    do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                    self.finishRPC(id, result: .failure(RelayFailure.closed))
                }
                rpcWaiters[id] = .init(expected: expected, continuation: continuation, timeout: timeout)
                Task {
                    do { try await self.send(message, validateBeforeSend: validate) }
                    catch { self.finishRPC(id, result: .failure(error)) }
                }
            }
        } onCancel: { Task { await self.finishRPC(id, result: .failure(CancellationError())) } }
    }
    private func finishRPC(_ id: String, result: Result<RelayRPCResult, any Error>) {
        guard let pending = rpcWaiters.removeValue(forKey: id) else { return }
        pending.timeout.cancel(); pending.continuation.resume(with: result)
    }

    public func start() {
        guard !shouldRun, !hasStopped else { return }
        shouldRun = true
        runTask = Task { await run() }
    }

    func startIf(structuredChatReconnect: UUID? = nil, _ shouldStart: @Sendable () async -> Bool) async {
        let capturedStopEpoch = stopEpoch
        guard !shouldRun, !hasStopped else { return }
        guard await shouldStart() else { return }
        guard !shouldRun, !hasStopped, stopEpoch == capturedStopEpoch else { return }
        structuredChatReconnectID = structuredChatReconnect
        start()
    }

    public func stop() async {
        await stop(retire: false)
    }

    package func stop(retire: Bool) async {
        shouldRun = false
        if retire {
            hasStopped = true
        }
        stopEpoch &+= 1
        if let existing = stopTask {
            await awaitStopTask(existing)
            return
        }
        let task = Task {
            await self.performStop()
        }
        stopTask = task
        await awaitStopTask(task)
    }

    /// Leaves the relay channel to somebody who needs it now: when this returns the socket is closed, and
    /// this connection never dials or sends again. No BYE is sent or waited for; the Worker tells the hub.
    /// Only for a connection that nothing of a person is lost with, such as one for terminal pictures.
    func giveWay() {
        shouldRun = false
        hasStopped = true
        stopEpoch &+= 1
        runTask?.cancel()
        runTask = nil
        closeSocket()
        transition(to: .stopped)
    }

    private func awaitStopTask(_ task: Task<Void, Never>) async {
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
            Task { await self.forceCloseOnDrainTimeout() }
        }
    }

    private func forceCloseOnDrainTimeout() {
        shouldRun = false
        runTask?.cancel()
        closeSocket()
        transition(to: .stopped)
    }

    private func performStop() async {
        defer { stopTask = nil }
        #if DEBUG
        if let ownedBeforeStop {
            do { try await ownedBeforeStop() } catch {}
        }
        #endif
        if configuration.relayPin != nil, let task = socket, relayChannel != nil, !relayClosing {
            relayClosing = true
            // The deadline also bounds an in-flight transport send; a BYE is attempted behind it.
            armRelayDeadline(task, after: .seconds(1))
            do { try await sendRelayBye(on: task) } catch { relayChannel?.fail() }
        }
        let running = runTask
        running?.cancel()
        runTask = nil
        closeSocket()
        await running?.value
        transition(to: .stopped)
    }

    /// Call after the user has run the displayed `remi authorize …` command locally.
    public func retryAfterApproval() {
        guard case .awaitingLocalApproval = state else { return }
        restart()
    }

    /// Restarts a direct connection the user explicitly chose to retry after it stopped or was rejected.
    public func retry() {
        guard configuration.relayPin == nil, Self.allowsManualRetry(state) else { return }
        restart()
    }

    static func allowsManualRetry(_ state: RemiConnectionState) -> Bool {
        switch state {
        case .stopped, .awaitingLocalApproval, .rejected:
            true
        case .connecting, .authenticating, .awaitingRelayConfirmation, .connected, .retrying, .reachabilityFailed:
            false
        }
    }

    private func restart() {
        guard !hasStopped else { return }
        shouldRun = true
        runTask?.cancel()
        runTask = Task { await run() }
    }

    /// Sends a frame already encoded and validated by its strict codec (`encodedFrame()` of the
    /// terminal-view and file-fetch families), through the same path as `send`.
    ///
    /// Image frames are always refused. `session_terminal_*` requires an admitted connection
    /// allowed by `PaneTransportPolicy.current`. File downloads are disabled in that policy.
    public func sendEncodedFrame(_ frame: String) async throws {
        try await sendEncodedFrame(frame, policy: .current)
    }

    func sendEncodedFrame(_ frame: String, policy: PaneTransportPolicy) async throws {
        let data = Data(frame.utf8)
        try await deliver(data, validateBeforeSend: nil, panePolicy: policy, requirePaneFamily: true)
    }

    /// Sends one message after refusing image-family frames and any disallowed pane-family frame
    /// before the socket is called.
    /// Outgoing frames are expected to be well-formed JSON from JSONEncoder or WireJSON.serialized().
    public func send<T: Encodable & Sendable>(_ message: T,
        validateBeforeSend: (@Sendable () throws -> Void)? = nil) async throws {
        let data = try encoder.encode(message)
        try await deliver(data, validateBeforeSend: validateBeforeSend)
    }

    /// Checks the carrier and policy for terminal and file requests. Generic image sends are refused.
    /// Runs before touching the socket or relay channel so blocked probes write zero wire bytes.
    private func validateOutgoingFrame(_ data: Data, panePolicy: PaneTransportPolicy, requirePaneFamily: Bool,
                                       chatAttempt: ChatAttempt?, chatMedia: Bool = false) throws {
        let frameType: String?
        do { frameType = try OutgoingFrameTypeClassifier.topLevelType(in: data) }
        catch { throw PaneTransportBlocked(reason: "Cannot safely verify the outgoing message type.") }

        if configuration.terminalOnly, !Self.isTerminalOnlyFrame(frameType, outgoing: true) {
            throw PaneTransportBlocked(reason: "This connection carries terminal pictures only.")
        }

        if let frameType, ImageIngressPreflight.isStructuredChatType(frameType),
           chatAttempt?.structuredThread == nil || frameType != StructuredChatFrame.requestType {
            throw RemiConnectionError.structuredChatViolation
        }

        if let frameType, ImageIngressPreflight.isComposerType(frameType) {
            let allowed = (chatAttempt?.composer != nil && frameType == ComposerFrame.requestType)
                || (chatAttempt?.composerClear != nil && frameType == ComposerClearFrame.requestType)
            guard allowed else { throw RemiConnectionError.composerViolation }
        }

        if let frameType, ImageIngressPreflight.isChatMediaType(frameType) {
            guard chatMedia, applicationAdmitted, chatMediaHubSupported,
                  data.count <= ChatMediaLimits.frameBytes,
                  let decoded = try? ChatMediaMessage.decode(data),
                  decoded.isRequest,
                  chatMediaSessions.contains(decoded.sessionId)
            else {
                throw RemiConnectionError.chatMediaViolation
            }
            return
        }

        if let frameType, ImageIngressPreflight.isImageType(frameType) {
            throw PaneTransportBlocked(reason: "Image frames cannot be sent through this connection.")
        }

        if let frameType, frameType.hasPrefix("file_fetch_") {
            guard configuration.relayPin == nil else {
                throw PaneTransportBlocked(reason: PaneTransportPolicy.relayBlockedReason)
            }
            guard configuration.secureTransport, configuration.url.scheme?.lowercased() == "wss" else {
                throw PaneTransportBlocked(reason: PaneTransportPolicy.insecureDirectReason)
            }
            guard panePolicy.directFileDownload else {
                throw PaneTransportBlocked(reason: PaneTransportPolicy.fileDownloadDisabledReason)
            }
            guard authenticatedServerPublicKey != nil, applicationAdmitted else {
                throw PaneTransportBlocked(reason: "File downloads require a signed, admitted connection.")
            }
            guard data.count <= FileFetchLimits.frameBytes else {
                throw PaneTransportBlocked(reason: "File frame exceeds the 64 KiB limit.")
            }
            switch try? FileFetchMessage.decode(data) {
            case .begin, .read, .complete, .cancel: break
            default:
                throw PaneTransportBlocked(reason: "Cannot safely verify the outgoing file request.")
            }
            return
        }

        if let frameType, frameType.hasPrefix("session_terminal_") {
            if let reason = terminalCarrierBlock(panePolicy) { throw PaneTransportBlocked(reason: reason) }
            guard data.count <= TerminalViewLimits.frameBytes else {
                throw PaneTransportBlocked(reason: "Terminal frame exceeds the 64 KiB limit.")
            }
            let request = try? TerminalViewMessage.decode(data)
            switch request {
            case .open, .read, .readStyled, .readHistory, .input, .close: break
            default:
                throw PaneTransportBlocked(reason: "Cannot safely verify the outgoing terminal request.")
            }
            guard let request, admitsTerminalExtension(request) else {
                throw PaneTransportBlocked(reason: "This session does not offer its terminal on this connection.")
            }
            return
        }

        if requirePaneFamily {
            guard configuration.relayPin == nil else {
                throw PaneTransportBlocked(reason: PaneTransportPolicy.relayBlockedReason)
            }
            throw PaneTransportBlocked(reason: "Only verified pane frames can be sent on this path.")
        }
    }

    /// Terminal frames need an admitted relay channel or a signed direct connection over WSS,
    /// Tailscale, or loopback.
    private func terminalCarrierBlock(_ policy: PaneTransportPolicy) -> String? {
        if configuration.relayPin != nil {
            guard policy.relayTerminalView else { return PaneTransportPolicy.relayBlockedReason }
            guard applicationAdmitted, relayChannel != nil, !relayClosing else {
                return "Terminal views require an admitted relay channel."
            }
            return nil
        }
        let scheme = configuration.url.scheme?.lowercased()
        if configuration.secureTransport, scheme == "wss" {
            guard policy.directTerminalView else { return PaneTransportPolicy.terminalDisabledReason }
        } else if configuration.secureTransport || scheme != "ws" || !policy.directTailscaleOrLoopbackTerminalView
                    || !MachineEndpoint.isTailscaleOrLoopbackHost(configuration.url.host ?? "") {
            return PaneTransportPolicy.insecureDirectReason
        }
        guard authenticatedServerPublicKey != nil, applicationAdmitted else {
            return "Terminal views require a signed, admitted connection."
        }
        return nil
    }

    /// Over the relay the hub has to route this family, and the session's own ack has to offer it.
    private func admitsTerminalExtension(_ frame: TerminalViewMessage) -> Bool {
        let needs: [HubCapability]
        switch frame {
        case .readStyled, .styledSnapshot:
            needs = [.terminalViewStyled]
        case .readHistory, .historyPage:
            needs = [.terminalViewStyled, .terminalViewHistory]
        case .input, .inputResult:
            needs = [.terminalInput]
        default:
            needs = []
        }
        if configuration.relayPin != nil {
            guard let admittedHello, let session = frame.sessionId,
                  let attachment = composerAttachments[session], attachment.isAttached else { return false }
            return HubSupport.check(HubSupportAck(admittedHello), needs: [.terminalViewRelay] + needs).isSupported
                && HubSupport.check(attachment.ack, needs: [.terminalView] + needs).isSupported
        }
        if needs.isEmpty { return true }
        guard let admittedHello, let session = admittedHello.sessionId,
              frame.sessionId.map({ WireGuards.same($0, session) }) == true else { return false }
        return HubSupport.check(HubSupportAck(admittedHello), needs: [.terminalView] + needs).isSupported
    }

    /// The types of a connection that is there for terminal pictures alone.
    private static func isTerminalOnlyFrame(_ type: String?, outgoing: Bool) -> Bool {
        guard let type else { return false }
        if type.hasPrefix("session_terminal_") { return true }
        return (outgoing ? ["hello", "pong"] : ["hello_ack", "ping", "error", "detach_session_ack"]).contains(type)
    }

    /// A local socket identity, never a wire field or an authorization grant (#1710).
    func chatOrigin() -> UUID? { applicationAdmitted ? chatSocketID : nil }

    func chatOrigin(for sessionID: String) -> (socket: UUID, relayAwaitsAcceptance: Bool)? {
        guard let socket = chatOrigin() else { return nil }
        return (socket, relayChatAcceptanceSessions.contains(Data(sessionID.utf8)))
    }

    /// Sends a take-over or hand-back request (M2) on the socket `origin` names, and only on a
    /// signed direct route: the daemon refuses relay and unauthenticated requests, so the app never
    /// sends one there. Throws without writing when the socket was replaced since `origin` was read.
    func sendSubagentControl(_ request: SubagentControlRequestMessage, origin: UUID) async throws {
        guard configuration.relayPin == nil, signedBoardOrigin() == origin else {
            throw RelayFailure.closed
        }
        try await send(request)
    }

    /// The signed, admitted socket's Board id (M2), stable across a readiness refresh; nil when no
    /// socket is admitted or it is unsigned.
    func signedBoardOrigin() -> UUID? {
        applicationAdmitted && chatSocketAuthenticated ? boardSocketID : nil
    }

    func sendKillSession(_ request: KillSessionRequestMessage) async throws {
        guard configuration.relayPin != nil else {
            try await send(request)
            return
        }
        guard let origin = chatOrigin() else { throw RelayFailure.closed }
        relayKillRequests[request.id] = Data(request.sessionId.utf8)
        do {
            try await deliver(try encoder.encode(request), validateBeforeSend: nil,
                              chatAttempt: ChatAttempt(origin: origin))
        } catch {
            if chatSocketID == origin { relayKillRequests[request.id] = nil }
            throw error
        }
    }

    /// Revocable permit carried by an image-draft `user_input` Send all the way to the final
    /// synchronous socket-write boundary (#1313).
    struct ImageSendPermit: Sendable {
        let ticket: ImageEffectTicket
        let sessionID: String
        let bindingID: String
        let expiresAt: Date
    }

    /// Revocable permit carried by profile/session-control frames all the way to the final
    /// synchronous seal/write boundary so a route switch or capability change while waiting in the
    /// relay queue never sends on the retired route or without `session_controls`.
    struct ProfileSendGate: Sendable {
        let admissionToken: ProfileRouteAdmissionToken
        let requiresSessionControls: Bool
    }

    /// `notInvoked` and `deviceKeyUnproven` both prove that nothing was written.
    enum ChatSendResult: Sendable { case handedOff, notInvoked, deviceKeyUnproven, uncertain }
    private struct DeviceKeyUnproven: Error {}
    private final class ChatAttempt {
        let origin: UUID
        let imageSendPermit: ImageSendPermit?
        let legacySession: String?
        let structuredSession: String?
        let structuredThread: String?
        let structuredPermit: StructuredChatSendPermit?
        let composer: UnifiedComposerController.Submission?
        let composerClear: UnifiedComposerController.ClearSubmission?
        let sessionAction: (SessionActionRequest, SessionActionKind, SessionActionTarget, StructuredChatSendPermit)?
        let sessionControlsUpdate: (SessionControlsUpdateRequest, SessionControlsUpdateTarget, StructuredChatSendPermit)?
        let profileGate: ProfileSendGate?
        var invoked = false
        init(origin: UUID, imageSendPermit: ImageSendPermit? = nil,
             legacySession: String? = nil, structuredSession: String? = nil, structuredThread: String? = nil,
             structuredPermit: StructuredChatSendPermit? = nil, composer: UnifiedComposerController.Submission? = nil,
             composerClear: UnifiedComposerController.ClearSubmission? = nil,
             profileGate: ProfileSendGate? = nil,
             sessionAction: (SessionActionRequest, SessionActionKind, SessionActionTarget, StructuredChatSendPermit)? = nil,
             sessionControlsUpdate: (SessionControlsUpdateRequest, SessionControlsUpdateTarget, StructuredChatSendPermit)? = nil) {
            self.origin = origin
            self.imageSendPermit = imageSendPermit
            self.legacySession = legacySession
            self.structuredSession = structuredSession
            self.structuredThread = structuredThread
            self.structuredPermit = structuredPermit
            self.composer = composer
            self.composerClear = composerClear
            self.profileGate = profileGate
            self.sessionAction = sessionAction
            self.sessionControlsUpdate = sessionControlsUpdate
        }

        /// The session that a message of the older path goes to.
        var olderMessageSession: String? { legacySession ?? (structuredThread == nil ? nil : structuredSession) }
    }

    func sendSessionAction(
        _ request: SessionActionRequest, kind: SessionActionKind, target: SessionActionTarget,
        permit: StructuredChatSendPermit
    ) async -> ChatSendResult {
        let attempt = ChatAttempt(origin: target.socket, sessionAction: (request, kind, target, permit))
        do {
            try await deliver(try encoder.encode(request), validateBeforeSend: nil, chatAttempt: attempt)
            return .handedOff
        } catch { return attempt.invoked ? .uncertain : .notInvoked }
    }

    func sendSessionControlsUpdate(
        _ request: SessionControlsUpdateRequest, target: SessionControlsUpdateTarget,
        permit: StructuredChatSendPermit
    ) async -> ChatSendResult {
        let attempt = ChatAttempt(origin: target.socket, sessionControlsUpdate: (request, target, permit))
        do {
            try await deliver(try request.encode(), validateBeforeSend: nil, chatAttempt: attempt)
            return .handedOff
        } catch {
            if error is DeviceKeyUnproven { return .deviceKeyUnproven }
            return attempt.invoked ? .uncertain : .notInvoked
        }
    }

    /// Sends once, directly to the same signed local hub that admitted the editor.
    func sendHubConfig<T: Encodable & Sendable>(_ message: T, on route: LocalHubConfigRoute) async -> ChatSendResult {
        guard !Task.isCancelled, let origin = chatOrigin(),
              let socket, isHubConfigSocket, authenticatedServerPublicKey == route.key,
              directParentHelloFence.isCurrent(route.epoch) else { return .notInvoked }
        let attempt = ChatAttempt(origin: origin)
        do {
            let data = try encoder.encode(message)
            guard !Task.isCancelled, data.count <= 16 * 1024 else { return .notInvoked }
            // The actor owns the socket and no suspension separates these checks from send.
            try validateChatOrigin(attempt)
            attempt.invoked = true
            try await socket.send(.data(data))
            return .handedOff
        } catch { return attempt.invoked ? .uncertain : .notInvoked }
    }

    private var isHubConfigSocket: Bool {
        guard applicationAdmitted, configuration.relayPin == nil, configuration.url.scheme == "ws",
              configuration.url.host == "127.0.0.1" || configuration.url.host?.lowercased() == "localhost",
              authenticatedServerPublicKey != nil, let hello = admittedHello, hello.isSessionlessHub else { return false }
        return HubSupport.check(.init(hello), needs: [HubConfigCapability.settings]).isSupported
    }

    /// Sends a request that must never be replayed (a profile lookup or create, #1788) once, on
    /// the admitted socket `origin` names (`chatOrigin()`, captured when the caller checked the
    /// route), fenced exactly as chat is: a replaced, unadmitted or revoked route sends nothing
    /// and gives `.notInvoked`; a throw after the socket was called gives `.uncertain`.
    func sendOnce<T: Encodable & Sendable>(
        _ message: T,
        origin: UUID,
        profileGate: ProfileSendGate? = nil
    ) async -> ChatSendResult {
        let attempt = ChatAttempt(origin: origin, profileGate: profileGate)
        do {
            try await deliver(try encoder.encode(message), validateBeforeSend: nil, chatAttempt: attempt)
            #if DEBUG
            try await ownedChatSendReturn?()
            #endif
            return .handedOff
        } catch { return attempt.invoked ? .uncertain : .notInvoked }
    }

    /// Sends once on the captured socket. When `imageSendPermit` is supplied, the final
    /// synchronous socket-write boundary also enforces direct WSS Claude child identity, expiry,
    /// and permit ticket entry so a retired/expired image Send can never enter the socket.
    func sendChat(_ message: UserInputMessage, origin: UUID, imageSendPermit: ImageSendPermit? = nil) async -> ChatSendResult {
        let attempt = ChatAttempt(origin: origin, imageSendPermit: imageSendPermit, legacySession: message.sessionId)
        defer { _ = imageSendPermit?.ticket.retire() }
        do {
            #if DEBUG
            try await ownedChatBeforeSend?()
            #endif
            try await deliver(try encoder.encode(message), validateBeforeSend: nil, chatAttempt: attempt)
            #if DEBUG
            try await ownedChatSendReturn?()
            #endif
            return .handedOff
        } catch is DeviceKeyUnproven { return .deviceKeyUnproven } catch {
            if let permit = imageSendPermit {
                return (attempt.invoked || permit.ticket.retire() == .effectPossible) ? .uncertain : .notInvoked
            }
            return attempt.invoked ? .uncertain : .notInvoked
        }
    }

    func attachRelayStructuredChat(sessionID: String, generation: UUID) async -> Bool {
        guard configuration.relayPin != nil, applicationAdmitted, structuredChatGeneration == generation,
              WireGuards.isUUID(sessionID) else { return false }
        relayStructuredChatChildren.insert(sessionID)
        let attempt = ChatAttempt(origin: generation, structuredSession: sessionID)
        let message = HelloMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
                                   clientVersion: configuration.clientVersion, clientId: configuration.clientId,
                                   resumeSessionId: sessionID, deviceId: configuration.deviceId,
                                   clientCapabilities: Self.helloCapabilities(
                                       advertiseNativeImages: advertisesNativeImages,
                                       advertiseChatMedia: advertisesChatMedia,
                                       terminalOnly: configuration.terminalOnly
                                   ))
        do {
            try await deliver(encoder.encode(message), validateBeforeSend: nil, chatAttempt: attempt)
            return true
        } catch { return false }
    }

    /// The same metadata-only Hello, for the composer: the session's own ack says how it is reached.
    /// When the hub cannot reach the session, `composerAttachment` comes with nil.
    func attachRelayComposer(sessionID: String, socket: UUID) async -> Bool {
        guard boardSocketID == socket, let generation = structuredChatGeneration else { return false }
        return await attachRelayStructuredChat(sessionID: sessionID, generation: generation)
    }

    /// Requests a relay child session's own `hello_ack` so chat media learns its capability and binding.
    func attachRelayChatMedia(sessionID: String, socket: UUID) async -> Bool {
        guard configuration.advertiseChatMedia, configuration.relayPin != nil, chatMediaHubSupported,
              boardSocketID == socket, let generation = structuredChatGeneration else { return false }
        return await attachRelayStructuredChat(sessionID: sessionID, generation: generation)
    }

    /// Sends one strictly validated `chat_media_*` request on `socket`.
    /// Checks priority and `shouldSend` right at the seal/write boundary so answers, "No",
    /// and messages go first and cancelled transfers write zero bytes.
    func sendChatMedia(
        _ message: ChatMediaMessage,
        socket: UUID,
        shouldSend: @escaping @Sendable () -> Bool
    ) async -> ChatMediaSendOutcome {
        guard let gate = chatMediaGate, applicationAdmitted, boardSocketID == socket,
              chatMediaHubSupported, message.isRequest, chatMediaSessions.contains(message.sessionId),
              let frame = try? message.encodedFrame()
        else { return .failed }
        // A frame waits here, not in the queue, until few are ahead of it: it takes no message's place.
        while configuration.relayPin != nil, relayQueueLength > Self.relayQueueForMedia {
            await sendTail?.value
            await Task.yield()
            guard applicationAdmitted, boardSocketID == socket else { return .failed }
            if !shouldSend() { return .cancelled }
        }
        if !shouldSend() { return .cancelled }
        if gate.isPriorityActive { return .deferredForPriority }
        let boundaryCheck: @Sendable () throws -> Void = {
            if !shouldSend() { throw ChatMediaCancelledAtWrite() }
            if gate.isPriorityActive { throw ChatMediaDeferredForPriority() }
        }
        do {
            try await deliver(Data(frame.utf8), validateBeforeSend: boundaryCheck, chatMedia: true)
            return .sent
        } catch is ChatMediaDeferredForPriority {
            return .deferredForPriority
        } catch is ChatMediaCancelledAtWrite {
            return .cancelled
        } catch {
            return .failed
        }
    }

    /// Writes one composer request once, on the socket it was made for. `notInvoked` proves that no
    /// byte of it reached the socket.
    func sendComposer(_ submission: UnifiedComposerController.Submission, socket: UUID) async -> ChatSendResult {
        let attempt = ChatAttempt(origin: socket, composer: submission)
        do {
            try await deliver(Data(submission.frame.utf8), validateBeforeSend: nil, chatAttempt: attempt)
            return .handedOff
        } catch is DeviceKeyUnproven { return .deviceKeyUnproven } catch { return attempt.invoked ? .uncertain : .notInvoked }
    }

    /// Writes one composer clear request once, on the socket it was made for (#2008).
    func sendComposerClear(_ submission: UnifiedComposerController.ClearSubmission, socket: UUID) async -> ChatSendResult {
        guard !configuration.terminalOnly else { return .notInvoked }
        let attempt = ChatAttempt(origin: socket, composerClear: submission)
        do {
            try await deliver(Data(submission.frame.utf8), validateBeforeSend: nil, chatAttempt: attempt)
            return .handedOff
        } catch is DeviceKeyUnproven { return .deviceKeyUnproven } catch { return attempt.invoked ? .uncertain : .notInvoked }
    }

    func sendStructuredChat(_ submission: StructuredChatController.Submission, generation: UUID) async -> ChatSendResult {
        let request = submission.request
        let attempt = ChatAttempt(origin: generation, structuredSession: request.header.sessionId,
                                  structuredThread: request.threadID, structuredPermit: submission.permit)
        do {
            try await deliver(Data(submission.frame.utf8), validateBeforeSend: nil, chatAttempt: attempt)
            return .handedOff
        } catch is DeviceKeyUnproven { return .deviceKeyUnproven } catch { return attempt.invoked ? .uncertain : .notInvoked }
    }

    /// Validates and builds the structured attachment for a Relay child `hello_ack`.
    static func relayChildStructuredAttachment(
        from message: HelloAckMessage,
        parentSessionID: String?,
        requestedChildren: Set<String>,
        acceptIdentity: (MachineDescriptor?) -> Bool
    ) throws -> (sessionID: String, attachment: StructuredChatAttachment)? {
        guard let sessionID = message.sessionId, sessionID != parentSessionID else { return nil }
        guard requestedChildren.contains(sessionID),
              acceptIdentity(message.machine) else { throw RelayFailure.malformed }
        return (sessionID, StructuredChatAttachment(message))
    }

    /// Decodes a raw Relay child `hello_ack` JSON frame through the same child validation and
    /// `StructuredChatAttachment` builder used on the live transport path.
    static func relayChildStructuredAttachmentEvent(
        from data: Data,
        parentSessionID: String?,
        requestedChildren: Set<String>,
        generation: UUID,
        decoder: JSONDecoder = JSONDecoder(),
        acceptIdentity: (MachineDescriptor?) -> Bool = { _ in true }
    ) throws -> RemiInboundEvent? {
        let message = try decoder.decode(HelloAckMessage.self, from: SessionContextUsage.checkedFrame(data))
        guard let child = try relayChildStructuredAttachment(
            from: message,
            parentSessionID: parentSessionID,
            requestedChildren: requestedChildren,
            acceptIdentity: acceptIdentity
        ) else { return nil }
        return .structuredChatAttachment(sessionID: child.sessionID, child.attachment, generation: generation)
    }

    private func publishStructuredAttachment(_ sessionID: String, _ attachment: StructuredChatAttachment?) {
        guard let generation = structuredChatGeneration else { return }
        if LegacyComposer.sendsStructured(attachment?.harness) { knownCodexSessions.insert(sessionID) }
        structuredChatAttachments[sessionID] = attachment
        eventHandler(.structuredChatAttachment(sessionID: sessionID, attachment, generation: generation))
    }

    /// What a session's own ack or list row says now. The first ack of a session also settles which way
    /// it is reached, until this socket closes.
    private func publishComposerAttachment(_ sessionID: String, _ attachment: ComposerAttachment?) {
        guard let socket = boardSocketID else { return }
        if let attachment { composerPaths?.note(attachment.ack, for: sessionID) }
        composerAttachments[sessionID] = attachment
        eventHandler(.composerAttachment(sessionID: sessionID, attachment, socket: socket))
    }

    /// The session is no longer attached on this socket, for either way in.
    private func retireAttachments(_ sessionID: String) {
        publishStructuredAttachment(sessionID, nil)
        publishComposerAttachment(sessionID, nil)
        if configuration.advertiseChatMedia {
            chatMediaSessions.remove(sessionID)
            if let socket = boardSocketID {
                eventHandler(.chatMediaSession(sessionID: sessionID, ack: nil, binding: nil, attachState: nil, socket: socket))
            }
        }
    }

    /// The same read of the stored key that comes before every signature. The app never replaces that key
    /// while it runs; if it is another one all the same, no message goes out under this one.
    private func validateDeviceKey() throws {
        do { try identity.validateForSigning() } catch { throw DeviceKeyUnproven() }
    }

    private func validateChatOrigin(_ attempt: ChatAttempt?) throws {
        guard let attempt else { return }
        guard applicationAdmitted else { throw RelayFailure.closed }
        if let (request, kind, target, permit) = attempt.sessionAction {
            guard !configuration.terminalOnly, boardSocketID == target.socket,
                  let attachment = composerAttachments[request.sessionId], attachment.isAttached,
                  attachment.id == target.attachment, attachment.binding == target.binding,
                  HubSupport.check(attachment.ack, needs: [kind.capability]).isSupported else { throw RelayFailure.closed }
            if configuration.relayPin != nil {
                guard let hub = admittedHello, hub.sessionId == nil,
                      HubSupport.check(.init(hub), needs: [.sessionActionsRelay]).isSupported else {
                    throw RelayFailure.closed
                }
            }
            try validateDeviceKey()
            guard permit.claim() else { throw RelayFailure.closed }
            return
        }
        if let (request, target, permit) = attempt.sessionControlsUpdate {
            guard !configuration.terminalOnly, boardSocketID == target.socket,
                  let attachment = composerAttachments[request.sessionId], attachment.isAttached,
                  attachment.binding == target.binding,
                  attachment.ack.composerModelSelection == .thread,
                  HubSupport.check(attachment.ack, needs: [.sessionControlsUpdate]).isSupported
            else { throw RelayFailure.closed }
            if configuration.relayPin != nil {
                guard let hub = admittedHello, hub.sessionId == nil,
                      hub.composerModelSelection == .relay,
                      HubSupport.check(.init(hub), needs: [.sessionActionsRelay, .sessionControlsUpdate, .sessionControls]).isSupported
                else { throw RelayFailure.closed }
            }
            try validateDeviceKey()
            guard permit.claim() else { throw RelayFailure.closed }
            return
        }
        if let composer = attempt.composer {
            let session = composer.request.header.sessionId
            guard boardSocketID == attempt.origin, composerPaths?.path(for: session) == .unified,
                  let attachment = composerAttachments[session],
                  attachment.sendBinding == composer.request.binding else { throw RelayFailure.closed }
            if composer.request.modelSelection != nil {
                guard composerPaths?.modelSelection(for: session, attachment: attachment) != nil else {
                    throw RelayFailure.closed
                }
                if configuration.relayPin != nil {
                    guard let admittedHello, admittedHello.composerModelSelection == .relay,
                          HubSupport.check(HubSupportAck(admittedHello), needs: [.sessionControls, .unifiedComposer]).isSupported else {
                        throw RelayFailure.closed
                    }
                }
            }
            try validateDeviceKey()
            guard composer.permit.claim() else { throw RelayFailure.closed }
            return
        }
        if let clear = attempt.composerClear {
            let session = clear.request.header.sessionId
            guard !configuration.terminalOnly, boardSocketID == attempt.origin,
                  let attachment = composerAttachments[session],
                  attachment.id == clear.attachmentID,
                  composerPaths?.supportsClear(for: session, attachment: attachment) == true,
                  attachment.sendBinding == clear.request.binding else { throw RelayFailure.closed }
            try validateDeviceKey()
            guard clear.permit.claim() else { throw RelayFailure.closed }
            return
        }
        // Older input can enter the socket only after the required acknowledgments chose that path.
        if let session = attempt.olderMessageSession {
            guard composerPaths?.path(for: session) == .legacy else { throw RelayFailure.closed }
            try validateDeviceKey()
        }
        if let session = attempt.structuredSession {
            guard structuredChatGeneration == attempt.origin else { throw RelayFailure.closed }
            if let thread = attempt.structuredThread {
                guard structuredChatAttachments[session]?.boundThread == thread,
                      attempt.structuredPermit?.claim() == true else { throw RelayFailure.closed }
            }
        } else if chatSocketID != attempt.origin {
            throw RelayFailure.closed
        }
        if let gate = attempt.profileGate {
            try validateProfileCapability(gate)
        }
        if let session = attempt.legacySession, knownCodexSessions.contains(session) { throw RelayFailure.closed }
        if let permit = attempt.imageSendPermit {
            guard configuration.relayPin == nil,
                  configuration.secureTransport,
                  configuration.url.scheme?.lowercased() == "wss",
                  let hello = admittedHello,
                  hello.sessionId.map({ WireGuards.same($0, permit.sessionID) }) == true,
                  LegacyComposer.insertsImages(hello.harness),
                  hello.harnessSessionId.map({ WireGuards.same($0, permit.bindingID) }) == true,
                  Date() < permit.expiresAt
            else {
                throw RelayFailure.closed
            }
            guard permit.ticket.enter() else { throw RelayFailure.closed }
        }
    }

    /// The older path's images (#1313): signed direct WSS with `secureTransport`,
    /// `PaneTransportPolicy.directImages`, the full key pin, an attached Claude child binding, and
    /// the server's own `native_image_ingress`, `image_staging` and `image_insertion`.
    private static let imageIngressQualified = true

    func setImageTransportPolicy(_ policy: PaneTransportPolicy) {
        imageTransportPolicy = policy
    }

    /// Asked before every image frame, in the step that writes it: an authority that no longer comes
    /// out the same writes nothing.
    func imageBeginAuthority(for begin: ImageUploadBegin, machineKey: Data) -> ImageBeginAuthority? {
        if composerPaths?.path(for: begin.header.sessionId) == .unified {
            return composerImageAuthority(for: begin, machineKey: machineKey)
        }
        var qualified = Self.imageIngressQualified && imageTransportPolicy.directImages
            && configuration.secureTransport
        #if DEBUG
        qualified = qualified || ownedImageFixture
        #endif
        guard qualified,
              configuration.relayPin == nil, configuration.url.scheme?.lowercased() == "wss", applicationAdmitted,
              socket != nil, let socketID = chatSocketID, let hello = admittedHello,
              let pinned = configuration.expectedServerPublicKey, let decoded = Data(base64Encoded: pinned),
              decoded.base64EncodedString() == pinned, machineKey.count == 32, decoded == machineKey,
              authenticatedServerPublicKey == machineKey, let sessionID = hello.sessionId,
              WireGuards.same(sessionID, begin.header.sessionId),
              LegacyComposer.insertsImages(hello.harness),
              let bindingID = hello.harnessSessionId, WireGuards.same(bindingID, begin.binding.harnessSessionId),
              LegacyComposer.insertsImages(begin.binding.harness.rawValue),
              HubSupport.check(HubSupportAck(hello), needs: [
                HubCapability.imageStaging.rawValue,
                HubCapability.imageInsertion.rawValue,
                PaneTransportPolicy.nativeImageIngressCapability,
              ]).isSupported else { return nil }
        return ImageBeginAuthority(socketID: socketID, machineKey: machineKey, sessionID: sessionID, bindingID: bindingID)
    }

    /// Images of the composer contract (ADR 0053), on either route: the session's own ack on this
    /// socket takes them, for exactly this conversation, on a socket whose machine key is the pinned one.
    private func composerImageAuthority(for begin: ImageUploadBegin, machineKey: Data) -> ImageBeginAuthority? {
        guard applicationAdmitted, socket != nil, machineKey.count == 32, let socketID = boardSocketID,
              carriesComposerImages(from: machineKey),
              let attachment = composerAttachments[begin.header.sessionId], attachment.takesImages,
              let binding = attachment.binding, let bindingID = binding.harnessSessionID,
              WireGuards.same(binding.harness, begin.binding.harness.rawValue),
              WireGuards.same(bindingID, begin.binding.harnessSessionId) else { return nil }
        return ImageBeginAuthority(socketID: socketID, machineKey: machineKey,
                                   sessionID: begin.header.sessionId, bindingID: bindingID)
    }

    private func carriesComposerImages(from machineKey: Data) -> Bool {
        if let pin = configuration.relayPin {
            return imageTransportPolicy.relayImages && relayChannel != nil && !relayClosing
                && (try? RelayCrypto.unb64(pin.machinePublicKey)) == machineKey
        }
        return imageTransportPolicy.directImages && configuration.secureTransport
            && configuration.url.scheme?.lowercased() == "wss"
            && configuration.expectedServerPublicKey == machineKey.base64EncodedString()
            && authenticatedServerPublicKey == machineKey
    }

    /// The staged image of this socket that a message may name, or nil once it is gone.
    func stagedImageArtifact(authority: ImageBeginAuthority) -> String? {
        guard var operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else { return nil }
        operation.flow.tick(now: ProcessInfo.processInfo.systemUptime)
        imageBeginOperation = operation
        return operation.flow.stagedArtifactID
    }

    enum ImageBeginSendResult: Sendable, Equatable { case notInvoked, handedOff, uncertain }
    enum ImageBeginProgress: Sendable, Equatable {
        case waiting
        case readyForChunk(offset: Int, count: Int, partialExpiry: String)
        case waitingChunkAck
        case readyForComplete
        case waitingResult
        case cancelling
        case cancelled
        case staged(expiry: String)
        case expired
        case refused(ImageUploadRefusalCode, remoteCleanupUnconfirmed: Bool)
        case uncertain
    }
    enum ImageInsertionProgress: Sendable, Equatable {
        case waiting
        case inserted(expiry: String, artifactExpired: Bool)
        case refused(ImageInsertionRefusalCode, expiry: String)
        case uncertain
    }
    private enum ImageEffectKind { case begin, chunk, complete, cancel, insert }
    private struct ImageBeginAttempt {
        let begin: ImageUploadBegin
        let authority: ImageBeginAuthority
        let ticket: ImageEffectTicket
        let kind: ImageEffectKind
        let phase: UUID
    }
    private struct ImageBeginOperation {
        let begin: ImageUploadBegin
        let authority: ImageBeginAuthority
        var flow: ImageUploadFlow
        var phase: UUID
        var invoked: Bool
        var pendingComplete: ImageUploadMessage?
        var pendingCancel: ImageUploadMessage?
    }

    private func wakeImageProgressWaiters() {
        let waiters = imageProgressWaiters
        imageProgressWaiters.removeAll()
        for waiter in waiters.values { waiter.resume() }
    }

    func waitForImageProgressChange(authority: ImageBeginAuthority, timeout: Duration = .seconds(1)) async {
        guard let operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else { return }
        let id = UUID()
        let timer = Task {
            do { try await Task.sleep(for: timeout) } catch { return }
            self.finishImageProgressWaiter(id)
        }
        defer { timer.cancel() }
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                imageProgressWaiters[id] = continuation
            }
        } onCancel: {
            Task { await self.finishImageProgressWaiter(id) }
        }
    }

    private func finishImageProgressWaiter(_ id: UUID) {
        imageProgressWaiters.removeValue(forKey: id)?.resume()
    }

    /// Clears a settled (non-in-flight) image operation on this socket so the user may explicitly
    /// start a fresh upload on the same live child connection.
    func clearSettledImageOperation(authority: ImageBeginAuthority) {
        guard let operation = imageBeginOperation, operation.authority == authority else { return }
        switch operation.flow.status {
        case .cancelled, .expired, .refused, .uncertain, .inserted, .insertedExpired, .insertionRefused, .requestLimit:
            imageBeginOperation = nil
            wakeImageProgressWaiters()
        case .staged:
            imageBeginOperation = nil
            wakeImageProgressWaiters()
        default:
            break
        }
    }

    /// Retires an abandoned or lifecycle-paused image operation slot on this socket so late
    /// replies cannot advance it and a future explicit upload is not wedged after resume (#1313).
    func retireImageOperationForLifecycle(authority: ImageBeginAuthority) {
        guard var operation = imageBeginOperation, operation.authority == authority else { return }
        operation.flow.disconnected()
        imageBeginOperation = nil
        wakeImageProgressWaiters()
    }

    /// The actor owns correlation; a queued Store callback cannot revive an old socket.
    func imageBeginProgress(authority: ImageBeginAuthority) -> ImageBeginProgress? {
        guard var operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else { return nil }
        operation.flow.tick(now: ProcessInfo.processInfo.systemUptime)
        imageBeginOperation = operation
        switch operation.flow.status {
        case .awaitingAcceptance: return .waiting
        case .awaitingChunkData(let offset, let count):
            guard let expiry = operation.flow.knownPartialExpiry else { return .uncertain }
            return .readyForChunk(offset: offset, count: count, partialExpiry: expiry)
        case .awaitingChunkAck: return .waitingChunkAck
        case .awaitingResult: return operation.pendingComplete == nil ? .waitingResult : .readyForComplete
        case .cancellationPending, .awaitingCancellation: return .cancelling
        case .cancelled: return .cancelled
        case .staged(let expiry): return .staged(expiry: expiry)
        case .expired: return .expired
        case .refused(let code, let unconfirmed): return .refused(code, remoteCleanupUnconfirmed: unconfirmed)
        default: return .uncertain
        }
    }

    func imageInsertionProgress(authority: ImageBeginAuthority) -> ImageInsertionProgress? {
        guard var operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else { return nil }
        operation.flow.tick(now: ProcessInfo.processInfo.systemUptime)
        imageBeginOperation = operation
        switch operation.flow.status {
        case .awaitingInsertion: return .waiting
        case .inserted(let expiry): return .inserted(expiry: expiry, artifactExpired: false)
        case .insertedExpired(let expiry): return .inserted(expiry: expiry, artifactExpired: true)
        case .insertionRefused(let code, let expiry): return .refused(code, expiry: expiry)
        default: return .uncertain
        }
    }

    /// Cancels an active accepted/uploading partial via `image_upload_cancel` on the original socket.
    func sendImageCancel(authority: ImageBeginAuthority, ticket: ImageEffectTicket) async -> ImageBeginSendResult {
        guard var operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else {
            _ = ticket.retire(); return .notInvoked
        }
        let message: ImageUploadMessage?
        if let pending = operation.pendingCancel {
            message = pending
        } else {
            message = operation.flow.cancel(
                requestID: UUID().uuidString.lowercased(),
                timestamp: WireTimestamp.string(),
                now: ProcessInfo.processInfo.systemUptime)
        }
        guard let message, let frame = try? message.encodedFrame() else {
            imageBeginOperation = operation
            _ = ticket.retire()
            wakeImageProgressWaiters()
            return operation.flow.status == .cancellationPending ? .handedOff : .notInvoked
        }
        operation.pendingCancel = nil
        operation.phase = UUID()
        operation.invoked = false
        imageBeginOperation = operation
        let attempt = ImageBeginAttempt(begin: operation.begin, authority: authority, ticket: ticket,
                                        kind: .cancel, phase: operation.phase)
        do {
            #if DEBUG
            try await ownedImageBeforeSend?()
            #endif
            try await deliver(Data(frame.utf8), validateBeforeSend: nil, imageAttempt: attempt)
            #if DEBUG
            try await ownedImageAfterSend?()
            #endif
            wakeImageProgressWaiters()
            return .handedOff
        } catch {
            if var current = imageBeginOperation, current.authority == authority {
                current.flow.disconnected(); imageBeginOperation = current
            }
            wakeImageProgressWaiters()
            return ticket.retire() == .noEffect ? .notInvoked : .uncertain
        }
    }

    /// This uses the same actual socket path as other direct sends. It cannot mint authority,
    /// bypass the route gate, or infer host receipt from successful socket handoff.
    func sendImageBegin(_ begin: ImageUploadBegin, authority: ImageBeginAuthority,
                        ticket: ImageEffectTicket) async -> ImageBeginSendResult {
        let attempt = ImageBeginAttempt(begin: begin, authority: authority, ticket: ticket, kind: .begin, phase: UUID())
        do {
            let frame = try ImageUploadMessage.begin(begin).encodedFrame()
            #if DEBUG
            try await ownedImageBeforeSend?()
            #endif
            try await deliver(Data(frame.utf8), validateBeforeSend: nil, imageAttempt: attempt)
            #if DEBUG
            try await ownedImageAfterSend?()
            #endif
            return .handedOff
        } catch {
            // Only the operation this attempt created (same phase); never an earlier one.
            if var current = imageBeginOperation, current.authority == authority, current.phase == attempt.phase {
                current.flow.disconnected(); imageBeginOperation = current
            }
            return ticket.retire() == .noEffect ? .notInvoked : .uncertain
        }
    }

    /// Stage one already-read chunk. The flow changes phase before the send but cannot accept
    /// an acknowledgement until the final socket boundary marks that phase invoked.
    func sendImageChunk(_ data: Data, authority: ImageBeginAuthority,
                        ticket: ImageEffectTicket) async -> ImageBeginSendResult {
        guard var operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else {
            _ = ticket.retire(); return .notInvoked
        }
        guard let message = operation.flow.supplyChunk(data, requestID: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(), now: ProcessInfo.processInfo.systemUptime),
              let frame = try? message.encodedFrame() else {
            imageBeginOperation = operation; _ = ticket.retire(); return .notInvoked
        }
        operation.phase = UUID()
        operation.invoked = false
        imageBeginOperation = operation
        let attempt = ImageBeginAttempt(begin: operation.begin, authority: authority, ticket: ticket,
                                        kind: .chunk, phase: operation.phase)
        do {
            #if DEBUG
            try await ownedImageBeforeSend?()
            #endif
            try await deliver(Data(frame.utf8), validateBeforeSend: nil, imageAttempt: attempt)
            return .handedOff
        } catch {
            if var current = imageBeginOperation, current.authority == authority {
                current.flow.disconnected(); imageBeginOperation = current
            }
            return ticket.retire() == .noEffect ? .notInvoked : .uncertain
        }
    }

    /// Only the completion generated by the correlated final chunk acknowledgement can enter.
    func sendImageComplete(authority: ImageBeginAuthority, ticket: ImageEffectTicket) async -> ImageBeginSendResult {
        guard let operation = imageBeginOperation, operation.authority == authority, !operation.invoked,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority,
              let message = operation.pendingComplete, let frame = try? message.encodedFrame() else {
            _ = ticket.retire(); return .notInvoked
        }
        let attempt = ImageBeginAttempt(begin: operation.begin, authority: authority, ticket: ticket,
                                        kind: .complete, phase: operation.phase)
        do {
            #if DEBUG
            try await ownedImageBeforeSend?()
            #endif
            try await deliver(Data(frame.utf8), validateBeforeSend: nil, imageAttempt: attempt)
            return .handedOff
        } catch {
            if var current = imageBeginOperation, current.authority == authority {
                current.flow.disconnected(); imageBeginOperation = current
            }
            return ticket.retire() == .noEffect ? .notInvoked : .uncertain
        }
    }

    /// The explicit caller chooses insertion; the staged artifact and binding stay actor-owned.
    func sendImageInsertion(authority: ImageBeginAuthority, ticket: ImageEffectTicket) async -> ImageBeginSendResult {
        guard var operation = imageBeginOperation, operation.authority == authority,
              imageBeginAuthority(for: operation.begin, machineKey: authority.machineKey) == authority else {
            _ = ticket.retire(); return .notInvoked
        }
        guard let message = operation.flow.addToDraft(requestID: UUID().uuidString.lowercased(),
            timestamp: WireTimestamp.string(), now: ProcessInfo.processInfo.systemUptime),
              let frame = try? message.encodedFrame() else {
            imageBeginOperation = operation; _ = ticket.retire(); return .notInvoked
        }
        operation.phase = UUID()
        operation.invoked = false
        imageBeginOperation = operation
        let attempt = ImageBeginAttempt(begin: operation.begin, authority: authority, ticket: ticket,
                                        kind: .insert, phase: operation.phase)
        do {
            #if DEBUG
            try await ownedImageBeforeSend?()
            #endif
            try await deliver(Data(frame.utf8), validateBeforeSend: nil, imageAttempt: attempt)
            #if DEBUG
            try await ownedImageAfterSend?()
            #endif
            return .handedOff
        } catch {
            if var current = imageBeginOperation, current.authority == authority {
                current.flow.disconnected(); imageBeginOperation = current
            }
            return ticket.retire() == .noEffect ? .notInvoked : .uncertain
        }
    }

    private func enterImageAttempt(_ attempt: ImageBeginAttempt?) throws {
        guard let attempt else { return }
        guard let current = imageBeginAuthority(for: attempt.begin, machineKey: attempt.authority.machineKey),
              current == attempt.authority else { throw RelayFailure.closed }
        // As for a message: only under the key that this socket was admitted with.
        try identity.validateForSigning()
        switch attempt.kind {
        case .begin:
            guard imageBeginOperation == nil else { throw RelayFailure.state }
            let flow = try ImageUploadFlow(begin: attempt.begin, now: ProcessInfo.processInfo.systemUptime)
            guard attempt.ticket.enter() else { throw RelayFailure.closed }
            imageBeginOperation = ImageBeginOperation(begin: attempt.begin, authority: attempt.authority,
                flow: flow, phase: attempt.phase, invoked: true, pendingComplete: nil, pendingCancel: nil)
        case .chunk, .complete, .cancel, .insert:
            guard var operation = imageBeginOperation, operation.authority == attempt.authority,
                  operation.phase == attempt.phase, !operation.invoked else { throw RelayFailure.closed }
            operation.flow.tick(now: ProcessInfo.processInfo.systemUptime)
            imageBeginOperation = operation
            switch attempt.kind {
            case .chunk:
                guard case .awaitingChunkAck = operation.flow.status else { throw RelayFailure.closed }
            case .complete:
                guard case .awaitingResult = operation.flow.status, operation.pendingComplete != nil else { throw RelayFailure.closed }
            case .cancel:
                guard case .awaitingCancellation = operation.flow.status else { throw RelayFailure.closed }
            case .insert:
                guard case .awaitingInsertion = operation.flow.status else { throw RelayFailure.closed }
            case .begin: throw RelayFailure.state
            }
            guard attempt.ticket.enter() else { throw RelayFailure.closed }
            operation.invoked = true
            if case .complete = attempt.kind { operation.pendingComplete = nil }
            imageBeginOperation = operation
        }
    }

    private func validateProfileCapability(_ gate: ProfileSendGate) throws {
        guard gate.requiresSessionControls else { return }
        guard let hello = admittedHello,
              HubSupport.check(HubSupportAck(hello), needs: [HubCapability.sessionControls]).isSupported
        else { throw RelayFailure.closed }
    }

    private func deliver(_ data: Data, validateBeforeSend: (@Sendable () throws -> Void)?,
                         chatAttempt: ChatAttempt? = nil, imageAttempt: ImageBeginAttempt? = nil,
                         panePolicy: PaneTransportPolicy = .current,
                         requirePaneFamily: Bool = false,
                         chatMedia: Bool = false,
                         isRelayPong: Bool = false) async throws {
        if imageAttempt == nil {
            try validateOutgoingFrame(data, panePolicy: panePolicy, requirePaneFamily: requirePaneFamily,
                                      chatAttempt: chatAttempt, chatMedia: chatMedia)
        }
        guard let socket else { throw URLError(.notConnectedToInternet) }
        if configuration.relayPin != nil {
            guard relayChannel != nil, !relayClosing else { throw RelayFailure.closed }
            guard !data.isEmpty, data.count <= RelayCrypto.maxPlaintext else { throw RelayFailure.oversize }
            if chatMedia {
                guard relayQueueLength <= Self.relayQueueForMedia else { throw RelayFailure.closed }
                pendingRelayMedia += 1
            } else if isRelayPong {
                guard pendingRelayPongs < 64 else { throw RelayFailure.closed }
                pendingRelayPongs += 1
            } else {
                guard pendingSends < 64 else { throw RelayFailure.closed }
                pendingSends += 1
            }
            let prior = sendTail
            let job = Task {
                await prior?.value
                #if DEBUG
                await ownedBeforeRelayWrite?(data)
                #endif
                guard self.socket === socket, let channel = self.relayChannel else { throw RelayFailure.closed }
                try validateBeforeSend?()
                // Re-check outgoing frame policy right before sealing in case transport state changed while waiting.
                if imageAttempt == nil {
                    try validateOutgoingFrame(data, panePolicy: panePolicy, requirePaneFamily: requirePaneFamily,
                                              chatAttempt: chatAttempt, chatMedia: chatMedia)
                }
                // A stale local intent is not a failure of this replacement channel. Reject
                // before sealing consumes its sequence, outside the transport-failure catch.
                try validateChatOrigin(chatAttempt)
                try enterImageAttempt(imageAttempt)
                if let gate = chatAttempt?.profileGate {
                    do {
                        // Hold the revocable admission lock across capability check, relay seal,
                        // invocation mark, and non-blocking socket enqueue so a main-actor route
                        // switch cannot revoke the admission between check and send.
                        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                            do {
                                try gate.admissionToken.withActiveLock {
                                    try self.validateProfileCapability(gate)
                                    let frame = try channel.seal(data)
                                    chatAttempt?.invoked = true
                                    socket.send(.data(frame)) { error in
                                        if let error { continuation.resume(throwing: error) }
                                        else { continuation.resume() }
                                    }
                                }
                            } catch {
                                continuation.resume(throwing: error)
                            }
                        }
                    } catch {
                        if chatAttempt?.invoked == true {
                            channel.fail()
                            retireChatOrigin()
                            socket.cancel(with: .init(rawValue: 4400) ?? .policyViolation,
                                reason: Data("closed".utf8))
                        } else if channel.closed {
                            retireChatOrigin()
                            socket.cancel(with: .init(rawValue: 4400) ?? .policyViolation,
                                reason: Data("closed".utf8))
                        }
                        throw error
                    }
                } else {
                    let frame: Data
                    do { frame = try channel.seal(data) }
                    catch {
                        if channel.closed {
                            retireChatOrigin()
                            socket.cancel(with: .init(rawValue: 4400) ?? .policyViolation, reason: Data("closed".utf8))
                        }
                        throw error
                    }
                    do {
                        // No await separates the queue-time origin check, seal and invocation.
                        chatAttempt?.invoked = true
                        try await socket.send(.data(frame))
                    } catch {
                        channel.fail()
                        retireChatOrigin()
                        socket.cancel(with: .init(rawValue: 4400) ?? .policyViolation,
                            reason: Data("closed".utf8))
                        throw error
                    }
                }
            }
            sendTail = Task { _ = try? await job.value }
            defer {
                if chatMedia { pendingRelayMedia -= 1 }
                else if isRelayPong { pendingRelayPongs -= 1 }
                else { pendingSends -= 1 }
            }
            try await job.value
        } else {
            guard applicationAdmitted else { throw RelayFailure.closed }
            try validateBeforeSend?()
            try validateChatOrigin(chatAttempt)
            // The actor rechecks the concrete socket, key, binding and ticket at the last
            // synchronous boundary. A cancellation after entry is an uncertain effect.
            try enterImageAttempt(imageAttempt)
            if let gate = chatAttempt?.profileGate {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    do {
                        try gate.admissionToken.withActiveLock {
                            try self.validateProfileCapability(gate)
                            chatAttempt?.invoked = true
                            socket.send(.data(data)) { error in
                                if let error { continuation.resume(throwing: error) }
                                else { continuation.resume() }
                            }
                        }
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            } else {
                chatAttempt?.invoked = true
                try await socket.send(.data(data))
            }
        }
    }

    private func run() async {
        var attempt = 0
        while shouldRun && !Task.isCancelled {
            attempt += 1
            if configuration.relayPin == nil { _ = directParentHelloFence.reset() }
            transition(to: .connecting(attempt: attempt))
            do {
                try await connectAndReceive()
                // Capture before closeSocket clears the verified Hello and channel.
                let admittedRelayEpisode = hasHealthyAdmittedRelayEpisode
                closeSocket()
                if singleAttempt { shouldRun = false; return }
                if case .awaitingLocalApproval = state { return }
                if case .rejected = state { return }
                if configuration.directRetryPolicy == .recoveryProbe {
                    shouldRun = false
                    transition(to: .rejected(reason: "The recovery connection ended before admission."))
                    return
                }
                if admittedRelayEpisode { attempt = 0 }
            } catch {
                if !shouldRun || Task.isCancelled { return }
                if error is CancellationError && directDeadlineFailure == nil { return }
                let directFailure = directDeadlineFailure
                // closeSocket() below resets this; a socket lost after admission is not a login failure.
                let wasAdmitted = applicationAdmitted
                // Capture the health snapshot before closeSocket clears admission and channel.
                let admittedRelayEpisode = hasHealthyAdmittedRelayEpisode
                let authenticationStarted = directOpeningCompleted || pendingAuthentication != nil || authenticatedServerPublicKey != nil
                if configuration.relayPin != nil {
                    if let channel = relayChannel { eventHandler(.relayStreamEnded(clean: channel.peerEnded && !channel.failed)) }
                    retireChatOrigin()
                    socket?.cancel(with: .init(rawValue: 4400) ?? .policyViolation, reason: Data("closed".utf8))
                }
                closeSocket()
                if (error as? RemiConnectionError) == .structuredChatViolation {
                    shouldRun = false
                    transition(to: .rejected(reason: "The host sent an invalid structured chat frame."))
                    return
                }
                if (error as? RemiConnectionError) == .composerViolation {
                    shouldRun = false
                    transition(to: .rejected(reason: "The host sent a message result that this app cannot read."))
                    return
                }
                if (error as? RemiConnectionError) == .chatMediaViolation {
                    shouldRun = false
                    transition(to: .rejected(reason: "The host sent a chat image frame that this app cannot read."))
                    return
                }
                if let connectionError = error as? RemiConnectionError,
                   connectionError == .imageIngressViolation || connectionError == .paneFrameOversize {
                    shouldRun = false
                    transition(to: .rejected(
                        reason: "The incoming frame was oversized or its type could not be verified safely."
                    ))
                    return
                }
                // A TLS handshake that did not complete is retried on the same wss:// URL, like an
                // unreachable address; it is never a reason to try another transport.
                let secureRetry = configuration.secureTransport && directFailure == nil
                    && Self.isSecureNegotiationFailure(error)
                // Every failed attempt updates the note, so a later plain unreachability reads as such.
                if configuration.secureTransport { secureNegotiation.set(secureRetry) }
                if configuration.secureTransport, directFailure == nil,
                   let reason = Self.secureTransportRejectionDescription(error) {
                    // Trust, hostname and signed-admission failures are terminal for a secure
                    // profile: no retry, no fallback and no other transport (#1641).
                    shouldRun = false
                    transition(to: .rejected(reason: reason))
                    return
                }
                if configuration.relayPin == nil, let reason = Self.directPolicyRejectionDescription(error) {
                    // A local OS-policy refusal is terminal, not evidence that
                    // another transport may bypass the selected layer (#1583).
                    shouldRun = false
                    transition(to: .rejected(reason: reason))
                    return
                }
                if directFailure == .authentication || (configuration.relayPin == nil && configuration.directRetryPolicy != .runtime && authenticationStarted) {
                    shouldRun = false
                    transition(to: .rejected(reason: "The machine did not finish authentication. Check its terminal and retry this layer."))
                    return
                }
                if singleAttempt { shouldRun = false; transition(to: .rejected(reason: "The relay attempt ended.")); return }
                if configuration.directRetryPolicy == .recoveryProbe {
                    shouldRun = false
                    if configuration.relayPin == nil, directFailure == .unreachable || Self.isDirectReachabilityFailure(error) {
                        transition(to: .reachabilityFailed(attempt: attempt))
                    } else {
                        transition(to: .rejected(reason: "The recovery connection failed authentication or protocol validation."))
                    }
                    return
                }
                if configuration.relayPin != nil {
                    // RelayFailure and unenrolled pairing remain terminal. A transport or BYE
                    // close, including revocation, retries until subsequent refusals reach the cap.
                    // A transport error inside handle() is wrapped as RelayFailure.malformed (#1741).
                    let decision = Self.relayRetryDecision(enrolled: relayEnrolled, error: error,
                        healthyAdmittedEpisode: admittedRelayEpisode, attempt: attempt)
                    attempt = decision.attempt
                    if !decision.retry {
                        shouldRun = false
                        transition(to: .rejected(reason: "The relay connection closed. Pair again if this machine has not been saved."))
                        return
                    }
                }
                if configuration.relayPin == nil && !secureRetry && !Self.shouldRetryDirectFailure(
                    error: error, deadlineUnreachable: directFailure == .unreachable, wasAdmitted: wasAdmitted
                ) {
                    shouldRun = false
                    transition(to: .rejected(
                        reason: "The direct connection failed authentication or protocol validation."
                    ))
                    return
                }
                if configuration.relayPin == nil {
                    transition(to: .reachabilityFailed(attempt: attempt))
                    if configuration.directRetryPolicy != .runtime { shouldRun = false; return }
                }
            }

            guard shouldRun && !Task.isCancelled else { return }
            // Display value, not budget: a reset still displays the first retry as 1.
            let retryAttempt = max(1, attempt)
            let delay = Self.reconnectDelay(forAttempt: retryAttempt)
            transition(to: .retrying(attempt: retryAttempt, delaySeconds: delay))
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
        }
    }

    /// Snapshot only before closeSocket(): applicationAdmitted is set by the verified
    /// application hello_ack on the live encrypted channel. One-shot RPCs return earlier.
    private var hasHealthyAdmittedRelayEpisode: Bool {
        configuration.relayPin != nil && applicationHello && ready && applicationAdmitted
            && relayChannel != nil && socket != nil
            && relayAdmittedAt.map { $0.duration(to: .now) >= Self.relayHealthyEpisode } == true
    }

    private func connectAndReceive() async throws {
        if let pin = configuration.relayPin {
            try await connectRelayAndReceive(pin)
            return
        }
        pendingAuthentication = nil
        directDeadlineFailure = nil
        // Checked before any socket exists: a secure profile never dials plain `ws://`.
        if configuration.secureTransport, configuration.url.scheme?.lowercased() != "wss" {
            throw RemiConnectionError.insecureTransport
        }
        let task = session.webSocketTask(with: configuration.url)
        task.maximumMessageSize = Self.directMaximumMessageSize
        retireChatOrigin()
        socket = task
        armDirectDeadline(task, after: configuration.directConnectTimeout, opening: true)
        task.resume()
        initialDirectHelloPending = true
        try await sendHello(on: task)
        directOpeningCompleted = true
        let authenticationDeadline = ContinuousClock.now.advanced(by: configuration.directAuthenticationTimeout)
        directAuthenticationDeadline = authenticationDeadline
        armDirectDeadline(task, until: authenticationDeadline, opening: false)

        while shouldRun && !Task.isCancelled {
            let message = try await task.receive()
            switch message {
            case .string(let text):
                guard socket === task else { throw RelayFailure.closed }
                if configuration.relayPin == nil, text.utf8.count > Self.directMaximumMessageSize {
                    throw RemiConnectionError.imageIngressViolation
                }
                // Scan the text frame's UTF-8 view before copying into Data so oversized image
                // and pane frames are rejected without a wholesale Data copy (#1313).
                let inboundClass = try Self.mapPreflight {
                    try ImageIngressPreflight.classifyInbound(text, chatMediaEnabled: configuration.advertiseChatMedia)
                }
                let data = Data(text.utf8)
                try await handle(data, on: task, preclassified: inboundClass)
            case .data(let value):
                try await handle(value, on: task)
            @unknown default:
                throw RemiConnectionError.nonTextFrame
            }
            // An explicit pairing retry closes this socket without rejecting
            // the machine. Return to the bounded retry loop; do not classify
            // our own cancelled receive as an authentication failure.
            if socket !== task { return }
        }
    }

    private static func mapPreflight(
        _ body: () throws -> ImageIngressPreflight.InboundClass
    ) throws -> ImageIngressPreflight.InboundClass {
        do {
            return try body()
        } catch let error as WireFrameError {
            switch error {
            case .oversize, .malformedJSON:
                throw RemiConnectionError.imageIngressViolation
            case .invalid(let reason) where reason == "structured_chat":
                throw RemiConnectionError.structuredChatViolation
            case .invalid(let reason) where reason == "composer":
                throw RemiConnectionError.composerViolation
            case .invalid(let reason) where reason == "chat_media":
                throw RemiConnectionError.chatMediaViolation
            case .invalid(let reason) where reason == "pane_oversize":
                throw RemiConnectionError.paneFrameOversize
            case .invalid:
                throw error
            }
        }
    }

    private func handle(
        _ data: Data,
        on task: URLSessionWebSocketTask,
        preclassified: ImageIngressPreflight.InboundClass? = nil
    ) async throws {
        guard socket === task else { throw RelayFailure.closed }
        if configuration.relayPin == nil, data.count > Self.directMaximumMessageSize {
            throw RemiConnectionError.imageIngressViolation
        }
        // Refuse oversized (> 65,536 B) image and pane frames before any field allocation or
        // structured decoding, and route <= 65,536 B image frames straight to the strict codec.
        let inboundClass: ImageIngressPreflight.InboundClass
        if let preclassified {
            inboundClass = preclassified
        } else {
            inboundClass = try Self.mapPreflight {
                try ImageIngressPreflight.classifyInbound(data, chatMediaEnabled: configuration.advertiseChatMedia)
            }
        }
        if configuration.terminalOnly {
            guard inboundClass != .structuredChat, inboundClass != .composer else { return }
            if case .image = inboundClass { return }
            guard Self.isTerminalOnlyFrame(try decoder.decode(Envelope.self, from: data).type, outgoing: false) else { return }
        }
        if inboundClass == .structuredChat {
            guard applicationAdmitted, let generation = structuredChatGeneration,
                  let frame = try? StructuredChatFrame.decode(data), case .result(let result) = frame else {
                throw RemiConnectionError.structuredChatViolation
            }
            eventHandler(.structuredChatResult(result, generation: generation))
            return
        }
        if inboundClass == .composer {
            guard applicationAdmitted, let origin = boardSocketID else {
                throw RemiConnectionError.composerViolation
            }
            if let frame = try? ComposerFrame.decode(data), case .result(let result) = frame {
                eventHandler(.composerResult(result, socket: origin))
            } else if let frame = try? ComposerClearFrame.decode(data), case .result(let result) = frame {
                eventHandler(.composerClearResult(result, socket: origin))
            } else {
                throw RemiConnectionError.composerViolation
            }
            return
        }
        if inboundClass == .chatMedia {
            guard applicationAdmitted else {
                if configuration.relayPin != nil, relayChannel != nil {
                    try relayHelloBuffer.append(data)
                    return
                }
                throw RemiConnectionError.authentication("Application frame before verified hello")
            }
            guard let origin = boardSocketID,
                  let message = try? ChatMediaMessage.decode(data),
                  message.isResponse
            else {
                throw RemiConnectionError.chatMediaViolation
            }
            eventHandler(.chatMedia(message, socket: origin))
            return
        }
        if case .image(let imageType) = inboundClass {
            guard applicationAdmitted else {
                if configuration.relayPin != nil, relayChannel != nil {
                    try relayHelloBuffer.append(data)
                    return
                }
                throw RemiConnectionError.authentication("Application frame before verified hello")
            }
            try handleImageReply(type: imageType, data: data)
            return
        }
        let envelope = try decoder.decode(Envelope.self, from: data)
        if ImageIngressPreflight.isStructuredChatType(envelope.type) { throw RemiConnectionError.structuredChatViolation }
        if configuration.advertiseChatMedia, ImageIngressPreflight.isChatMediaType(envelope.type) {
            throw RemiConnectionError.chatMediaViolation
        }
        if configuration.relayPin != nil && ["auth_challenge", "auth_result", "raw_pty_output", "terminal_resize"].contains(envelope.type) {
            throw RelayFailure.type
        }
        // The source daemon receipts Hello before sending its asynchronous
        // hello_ack. Receipts convey no authority or application outcome.
        if envelope.type == "ack" { return }
        // #1561: child domain traffic is visible in the Store. No application
        // frame may reach it before hello verifies the authenticated machine.
        if !["auth_challenge", "auth_result", "hello_ack", "ping", "error"].contains(envelope.type),
           !applicationAdmitted {
            if configuration.relayPin != nil, relayChannel != nil {
                try relayHelloBuffer.append(data)
                return
            }
            throw RemiConnectionError.authentication("Application frame before verified hello")
        }
        switch envelope.type {
        case "auth_challenge":
            guard !applicationAdmitted, pendingAuthentication == nil,
                  authenticatedServerPublicKey == nil else { throw AuthenticationHandshakeError.malformedChallenge }
            let challenge = try decoder.decode(AuthChallengeMessage.self, from: data)
            if let expected = configuration.expectedServerFingerprint,
               challenge.serverFingerprint != expected {
                shouldRun = false
                closeSocket()
                transition(to: .rejected(reason: configuration.directRetryPolicy == .recoveryProbe
                    ? "The endpoint fingerprint does not match the saved machine identity."
                    : "The daemon fingerprint does not match the scanned pairing code."))
                return
            }
            if let expected = configuration.expectedServerPublicKey ?? learnedDirectServerPublicKey,
               challenge.serverPublicKey != expected {
                shouldRun = false
                closeSocket()
                transition(to: .rejected(reason: configuration.secureTransport
                    ? Self.secureKeyMismatchDescription
                    : configuration.directRetryPolicy == .recoveryProbe
                    ? "The endpoint public key does not match the saved machine identity."
                    : "The daemon public key does not match the scanned pairing code."))
                return
            }
            let authenticationDeadline = try currentDirectAuthenticationDeadline()
            transition(to: .authenticating(serverFingerprint: challenge.serverFingerprint))
            #if DEBUG
            if childSigningFence != nil { try await ownedBeforeChildSignature?() }
            #endif
            let makeResponse = {
                try AuthenticationHandshake.response(
                    to: challenge,
                    identity: self.identity,
                    expectedServerPublicKey: self.configuration.expectedServerPublicKey ?? self.learnedDirectServerPublicKey,
                    pairingNonce: self.configuration.pairingNonce,
                    pairingLabel: self.configuration.pairingLabel
                )
            }
            let signUnderParentAdmission = {
                if let (parent, epoch) = self.childParentAdmission {
                    return try parent.withAdmission(epoch, makeResponse)
                }
                return try makeResponse()
            }
            let (response, pending) = try childSigningFence.map { try $0.withSigning(signUnderParentAdmission) } ?? signUnderParentAdmission()
            pendingAuthentication = pending
            _ = try currentDirectAuthenticationDeadline()
            armDirectDeadline(task, until: authenticationDeadline, opening: false)
            try await task.send(.data(encoder.encode(response)))
        case "auth_result":
            guard !applicationAdmitted, pendingAuthentication != nil else {
                throw AuthenticationHandshakeError.missingPendingChallenge
            }
            _ = try currentDirectAuthenticationDeadline()
            let result = try decoder.decode(AuthResultMessage.self, from: data)
            guard result.success else {
                pendingAuthentication = nil
                closeSocket()
                if result.error == "UNKNOWN_KEY", configuration.directRetryPolicy != .coordinatedPairing {
                    shouldRun = false
                    transition(to: .awaitingLocalApproval(fingerprint: identity.fingerprint))
                    return
                }
                if configuration.directRetryPolicy != .recoveryProbe, Self.shouldRetryAuthentication(result.error) {
                    authenticationRetryHandler(result.error ?? "AUTH_STORE_ERROR")
                    closeSocket()
                    return
                }
                shouldRun = false
                transition(to: .rejected(reason: Self.authenticationDescription(result.error)))
                return
            }
            try AuthenticationHandshake.verify(result, pending: pendingAuthentication)
            _ = try currentDirectAuthenticationDeadline()
            authenticatedServerPublicKey = pendingAuthentication?.serverPublicKey
            pendingAuthentication = nil
            directAuthenticationDeadline = nil
            guard acceptMachineIdentity(descriptor: nil) else { return }
            armDirectDeadline(task, after: configuration.directHelloTimeout, opening: false)
            try await sendHello(on: task)
        case "hello_ack":
            guard pendingAuthentication == nil else { throw AuthenticationHandshakeError.missingPendingChallenge }
            if configuration.relayPin == nil,
               configuration.expectedServerPublicKey != nil || configuration.expectedServerFingerprint != nil || learnedDirectServerPublicKey != nil {
                guard authenticatedServerPublicKey != nil else { throw AuthenticationHandshakeError.missingPendingChallenge }
            }
            // A secure profile is admitted only by a signed Hello on this socket (#1641): never
            // by an unauthenticated daemon, and never before authentication completes.
            if configuration.secureTransport, authenticatedServerPublicKey == nil {
                throw RemiConnectionError.unsignedSecureHello
            }
            initialDirectHelloPending = false
            let message = try decoder.decode(HelloAckMessage.self, from: SessionContextUsage.checkedFrame(data))
            // Legacy machine Hellos can name the machine's own session. Only a different,
            // explicitly requested session on an admitted channel is a structured child.
            if configuration.relayPin != nil, applicationAdmitted,
               let child = try Self.relayChildStructuredAttachment(
                   from: message,
                   parentSessionID: admittedHello?.sessionId,
                   requestedChildren: relayStructuredChatChildren,
                   acceptIdentity: { acceptMachineIdentity(descriptor: $0) }
               ) {
                publishStructuredAttachment(child.sessionID, child.attachment)
                publishComposerAttachment(child.sessionID, ComposerAttachment(message))
                publishChatMediaSession(child.sessionID, message)
                eventHandler(.sessionControls(sessionID: child.sessionID, controls: message.controls))
                eventHandler(.sessionContextUsage(sessionID: child.sessionID, usage: message.contextUsage))
                return
            }
            guard acceptMachineIdentity(descriptor: message.machine) else { return }
            if configuration.relayPin == nil, let authenticatedServerPublicKey {
                learnedDirectServerPublicKey = authenticatedServerPublicKey.base64EncodedString()
            }
            applicationAdmitted = true
            secureNegotiation.set(false)
            if configuration.relayPin != nil, relayAdmittedAt == nil { relayAdmittedAt = .now }
            directDeadline?.cancel()
            directDeadline = nil
            relayDeadline?.cancel()
            relayDeadline = nil
            let authority = configuration.relayPin.flatMap { try? RelayCrypto.unb64($0.machinePublicKey) }
                ?? authenticatedServerPublicKey
            if configuration.relayPin == nil { _ = directParentHelloFence.observeHello(authority) }
            relayChatAcceptanceSessions.removeAll()
            relayKillRequests.removeAll()
            chatSocketID = UUID()
            chatSocketAuthenticated = authority != nil
            let newSocket = boardSocketID == nil
            if newSocket { boardSocketID = UUID() }
            admittedHello = message
            transition(to: .connected(sessionId: message.sessionId))
            if LegacyComposer.sendsStructured(message.harness), let session = message.sessionId { knownCodexSessions.insert(session) }
            eventHandler(.hello(message, authorityPublicKey: authority))
            admitComposer(message, newSocket: newSocket)
            if let sessionID = message.sessionId, message.attachState == "attached" {
                eventHandler(.sessionContextUsage(sessionID: sessionID, usage: message.contextUsage))
            }
            admitChatMedia(message, authority: authority, newSocket: newSocket)
            if authority != nil {
                if structuredChatGeneration == nil {
                    let generation = UUID()
                    structuredChatGeneration = generation
                    eventHandler(.structuredChatAdmission(generation, reconnect: structuredChatReconnectID))
                    structuredChatReconnectID = nil
                }
                if configuration.relayPin == nil, let session = message.sessionId {
                    for previous in Array(structuredChatAttachments.keys) where previous != session {
                        publishStructuredAttachment(previous, nil)
                    }
                    publishStructuredAttachment(session, StructuredChatAttachment(message))
                }
            }
            for buffered in relayHelloBuffer.drain() {
                guard applicationAdmitted, socket === task else { throw RelayFailure.closed }
                try await handle(buffered, on: task)
            }
        case "ping":
            let ping = try decoder.decode(PingMessage.self, from: data)
            #if DEBUG
            if ownedPongsToLose > 0 { ownedPongsToLose -= 1; break }
            #endif
            let pong = PongMessage(
                id: UUID().uuidString.lowercased(),
                timestamp: Date().ISO8601Format(),
                pingId: ping.id
            )
            if configuration.relayPin != nil {
                try await deliver(try encoder.encode(pong), validateBeforeSend: nil, isRelayPong: chatMediaGate != nil)
            } else {
                try await task.send(.data(encoder.encode(pong)))
            }
        case "hub_status":
            // A census is meaningful only after a signed sessionless Hello. The store
            // separately scopes This Mac facts to the current direct root and probe pin.
            if chatSocketAuthenticated, admittedHello?.isSessionlessHub == true,
               let status = try? decoder.decode(LocalHubStatus.self, from: data) {
                eventHandler(.hubStatus(status))
            }
        case "config_read_response":
            if isHubConfigSocket, let response = try? decoder.decode(HubConfigReadResponse.self, from: data) {
                eventHandler(.hubConfigRead(response))
            }
        case "config_write_response":
            if isHubConfigSocket, let response = try? decoder.decode(HubConfigWriteResponse.self, from: data) {
                eventHandler(.hubConfigWrite(response))
            }
        case "session_list_response":
            let message = try decoder.decode(SessionListResponse.self, from: SessionContextUsage.checkedFrame(data))
            guard acceptMachineIdentity(descriptor: message.machine, sessions: message.sessions) else { return }
            if configuration.relayPin != nil, chatSocketAuthenticated {
                relayChatAcceptanceSessions = Set(message.sessions.compactMap { session in
                    guard session.chatAcceptance == true, session.source == "daemon",
                          session.canAttach == true else { return nil }
                    return Data(session.sessionId.utf8)
                })
            }
            knownCodexSessions.formUnion(message.sessions.filter { $0.source == "daemon" && LegacyComposer.sendsStructured($0.harness) }.map(\.sessionId))
            for (sessionID, current) in structuredChatAttachments {
                var refreshed = current
                refreshed.update(from: message.sessions.first { $0.sessionId == sessionID })
                if refreshed != current { publishStructuredAttachment(sessionID, refreshed) }
            }
            for (sessionID, current) in composerAttachments {
                var refreshed = current
                refreshed.update(from: message.sessions.first { $0.sessionId == sessionID })
                if refreshed != current { publishComposerAttachment(sessionID, refreshed) }
            }
            eventHandler(.sessions(message))
        case "image_upload_accepted", "image_upload_chunk_ack", "image_upload_result",
            "image_upload_cancel_result", "image_upload_refused", "image_insert_result":
            try handleImageReply(type: envelope.type, data: data)
        case "compact_result", "handoff_brief_result":
            if applicationAdmitted, let socket = boardSocketID,
               let result = try? SessionActionResult.decode(data) {
                eventHandler(.sessionActionResult(result, socket: socket))
            }
        case "session_controls_update_result":
            if applicationAdmitted, let socket = boardSocketID,
               let result = try? SessionControlsUpdateResult.decode(data) {
                eventHandler(.sessionControlsUpdateResult(result, socket: socket))
            }
        case "question":
            eventHandler(.question(try decoder.decode(QuestionMessage.self, from: data)))
        case "question_resolved":
            eventHandler(.questionResolved(try decoder.decode(QuestionResolvedMessage.self, from: data)))
        case "question_snapshot":
            eventHandler(.questionSnapshot(try decoder.decode(QuestionSnapshotMessage.self, from: data)))
        case "transcript_content":
            eventHandler(.transcript(try decoder.decode(TranscriptContentMessage.self, from: data)))
        case "transcript_load_complete":
            eventHandler(.transcriptComplete(
                try decoder.decode(TranscriptLoadCompleteMessage.self, from: data)
            ))
        case "session_views":
            eventHandler(.sessionViews(try decoder.decode(SessionViewsMessage.self, from: data)))
        case "recent_repositories_response":
            eventHandler(.recentRepositories(
                try decoder.decode(RecentRepositoriesResponseMessage.self, from: data)
            ))
        case "create_session_response":
            eventHandler(.createSessionResponse(
                try decoder.decode(CreateSessionResponseMessage.self, from: data)
            ))
        case "session_profiles_response":
            eventHandler(.sessionProfiles(
                try decoder.decode(SessionProfilesResponseMessage.self, from: data)
            ))
        case "session_choices_response":
            if let response = SessionChoicesResponseMessage.decode(from: data) {
                eventHandler(.sessionChoices(response))
            } else if let requestID = SessionChoicesResponseMessage.unreadableRequestID(from: data) {
                eventHandler(.sessionChoicesUnreadable(requestID: requestID))
            } else {
                eventHandler(.unsupported(type: envelope.type))
            }
        case "profile_status_response", "profile_settings_response", "profile_guide_response":
            if let reply = ProfileStatusReply.decode(type: envelope.type, from: data) {
                eventHandler(.profileStatus(reply))
            } else {
                eventHandler(.unsupported(type: envelope.type))
            }
        case "profile_usage_response", "profile_usage_update":
            if let reply = RemiInboundEvent.decodeProfileUsage(type: envelope.type, from: data) {
                eventHandler(reply)
            }
        case "resume_session_response":
            eventHandler(.resumeSessionResponse(
                try decoder.decode(ResumeSessionResponseMessage.self, from: data)
            ))
        case "kill_session_response":
            let response = try decoder.decode(KillSessionResponseMessage.self, from: data)
            if let sessionID = relayKillRequests.removeValue(forKey: response.requestId), response.success {
                relayChatAcceptanceSessions.remove(sessionID)
                retireAttachments(String(decoding: sessionID, as: UTF8.self))
            }
            eventHandler(.killSessionResponse(response))
        case "session_update":
            let message = try decoder.decode(SessionUpdateMessage.self, from: data)
            if message.session.endedAt != nil { retireAttachments(message.session.id) }
            eventHandler(.sessionUpdate(message))
        case "session_rotated":
            let message: SessionRotatedMessage
            do {
                message = try decoder.decode(SessionRotatedMessage.self, from: data)
            } catch where chatMediaGate == nil {
                // Older media-disabled clients ignored this frame. Only a valid rotation can
                // invalidate session actions on those connections.
                return
            }
            eventHandler(.sessionRotated(message))
            publishComposerAttachment(message.sessionId, nil)
        case "detach_session_ack":
            let message = try decoder.decode(DetachSessionAckMessage.self, from: data)
            if message.success { retireAttachments(message.sessionId) }
            eventHandler(.detachSessionAck(message))
        case "remi_status":
            eventHandler(.remiStatus(try decoder.decode(RemiStatusMessage.self, from: data)))
        case "error":
            let message = try decoder.decode(ErrorMessage.self, from: data)
            // Direct Hello also supports auth-disabled hubs. An authenticated hub
            // refuses that first Hello during its challenge; keep real errors visible (#1242).
            if initialDirectHelloPending, message.code == "AUTH_REQUIRED",
               pendingAuthentication != nil, configuration.relayPin == nil {
                initialDirectHelloPending = false
                return
            }
            guard applicationAdmitted else { throw RemiConnectionError.malformedMessage }
            if configuration.relayPin != nil, chatSocketAuthenticated, message.code == "SESSION_NOT_FOUND",
               case .string(let sessionID)? = message.details?["sessionId"] {
                relayChatAcceptanceSessions.remove(Data(sessionID.utf8))
                retireAttachments(sessionID)
            }
            if case .string(let requestID)? = message.details?["requestId"] {
                relayKillRequests[requestID] = nil
            }
            if message.code == "SESSION_ENDED", let sessionID = admittedHello?.sessionId {
                retireAttachments(sessionID)
            }
            eventHandler(.error(message, chatOrigin: chatSocketAuthenticated ? chatSocketID : nil,
                                boardOrigin: boardSocketID))
        case "user_input_result":
            let result = try decoder.decode(UserInputResultMessage.self, from: data)
            guard applicationAdmitted else { throw RemiConnectionError.malformedMessage }
            // An outcome this app does not know is never read as acceptance.
            if result.outcome == UserInputResultMessage.accepted {
                eventHandler(.userInputResult(result, chatOrigin: chatSocketAuthenticated ? chatSocketID : nil))
            } else {
                eventHandler(.unsupported(type: envelope.type))
            }
        case "subagent_session_state":
            let message = try decoder.decode(SubagentSessionStateMessage.self, from: data)
            guard applicationAdmitted else { throw RemiConnectionError.malformedMessage }
            eventHandler(.subagentSessionState(message))
        case "subagent_control_result":
            let message = try decoder.decode(SubagentControlResultMessage.self, from: data)
            guard applicationAdmitted else { throw RemiConnectionError.malformedMessage }
            eventHandler(.subagentControlResult(message, chatOrigin: signedBoardOrigin()))
        case "subagent_attention":
            let message = try decoder.decode(SubagentAttentionMessage.self, from: data)
            guard applicationAdmitted else { throw RemiConnectionError.malformedMessage }
            eventHandler(.subagentAttention(message))
        case "answer_result":
            let result = try decoder.decode(AnswerResultMessage.self, from: data)
            guard AnswerResultWireOutcome(rawValue: result.outcome) != nil else { throw RelayFailure.malformed }
            if let pending = rpcWaiters[result.requestId], case .answer(let session, let question) = pending.expected,
               Data(result.sessionId.utf8) == Data(session.utf8), Data(result.questionId.utf8) == Data(question.utf8) {
                finishRPC(result.requestId, result: .success(.answer(result)))
            }
            eventHandler(.answerResult(result))
        case "notification_host_response":
            guard configuration.relayPin == nil, applicationAdmitted else { throw RelayFailure.malformed }
            let result = try NotificationHostResponse.decode(data)
            if let pending = rpcWaiters[result.requestId], case .notificationHost = pending.expected {
                finishRPC(result.requestId, result: .success(.notificationHost(result)))
            }
        case "secure_push_register_response", "secure_push_unregister_response":
            let result = try RelayPushResponse.decode(data)
            if let pending = rpcWaiters[result.requestId], case .push(let type, let version) = pending.expected,
               result.type == type, !result.success || result.keyVersion == version {
                finishRPC(result.requestId, result: .success(.push(result)))
            }
            eventHandler(.pushRegistration(result))
        case "session_terminal_opened", "session_terminal_snapshot", "session_terminal_unchanged",
            "session_terminal_closed", "session_terminal_refused", "session_terminal_styled_snapshot",
            "session_terminal_history_page", "session_terminal_input_result":
            // The same carrier and admission checks apply to requests and responses.
            if terminalCarrierBlock(terminalPolicy) == nil, let message = try? TerminalViewMessage.decode(data),
               admitsTerminalExtension(message) {
                eventHandler(.terminalView(message))
            } else {
                eventHandler(.unsupported(type: envelope.type))
            }
        case "file_fetch_accepted", "file_fetch_chunk", "file_fetch_result", "file_fetch_cancel_result",
            "file_fetch_refused":
            if configuration.relayPin == nil, let message = try? FileFetchMessage.decode(data) {
                eventHandler(.fileFetch(message))
            } else {
                eventHandler(.unsupported(type: envelope.type))
            }
        default:
            eventHandler(.unsupported(type: envelope.type))
        }
    }

    private func handleImageReply(type: String, data: Data) throws {
        switch type {
        case "image_upload_accepted", "image_upload_chunk_ack", "image_upload_result",
            "image_upload_cancel_result", "image_upload_refused":
            guard var operation = imageBeginOperation, operation.invoked,
                  imageBeginAuthority(for: operation.begin, machineKey: operation.authority.machineKey) == operation.authority else {
                eventHandler(.unsupported(type: type)); return
            }
            let message = try ImageUploadMessage.decode(data)
            let actions = operation.flow.receive(message, now: ProcessInfo.processInfo.systemUptime,
                nextID: { UUID().uuidString.lowercased() }, timestamp: WireTimestamp.string())
            for action in actions {
                if case .send(let frame) = action {
                    switch frame {
                    case .complete:
                        operation.pendingComplete = frame
                        operation.phase = UUID()
                        operation.invoked = false
                    case .cancel:
                        operation.pendingCancel = frame
                        operation.phase = UUID()
                        operation.invoked = false
                    default:
                        break
                    }
                }
            }
            imageBeginOperation = operation
            wakeImageProgressWaiters()
        case "image_insert_result":
            guard var operation = imageBeginOperation, operation.invoked,
                  imageBeginAuthority(for: operation.begin, machineKey: operation.authority.machineKey) == operation.authority else {
                eventHandler(.unsupported(type: type)); return
            }
            let message = try ImageInsertionMessage.decode(data)
            operation.flow.receiveInsertion(message, now: ProcessInfo.processInfo.systemUptime)
            imageBeginOperation = operation
            wakeImageProgressWaiters()
        default:
            eventHandler(.unsupported(type: type))
        }
    }

    /// What every Hello asks for: `chat_acceptance` (#1818) and `subagent_board` (M2, the Board's
    /// delegated-worker messages and attributed transcript rows, on every route; a takeover itself
    /// still needs a signed direct route), plus `native_image_ingress` where the app may carry images.
    static func helloCapabilities(
        advertiseNativeImages: Bool,
        advertiseChatMedia: Bool = false,
        terminalOnly: Bool = false
    ) -> [String] {
        guard !terminalOnly else { return [] }
        var capabilities = [
            HubCapability.chatAcceptance.rawValue,
            SubagentBoard.capability,
            HubCapability.sessionControls.rawValue,
            HubCapability.sessionContextUsage.rawValue,
        ]
        if advertiseNativeImages { capabilities.append(PaneTransportPolicy.nativeImageIngressCapability) }
        if advertiseChatMedia { capabilities.append(HubCapability.chatMedia.rawValue) }
        return capabilities
    }

    private var advertisesChatMedia: Bool {
        configuration.advertiseChatMedia
    }

    /// `native_image_ingress` (#1313) says that this is a native caller, whose images need the owner's
    /// `[daemon.panes].native_images`. The hub tells it to the children it opens, and takes no image on
    /// a relay channel whose child was told otherwise, so every Hello of a channel says the same.
    private var advertisesNativeImages: Bool {
        #if DEBUG
        if ownedImageFixture { return true }
        #endif
        if configuration.relayPin != nil { return imageTransportPolicy.relayImages }
        return configuration.secureTransport && imageTransportPolicy.directImages
    }

    /// The first Hello of a socket fixes the hub's part of the path rule. On a direct connection every
    /// Hello that names a session is that session's own.
    private func admitComposer(_ message: HelloAckMessage, newSocket: Bool) {
        guard let boardSocketID else { return }
        let relay = configuration.relayPin != nil
        if newSocket {
            let hub = relay ? HubSupportAck(message) : nil
            composerPaths = ComposerPaths(route: relay ? .relay : .direct, hub: hub)
            eventHandler(.composerAdmission(socket: boardSocketID, hub: hub, reconnect: structuredChatReconnectID))
        }
        guard !relay, let session = message.sessionId else { return }
        for previous in Array(composerAttachments.keys) where previous != session {
            publishComposerAttachment(previous, nil)
        }
        publishComposerAttachment(session, ComposerAttachment(message))
    }

    private func admitChatMedia(_ message: HelloAckMessage, authority: Data?, newSocket: Bool) {
        guard configuration.advertiseChatMedia, let boardSocketID else { return }
        let relay = configuration.relayPin != nil
        if newSocket {
            let hub = relay ? HubSupportAck(message) : nil
            chatMediaHubSupported = !relay || hub.map { HubSupport.check($0, needs: [.chatMedia]).isSupported } == true
            eventHandler(.chatMediaAdmission(socket: boardSocketID, isRelay: relay, hub: hub, authorityKey: authority))
        }
        guard !relay, let session = message.sessionId else { return }
        for previous in Array(chatMediaSessions) where previous != session {
            chatMediaSessions.remove(previous)
            eventHandler(.chatMediaSession(sessionID: previous, ack: nil, binding: nil, attachState: nil, socket: boardSocketID))
        }
        publishChatMediaSession(session, message)
    }

    private func publishChatMediaSession(_ sessionID: String, _ message: HelloAckMessage) {
        guard configuration.advertiseChatMedia, let boardSocketID else { return }
        let ack = HubSupportAck(message)
        let supported = chatMediaHubSupported && HubSupport.check(ack, needs: [.chatMedia]).isSupported
        if supported {
            chatMediaSessions.insert(sessionID)
        } else {
            chatMediaSessions.remove(sessionID)
        }
        let binding: ChatMediaBinding? = message.harness.flatMap { harness in
            guard let harnessSessionId = message.harnessSessionId, !harnessSessionId.isEmpty else { return nil }
            return ChatMediaBinding(harness: harness, harnessSessionId: harnessSessionId)
        }
        eventHandler(.chatMediaSession(
            sessionID: sessionID,
            ack: ack,
            binding: binding,
            attachState: message.attachState,
            socket: boardSocketID
        ))
    }

    private func sendHello(on task: URLSessionWebSocketTask) async throws {
        let clientCapabilities = Self.helloCapabilities(
            advertiseNativeImages: advertisesNativeImages,
            advertiseChatMedia: advertisesChatMedia,
            terminalOnly: configuration.terminalOnly
        )
        let message = HelloMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            clientVersion: configuration.clientVersion,
            clientId: configuration.clientId,
            deviceId: configuration.deviceId,
            // Request chat_acceptance (#1818) and, where images may go, opt in to native_image_ingress.
            clientCapabilities: clientCapabilities
        )
        if configuration.relayPin != nil { try await send(message) }
        else { try await task.send(.data(encoder.encode(message))) }
    }

    private func retireChatOrigin() {
        chatSocketID = nil
        boardSocketID = nil
        chatSocketAuthenticated = false
        relayChatAcceptanceSessions.removeAll()
        relayKillRequests.removeAll()
        admittedHello = nil
        structuredChatGeneration = nil
        structuredChatAttachments.removeAll()
        composerPaths = nil
        composerAttachments.removeAll()
        chatMediaHubSupported = false
        chatMediaSessions.removeAll()
        knownCodexSessions.removeAll()
        relayStructuredChatChildren.removeAll()
        imageBeginOperation = nil
        wakeImageProgressWaiters()
    }

    private func closeSocket() {
        retireChatOrigin()
        if configuration.relayPin == nil, socket != nil { _ = directParentHelloFence.reset() }
        notificationAuthorityEpoch.replace()
        ready = false
        let waiting = readyWaiters; readyWaiters.removeAll()
        for waiter in waiting.values { waiter.resume(throwing: RelayFailure.closed) }
        for id in Array(rpcWaiters.keys) { finishRPC(id, result: .failure(RelayFailure.closed)) }
        pendingAuthentication = nil
        authenticatedServerPublicKey = nil
        applicationAdmitted = false
        relayAdmittedAt = nil
        relayHelloBuffer = RelayHelloBuffer()
        initialDirectHelloPending = false
        directOpeningCompleted = false
        relayDeadline?.cancel()
        relayDeadline = nil
        directDeadline?.cancel()
        directDeadline = nil
        directAuthenticationDeadline = nil
        directDeadlineFailure = nil
        relayHandshake?.abort()
        relayHandshake = nil
        relaySecret = nil
        relayChannel?.close()
        relayChannel = nil
        sendTail = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
    }

    /// A bad descriptor is an authentication failure, not an ordinary protocol event. In
    /// particular, it must not trigger direct-to-relay fallback or let a claimed name/id reach UI.
    private func acceptMachineIdentity(
        descriptor: MachineDescriptor?,
        sessions: [DiscoverableSession] = []
    ) -> Bool {
        let authority: Data?
        if let pin = configuration.relayPin {
            authority = try? RelayCrypto.unb64(pin.machinePublicKey)
        } else {
            authority = authenticatedServerPublicKey
        }
        do {
            try MachineIdentityVerifier.verify(
                descriptor: descriptor,
                sessions: sessions,
                authorityPublicKey: authority,
                expectedMachineID: configuration.expectedMachineID
            )
            return true
        } catch {
            shouldRun = false
            closeSocket()
            transition(to: .rejected(reason: "The machine identity did not match its authenticated key."))
            return false
        }
    }

    private func connectRelayAndReceive(_ pin: RelayMachinePin) async throws {
        guard let url = pin.clientURL else { throw RelayFailure.malformed }
        let machine = try RelayCrypto.unb64(pin.machinePublicKey)
        let room = RelayCrypto.room(machine)
        let task = session.webSocketTask(with: url)
        task.maximumMessageSize = RelayCrypto.maxFrame
        retireChatOrigin()
        socket = task
        relayClosing = false
        var phase = "nonce"
        let began = ContinuousClock.now
        armRelayDeadline(task, after: .seconds(30))
        task.resume()
        defer {
            relayDeadline?.cancel()
            relayHandshake?.abort()
        }
        while shouldRun && !Task.isCancelled {
            let frame = try await task.receive()
            guard socket === task else { throw RelayFailure.closed }
            if !relayEnrolled, let expiry = relayPairingExpiresAt,
               Date().timeIntervalSince1970 >= Double(expiry) { throw RelayFailure.expired }
            if let channel = relayChannel {
                guard case .data(let bytes) = frame else { channel.fail(); throw RelayFailure.type }
                guard let plaintext = try channel.open(bytes) else {
                    relayClosing = true
                    retireChatOrigin()
                    armRelayDeadline(task, after: .seconds(1))
                    try await sendRelayBye(on: task)
                    eventHandler(.relayStreamEnded(clean: !channel.failed))
                    task.cancel(with: .normalClosure, reason: Data("closed".utf8))
                    return
                }
                guard String(data: plaintext, encoding: .utf8) != nil else { throw RelayFailure.malformed }
                do { try await handle(plaintext, on: task) }
                catch RemiConnectionError.structuredChatViolation { throw RemiConnectionError.structuredChatViolation }
                catch RemiConnectionError.composerViolation { throw RemiConnectionError.composerViolation }
                catch RemiConnectionError.chatMediaViolation { throw RemiConnectionError.chatMediaViolation }
                catch { throw RelayFailure.malformed }
                continue
            }
            guard case .string(let text) = frame, text.utf8.count <= 512 else { throw RelayFailure.type }
            switch phase {
            case "nonce":
                guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                      object["t"] as? String == "nonce", let encoded = object["n"] as? String,
                      text == "{\"t\":\"nonce\",\"n\":\"\(encoded)\"}"
                else { throw RelayFailure.malformed }
                let nonce = try RelayCrypto.unb64(encoded)
                guard nonce.count == 32 else { throw RelayFailure.malformed }
                let input = try RelayCrypto.tuple(RelayCrypto.text("remi-relay-v2 admit client"), room, nonce)
                let signature = try identity.signature(for: input)
                var admit = "{\"t\":\"admit\",\"k\":\"\(RelayCrypto.b64(identity.publicKeyRaw))\",\"s\":\"\(RelayCrypto.b64(signature))\""
                if let secret = relaySecret {
                    let ticket = Data(HMAC<SHA256>.authenticationCode(for: RelayCrypto.text("remi-relay-v2 admit"), using: SymmetricKey(data: secret)))
                    admit += ",\"a\":\"\(RelayCrypto.b64(ticket))\""
                }
                try await task.send(.string(admit + "}"))
                phase = "admitted"
            case "admitted":
                guard text == "{\"t\":\"admitted\",\"up\":true}" || text == "{\"t\":\"admitted\",\"up\":false}" else { throw RelayFailure.malformed }
                phase = "open"
            case "open":
                if text == "{\"t\":\"host\",\"up\":true}" || text == "{\"t\":\"host\",\"up\":false}" { continue }
                guard text == "{\"t\":\"open\"}" else { throw RelayFailure.malformed }
                let handshake = try RelayHandshake.start(machine: machine, identity: identity, secret: relaySecret)
                relayHandshake = handshake
                try await task.send(.string(handshake.hello))
                phase = "ack"
            case "ack":
                guard let handshake = relayHandshake else { throw RelayFailure.state }
                #if DEBUG
                try await ownedBeforeH2?()
                guard shouldRun, socket === task else { throw RelayFailure.closed }
                #endif
                let response = try handshake.acknowledge(text)
                if relaySecret != nil {
                    transition(to: .awaitingRelayConfirmation(fingerprint: response.fingerprint))
                    let remaining = began.duration(to: .now)
                    armRelayDeadline(task, after: .seconds(120) - remaining)
                }
                try await task.send(.string(response.auth))
                phase = "ready"
            case "ready":
                guard let handshake = relayHandshake else { throw RelayFailure.state }
                relayChannel = try handshake.ready(text)
                relayHandshake = nil
                relaySecret = nil
                relayEnrolled = true
                try await readyHandler?()
                guard shouldRun, socket === task, relayChannel != nil, !Task.isCancelled else { throw RelayFailure.closed }
                ready = true
                // Background RPCs deliberately skip the application hello. Their
                // authority is the completed, pinned relay handshake (#1242).
                applicationAdmitted = !applicationHello
                let waiting = readyWaiters; readyWaiters.removeAll()
                for waiter in waiting.values { waiter.resume() }
                relayDeadline?.cancel()
                eventHandler(.relayReady)
                if applicationHello {
                    if configuration.directRetryPolicy == .recoveryProbe { armRelayDeadline(task, after: configuration.directHelloTimeout) }
                    try await sendHello(on: task)
                }
                phase = "data"
            default: throw RelayFailure.state
            }
        }
    }

    private func currentDirectAuthenticationDeadline() throws -> ContinuousClock.Instant {
        guard let deadline = directAuthenticationDeadline else {
            throw RemiConnectionError.authentication("Authentication phase has no deadline")
        }
        // Fail closed even if an inbound frame runs before an already-expired
        // timer task gets actor time; that frame cannot extend or complete auth.
        guard ContinuousClock.now < deadline else {
            directDeadlineFailure = .authentication
            throw RemiConnectionError.authentication("Authentication deadline elapsed")
        }
        return deadline
    }

    private func armDirectDeadline(_ task: URLSessionWebSocketTask, after delay: Duration, opening: Bool) {
        armDirectDeadline(task, until: ContinuousClock.now.advanced(by: delay), opening: opening)
    }

    private func armDirectDeadline(_ task: URLSessionWebSocketTask, until deadline: ContinuousClock.Instant, opening: Bool) {
        guard configuration.relayPin == nil else { return }
        directDeadline?.cancel()
        directDeadline = Task {
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard socket === task, shouldRun, !applicationAdmitted else { return }
            directDeadlineFailure = opening ? .unreachable : .authentication
            retireChatOrigin()
            task.cancel(with: .goingAway, reason: nil)
        }
    }

    private func armRelayDeadline(_ task: URLSessionWebSocketTask, after delay: Duration) {
        relayDeadline?.cancel()
        let boundedDelay: Duration
        if !relayEnrolled, let expiry = relayPairingExpiresAt {
            boundedDelay = min(delay, .seconds(max(0, Double(expiry) - Date().timeIntervalSince1970)))
        } else { boundedDelay = delay }
        relayDeadline = Task {
            do { try await Task.sleep(for: max(.zero, boundedDelay)) } catch { return }
            guard self.socket === task else { return }
            retireChatOrigin()
            task.cancel(with: .init(rawValue: 4400) ?? .policyViolation, reason: Data("closed".utf8))
        }
    }

    private func sendRelayBye(on task: URLSessionWebSocketTask) async throws {
        let prior = sendTail
        await prior?.value
        guard socket === task, let channel = relayChannel else { throw RelayFailure.closed }
        try await task.send(.data(channel.seal(Data(), bye: true)))
    }

    private func transition(to newState: RemiConnectionState) {
        state = newState
        stateHandler(newState)
    }

    static let relayHealthyEpisode: Duration = .seconds(30)
    private static let relayRetryCap = 5

    /// RelayFailure and an unenrolled pairing are terminal even after admission.
    static func relayRetryDecision(enrolled: Bool, error: any Error,
                                   healthyAdmittedEpisode: Bool, attempt: Int) -> (retry: Bool, attempt: Int) {
        guard enrolled, !(error is RelayFailure) else { return (false, attempt) }
        let nextAttempt = healthyAdmittedEpisode ? 0 : attempt
        return (nextAttempt < relayRetryCap, nextAttempt)
    }

    public nonisolated static func reconnectDelay(forAttempt attempt: Int) -> Double {
        min(pow(2, Double(max(0, attempt - 1))), 30)
    }

    /// Whether a failed direct socket is retried instead of rejected.
    ///
    /// A socket that dies after the machine was admitted (a graceful hub close, a restart) is a
    /// transport loss, whatever transport error the system reports for it, so the connection
    /// retries with backoff (#1599). Protocol violations still fail closed after admission, and a
    /// failure before admission is judged by its error: only reachability failures retry, so a
    /// changed machine identity or a failed handshake still fails closed. Every retry runs the
    /// full pinned handshake again before the machine is admitted.
    static func shouldRetryDirectFailure(error: any Error, deadlineUnreachable: Bool, wasAdmitted: Bool) -> Bool {
        deadlineUnreachable || isDirectReachabilityFailure(error)
            || (wasAdmitted && !isLocalProtocolViolation(error))
    }

    /// Errors this client raises itself when the peer breaks the protocol, as opposed to the
    /// system reporting that the transport went away. `WireFrameError` covers a malformed
    /// inbound image-family frame, which `handle` rethrows as-is: it rejects, never retries.
    static func isLocalProtocolViolation(_ error: any Error) -> Bool {
        error is RemiConnectionError || error is AuthenticationHandshakeError
            || error is RelayFailure || error is DecodingError || error is WireFrameError
    }

    /// Only network reachability failures may activate a relay fallback. TLS trust,
    /// authentication, decoding, and protocol failures deliberately fail closed.
    static func directPolicyRejectionDescription(_ error: any Error) -> String? {
        let error = error as NSError
        guard error.domain == NSURLErrorDomain,
              error.code == URLError.appTransportSecurityRequiresSecureConnection.rawValue else { return nil }
        return "The OS blocked this direct address (ATS -1022). Use a private LAN or Tailscale address, or an enrolled relay."
    }

    static func isPaneFrameType(_ type: String) -> Bool {
        type.hasPrefix("session_terminal_") || type.hasPrefix("file_fetch_")
    }

    static let secureKeyMismatchDescription = "The machine's public key does not match the key this secure connection expects. Remi did not sign in."
    static let secureNegotiationDescription = "The machine's secure address did not complete a TLS handshake. Remi keeps retrying it and never falls back to an unencrypted route."

    /// -1200: TLS did not complete (for example a plaintext listener, or a reset during the
    /// handshake). Retried on the same URL; not a certificate verdict.
    static func isSecureNegotiationFailure(_ error: any Error) -> Bool {
        let error = error as NSError
        return error.domain == NSURLErrorDomain && error.code == URLError.secureConnectionFailed.rawValue
    }

    /// A secure socket's terminal refusals: a certificate verdict (-1201 to -1206), the ATS
    /// refusal (-1022), a plain URL and an unsigned Hello. Cancellation and -1200 are not here.
    static func secureTransportRejectionDescription(_ error: any Error) -> String? {
        if let error = error as? RemiConnectionError {
            switch error {
            case .insecureTransport: return "A secure connection can only use a wss:// address."
            case .unsignedSecureHello: return SecureDirectProfileStore.unsignedMessage
            default: return nil
            }
        }
        let error = error as NSError
        guard error.domain == NSURLErrorDomain else { return nil }
        let trust: [URLError.Code] = [.serverCertificateHasBadDate, .serverCertificateUntrusted,
            .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
            .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection]
        guard trust.contains(URLError.Code(rawValue: error.code)) else { return nil }
        return "The machine's certificate is not trusted for this address. Remi did not connect and does not fall back to an unencrypted route."
    }

    static func isDirectReachabilityFailure(_ error: any Error) -> Bool {
        if let error = error as? URLError {
            return [
                .timedOut,
                .cannotFindHost,
                .cannotConnectToHost,
                .dnsLookupFailed,
                .networkConnectionLost,
                .notConnectedToInternet,
            ].contains(error.code)
        }
        let error = error as NSError
        return error.domain == NSPOSIXErrorDomain && [
            ECONNREFUSED,
            ECONNRESET,
            ENETDOWN,
            ENETUNREACH,
            EHOSTDOWN,
            EHOSTUNREACH,
            ETIMEDOUT,
        ].contains(Int32(error.code))
    }

    public nonisolated static func shouldRetryAuthentication(_ code: String?) -> Bool {
        code == "PAIRING_PENDING"
            || code == "PENDING_QUEUE_FULL"
            || code?.hasPrefix("AUTH_STORE_ERROR") == true
    }

    public nonisolated static func authenticationDescription(_ code: String?) -> String {
        switch code {
        case "PENDING_QUEUE_FULL":
            "The daemon's pending approval queue is full."
        case "PAIRING_REJECTED": "The pairing request was rejected at the machine."
        case "PAIRING_CANCELLED": "Pairing was cancelled at the machine."
        case "PAIRING_EXPIRED": "The pairing code expired. Run remi pair again."
        case "PAIRING_USED": "Another device already claimed this pairing code."
        case "PAIRING_UNKNOWN": "The machine does not recognize this pairing code."
        case "PAIRING_MALFORMED": "The pairing request was malformed. Scan a new code."
        case let code? where code.hasPrefix("AUTH_STORE_ERROR"):
            "The daemon could not save the approval request (\(code))."
        case "FINGERPRINT_MISMATCH":
            "The claimed fingerprint did not match the signing key."
        case "INVALID_SIGNATURE":
            "Signature verification failed."
        case "NO_PENDING_CHALLENGE":
            "The authentication challenge expired."
        case let code?:
            "Authentication failed (\(code))."
        case nil:
            "Authentication failed."
        }
    }
}

/// Extracts a frame's top-level `"type"` string without materializing JSON objects or trusting
/// `"last key wins"` semantics, enforcing valid UTF-8, decoded escape sequences and uniqueness.
private enum OutgoingFrameTypeClassifier {
    private static let maxDepth = 512
    private static let maxTypeBytes = 128

    static func topLevelType(in data: Data) throws -> String? {
        guard String(validating: data, as: UTF8.self) != nil else { throw WireFrameError.malformedJSON }
        return try data.withUnsafeBytes { bytes in
            var scanner = Scanner(bytes: bytes)
            return try scanner.scan()
        }
    }

    private struct Scanner {
        let bytes: UnsafeRawBufferPointer
        var index = 0

        mutating func scan() throws -> String? {
            whitespace()
            try take(0x7b) // {
            whitespace()
            if peek == 0x7d {
                index += 1
                whitespace()
                guard index == bytes.count else { throw WireFrameError.malformedJSON }
                return nil
            }
            var foundType = false
            var typeValue: String?
            while true {
                let key = try string(limit: 8, truncateOnOverflow: false)
                whitespace()
                try take(0x3a) // :
                whitespace()
                if key == "type" {
                    guard !foundType else { throw WireFrameError.malformedJSON }
                    foundType = true
                    guard peek == 0x22 else { throw WireFrameError.malformedJSON }
                    typeValue = try string(limit: OutgoingFrameTypeClassifier.maxTypeBytes, truncateOnOverflow: true)
                } else {
                    try skipValue()
                }
                whitespace()
                if peek == 0x7d {
                    index += 1
                    whitespace()
                    guard index == bytes.count else { throw WireFrameError.malformedJSON }
                    return typeValue
                }
                try take(0x2c) // ,
                whitespace()
            }
        }

        private var peek: UInt8? { index < bytes.count ? bytes[index] : nil }

        private mutating func take(_ expected: UInt8) throws {
            guard peek == expected else { throw WireFrameError.malformedJSON }
            index += 1
        }

        private mutating func whitespace() {
            while let byte = peek, byte == 0x20 || byte == 0x09 || byte == 0x0a || byte == 0x0d { index += 1 }
        }

        private mutating func string(limit: Int, truncateOnOverflow: Bool = false) throws -> String? {
            try take(0x22) // "
            var output: [UInt8] = []
            var overflowed = false
            if limit > 0 { output.reserveCapacity(min(limit, 64)) }
            while let byte = peek {
                index += 1
                if byte == 0x22 {
                    return (overflowed && !truncateOnOverflow) ? nil : String(decoding: output, as: UTF8.self)
                }
                guard byte >= 0x20 else { throw WireFrameError.malformedJSON }
                if byte == 0x5c { // backslash
                    guard let escaped = peek else { throw WireFrameError.malformedJSON }
                    index += 1
                    let decoded: [UInt8]
                    switch escaped {
                    case 0x22: decoded = [0x22]
                    case 0x5c: decoded = [0x5c]
                    case 0x2f: decoded = [0x2f]
                    case 0x62: decoded = [0x08]
                    case 0x66: decoded = [0x0c]
                    case 0x6e: decoded = [0x0a]
                    case 0x72: decoded = [0x0d]
                    case 0x74: decoded = [0x09]
                    case 0x75:
                        let scalar = try parseUnicodeEscape()
                        decoded = Array(String(scalar).utf8)
                    default: throw WireFrameError.malformedJSON
                    }
                    if limit > 0 && !overflowed {
                        if output.count + decoded.count <= limit { output.append(contentsOf: decoded) }
                        else { overflowed = true }
                    }
                } else if limit > 0 && !overflowed {
                    if output.count < limit { output.append(byte) }
                    else { overflowed = true }
                }
            }
            throw WireFrameError.malformedJSON
        }

        private mutating func hex4() throws -> UInt32 {
            var value: UInt32 = 0
            for _ in 0..<4 {
                guard let byte = peek else { throw WireFrameError.malformedJSON }
                index += 1
                let digit: UInt32
                switch byte {
                case 0x30...0x39: digit = UInt32(byte - 0x30)
                case 0x41...0x46: digit = UInt32(byte - 0x41 + 10)
                case 0x61...0x66: digit = UInt32(byte - 0x61 + 10)
                default: throw WireFrameError.malformedJSON
                }
                value = value << 4 | digit
            }
            return value
        }

        private mutating func parseUnicodeEscape() throws -> Unicode.Scalar {
            let first = try hex4()
            if (0xD800...0xDBFF).contains(first) {
                guard index + 1 < bytes.count, bytes[index] == 0x5c, bytes[index + 1] == 0x75 else {
                    throw WireFrameError.malformedJSON
                }
                index += 2
                let second = try hex4()
                guard (0xDC00...0xDFFF).contains(second),
                      let scalar = Unicode.Scalar(0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00)) else {
                    throw WireFrameError.malformedJSON
                }
                return scalar
            }
            guard let scalar = Unicode.Scalar(first) else { throw WireFrameError.malformedJSON }
            return scalar
        }

        private mutating func skipValue() throws {
            guard let first = peek else { throw WireFrameError.malformedJSON }
            if first == 0x22 { _ = try string(limit: 0); return }
            if first == 0x7b || first == 0x5b {
                var stack: [UInt8] = [first == 0x7b ? 0x7d : 0x5d]
                index += 1
                while let byte = peek {
                    if byte == 0x22 { _ = try string(limit: 0); continue }
                    index += 1
                    if byte == 0x7b || byte == 0x5b {
                        guard stack.count < OutgoingFrameTypeClassifier.maxDepth else { throw WireFrameError.malformedJSON }
                        stack.append(byte == 0x7b ? 0x7d : 0x5d)
                    } else if byte == 0x7d || byte == 0x5d {
                        guard stack.popLast() == byte else { throw WireFrameError.malformedJSON }
                        if stack.isEmpty { return }
                    }
                }
                throw WireFrameError.malformedJSON
            }
            let start = index
            while let byte = peek, byte != 0x2c, byte != 0x7d,
                  byte != 0x20, byte != 0x09, byte != 0x0a, byte != 0x0d { index += 1 }
            guard index > start else { throw WireFrameError.malformedJSON }
        }
    }
}
