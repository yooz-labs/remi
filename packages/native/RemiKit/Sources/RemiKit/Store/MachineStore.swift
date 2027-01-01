import Foundation
import Observation
import RemiPush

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
        let terminalUnavailable: TerminalUnavailable?
        var localHubStatus: LocalHubStatus?
        /// The session this socket is attached to (M2): the ack's session when its `attachState` is
        /// `attached`, nil for a query, queued or failed attach, and cleared when the session ends.
        var attachedSessionID: String?
        var socket = SocketFacts()
    }

    /// What came over one socket. A hello that repeats keeps it, and it goes with the socket.
    struct SocketFacts: Equatable, Sendable {
        enum Usage { case notAsked, asked, subscribed }
        struct ListedSession: Equatable, Sendable {
            let profile: SessionProfileRef?
            let harness: String?
            let limitWait: ProfileLimitWait?
        }
        var id = UUID()
        /// The sessions in its latest list that run on the machine, with the fields read from that list.
        var listedSessions: [String: ListedSession] = [:]
        var usage = Usage.notAsked
    }

    public internal(set) var machines: [MachineState]
    public internal(set) var pairingAttempts: [PairingAttemptState] = []
    /// Per-endpoint latest verified `hello_ack`, including child session daemons (#1641).
    var localConfig = LocalHubConfigState()
    @ObservationIgnored var localConfigResponder: LocalHubResponder?
    @ObservationIgnored var localConfigSend: Task<Void, Never>?
    @ObservationIgnored var localConfigTimeout: Task<Void, Never>?

    var helloAcksByEndpoint: [MachineEndpoint: EndpointHelloRecord] = [:]
    /// What Terminal shows for each session that someone looks at (T1b).
    var terminalHistories: [MachineSessionKey: TerminalHistoryDisplay] = [:]
    var terminalPanes: [MachineSessionKey: TerminalPane] = [:]
    /// Reactive interactive terminal input capability, per-session unlock, and notice state.
    public internal(set) var terminalInputStates: [MachineSessionKey: TerminalInputState] = [:]
    @ObservationIgnored var terminalWatches: [MachineSessionKey: TerminalWatch] = [:]
    @ObservationIgnored var terminalViews: [MachineSessionKey: TerminalViewController] = [:]
    /// The relay channel for pictures beside a plain direct connection, by machine.
    @ObservationIgnored var terminalLinks: [String: TerminalRelayLink] = [:]
    @ObservationIgnored var terminalCloseTask: Task<Void, Never>?
    @ObservationIgnored var terminalLinkMayStartAt: [String: TimeInterval] = [:]
    /// Monotonic seconds, for how long a terminal waits.
    @ObservationIgnored var terminalClock: () -> TimeInterval = { MachineStore.monotonicNow }
    /// Serialized outgoing frames of each session's view, so that its order holds.
    @ObservationIgnored var paneSendTails: [MachineSessionKey: Task<Void, Never>] = [:]
    /// One file download per session while its sheet is open (#1639).
    public internal(set) var fileDownloads: [MachineSessionKey: FileDownloadFlow] = [:]
    /// Per-session direct Claude image attachment status (#1313).
    public internal(set) var imageAttachments: [MachineSessionKey: ImageAttachmentState] = [:]
    @ObservationIgnored var imageAttachmentRuntimes: [MachineSessionKey: SessionImageAttachmentRuntime] = [:]
    @ObservationIgnored var retiredImageCleanupRecordIDs: [MachineSessionKey: Set<UUID>] = [:]
    @ObservationIgnored var retiredImageSlotTasks: [MachineSessionKey: Task<Void, Never>] = [:]
    /// Lets go of the image of a dismissed row. The next selection waits for it.
    @ObservationIgnored var dismissedImageRelease: Task<Void, Never>?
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
    public internal(set) var secureProfilesReconciled = false
    public internal(set) var secureProfileIssue: String?
    /// True when the secure file failed for a reason only the person can resolve; offer
    /// `setAsideUnreadableSecureProfiles` then (#1641).
    public internal(set) var secureProfileRecoveryAvailable = false
    @ObservationIgnored var secureProfileStore: SecureDirectProfileStore?
    @ObservationIgnored var secureRevision: UInt64 = 0
    @ObservationIgnored var secureIncarnationFloor: UInt64 = 0
    @ObservationIgnored var lastSavedSecureRecords: [SecureDirectProfileRecord]?
    /// A change that has not reached the file yet; retried on the next reconcile or activation.
    @ObservationIgnored var secureSaveDirty = false
    @ObservationIgnored var forgottenSecureProfiles: Set<UUID> = []
    @ObservationIgnored var secureConflicts: Set<UUID> = []
    @ObservationIgnored var secureConflictIssue: String?
    @ObservationIgnored var secureReloadAfterConflict = false
    /// The secure entries a shown duplicate refusal names; removing one clears that refusal.
    @ObservationIgnored var secureDuplicateNotice: (message: String, profiles: Set<UUID>)?
    #if DEBUG
    /// Owned tests only: lets an owned-CA loopback fixture reach the remaining admission checks.
    /// Release builds have no such switch, and a fixture result is never qualification.
    @ObservationIgnored var ownedSecureFixtureAdmissionControl = false
    /// Owned tests only: lets a store without an owned session dial the loopback TLS fixture, to
    /// prove that normal OS trust refuses the owned CA. Release builds have no such switch.
    @ObservationIgnored var ownedLoopbackDialControl = false
    #endif
    @ObservationIgnored var pairingCoordinator: PairingAttemptCoordinator?
    @ObservationIgnored var pairingOriginLifetime: UUID?
    @ObservationIgnored var recoveryCoordinator: MachineRecoveryCoordinator?
    @ObservationIgnored var recoveryRequestedLifetimes: Set<UUID> = []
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
    @ObservationIgnored var ownedDialedEndpoints: [MachineEndpoint] = []
    @ObservationIgnored var ownedForegroundRecoveryActivationCount = 0
    func ownedStartApprovalPolling(_ endpoint: MachineEndpoint) { startApprovalPolling(for: endpoint) }
    #endif
    public internal(set) var transcriptsBySession: [MachineSessionKey: RemiOrderedTranscript] = [:]
    /// Tracks structured chat for one admitted route generation and its child attachments.
    struct StructuredChatRouteState {
        let lifetime: UUID
        let connection: UUID
        let controller: StructuredChatController
        var attachments: [String: StructuredChatAttachment] = [:]
        var requestedChildren: Set<String> = []
        var unavailableChildren: Set<String> = []
    }

    struct StructuredChatReconnect {
        let id = UUID()
        let lifetime: UUID
        let connection: UUID
        let sessionID: String
    }

    var structuredChatRoutes: [MachineEndpoint: StructuredChatRouteState] = [:]
    var blockedStructuredChat: [MachineEndpoint: UUID] = [:]
    var structuredChatReconnects: [MachineEndpoint: StructuredChatReconnect] = [:]
    @ObservationIgnored var structuredChatTimeout: Duration = .seconds(15)

    /// The composer contract (ADR 0053) on each admitted socket, by endpoint.
    var sessionActionPending: [String: SessionActionPending] = [:]
    var sessionActionPresentations: [MachineSessionKey: (id: String, kind: SessionActionKind, target: SessionActionTarget)] = [:]
    var sessionActionSheets: [MachineSessionKey: SessionActionSheet] = [:]
    var sessionActionNotices: [MachineSessionKey: String] = [:]
    var sessionContextReports: [MachineSessionKey: SessionContextUsage] = [:]
    var composerRoutes: [MachineEndpoint: ComposerRoute] = [:]
    /// Why sending waits for an explicit reconnect, after an outcome that is not known.
    var composerBlocks: [MachineEndpoint: (lifetime: UUID, reason: ComposerBlock)] = [:]
    var composerReconnects: [MachineEndpoint: StructuredChatReconnect] = [:]
    /// What each session's message box holds, for every view of the session.
    public let drafts = SessionDrafts()
    /// What the message box of a session says after a send that did not go out.
    var composerNotices: [MachineSessionKey: ComposerNotice] = [:]
    /// Inline clear-the-computer-draft state per session (#2008).
    var composerClearStates: [MachineSessionKey: ComposerClearState] = [:]
    @ObservationIgnored var composerTimeout: Duration = .seconds(15)

    /// Observable snapshots of announced chat media per session (ADR 0054).
    public internal(set) var chatMediaSnapshots: [MachineSessionKey: SessionChatMediaSnapshot] = [:]
    /// Bumps when a preview image is stored in `NSCache` for a session so views re-read it.
    public internal(set) var chatMediaPreviewRevisions: [MachineSessionKey: UInt64] = [:]
    /// Bumps when local sent-image state, previews, or viewer display change so views re-read.
    public internal(set) var ownImageRevision: UInt64 = 0
    /// Bumps whenever an open own-image viewer must close (background, lock, clear, sign-out).
    public internal(set) var ownImageViewerEpoch: UInt64 = 0
    @ObservationIgnored lazy var ownImages: OwnSentImageStore = {
        let store = OwnSentImageStore()
        store.onChange = { [weak self] in self?.ownImageRevision &+= 1 }
        store.onViewerReleased = { [weak self] in self?.ownImageViewerEpoch &+= 1 }
        return store
    }()
    @ObservationIgnored var chatMediaRoutes: [MachineEndpoint: ChatMediaRoute] = [:]
    @ObservationIgnored var chatMediaSessions: [MachineSessionKey: ChatMediaSession] = [:]
    @ObservationIgnored var chatMediaClearedBindings: [MachineSessionKey: ChatMediaBinding] = [:]
    @ObservationIgnored var chatMediaCache: ChatMediaDiskCache?
    @ObservationIgnored var chatMediaPreviewCache: ChatMediaPreviewCache?
    @ObservationIgnored var chatMediaLog: ChatMediaLogSink?
    @ObservationIgnored var chatMediaEager = true
    @ObservationIgnored var chatMediaLeaveGrace: Duration = .milliseconds(300)
    @ObservationIgnored var chatMediaRetryTimeout: Duration = .seconds(15)
    @ObservationIgnored var chatMediaStartupPruned = false
    @ObservationIgnored var chatMediaDiskWork: Task<Void, Never>?
    @ObservationIgnored var chatMediaPendingLoads: [MachineSessionKey: PendingChatMediaLoad] = [:]
    #if DEBUG
    @ObservationIgnored var ownedChatMediaEnabled: Bool?
    @ObservationIgnored var ownedChatMediaSend: (@MainActor (MachineEndpoint, ChatMediaMessage, @escaping @Sendable () -> Bool) async -> ChatMediaSendOutcome)?
    #endif

    /// Retained storage is indexed by an immutable profile namespace, never host:port (#1710).
    var outgoingByGroup: [OutgoingGroupID: OutgoingMessages] = [:]
    @ObservationIgnored var outgoingLabels: [OutgoingGroupID: (key: MachineSessionKey, machine: String, session: String)] = [:]
    @ObservationIgnored var outgoingProfileScopes: [UUID: OutgoingProfileScope] = [:]
    @ObservationIgnored var outgoingAuthenticatedAuthorities: [UUID: Data] = [:]
    /// Only authenticated, still-configured profiles may inherit these namespaces on a route merge.
    @ObservationIgnored var outgoingConsolidatedScopes: [OutgoingProfileScope: Set<OutgoingProfileScope>] = [:]
    public nonisolated static let outgoingRowLimit = 512
    public nonisolated static let outgoingSessionLimit = 64
    public nonisolated static let outgoingCapacityMessage = "Message outcome storage is full. Open Message outcomes to copy or dismiss retained text. Your draft is still here."

    /// A selected conversation reloads when its owning socket becomes ready or reconnects.
    /// The routing table itself is not observable; a task keyed only by session id misses this.
    public internal(set) var transcriptRouteGenerations: [MachineSessionKey: UUID] = [:]
    /// Sessions whose transcript has been requested and has not finished arriving (#1602).
    public internal(set) var transcriptsLoading: Set<MachineSessionKey> = []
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
    @ObservationIgnored var chatAcceptanceGenerations: [MachineEndpoint: UUID] = [:]
    /// The user transcript entries each session's client has received, in arrival order, for matching
    /// an accepted message to its own entry (#1818). Bounded; display reconciliation only.
    @ObservationIgnored var userArrivals: [MachineSessionKey: UserEntryArrivals] = [:]
    public internal(set) var sessionViewsBySession: [MachineSessionKey: [SessionViewMeta]] = [:]
    /// The action of each delegated worker's take-over request in flight (M2), for the disabled
    /// control. The request itself is in `pendingSubagentControls`.
    public internal(set) var subagentControlPending: [MachineSessionKey: SubagentControlAction] = [:]
    /// A short, non-blocking message after a refused or uncertain take-over request (M2).
    public internal(set) var subagentControlNotices: [MachineSessionKey: String] = [:]
    /// The latest `subagent_attention` each parent session received and the person has not opened (M2).
    public internal(set) var subagentAttention: [MachineSessionKey: SubagentAttentionMark] = [:]
    @ObservationIgnored var pendingSubagentControls: [String: PendingSubagentControl] = [:]
    @ObservationIgnored var subagentControlTimers: [String: Task<Void, Never>] = [:]
    @ObservationIgnored var subagentNoticeTokens: [MachineSessionKey: UUID] = [:]
    /// Counts each change of a worker's delegation fields from a list, ack or push (M2). A result
    /// applies its latch only while the count is the one captured at send, so a late result never
    /// overwrites a newer state.
    @ObservationIgnored var subagentStateVersions: [MachineSessionKey: Int] = [:]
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
    public internal(set) var recentRepositoriesByMachine: [String: [RecentRepository]] = [:]
    /// The profile each session is known to run in (#1788), from the machine's current census,
    /// or from its create result or attach until a census lists it. Never from a guess.
    public internal(set) var sessionProfileRecords: [MachineSessionKey: SessionProfileRecord] = [:]
    /// The latest model and effort reported for each session (ADR 0056), from its `hello_ack`
    /// or live daemon row. Absent means "Model unreported".
    public internal(set) var sessionControlsBySession: [MachineSessionKey: SessionControls] = [:]
    /// Per-session mid-session model/effort update state (`.pending` or `.nextTurn`) for standalone
    /// `.thread` updates (ADR 0056 amendment).
    public internal(set) var sessionControlsUpdates: [MachineSessionKey: SessionControlsUpdateState] = [:]
    @ObservationIgnored var pendingSessionControlsUpdates: [String: PendingSessionControlsUpdate] = [:]
    @ObservationIgnored var sessionControlsUpdateTimeout: Duration = .seconds(15)
    #if DEBUG
    /// Test hook for `session_controls_update_request` delivery without a live socket.
    @ObservationIgnored var sessionControlsUpdateSender: (@MainActor (SessionControlsUpdateRequest, SessionControlsUpdateTarget) -> RemiConnection.ChatSendResult)?
    #endif
    /// The `controls` carried by the first admitted session-bearing `hello_ack` per session
    /// (distinct from `session_list_response` rows).
    @ObservationIgnored var firstSessionHelloControlsBySession: [MachineSessionKey: SessionControls?] = [:]
    @ObservationIgnored var pendingSessionChoices: [String: PendingSessionChoices] = [:]
    @ObservationIgnored var sessionChoicesTimeout: Duration = .seconds(15)
    /// Per machine (`MachineState.id`): whether a profile other than the default is shared.
    public internal(set) var accountProfileSharing: [String: AccountProfileSharing] = [:]
    /// The socket generation and admission whose `hello_ack` set each route's `helloAck` (#1788).
    /// A new admission on the same connection (a reconnect) gets a new id, and replacing or
    /// clearing an entry synchronously revokes its `ProfileRouteAdmissionToken` so a queued
    /// relay or direct write can never enter the socket after the route changed.
    @ObservationIgnored var profileAdmissions: [MachineEndpoint: AccountProfileAdmission] = [:] {
        didSet {
            for (endpoint, oldAdmission) in oldValue where profileAdmissions[endpoint]?.id != oldAdmission.id {
                oldAdmission.token.revoke()
            }
        }
    }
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
    public internal(set) var uncertainProfileCreateMachines: Set<String> = []
    /// Results of profile requests that wait until the store has finished its own change (#1789).
    @ObservationIgnored var profileReports = ProfileReports()
    /// Sign-in status, settings and the requests under way (#1789).
    var profileStatus = ProfileStatusState()
    var profileUsage = ProfileUsageState()
    /// Every usage signal reads it, so a tick of the clock draws them again (`tickUsageSignals`).
    var usageSignalTick = 0
    /// The Inbox notices of usage that this device dismissed, each with the reset it was about.
    var dismissedUsageNotices: [String: Double] = [:]
    /// Where they are kept between runs; nil keeps them in memory only.
    @ObservationIgnored var usageNoticeDefaults: UserDefaults?
    @ObservationIgnored var profileUsageTimeout: Duration = .seconds(15)
    @ObservationIgnored var profileUsageNow: () -> Date = { Date() }
    @ObservationIgnored var profileUsageUptime: () -> ContinuousClock.Instant = { .now }
    /// Where the last-known lists are kept between runs; nil keeps them in memory only.
    @ObservationIgnored var profileStatusCache: ProfileStatusCache?
    /// How long a screen waits. The machine may run each harness's own check first, for up to
    /// `check_timeout_seconds` (at most 120), and again when the profile changes meanwhile, so an answer
    /// can still come later and then updates the known rows.
    @ObservationIgnored var profileStatusTimeout: Duration = .seconds(130)
    /// Settings and guides are answered without a check.
    @ObservationIgnored var profileSettingsTimeout: Duration = .seconds(15)
    #if DEBUG
    /// Receives each profile lookup, create and status frame instead of the connection, and answers what
    /// the socket did with it, so tests drive the real state path without a socket.
    @ObservationIgnored var profileFrameSender: (@MainActor (Data) -> RemiConnection.ChatSendResult)?
    #endif
    public internal(set) var latestError: ErrorMessage? {
        didSet { if latestError == nil { latestErrorScope = nil } }
    }
    /// The machine whose socket sent `latestError`, so removing that machine withdraws it (#1641).
    @ObservationIgnored var latestErrorScope: (lifetime: UUID, route: MachineEndpoint)?
    public internal(set) var latestOperationError: String?
    /// Identifies the transient error on screen, so its timer clears that one and not a newer one.
    var transientOperationErrorToken = UUID()
    public internal(set) var latestOperationNotice: String?
    public internal(set) var resumedSessionDestination: ResumedSessionDestination?
    public internal(set) var resumingSessions: Set<ResumeSessionKey> = []
    public internal(set) var resumeErrorsBySession: [ResumeSessionKey: String] = [:]
    public internal(set) var recentlyResolvedQuestions: [ResolvedQuestionRecord] = []
    public internal(set) var verifiedRelayNotification: VerifiedPushNotification?
    public internal(set) var relayNotificationNotice: String?
    public internal(set) var relayNotificationBusy = false
    public internal(set) var lastRelayAnswerOutcome: String?
    public internal(set) var pairedNotificationStates: [String: PairedNotificationState] = [:]
    /// The one push registration in flight per machine. Every trigger (an explicit Enable,
    /// the automatic refresh, a token, preference, READY or admission callback) runs under
    /// it, so no two `secure_push_register_request`s for one machine overlap and a newer
    /// request never supersedes an explicit `renewExpired` one on the host.
    @ObservationIgnored var notificationAttempts: [String: UUID] = [:] {
        didSet {
            for host in oldValue.keys where notificationAttempts[host] == nil {
                for waiter in notificationAttemptWaiters.removeValue(forKey: host) ?? [] { waiter.resume() }
            }
        }
    }
    @ObservationIgnored var notificationAttemptWaiters: [String: [CheckedContinuation<Void, Never>]] = [:]
    /// Each machine's Enable epoch. Revoke and Forget move it, so an Enable that queued
    /// behind an in-flight registration cannot reinstall trust once it wakes after them.
    @ObservationIgnored var notificationEnableEpochs: [String: UUID] = [:]
    /// The latest token, preference or READY refresh waiting for a machine's attempt; newer
    /// triggers replace an older one rather than queueing another request.
    @ObservationIgnored var queuedRelayRefreshes: [String: (endpoint: MachineEndpoint, generation: UUID)] = [:]
    /// An explicit relay Enable waiting for its socket's authenticated `.connected`. Trust is
    /// never committed at READY, before the application Hello, for such an Enable.
    @ObservationIgnored var pendingRelayEnables: [MachineEndpoint: (generation: UUID, continueAfterInactivity: Bool,
                                                                          intent: NotificationEnableIntent)] = [:]
    /// The socket generation each route is currently admitted on, and the admission epoch:
    /// a new value each time a socket completes authenticated admission, including a
    /// reconnect inside the same `RemiConnection` (which keeps its generation).
    @ObservationIgnored var admittedSockets: [MachineEndpoint: UUID] = [:]
    @ObservationIgnored var notificationAdmissions: [MachineEndpoint: Int] = [:]
    @ObservationIgnored var notificationAdmissionCounter = 0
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
    @ObservationIgnored let pushStore: RemiPushStore?
    @ObservationIgnored var pushTrustIntents: Set<MachineEndpoint> = []
    @ObservationIgnored var pushRenewalIntents: Set<MachineEndpoint> = []
    @ObservationIgnored var pushEnabled: Set<String> = []
    @ObservationIgnored var suspendedRelayRooms: Set<Data> = []
    @ObservationIgnored var tokenRegistration: (token: String, environment: String)?
    @ObservationIgnored var notificationPreferences = NativeNotificationPreferences()
    /// Moves each time the APNs token or the notification preferences change, the inputs every
    /// registration carries. A coordinator snapshots it before an attempt and records that
    /// attempt's result in its backoff only while it is unchanged: a change resets the backoff
    /// for the new inputs, and a stale attempt's failure must not park them again.
    @ObservationIgnored var notificationInputsGeneration = 0
    /// Set by the coordinator that owns OS permission and the per-host backoff
    /// (`NativeRelayNotifications`). A token, preference, READY or admission refresh of an
    /// enabled relay route asks it first and is skipped when it returns nil; the closure it
    /// returns runs after the attempt, so the coordinator records it. An explicit Enable never
    /// asks. Nil (a store with no coordinator) admits every refresh.
    @ObservationIgnored var automaticRelayRefreshAdmission: (@MainActor (MachineEndpoint) -> (@MainActor () -> Void)?)?
    @ObservationIgnored let registrationEpoch = RelayRegistrationEpoch()
    @ObservationIgnored let answerEpoch = RelayRegistrationEpoch()
    @ObservationIgnored let presentationEpoch = RelayRegistrationEpoch()
    @ObservationIgnored var running = false
    #if DEBUG
    @ObservationIgnored var ownedTestSession: URLSession?
    @ObservationIgnored var ownedBeforeNativeSend: (@Sendable (NativeAnswerProof) async throws -> Void)?
    @ObservationIgnored var ownedBeforeNativeH2: (@Sendable () async throws -> Void)?
    @ObservationIgnored var ownedBeforeNativeSignature: (@Sendable () throws -> Void)?
    #endif

    @ObservationIgnored let identity: ClientIdentity
    @ObservationIgnored let clientVersion: String
    @ObservationIgnored let clientId: String
    @ObservationIgnored var connections: [MachineEndpoint: RemiConnection] = [:]
    /// Bounded retries for machines waiting for local approval (#1599); see ApprovalPollPolicy.
    @ObservationIgnored var approvalPollTasks: [MachineEndpoint: Task<Void, Never>] = [:]
    /// Injectable so tests can use a short interval; production always uses the standard policy.
    @ObservationIgnored var approvalPollPolicy = ApprovalPollPolicy.standard
    struct DirectParentAuthority {
        let generation: UUID
        let lifetime: UUID
        let key: String
    }
    struct DirectChildOwner {
        let parent: MachineEndpoint
        let parentGeneration: UUID
        let lifetime: UUID
        let key: String?
        let parentEpoch: UUID?
        let signingFence: DirectChildSigningFence
    }
    struct DeferredDirectChild {
        let epoch: UUID
        let lifetime: UUID
        let resumeRequestID: String?
    }
    @ObservationIgnored var directParentAuthorities: [MachineEndpoint: DirectParentAuthority] = [:]
    @ObservationIgnored var directChildOwners: [MachineEndpoint: DirectChildOwner] = [:]
    @ObservationIgnored var directParentHelloFences: [MachineEndpoint: DirectParentHelloFence] = [:]
    @ObservationIgnored var deferredDirectChildren: [MachineEndpoint: [MachineEndpoint: DeferredDirectChild]] = [:]
    @ObservationIgnored var connectionGenerations: [MachineEndpoint: UUID] = [:] {
        didSet {
            // Retire signers synchronously, before the asynchronous socket stop.
            for (route, oldGeneration) in oldValue where connectionGenerations[route] != oldGeneration {
                loseStructuredChatTransport(route)
                loseComposerTransport(route)
                loseChatMediaTransport(route)
                endProfileRequests(on: route, generation: oldGeneration)
                if structuredChatReconnects[route]?.connection == oldGeneration { structuredChatReconnects[route] = nil }
                if composerReconnects[route]?.connection == oldGeneration { composerReconnects[route] = nil }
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
    @ObservationIgnored var relayPairingContexts: [MachineEndpoint: (Data, UInt64?)] = [:]
    @ObservationIgnored var parentByConnection: [MachineEndpoint: MachineEndpoint] = [:]
    @ObservationIgnored var connectedRoutes: Set<MachineEndpoint> = []
    @ObservationIgnored var failedDirectRoutes: Set<MachineEndpoint> = []
    @ObservationIgnored var terminalRootStates: [MachineEndpoint: RemiConnectionState] = [:]
    @ObservationIgnored var failedChildConnections: Set<MachineEndpoint> = []
    @ObservationIgnored var routeBySession: [MachineSessionKey: MachineEndpoint] = [:]
    /// One timer per loading key, so a repeat load replaces the older timer instead of being cut
    /// short by it. The request id says which request the timer and a failure belong to.
    @ObservationIgnored var transcriptLoadTimers: [MachineSessionKey: (requestID: String, task: Task<Void, Never>)] = [:]
    @ObservationIgnored var transcriptKeyByRequest: [String: MachineSessionKey] = [:]
    /// History arriving for a load in progress. It is published once, when the load ends, so
    /// replaying a long conversation is one UI update and not one per message. This holds for a
    /// refresh of an already-shown transcript too: live entries wait for the load to end, and a
    /// lost completion ends at the load timeout.
    @ObservationIgnored var transcriptStaging: [MachineSessionKey: RemiOrderedTranscript] = [:]
    /// The connection generation a live session's transcript was completely loaded on. Only a
    /// session of the machine's own daemon (listed with source "daemon") is recorded: the daemon
    /// sends that session's new entries to every connected client, so the kept text stays current
    /// while the connection lives. Any other id (a subagent, an ended session) is read once from
    /// disk with no live entries after it, so it is never recorded and is reloaded each time.
    @ObservationIgnored var transcriptLoadedOn: [MachineSessionKey: UUID] = [:]
    /// The connection generation a load in flight was sent on. A load that started on a
    /// generation that has since been replaced will never complete, so it does not block a new one.
    @ObservationIgnored var transcriptLoadStartedOn: [MachineSessionKey: UUID] = [:]
    /// Open session (and optional subagent view) placed at the head of `warmActiveTranscripts`.
    @ObservationIgnored var prioritizedTranscripts: [(machineID: String, sessionID: String)] = []
    /// Prioritized `(key, generation)` pairs already warmed under the current priority selection,
    /// so non-live targets (subagent or ended sessions) do not re-fire on unrelated updates.
    @ObservationIgnored var warmedPrioritizedTargets: [MachineSessionKey: UUID] = [:]
    /// How long a load may run without a completion; tests shorten it.
    @ObservationIgnored var transcriptLoadTimeoutOverride: Duration?
    @ObservationIgnored var sessionByKillRequest: [String: MachineSessionKey] = [:]
    @ObservationIgnored var resumeAttemptsByRequest: [String: ResumeAttempt] = [:]
    @ObservationIgnored var resumeRequestByChild: [MachineEndpoint: String] = [:]
    @ObservationIgnored var resumeTimeoutTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored var resolvedQuestionRemovalTasks: [String: Task<Void, Never>] = [:]
    var pendingRelayIDs: Set<String> = []
    @ObservationIgnored var pendingAnswers: [String: PendingAnswer] = [:]
    @ObservationIgnored var localNotificationAnswers: Set<RemiNavigationDestination> = []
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
    @ObservationIgnored var answerTimeoutTasks: [String: Task<Void, Never>] = [:]

    /// Pending relay pairings are not durable trust. Both app roots save this list after READY.
    /// Legacy routes only. A secure profile is saved in `SecureDirectProfileStore` (#1641).
    public var persistableEndpoints: [MachineEndpoint] {
        machines.filter { !$0.isSecureProfile }.flatMap(\.routes).filter { !pendingRelayIDs.contains($0.id) && !$0.secure }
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

    let childAddressCollision = "This session address is already in use by another machine. Refresh or reconnect that machine before trying again."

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
        followAttachedImages()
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
        followAttachedImages()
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

    /// The store's key for a session: the machine profile id (a legacy endpoint id is
    /// resolved to it) with the session id.
    public func sessionKey(machineID: String, sessionID: String) -> MachineSessionKey {
        MachineSessionKey(machineID: machine(withIdentifier: machineID)?.id ?? machineID, sessionID: sessionID)
    }


    func receive(_ state: RemiConnectionState, from endpoint: MachineEndpoint, generation: UUID) {
        holdProfileReports()
        defer { releaseProfileReports() }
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
            loseComposerTransport(endpoint)
            loseChatMediaTransport(endpoint)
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
                // Without the computer's own admission no connection to it may show anything.
                if endpoint.id == machines[index].endpoint.id {
                    endTerminals(of: machineID)
                    clearOwnImages(machineIDs: [machineID])
                } else {
                    clearOwnImages(onEndpoint: endpoint, machineID: machineID)
                }
                retireTerminalViews(on: [endpoint])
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
        holdProfileReports()
        defer { releaseProfileReports() }
        guard connectionGenerations[endpoint] == generation, let parent = parentByConnection[endpoint],
              let initialIndex = machineIndex(containing: parent)
        else { return }

        var index = initialIndex
        let currentParentSocket = callbackEpoch.map { directParentHelloFences[parent]?.isCurrent($0) == true } ?? true
        func usageRoute() -> AccountProfileRoute? {
            guard currentParentSocket, endpoint == parent,
                  helloAcksByEndpoint[endpoint]?.socketEpoch == callbackEpoch else { return nil }
            return profileUsageRoute(for: endpoint, generation: generation, machineIndex: index)
        }

        if machines[index].machineDescriptor != nil,
           machines[index].endpoint.id != parent.id {
            switch event {
            case .hello, .sessions:
                break
            case .profileUsageResponse(let response):
                if let route = usageRoute() { receiveProfileUsage(response, on: route) }
                return
            case .profileUsageUpdate(let update):
                if let route = usageRoute() { receiveProfileUsage(update, on: route) }
                return
            case .profileUsageUnreadable(let requestID):
                if let route = usageRoute() { receiveUnreadableProfileUsage(requestID, on: route) }
                return
            case .error(let error, _, _):
                if let route = usageRoute() { _ = receiveProfileUsageError(error, on: route) }
                return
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
        case .composerAdmission(let socket, let hub, let reconnectID):
            admitComposer(on: endpoint, socket: socket, hub: hub, reconnectID: reconnectID, machine: machines[index])
        case .composerAttachment(let sessionID, let attachment, let socket):
            updateComposerAttachment(sessionID, attachment, on: endpoint, socket: socket, machineID: machines[index].id)
        case .composerResult(let result, let socket):
            composerRoutes[endpoint]?.controller.receive(result, socket: socket)
        case .composerClearResult(let result, let socket):
            composerRoutes[endpoint]?.controller.receiveClear(result, socket: socket)
        case .chatMediaAdmission(let socket, let isRelay, let hub, let authorityKey):
            admitChatMedia(
                on: endpoint,
                socket: socket,
                isRelay: isRelay,
                hub: hub,
                authorityKey: authorityKey,
                machine: machines[index]
            )
        case .chatMediaSession(let sessionID, let ack, let binding, let attachState, let socket):
            updateChatMediaSession(
                sessionID,
                ack: ack,
                binding: binding,
                attachState: attachState,
                on: endpoint,
                socket: socket,
                machineID: machines[index].id
            )
        case .chatMedia(let message, let socket):
            receiveChatMedia(message, on: endpoint, socket: socket, machineID: machines[index].id)
        case .sessionRotated(let message):
            let key = MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId)
            sessionContextReports[key] = nil
            retireSessionActions { target, candidate in candidate == key && target.endpoint == endpoint }
            let previousBinding = currentOwnImageBinding(
                sessionID: message.sessionId,
                on: endpoint,
                machineID: machines[index].id
            )
            handleChatMediaSessionRotated(message, on: endpoint, machineID: machines[index].id)
            handleOwnImageSessionRotated(
                message,
                on: endpoint,
                machineID: machines[index].id,
                previousBinding: previousBinding
            )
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
            noteComposerActivity(message.session.status, sessionID: message.session.id, machineID: machines[index].id)
            // An ended session is no longer this socket's attachment (M2).
            if message.session.endedAt != nil {
                endBoardAttachment(message.session.id, on: endpoint)
                let endedKey = MachineSessionKey(machineID: machines[index].id, sessionID: message.session.id)
                forgetSessionActionState(endedKey)
                drafts.end(endedKey)
                dropAcceptedOutgoing(for: endedKey)
                clearOwnImages(session: endedKey)
                composerClearStates[endedKey] = nil
            }
        case .detachSessionAck(let message):
            // A detach, possibly by another client, leaves this socket open but unattached (M2).
            if message.success { endBoardAttachment(message.sessionId, on: endpoint) }
        case .remiStatus(let message):
            machines[index].sessionActivity[message.sessionId] = .init(status: message.status.sessionStatus, origin: endpoint)
            noteComposerActivity(message.status.sessionStatus, sessionID: message.sessionId, machineID: machines[index].id)
        case .terminalView(let message):
            receiveTerminalView(message, on: endpoint, connection: generation, machineID: machines[index].id)
        case .fileFetch(let message):
            receiveFileFetch(message, from: endpoint, machineIndex: index)
        case .relayStreamEnded(let clean):
            // Child-owner loss closes the machine channel with an authenticated BYE.
            loseStructuredChatTransport(endpoint, blockIfUsed: true)
            loseComposerTransport(endpoint)
            loseChatMediaTransport(endpoint)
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
            // Over the relay the session's own ack offers it, not the hub's.
            if (endpoint.relayPin == nil && !supportsTerminal) || identityChanged {
                retireTerminalViews(on: [endpoint])
            }
            if !supportsNativeImages || identityChanged {
                let machineID = machines[index].id
                if identityChanged {
                    clearOwnImages(onEndpoint: endpoint, machineID: machineID)
                }
                // On the composer's path the session's own attachment decides, in the event after this one.
                retireImageAttachments(where: {
                    $0.machineID == machineID && routeBySession[$0] == endpoint && !isReachedThroughComposer($0)
                })
            }
            if let sessionID = acknowledgment.sessionId,
               let harnessName = acknowledgment.harness,
               let harness = AttachedHarness(rawValue: harnessName),
               let conversationID = acknowledgment.harnessSessionId, !conversationID.isEmpty {
                clearOwnImages(
                    session: MachineSessionKey(machineID: machines[index].id, sessionID: sessionID),
                    keepingBinding: AttachedBinding(harness: harness, harnessSessionId: conversationID)
                )
            }
            let sameSocket = previousHello.flatMap { before in
                before.generation == generation && before.socketEpoch == callbackEpoch && before.authorityKey == authority
                    ? before.socket : nil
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
                terminalUnavailable: acknowledgment.terminalUnavailable,
                localHubStatus: previousHello?.socketEpoch == callbackEpoch && !identityChanged && acknowledgment.isSessionlessHub
                    ? previousHello?.localHubStatus : nil,
                attachedSessionID: acknowledgment.attachState == "attached" ? acknowledgment.sessionId : nil,
                socket: sameSocket ?? .init()
            )
            // The session itself can name another conversation before the list does.
            if let sessionID = acknowledgment.sessionId {
                noteSessionControls(acknowledgment.controls, machineIndex: index, sessionID: sessionID)
                let key = MachineSessionKey(machineID: machines[index].id, sessionID: sessionID)
                if !acknowledgment.isSessionlessHub,
                   terminalWatches[key]?.route.map({ $0.endpoint == endpoint }) ?? true {
                    let hadTerminal = previousHello.flatMap {
                        !identityChanged && $0.generation == generation && $0.socketEpoch == callbackEpoch
                            && !$0.isSessionlessHub && $0.sessionId == sessionID
                            ? Self.offersTerminal($0.ack) : nil
                    }
                    noteTerminalCapabilityChange(
                        for: key,
                        hadTerminal: hadTerminal,
                        hasTerminal: supportsTerminal,
                        unavailable: acknowledgment.terminalUnavailable)
                }
                terminalFactsChanged(key)
            }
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
            if endpoint == parent, sameSocket == nil {
                failProfileUsageRequests { $0.endpoint == endpoint }
            }
            if endpoint == parent && machines[index].endpoint.id == endpoint.id {
                machines[index].capabilities = acknowledgment.capabilities ?? []
                machines[index].helloAck = supportAck
                machines[index].hasCurrentSessionList = false
                profileAdmissions[endpoint] = AccountProfileAdmission(generation: generation, id: UUID())
                // A new admission starts from no evidence; its census and lookups supply it again.
                accountProfileSharing[machines[index].id] = nil
                let admittedMachine = machines[index].id
                failProfileStatusRequests { $0.machineID == admittedMachine }
                failSessionChoicesRequests { $0.machineID == admittedMachine }
                dropProfileStatusOfAnotherKey(machineIndex: index)
                sessionProfileRecords = sessionProfileRecords.filter { $0.key.machineID != admittedMachine }
                sessionControlsBySession = sessionControlsBySession.filter { $0.key.machineID != admittedMachine }
                firstSessionHelloControlsBySession = firstSessionHelloControlsBySession.filter { $0.key.machineID != admittedMachine }
                if let sessionID = acknowledgment.sessionId {
                    firstSessionHelloControlsBySession[MachineSessionKey(machineID: admittedMachine, sessionID: sessionID)] = acknowledgment.controls
                    if let controls = acknowledgment.controls {
                        sessionControlsBySession[MachineSessionKey(machineID: admittedMachine, sessionID: sessionID)] = controls
                    }
                }
                forgetUncertainProfileCreates(machineIDs: [admittedMachine])
                machines[index].harnesses = acknowledgment.harnesses ?? NewSessionDraft.defaultHarnesses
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
            if let sessionID = acknowledgment.sessionId {
                sessionContextReports[MachineSessionKey(machineID: machines[index].id, sessionID: sessionID)] = acknowledgment.contextUsage
            }
            requestSessions(from: endpoint)
        case .sessions(let response):
            guard currentParentSocket else { return }
            if endpoint != parent, parent.relayPin == nil,
               !childOwnedByCurrentParent(endpoint, parent: parent, index: index) { return }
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
            for key in Set(terminalWatches.keys)
                .union(imageAttachmentRuntimes.keys)
                .union(activeImageAdmissions.values.map(\.key))
                .union(ownImages.sessionsWithEntries(machineID: machineID)) where key.machineID == machineID {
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
                    if session.source == "daemon" { sessionContextReports[key] = session.contextUsage }
                    transcriptRouteGenerations[key] = generation
                }
            }
            let sessionsBeforeMerge = machines[index].sessions
            machines[index].sessions = mergeSessions(
                machines[index].sessions,
                with: response.sessions
            )
            noteChatMediaSessionList(response.sessions, endpoint: endpoint, machineID: machineID)
            clearUnlistedSubagentState(from: endpoint, listed: response.sessions, machineIndex: index)
            noteSubagentChanges(from: sessionsBeforeMerge, machineIndex: index)
            for (key, previousBinding) in oldBindings {
                let currentBinding = attachedBinding(of: machines[index], sessionID: key.sessionID)
                if currentBinding == nil || currentBinding != previousBinding {
                    retireTerminalViews { $0 == key }
                    retireImageAttachments(where: { $0 == key }, sessionEnded: currentBinding == nil)
                    clearOwnImages(session: key, keepingBinding: currentBinding)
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
                for key in ownImages.sessionsWithEntries(machineID: machineID)
                where routeBySession[key] == endpoint && !liveSessionIDs.contains(key.sessionID) {
                    clearOwnImages(session: key)
                }
            }
            // Every route's own list is census for what it lists: in hub mode the hub lists no
            // sessions and each session daemon lists its own (#1788, J10 finding V1).
            if activeOrigin && currentParentSocket {
                applyProfileCensus(response.sessions, from: endpoint, machineIndex: index)
                applyControlsCensus(response.sessions, machineIndex: index)
                if helloAcksByEndpoint[endpoint]?.socketEpoch == callbackEpoch {
                    helloAcksByEndpoint[endpoint]?.socket.listedSessions = Dictionary(
                        response.sessions.filter { $0.source == "daemon" }.map {
                            ($0.sessionId, SocketFacts.ListedSession(
                                profile: $0.profile,
                                harness: $0.harness,
                                limitWait: $0.limitWait
                            ))
                        },
                        uniquingKeysWith: { _, latest in latest }
                    )
                }
            }
            if endpoint == parent && activeOrigin {
                machines[index].hasLoadedSessions = true
                machines[index].hasCurrentSessionList = true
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
                        forgetSessionActionState(key)
                        forgetChatMediaForSession(key)
                        clearOwnImages(session: key)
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
            clearComposerNotice(.refused(.promptUp), sessionID: message.sessionId, machineID: machines[index].id)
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
        case .sessionChoices(let response):
            receiveSessionChoicesResponse(response, from: endpoint, generation: generation,
                                          machineIndex: index, currentParentSocket: currentParentSocket)
        case .sessionChoicesUnreadable(let requestID):
            receiveSessionChoicesUnreadable(requestID: requestID, from: endpoint, generation: generation,
                                            machineIndex: index)
        case .sessionActionResult(let result, let socket):
            receiveSessionAction(result, endpoint: endpoint, socket: socket)
        case .sessionControlsUpdateResult(let result, let socket):
            receiveSessionControlsUpdateResult(result, endpoint: endpoint, socket: socket)
        case .sessionContextUsage(let sessionID, let usage):
            sessionContextReports[MachineSessionKey(machineID: machines[index].id, sessionID: sessionID)] = usage
        case .sessionControls(let sessionID, let controls):
            noteSessionControls(controls, machineIndex: index, sessionID: sessionID)
        case .profileStatus(let reply):
            receiveProfileStatus(reply, from: endpoint, generation: generation,
                                 machineIndex: index, currentParentSocket: currentParentSocket)
        case .profileUsageResponse(let response):
            if let route = usageRoute() { receiveProfileUsage(response, on: route) }
        case .profileUsageUpdate(let update):
            if let route = usageRoute() { receiveProfileUsage(update, on: route) }
        case .profileUsageUnreadable(let requestID):
            if let route = usageRoute() { receiveUnreadableProfileUsage(requestID, on: route) }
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
                forgetSessionActionState(killedKey)
                machines[index].sessionActivity[sessionId] = nil
                machines[index].questions.removeAll { $0.sessionId == sessionId }
                machines[index].questionConnectionSnapshots.removeValue(forKey: sessionId)
                transcriptsBySession[killedKey] = nil
                drafts.end(killedKey)
                dropAcceptedOutgoing(for: killedKey)
                userArrivals[killedKey] = nil
                transcriptRouteGenerations[killedKey] = nil
                sessionViewsBySession[killedKey] = nil
                subagentAttention[killedKey] = nil
                subagentControlNotices[killedKey] = nil
                composerNotices[killedKey] = nil
                composerClearStates[killedKey] = nil
                if let route = routeBySession[killedKey] { endBoardAttachment(sessionId, on: route) }
                forgetChatMediaForSession(killedKey)
                clearOwnImages(session: killedKey)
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
        case .error(let error, let socket, let boardOrigin):
            if let boardOrigin, receiveSessionActionError(error, endpoint: endpoint, socket: boardOrigin),
               error.code != "SESSION_ENDED", error.code != "AUTH_REQUIRED" { return }
            if let boardOrigin, receiveSessionControlsUpdateError(error, endpoint: endpoint, socket: boardOrigin),
               error.code != "SESSION_ENDED", error.code != "AUTH_REQUIRED" { return }
            noteChatMediaError(error, on: endpoint)
            if let route = usageRoute(), receiveProfileUsageError(error, on: route) { return }
            if receiveProfileStatusError(error, from: endpoint, generation: generation, machineIndex: index) { return }
            if receiveSessionChoicesError(error, from: endpoint, generation: generation, machineIndex: index) { return }
            // The attached session ended under this socket (M2).
            if error.code == "SESSION_ENDED", let attached = helloAcksByEndpoint[endpoint]?.attachedSessionID {
                endBoardAttachment(attached, on: endpoint)
                let endedKey = MachineSessionKey(machineID: machines[index].id, sessionID: attached)
                forgetSessionActionState(endedKey)
                drafts.end(endedKey)
                clearOwnImages(session: endedKey)
                composerClearStates[endedKey] = nil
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
                forgetSessionActionState(machineIDs: [machines[index].id])
                clearOwnImages(machineIDs: [machines[index].id])
                let requestIDs = resumeAttemptsByRequest.compactMap { requestID, attempt in
                    attempt.parent == endpoint ? requestID : nil
                }
                for requestID in requestIDs {
                    finishResume(requestID: requestID, error: error.message)
                }
            }
        case .transcriptComplete(let complete):
            let key = MachineSessionKey(machineID: machines[index].id, sessionID: complete.sessionId)
            guard routeBySession[key] == endpoint, transcriptLoadStartedOn[key] == generation else { return }
            finishTranscriptLoad(key, requestID: complete.requestId, completed: true)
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

    @discardableResult func requestSessions(from endpoint: MachineEndpoint) -> String? {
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

}
