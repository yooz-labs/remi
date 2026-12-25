import Foundation
import Observation
import RemiPush
import UserNotifications
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

/// Copies untrusted OS delivery fields across the delegate's actor boundary.
/// Verification still uses the original carrier and every displayed field.
public struct NativeRelayActionDelivery: Sendable {
    let carrier: Data?
    let title: String
    let subtitle: String
    let body: String
    let categoryIdentifier: String
    let identifier: String

    public init(content: UNNotificationContent, identifier: String) {
        carrier = NativeRelayNotifications.carrier(from: content.userInfo)
        title = content.title
        subtitle = content.subtitle
        body = content.body
        categoryIdentifier = content.categoryIdentifier
        self.identifier = identifier
    }
}

public struct NativeBackgroundTaskToken: Hashable, Sendable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = rawValue }
    public static let invalid = NativeBackgroundTaskToken(rawValue: -1)
}

@MainActor
public protocol NativeBackgroundTaskControlling: AnyObject {
    var backgroundTimeRemaining: TimeInterval { get }
    func beginBackgroundTask(
        withName taskName: String?,
        expirationHandler handler: (@MainActor @Sendable () -> Void)?
    ) -> NativeBackgroundTaskToken
    func endBackgroundTask(_ identifier: NativeBackgroundTaskToken)
}

/// App-only OS boundary. Preferences retain registration intent, never trust.
/// The notification extensions link RemiPush without this identity owner (#1242).
@MainActor
@Observable
public final class NativeRelayNotifications {
    public static let shared = NativeRelayNotifications()

    public private(set) var store: MachineStore?
    public private(set) var startupError: String?
    public private(set) var notice: String?
    /// Why this device has no usable APNs registration, from any path: an explicit Enable, the
    /// Preferences sheet's post-authorization request or the automatic refresh. `notice` is a
    /// one-off banner for an explicit Enable; this stays until a token arrives, so a screen can
    /// show it with a Retry (`retryAPNsRegistration`).
    public private(set) var registrationIssue: String?
    public private(set) var enabling = false
    public private(set) var notificationPresentationID: UUID?
    public private(set) var notificationSessionNavigation: MachineSessionKey?
    /// The machine whose usage a tapped usage warning opens. The warning does not name its profile.
    public private(set) var notificationUsageNavigation: String?
    public private(set) var lastBackgroundActionOutcome: RelayNotificationAnswerOutcome?
    public var presentsRelayNotification = false
    public var isForeground: Bool { foreground }
    @ObservationIgnored public private(set) var gracePending = false

    public nonisolated static let defaultBackgroundGraceSeconds: TimeInterval = 20
    public nonisolated static let minimumBackgroundHeadroomSeconds: TimeInterval = 5
    public nonisolated static let backgroundTimeRemainingCapThresholdSeconds: TimeInterval = 60

    @ObservationIgnored private var pushStore: RemiPushStore?
    @ObservationIgnored private var identityStore: ClientIdentityStore?
    @ObservationIgnored private let preferences: UserDefaults?
    @ObservationIgnored private var actionInFlight = false
    @ObservationIgnored private var backgroundStore: MachineStore?
    @ObservationIgnored private var backgroundTaskController: (any NativeBackgroundTaskControlling)?
    @ObservationIgnored private var onFlushProfiles: (@MainActor @Sendable (MachineStore) -> Void)?
    @ObservationIgnored private var onForegroundActivate: (@MainActor @Sendable (MachineStore) -> Void)?
    @ObservationIgnored private var suspensionEpoch = 0
    @ObservationIgnored private var activeBackgroundTask: (token: NativeBackgroundTaskToken, epoch: Int)?
    @ObservationIgnored private var graceTask: Task<Void, Never>?
    @ObservationIgnored private var quiesceTask: Task<Void, Never>?
    @ObservationIgnored private var activeDrain: (id: UUID, task: Task<Void, Never>)?
    @ObservationIgnored private var quiesceEpoch: Int?
    @ObservationIgnored private var expirationTriggered = false
    @ObservationIgnored private var pendingForegroundRecovery = false
    @ObservationIgnored private var actionSettledWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    @ObservationIgnored package var backgroundGraceDurationOverride: Duration?
    @ObservationIgnored package var backgroundDrainTimeout: Duration = .seconds(3)
    @ObservationIgnored package var actionShieldTimeout: Duration = .seconds(25)
    #if DEBUG
    @ObservationIgnored private var ownedTesting = false
    #if os(macOS)
    @ObservationIgnored private var fixtureValidation: (() throws -> Void)?
    @ObservationIgnored package var fixtureRequestedForTesting = false
    @ObservationIgnored package var fixtureEntryProbe: ((String) -> Void)?
    private var fixtureRequested: Bool { fixtureRequestedForTesting || NativeFixtureKeychainScope.requested }
    #endif
    @ObservationIgnored private var ownedSession: URLSession?
    /// The OS permission an owned test reports; a test changes it to stand in for Settings.
    @ObservationIgnored package var ownedNotificationAuthorization: Bool?
    @ObservationIgnored private var ownedAPNsEnvironment: String?
    /// Stands in for an unsigned process's missing APNs entitlement, which a test cannot sign.
    @ObservationIgnored package var ownedAPNsEnvironmentUnavailable = false
    @ObservationIgnored public var ownedBeforeActionSend: (@Sendable (String) async throws -> Void)?
    @ObservationIgnored public var ownedBeforeActionAnswer: (@Sendable () async -> Void)?
    #endif
    @ObservationIgnored private var foreground = false
    @ObservationIgnored private var lifecycle = UUID()
    @ObservationIgnored private var started = false
    @ObservationIgnored private var pendingCarrier: Data?
    @ObservationIgnored private var latestToken: Data?
    @ObservationIgnored private var tokenTask: Task<Void, Never>?
    @ObservationIgnored private var automaticTask: Task<Void, Never>?
    @ObservationIgnored private var tokenEnvironment: String?
    @ObservationIgnored private var disabledHosts: Set<String> = []
    @ObservationIgnored private var pendingRevocations: Set<String> = []
    @ObservationIgnored private var retryPolicy = PairedNotificationRetryPolicy()
    @ObservationIgnored private var permissionRevokedHosts: Set<String> = []
    /// The OS notification permission as last read (the automatic refresh, or an Enable or
    /// authorization the person granted). An automatic relay refresh needs it allowed.
    @ObservationIgnored private var notificationsAuthorized = false
    @ObservationIgnored private var lastRevocations: [String: Date] = [:]
    @ObservationIgnored private var lastAPNsRegistration: Date?
    #if DEBUG
    @ObservationIgnored var ownedPushRegistrationRequestCount = 0
    #endif
    @ObservationIgnored private var enableTask: Task<Void, Never>?
    @ObservationIgnored private var enableAttempt: UUID?
    @ObservationIgnored private var enablingEndpointID: String?
    @ObservationIgnored private var intentKey = ""
    @ObservationIgnored private var intents: Set<String> = []
    @ObservationIgnored private var permissionWait: (UUID, CheckedContinuation<Bool, Never>)?
    @ObservationIgnored private var tokenWait: (UUID, CheckedContinuation<Data?, Never>)?
    @ObservationIgnored private var permissionTimeout: Task<Void, Never>?
    @ObservationIgnored private var tokenTimeout: Task<Void, Never>?

    #if os(macOS) && DEBUG
    public nonisolated static func fixtureStartupAllowed() -> Bool {
        fixtureStartupAllowed(requested: NativeFixtureKeychainScope.requested) {
            guard try NativeFixtureKeychainScope.selected() != nil else { throw RemiPushError.unavailable }
        }
    }
    package nonisolated static func fixtureStartupAllowed(requested: Bool, validate: () throws -> Void) -> Bool {
        guard requested else { return true }
        do { try validate(); return true } catch { return false }
    }

    package static func fixturePreferences(requested: Bool, validate: () throws -> Void,
                                           open: () -> UserDefaults?) -> UserDefaults? {
        if requested {
            do { try validate() } catch { return nil }
        }
        return open()
    }
    #endif

    #if os(macOS) && DEBUG
    private convenience init() {
        self.init(fixtureRequested: NativeFixtureKeychainScope.requested,
                  validate: { _ = try NativeFixtureKeychainScope.selected() })
    }
    package init(fixtureRequested: Bool, validate: @escaping () throws -> Void) {
        fixtureValidation = fixtureRequested ? validate : nil
        preferences = Self.fixturePreferences(requested: fixtureRequested, validate: validate, open: { .standard })
        guard preferences != nil else {
            startupError = "The fixture configuration is unavailable."
            return
        }
        initializeConfiguredStores()
    }
    #else
    private init() {
        preferences = .standard
        initializeConfiguredStores()
    }
    #endif

    private func initializeConfiguredStores() {
        initializeConfiguredStores(
            loadPushStore: { try RemiPushStore.configured() },
            service: NativeIdentityRecordStore.defaultService,
            account: NativeIdentityRecordStore.defaultAccount
        )
    }

    package func initializeConfiguredStores(
        loadPushStore: () throws -> RemiPushStore,
        service: String,
        account: String
    ) {
        defer {
            closePushStoreIfSuspended()
        }
        do {
            let push = try loadPushStore()
            pushStore = push
            let identity = ClientIdentityStore(service: service, account: account, pushStore: push)
            identityStore = identity
            // Cold background launches must not migrate, reconcile or create Dpk.
            _ = try identity.loadCurrent()
        } catch {
            startupError = "Device identity is unavailable. Open Remi in the foreground to continue."
        }
        if let preferences, let namespace = Bundle.main.object(forInfoDictionaryKey: "RemiPushNamespace") as? String,
           ["native-debug", "native-release"].contains(namespace) {
            intentKey = "remi.relay.notification-intent.\(namespace)"
            intents = Set((preferences.stringArray(forKey: intentKey) ?? []).prefix(128))
            disabledHosts = Set((preferences.stringArray(forKey: intentKey + ".disabled") ?? []).prefix(128))
            pendingRevocations = disabledHosts
        }
    }

    #if DEBUG
    package convenience init(ownedColdDefaultsSuite defaultsSuite: String,
                             loadPushStore: () throws -> RemiPushStore,
                             service: String, account: String) throws {
        let prefix = "live.yooz.remi.tests.notifications."
        guard defaultsSuite.hasPrefix(prefix),
              UUID(uuidString: String(defaultsSuite.dropFirst(prefix.count))) != nil,
              let defaults = UserDefaults(suiteName: defaultsSuite) else { throw RemiPushError.invalid }
        self.init(ownedDefaults: defaults)
        initializeConfiguredStores(loadPushStore: loadPushStore, service: service, account: account)
    }

    private init(ownedDefaults: UserDefaults) {
        preferences = ownedDefaults
        ownedTesting = true
    }
    #endif

    #if os(macOS) && DEBUG
    package init(fixtureNotificationsForTesting: Void) {
        preferences = nil
        fixtureRequestedForTesting = true
        ownedTesting = true
    }
    package func exerciseFixtureRegistrationForTesting() {
        startAutomaticRegistration()
        registerWithAPNs()
    }
    #endif

    #if DEBUG
    /// The actual cold action caller can run against UUID Keychain/SQLite state.
    /// This entry point never reads configured app groups or standard preferences.
    public init(ownedPushStore: RemiPushStore, ownedIdentityStore: ClientIdentityStore,
                defaultsSuite: String, ownedSession: URLSession? = nil,
                ownedForegroundEndpoints: [MachineEndpoint]? = nil,
                ownedNotificationAuthorization: Bool? = nil, ownedAPNsEnvironment: String? = nil) throws {
        let prefix = "live.yooz.remi.tests.notifications."
        guard ownedPushStore.isOwnedTestStore,
              ownedIdentityStore.isOwnedTestIdentity(for: ownedPushStore),
              defaultsSuite.hasPrefix(prefix),
              UUID(uuidString: String(defaultsSuite.dropFirst(prefix.count))) != nil,
              let defaults = UserDefaults(suiteName: defaultsSuite),
              ownedAPNsEnvironment == nil || ownedAPNsEnvironment == "sandbox" else { throw RemiPushError.invalid }
        preferences = defaults
        pushStore = ownedPushStore
        identityStore = ownedIdentityStore
        ownedTesting = true
        self.ownedSession = ownedSession
        self.ownedNotificationAuthorization = ownedNotificationAuthorization
        self.ownedAPNsEnvironment = ownedAPNsEnvironment
        intentKey = "remi.relay.notification-intent.owned"
        intents = Set((defaults.stringArray(forKey: intentKey) ?? []).prefix(128))
        disabledHosts = Set((defaults.stringArray(forKey: intentKey + ".disabled") ?? []).prefix(128))
        pendingRevocations = disabledHosts
        do { _ = try ownedIdentityStore.loadCurrent() }
        catch { startupError = "The owned device identity is unavailable." }
        if !foreground {
            ownedPushStore.prepareForSuspension()
        }
        if let ownedForegroundEndpoints {
            guard let identity = try ownedIdentityStore.loadCurrent(),
                  ownedForegroundEndpoints.allSatisfy({ endpoint in
                      if let pin = endpoint.relayPin { return URLComponents(string: pin.relayURL)?.host == "127.0.0.1" }
                      return endpoint.host == "127.0.0.1"
                  })
            else { throw RemiPushError.unavailable }
            let current = MachineStore(endpoints: ownedForegroundEndpoints, identity: identity,
                clientVersion: "owned-foreground-lifecycle", clientId: UUID().uuidString.lowercased(),
                pushStore: ownedPushStore)
            if let ownedSession { current.useOwnedTestSession(ownedSession) }
            store = current
        }
    }
    #endif

    public nonisolated static func graceWindowDuration(
        backgroundTimeRemaining remaining: TimeInterval,
        requestedSeconds: TimeInterval = defaultBackgroundGraceSeconds
    ) -> Duration? {
        guard !remaining.isNaN, remaining > minimumBackgroundHeadroomSeconds else {
            return nil
        }
        let boundedRequested = requestedSeconds.isFinite && requestedSeconds > 0
            ? requestedSeconds
            : defaultBackgroundGraceSeconds
        let clampedSeconds: TimeInterval
        if !remaining.isFinite || remaining > backgroundTimeRemainingCapThresholdSeconds {
            clampedSeconds = boundedRequested
        } else {
            clampedSeconds = min(boundedRequested, remaining - minimumBackgroundHeadroomSeconds)
        }
        guard clampedSeconds > 0 else { return nil }
        let milliseconds = Int64((clampedSeconds * 1000).rounded())
        guard milliseconds > 0 else { return nil }
        return .milliseconds(milliseconds)
    }

    private nonisolated static func seconds(from duration: Duration) -> TimeInterval {
        let components = duration.components
        return TimeInterval(components.seconds) + TimeInterval(components.attoseconds) / 1_000_000_000_000_000_000
    }

    public func configureBackgroundSuspension(
        controller: (any NativeBackgroundTaskControlling)?,
        onFlushProfiles: (@MainActor @Sendable (MachineStore) -> Void)? = nil,
        onForegroundActivate: (@MainActor @Sendable (MachineStore) -> Void)? = nil
    ) {
        backgroundTaskController = controller
        self.onFlushProfiles = onFlushProfiles
        self.onForegroundActivate = onForegroundActivate
    }

    package func waitForBackgroundQuiesce() async {
        await graceTask?.value
        await quiesceTask?.value
    }

    /// Called only by an active foreground scene. Existing v2 identities use a
    /// strict read; creation and legacy migration are confined to this boundary.
    public func activate() {
        guard preferences != nil else { return }
        #if DEBUG
        // Cold owned callers still cannot bootstrap identity or OS configuration.
        guard !ownedTesting || store != nil else { return }
        #endif
        guard !foreground else { return }
        foreground = true
        lifecycle = UUID()
        cancelPendingBackgroundSuspension()
        if store == nil {
            do {
                #if os(macOS) && DEBUG
                try fixtureValidation?()
                #endif
                if pushStore == nil {
                    let push = try RemiPushStore.configured()
                    pushStore = push
                    identityStore = ClientIdentityStore(service: NativeIdentityRecordStore.defaultService,
                        account: NativeIdentityRecordStore.defaultAccount, pushStore: push)
                }
                guard let pushStore, let identityStore else { throw RemiPushError.unavailable }
                let currentIdentity: ClientIdentity?
                do {
                    currentIdentity = try identityStore.loadCurrent()
                } catch {
                    // The foreground provider migrates legacy records, but never
                    // replaces protected, corrupt or unavailable Keychain records.
                    currentIdentity = nil
                }
                let identity = try currentIdentity ?? identityStore.loadOrCreate()
                let saved = try MachineConfigurationStore.shared.loadProfilesValidated()
                let startup = saved.map { profile in
                    MachineRouteProfile(machineID: profile.machineID,
                        routes: Self.startupEndpoints(from: profile.routes), displayName: profile.displayName,
                        connectionPreference: profile.connectionPreference, machinePublicKey: profile.machinePublicKey,
                        navigationID: profile.navigationID)
                }.filter { !$0.routes.isEmpty }
                let current = MachineStore(profiles: startup,
                    identity: identity,
                    clientVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0",
                    clientId: clientID(), pushStore: pushStore)
                if ChatMediaFeature.enabled { current.configureChatMediaCache(.appCache()) }
                // A preference cannot install missing or revoked SQLite trust.
                for endpoint in current.notificationEligibleEndpoints where intents.contains(endpoint.id) {
                    current.restoreRelayNotificationIntent(on: endpoint)
                }
                store = current
                startupError = nil
            } catch is MachineConfigurationStore.ReadError {
                startupError = "Saved connection settings could not be read. Recover those settings before connecting."
            } catch {
                startupError = "Device identity is unavailable. Remi cannot sign answers with this identity."
            }
        }
        guard let store, let preferences else { return }
        store.automaticRelayRefreshAdmission = { [weak self, weak store] endpoint in
            guard let self, let store else { return nil }
            return self.admitAutomaticRelayRefresh(endpoint, on: store)
        }
        onForegroundActivate?(store)
        if store.updateNotificationPreferences(NativeNotificationPreferences.read(from: preferences)) { retryPolicy.resetAll() }
        let alreadyStarted = started
        startForegroundStoreIfNeeded()
        // Mac background entry keeps its menu-bar transports alive, and iOS inside
        // the background grace window preserves healthy sockets too. Returning to
        // the foreground starts a bounded recovery episode without dropping healthy roots.
        if alreadyStarted {
            if actionInFlight {
                pendingForegroundRecovery = true
            } else {
                pendingForegroundRecovery = false
                store.foregroundRecoveryActivated()
            }
        } else {
            pendingForegroundRecovery = false
        }
        if let carrier = pendingCarrier {
            pendingCarrier = nil
            presentOriginalCarrier(carrier, in: store)
        }
        startAutomaticRegistration()
        // A first host can be paired later in this scene. Token acquisition is
        // independent of that host's foreground-route census (#1680).
        registerWithAPNs()
        replayCachedToken()
    }

    /// Retries foreground identity loading after a protected store or provider
    /// was temporarily unavailable. Existing identity material is never replaced.
    public func retryStartup() {
        guard store == nil else { return }
        foreground = false
        activate()
    }

    package static func startupEndpoints(from saved: [MachineEndpoint]) -> [MachineEndpoint] {
        saved
    }

    /// Transient inactive scenes (including the permission dialog) retain the
    /// request. Background entry releases every bounded OS continuation.
    public func background(suspendForegroundConnections: Bool = true) {
        foreground = false
        pendingForegroundRecovery = false
        lifecycle = UUID()
        // The person may revoke permission in Settings while Remi is away. Until the next
        // foreground read, an automatic relay refresh must not use the old answer.
        notificationsAuthorized = false
        cancelEnable()
        automaticTask?.cancel(); automaticTask = nil
        tokenTask?.cancel(); tokenTask = nil
        finishPermission(false)
        finishToken(nil)
        enabling = false

        // #1385: the phone relies on bounded push actions while idle. The Mac
        // explicitly retains its continuous menu-bar monitoring instead.
        guard suspendForegroundConnections else { return }

        if let store {
            onFlushProfiles?(store)
        }

        guard let controller = backgroundTaskController else {
            if started {
                started = false
                store?.suspendForegroundConnections()
            }
            if !actionInFlight {
                pushStore?.prepareForSuspension()
            }
            return
        }

        if gracePending || (activeBackgroundTask != nil && quiesceTask != nil) {
            return
        }

        guard started else {
            gracePending = false
            if !actionInFlight && quiesceTask == nil {
                pushStore?.prepareForSuspension()
            }
            return
        }

        suspensionEpoch &+= 1
        let epoch = suspensionEpoch
        expirationTriggered = false
        graceTask?.cancel()
        graceTask = nil

        let token = controller.beginBackgroundTask(withName: "live.yooz.remi.suspension-quiesce") { [weak self] in
            self?.handleBackgroundTaskExpiration(epoch: epoch)
        }
        if token != .invalid {
            activeBackgroundTask = (token, epoch)
        }

        let requestedSeconds = backgroundGraceDurationOverride.map(Self.seconds(from:)) ?? Self.defaultBackgroundGraceSeconds
        let grace = token == .invalid
            ? nil
            : Self.graceWindowDuration(
                backgroundTimeRemaining: controller.backgroundTimeRemaining,
                requestedSeconds: requestedSeconds
            )

        if let grace {
            gracePending = true
            graceTask = Task { [weak self] in
                do {
                    try await Task.sleep(for: grace)
                } catch {
                    return
                }
                self?.graceDidExpire(epoch: epoch)
            }
        } else {
            gracePending = false
            beginQuiesce(epoch: epoch, fromExpiration: false)
        }
    }

    private func cancelPendingBackgroundSuspension() {
        suspensionEpoch &+= 1
        graceTask?.cancel()
        graceTask = nil
        gracePending = false
        expirationTriggered = false
        wakeActionWaiters()
        endActiveBackgroundTask()
    }

    private func graceDidExpire(epoch: Int) {
        guard !foreground, suspensionEpoch == epoch, gracePending else { return }
        graceTask = nil
        gracePending = false
        beginQuiesce(epoch: epoch, fromExpiration: false)
    }

    private func handleBackgroundTaskExpiration(epoch: Int) {
        guard suspensionEpoch == epoch else { return }
        expirationTriggered = true
        graceTask?.cancel()
        graceTask = nil
        gracePending = false
        wakeActionWaiters()
        activeDrain?.task.cancel()
        if quiesceEpoch != epoch {
            beginQuiesce(epoch: epoch, fromExpiration: true)
        }
    }

    private func beginQuiesce(epoch: Int, fromExpiration: Bool) {
        let previous = quiesceTask
        quiesceEpoch = epoch
        quiesceTask = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            defer {
                if self.quiesceEpoch == epoch {
                    self.quiesceTask = nil
                    self.quiesceEpoch = nil
                }
                self.closePushStoreIfSuspended()
            }
            if !fromExpiration && !self.expirationTriggered && self.actionInFlight {
                await self.waitForActionToSettle(timeout: self.actionShieldTimeout, epoch: epoch)
            }
            guard !self.foreground, self.suspensionEpoch == epoch else {
                self.endBackgroundTask(for: epoch)
                return
            }
            self.gracePending = false
            if self.started {
                self.started = false
                if let store = self.store {
                    self.onFlushProfiles?(store)
                    let drainTimeout = (fromExpiration || self.expirationTriggered)
                        ? min(self.backgroundDrainTimeout, .milliseconds(500))
                        : self.backgroundDrainTimeout
                    let drainID = UUID()
                    let drainTask = Task { @MainActor in
                        await store.suspendForegroundConnectionsAndDrain(timeout: drainTimeout)
                    }
                    self.activeDrain = (drainID, drainTask)
                    await drainTask.value
                    if self.activeDrain?.id == drainID {
                        self.activeDrain = nil
                    }
                    if !self.foreground, self.suspensionEpoch == epoch {
                        self.onFlushProfiles?(store)
                    }
                }
            } else if let store = self.store {
                self.onFlushProfiles?(store)
            }
            guard !self.foreground, self.suspensionEpoch == epoch else {
                self.endBackgroundTask(for: epoch)
                return
            }
            if !self.actionInFlight || fromExpiration || self.expirationTriggered {
                self.pushStore?.prepareForSuspension()
            }
            self.endBackgroundTask(for: epoch)
        }
    }

    private func closePushStoreIfSuspended() {
        if !foreground && !gracePending && quiesceTask == nil && !actionInFlight {
            pushStore?.prepareForSuspension()
        }
    }

    private func endBackgroundTask(for epoch: Int) {
        guard activeBackgroundTask?.epoch == epoch else { return }
        endActiveBackgroundTask()
    }

    private func endActiveBackgroundTask() {
        guard let active = activeBackgroundTask else { return }
        activeBackgroundTask = nil
        guard active.token != .invalid else { return }
        backgroundTaskController?.endBackgroundTask(active.token)
    }

    private func wakeActionWaiters() {
        let waiters = actionSettledWaiters
        actionSettledWaiters.removeAll()
        for waiter in waiters.values {
            waiter.resume()
        }
    }

    private func resumeActionWaiter(_ id: UUID) {
        actionSettledWaiters.removeValue(forKey: id)?.resume()
    }

    private func waitForActionToSettle(timeout: Duration, epoch: Int) async {
        while actionInFlight && !foreground && suspensionEpoch == epoch && !expirationTriggered {
            let id = UUID()
            let timer = Task { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                self?.resumeActionWaiter(id)
            }
            await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    if !actionInFlight || foreground || suspensionEpoch != epoch || expirationTriggered {
                        continuation.resume()
                    } else {
                        actionSettledWaiters[id] = continuation
                    }
                }
            } onCancel: { [weak self] in
                Task { @MainActor in self?.resumeActionWaiter(id) }
            }
            timer.cancel()
            return
        }
    }

    public func clearNotice() {
        notice = nil
    }

    /// Persisted choices are only preferences; existing machine trust and
    /// connection policy remain the authority for each registration.
    public func notificationPreferencesDidChange() {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("preferences")
        #endif
        guard let preferences else { return }
        // A connected host should receive a changed snapshot on the next bounded
        // refresh rather than waiting for the normal renewal or retry interval. An
        // unchanged snapshot keeps every host's backoff.
        if store?.updateNotificationPreferences(NativeNotificationPreferences.read(from: preferences)) == true {
            retryPolicy.resetAll()
        }
    }

    /// Call right after the OS grants notification permission (the Preferences
    /// sheet's Enable). Requests the device token now; the automatic refresh, which
    /// polls every three seconds, then registers every connected host with it. Backoff
    /// resets only for a new token (`acceptPushToken`) or for hosts the refresh saw
    /// without permission.
    public func notificationAuthorizationGranted() {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        #endif
        guard foreground, store != nil else { return }
        notificationsAuthorized = true
        registerWithAPNs(force: true)
        replayCachedToken()
    }

    /// The Retry beside `registrationIssue`: asks APNs for the token again, and resolves the
    /// signed environment again for a token already received. The issue stays until APNs
    /// delivers a token (`acceptPushToken`); replaying the cached one does not clear it.
    public func retryAPNsRegistration() {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        #endif
        guard foreground, store != nil else { return }
        registerWithAPNs(force: true)
        replayCachedToken()
    }

    public func hasRelayNotificationIntent(for endpoint: MachineEndpoint) -> Bool {
        intents.contains(endpoint.id)
    }

    /// Local categories share the app/NSE publication lease and preserve secure IDs.
    public func mergeLocalNotificationCategories(_ categories: Set<UNNotificationCategory>) async -> Bool {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return false }
        fixtureEntryProbe?("categories")
        #endif
        guard let pushStore else { return false }
        return await withCheckedContinuation { continuation in
            pushStore.mergeNotificationCategories(categories) { continuation.resume(returning: $0) }
        }
    }

    public func enable(on endpoint: MachineEndpoint) {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { notice = "Notifications are unavailable in a fixture."; return }
        fixtureEntryProbe?("enable")
        #endif
        guard foreground, !enabling, let current = store,
              current.notificationEligibleEndpoints.contains(endpoint) else {
            notice = "Finish pairing and open Remi before enabling notifications."
            return
        }
        let epoch = lifecycle
        let attempt = UUID()
        enableAttempt = attempt
        enablingEndpointID = endpoint.id
        enabling = true
        notice = "Allow notifications to receive alerts."
        enableTask = Task { [weak self, weak current] in
            guard let self, let current else { return }
            defer {
                if self.enableAttempt == attempt {
                    self.enabling = false
                    self.enableTask = nil
                    self.enableAttempt = nil
                    self.enablingEndpointID = nil
                }
            }
            guard self.isEnableCurrent(current, epoch, attempt, endpoint), !Task.isCancelled else { return }
            let allowed = await self.requestPermission()
            guard self.isEnableCurrent(current, epoch, attempt, endpoint), !Task.isCancelled else { return }
            self.notificationsAuthorized = allowed
            guard allowed else {
                self.notice = "Notification permission is unavailable. Review Remi in system notification settings."
                self.enabling = false; return
            }
            guard let token = await self.requestToken(), self.isEnableCurrent(current, epoch, attempt, endpoint), !Task.isCancelled else {
                if self.isEnableCurrent(current, epoch, attempt, endpoint) {
                    self.notice = "APNs registration did not complete. Try enabling notifications again."
                    self.enabling = false
                }
                return
            }
            guard let environment = await self.resolveAPNsEnvironment(stillCurrent: { [weak self, weak current] in
                guard let self, let current else { return false }
                return self.isEnableCurrent(current, epoch, attempt, endpoint) && !Task.isCancelled
            }), self.isEnableCurrent(current, epoch, attempt, endpoint), !Task.isCancelled else {
                if self.isEnableCurrent(current, epoch, attempt, endpoint) {
                    self.notice = "The signed APNs environment is unavailable. Notifications require a signed app."
                    self.enabling = false
                }
                return
            }
            self.installPushToken(token, environment: environment, on: current)
            // The token and preferences this Enable registers with. A change while it runs
            // resets the backoff for the new inputs; this attempt's result is then stale.
            var inputs = current.notificationInputsGeneration
            let connected = current.machines.contains { $0.endpoint == endpoint && $0.status == .connected }
            let admission = current.notificationAdmissionEpoch(for: endpoint)
            let reconnecting = endpoint.relayPin != nil && !connected
            if reconnecting {
                // No authenticated socket to register on: the store reconnects and
                // registers once that socket reaches authenticated `.connected`.
                await current.enableRelayNotifications(on: endpoint)
            } else {
                // An explicit Enable waits for an automatic registration in flight
                // instead of racing it or being dropped.
                // Its inputs are those read when the queued registration started, so a change
                // while it waited does not make a real failure of that registration stale.
                if let started = await current.ensurePushSubscription(for: endpoint,
                    continueAfterInactivity: current.pairedNotificationState(for: endpoint) == .renewalRequired,
                    waitForInFlight: true) { inputs = started }
            }
            guard self.isEnableCurrent(current, epoch, attempt, endpoint), !Task.isCancelled else { return }
            let state = current.pairedNotificationState(for: endpoint)
            let stale = current.notificationInputsGeneration != inputs
            if let host = current.machines.first(where: { $0.endpoint == endpoint })?.id {
                self.disabledHosts.remove(host); self.pendingRevocations.remove(host)
                // A stale attempt's failure must not park the newer token or preferences.
                if !stale { self.retryPolicy.record(host: host, state: state, admission: admission, now: Date()) }
                self.saveDisabledHosts()
            }
            self.intents.insert(endpoint.id)
            self.saveIntents()
            // Keep a failure visible; a registration that completed, a relay that is still
            // reconnecting to register, or an attempt the newer inputs superseded (the
            // automatic refresh registers those) clears it.
            self.notice = reconnecting || stale ? nil
                : state.flatMap { state in state.guidance.map { "\(state.title): \($0)" } }
            self.enabling = false
        }
    }

    /// Cancel before a remove or same-ID replacement, including failed Forget.
    /// A suspended OS callback must never enable the replacement endpoint.
    public func machineWillChange(_ endpoint: MachineEndpoint) {
        if enablingEndpointID == endpoint.id { cancelEnable() }
    }

    /// The caller supplies only a successful durable removeMachine result.
    public func didForget(_ endpoint: MachineEndpoint) {
        machineWillChange(endpoint)
        if intents.remove(endpoint.id) != nil { saveIntents() }
    }

    public func revoke(on endpoint: MachineEndpoint) {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("revoke")
        #endif
        guard let current = store, let host = current.machines.first(where: { $0.endpoint == endpoint })?.id else { return }
        machineWillChange(endpoint)
        disabledHosts.insert(host); pendingRevocations.insert(host)
        saveDisabledHosts()
        Task { [weak self, weak current] in
            guard let self, let current else { return }
            if await current.revokePairedNotifications(on: endpoint) { self.pendingRevocations.remove(host) }
            self.retryPolicy.reset(host: host)
        }
    }

    public func isDisabled(on endpoint: MachineEndpoint) -> Bool {
        guard let host = store?.machines.first(where: { $0.endpoint == endpoint })?.id else { return false }
        return disabledHosts.contains(host)
    }

    /// Invoke after the store's durable Forget succeeds. A failed Forget leaves
    /// its endpoint present and keeps the recoverable preference intent.
    public func reconcileEndpoints() {
        guard let store else { return }
        let present = Set(store.machines.map { $0.endpoint.id })
        let retained = intents.intersection(present)
        if retained != intents { intents = retained; saveIntents() }
        let hosts = Set(store.machines.map(\.id))
        disabledHosts.formIntersection(hosts); pendingRevocations.formIntersection(hosts)
        saveDisabledHosts()
    }

    /// The APNs registration success callback. Only this clears `registrationIssue`: a token
    /// APNs has just delivered is the evidence the registration works.
    public func acceptPushToken(_ token: Data) {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("token")
        #endif
        guard !token.isEmpty, token.count <= 256 else { finishToken(nil); return }
        registrationIssue = nil
        applyPushToken(token)
    }

    /// Activation, a granted permission and Retry resolve the cached token's environment again.
    /// That token is not a new APNs success, so a published `registrationIssue` stays until the
    /// APNs callback delivers one.
    private func replayCachedToken() {
        if let latestToken { applyPushToken(latestToken) }
    }

    private func applyPushToken(_ token: Data) {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        #endif
        latestToken = token
        finishToken(token)
        guard foreground, let current = store else { return }
        let epoch = lifecycle
        tokenTask?.cancel()
        tokenTask = Task { [weak self, weak current] in
            guard let self, let current else { return }
            let environment = await self.resolveAPNsEnvironment(stillCurrent: { [weak self, weak current] in
                guard let self, let current else { return false }
                return self.isCurrent(current, epoch) && self.latestToken == token && !Task.isCancelled
            })
            guard self.isCurrent(current, epoch), self.latestToken == token, !Task.isCancelled else { return }
            guard let environment else {
                // An explicit Enable reports this in its own notice.
                if !self.enabling { self.registrationIssue = Self.signedEnvironmentUnavailable }
                return
            }
            self.installPushToken(token, environment: environment, on: current)
        }
    }

    /// The signed APNs environment, or an owned test's stand-in for the entitlement it cannot sign.
    private func resolveAPNsEnvironment(stillCurrent: @escaping @MainActor () -> Bool) async -> String? {
        #if DEBUG
        if ownedTesting, ownedAPNsEnvironmentUnavailable { return nil }
        if ownedTesting, let owned = ownedAPNsEnvironment { return owned }
        #endif
        return await RemiPushStore.runtimeAPNsEnvironment(stillCurrent: stillCurrent)
    }

    static let registrationFailed =
        "APNs registration failed, so alerts cannot reach this device while Remi is closed."
    static let signedEnvironmentUnavailable =
        "The signed APNs environment is unavailable. Notifications require a signed app."

    /// The one token update for both an explicit Enable and the APNs callback. The OS
    /// repeats an unchanged token on every activation, so only a new token resets the
    /// hosts' backoff; whichever path installs it first does the reset, and the other
    /// then sees an unchanged token.
    @discardableResult
    func installPushToken(_ token: Data, environment: String, on current: MachineStore) -> Bool {
        tokenEnvironment = environment
        guard current.updateRelayPushToken(token, environment: environment) else { return false }
        retryPolicy.resetAll()
        return true
    }

    public func pushRegistrationFailed() {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("failure")
        #endif
        finishToken(nil)
        // An explicit Enable reports the failure in its own notice; every other path (the
        // Preferences sheet's post-authorization request, the automatic refresh) would
        // otherwise drop it, so it is kept where a screen can show it with a Retry.
        if enabling {
            notice = "APNs registration failed. Try enabling notifications again."
        } else {
            registrationIssue = Self.registrationFailed
        }
    }

    /// Default taps reopen the original capsule. Stale action identifiers and
    /// malformed v2 markers are consumed by delegates and never routed directly.
    public func openDefaultTap(carrier: Data?) {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("tap")
        #endif
        let original = carrier ?? Data()
        guard foreground, let store else { pendingCarrier = original; return }
        presentOriginalCarrier(original, in: store)
    }

    public func consumeNotificationSessionNavigation(_ destination: MachineSessionKey) {
        if notificationSessionNavigation == destination { notificationSessionNavigation = nil }
    }
    public func consumeNotificationUsageNavigation() { notificationUsageNavigation = nil }
    private func presentOriginalCarrier(_ original: Data, in store: MachineStore) {
        store.openRelayNotification(carrier: original)
        if let destination = store.notificationSessionDestination {
            notificationSessionNavigation = destination
            notificationPresentationID = nil
            presentsRelayNotification = false
            return
        }
        if let machineID = store.notificationUsageMachineID {
            notificationUsageNavigation = machineID
            closeNotification()
            return
        }
        notificationPresentationID = UUID()
        presentsRelayNotification = true
    }

    /// Only the OS delegate's original content and action identifier enter this
    /// boundary. Shared verification supplies an immutable signed-choice context.
    /// No UI card, NSE flag, outer route or saved preference grants authority.
    public func receiveAction(_ delivery: NativeRelayActionDelivery) async -> RelayNotificationAnswerOutcome {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return .refused }
        fixtureEntryProbe?("delivery")
        #endif
        guard let carrier = delivery.carrier,
              let value = try? JSONSerialization.jsonObject(with: carrier) else {
            lastBackgroundActionOutcome = .refused
            closePushStoreIfSuspended()
            return .refused
        }
        let content = UNMutableNotificationContent()
        content.userInfo = ["remiPush": value]
        content.title = delivery.title
        content.subtitle = delivery.subtitle
        content.body = delivery.body
        content.categoryIdentifier = delivery.categoryIdentifier
        return await receiveAction(content: content, identifier: delivery.identifier)
    }

    public func receiveAction(content: UNNotificationContent, identifier: String) async -> RelayNotificationAnswerOutcome {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return .refused }
        fixtureEntryProbe?("action")
        #endif
        guard !actionInFlight else { return .busy }
        actionInFlight = true
        defer {
            backgroundStore = nil
            actionInFlight = false
            wakeActionWaiters()
            startForegroundStoreIfNeeded()
            if pendingForegroundRecovery, foreground, started, let store {
                pendingForegroundRecovery = false
                store.foregroundRecoveryActivated()
            }
            closePushStoreIfSuspended()
        }
        do {
            guard let pushStore, let identityStore, !Task.isCancelled else { throw RemiPushError.unavailable }
            let verified = try pushStore.verifyAction(content: content, identifier: identifier)
            #if DEBUG
            if ownedTesting, let observer = ownedBeforeActionAnswer {
                await observer()
            }
            #endif
            let current: MachineStore
            if let store {
                current = store
            } else {
                // Strict-read only: a cold notification must never create,
                // migrate or reconcile private/public identity authority.
                guard let identity = try identityStore.loadCurrent(), !identity.requiresAppUnlock else {
                    throw RemiPushError.unavailable
                }
                #if DEBUG
                if !ownedTesting {
                    MachineConnectionPolicyFence.shared.seed(try MachineConfigurationStore.shared.loadProfilesValidated())
                }
                #else
                MachineConnectionPolicyFence.shared.seed(try MachineConfigurationStore.shared.loadProfilesValidated())
                #endif
                current = MachineStore(endpoints: [], identity: identity,
                    clientVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0",
                    clientId: UUID().uuidString.lowercased(), pushStore: pushStore)
                #if DEBUG
                if let ownedSession { current.useOwnedTestSession(ownedSession) }
                #endif
                backgroundStore = current
            }
            #if DEBUG
            if ownedTesting, let observer = ownedBeforeActionSend {
                current.ownedBeforeNativeSend = { proof in try await observer(proof.id) }
            }
            #endif
            try pushStore.recheckAction(verified)
            guard !Task.isCancelled else { throw RemiPushError.unavailable }
            let result = await current.answerRelayNotification(action: verified)
            lastBackgroundActionOutcome = result
            return result
        } catch {
            lastBackgroundActionOutcome = .refused
            return .refused
        }
    }

    public func closeNotification() {
        presentsRelayNotification = false
        notificationPresentationID = nil
        store?.closeRelayNotification()
    }

    public nonisolated static func carrier(from userInfo: [AnyHashable: Any]) -> Data? {
        guard let value = userInfo["remiPush"], JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
              data.count <= 16_384 else { return nil }
        return data
    }

    #if os(macOS) && DEBUG
    package nonisolated static func fixturePresentation(requested: Bool, proceed: () -> Bool) -> Bool {
        guard !requested else { return false }
        return proceed()
    }
    package nonisolated static func fixtureDismiss(requested: Bool, proceed: () -> Void) -> Bool {
        guard !requested else { return false }
        proceed(); return true
    }
    #endif

    /// No Dpk read or creation is needed for either presentation or quiet dismiss.
    public nonisolated static func allowsPresentation(_ content: UNNotificationContent) -> Bool {
        #if os(macOS) && DEBUG
        return fixturePresentation(requested: NativeFixtureKeychainScope.requested) {
            configuredPresentation(content)
        }
        #else
        return configuredPresentation(content)
        #endif
    }
    private nonisolated static func configuredPresentation(_ content: UNNotificationContent) -> Bool {
        guard content.userInfo["remiPush"] != nil,
              let push = try? RemiPushStore.configured() else { return false }
        defer { push.prepareForSuspension() }
        let preferences = NativeNotificationPreferences.read(from: .standard)
        return push.allowsPresentation(content, policy: .selected(questions: preferences.questions,
            turnComplete: preferences.turnComplete, usageWarning: preferences.usageWarning))
    }

    public nonisolated static func receiveDismiss(carrier: Data?, completion: @escaping @Sendable (Bool?) -> Void) {
        #if os(macOS) && DEBUG
        guard fixtureDismiss(requested: NativeFixtureKeychainScope.requested, proceed: {
            configuredDismiss(carrier: carrier, completion: completion)
        }) else { completion(nil); return }
        #else
        configuredDismiss(carrier: carrier, completion: completion)
        #endif
    }
    private nonisolated static func configuredDismiss(carrier: Data?, completion: @escaping @Sendable (Bool?) -> Void) {
        guard let carrier, let push = try? RemiPushStore.configured() else { completion(nil); return }
        push.receiveDismiss(carrier: carrier) { result in
            push.prepareForSuspension()
            completion(result)
        }
    }

    private func isCurrent(_ current: MachineStore, _ epoch: UUID) -> Bool {
        foreground && lifecycle == epoch && store === current
    }
    private func isEnableCurrent(_ current: MachineStore, _ epoch: UUID, _ attempt: UUID,
                                 _ endpoint: MachineEndpoint) -> Bool {
        isCurrent(current, epoch) && enableAttempt == attempt && current.notificationEligibleEndpoints.contains(endpoint)
    }
    private func cancelEnable() {
        enableAttempt = nil; enablingEndpointID = nil
        enableTask?.cancel(); enableTask = nil
        finishPermission(false); finishToken(nil)
        enabling = false
    }
    private func saveIntents() {
        guard !intentKey.isEmpty, let preferences else { return }
        preferences.set(intents.sorted(), forKey: intentKey)
    }
    private func saveDisabledHosts() {
        guard !intentKey.isEmpty, let preferences else { return }
        preferences.set(disabledHosts.sorted(), forKey: intentKey + ".disabled")
    }

    /// Polls readiness without opening another foreground route. Only actual app use renews.
    private func startAutomaticRegistration() {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("automatic")
        #endif
        automaticTask?.cancel()
        automaticTask = Task { [weak self] in
            while let self, self.foreground, !Task.isCancelled {
                await self.refreshPairedNotifications()
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
            }
        }
    }
    private func refreshPairedNotifications() async {
        guard foreground, let current = store, !enabling else { return }
        let epoch = lifecycle
        let allowed: Bool
        #if DEBUG
        if ownedTesting, let owned = ownedNotificationAuthorization {
            allowed = owned
        } else {
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            allowed = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
        }
        #else
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        allowed = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
        #endif
        // A read that began before a background entry is not this foreground's answer.
        guard foreground, lifecycle == epoch, store === current, !Task.isCancelled else { return }
        notificationsAuthorized = allowed
        for machine in current.machines where machine.status == .connected {
            let host = machine.id, endpoint = machine.endpoint
            if !allowed || disabledHosts.contains(host) {
                if !allowed, permissionRevokedHosts.insert(host).inserted { pendingRevocations.insert(host) }
                if pendingRevocations.contains(host), Date().timeIntervalSince(lastRevocations[host] ?? .distantPast) >= 60 {
                    lastRevocations[host] = Date()
                    if await current.revokePairedNotifications(on: endpoint, announce: false) {
                        pendingRevocations.remove(host)
                    }
                }
                continue
            }
            if permissionRevokedHosts.remove(host) != nil { retryPolicy.reset(host: host) }
            guard tokenEnvironment != nil, latestToken != nil else { registerWithAPNs(); continue }
            // A machine whose registration is already in flight is skipped, not raced, and
            // the skip is not an attempt.
            guard !current.notificationAttemptInFlight(for: endpoint) else { continue }
            let admission = current.notificationAdmissionEpoch(for: endpoint)
            guard retryPolicy.shouldAttempt(host: host, state: current.pairedNotificationState(for: endpoint),
                                            admission: admission, now: Date()) else { continue }
            // Direct and relay routes share this path; a relay route registers on its
            // active socket and is never torn down here.
            let inputs = current.notificationInputsGeneration
            await current.ensurePushSubscription(for: endpoint)
            guard foreground, store === current, !Task.isCancelled else { return }
            recordAutomaticAttempt(host: host, endpoint: endpoint, admission: admission, inputs: inputs, on: current)
        }
    }

    /// The store's own token, preference, READY and admission refreshes of an enabled relay
    /// route pass the same permission, Disable and backoff checks as the refresh above, and
    /// are recorded the same way. Nil skips the refresh.
    private func admitAutomaticRelayRefresh(_ endpoint: MachineEndpoint,
                                            on current: MachineStore) -> (@MainActor () -> Void)? {
        guard foreground, store === current, notificationsAuthorized,
              let host = current.notificationHostID(for: endpoint), !disabledHosts.contains(host) else { return nil }
        let admission = current.notificationAdmissionEpoch(for: endpoint)
        guard retryPolicy.shouldAttempt(host: host, state: current.pairedNotificationState(for: endpoint),
                                        admission: admission, now: Date()) else { return nil }
        let inputs = current.notificationInputsGeneration
        return { [weak self, weak current] in
            guard let self, let current, self.store === current else { return }
            self.recordAutomaticAttempt(host: host, endpoint: endpoint, admission: admission, inputs: inputs, on: current)
        }
    }

    /// Records an automatic attempt in the host's backoff, unless the token or the preferences
    /// changed while it ran. That change reset the backoff for the new inputs, and the stale
    /// attempt, which carried the old ones, must not park them for another minute.
    private func recordAutomaticAttempt(host: String, endpoint: MachineEndpoint, admission: Int?,
                                        inputs: Int, on current: MachineStore) {
        guard current.notificationInputsGeneration == inputs else { return }
        retryPolicy.record(host: host, state: current.pairedNotificationState(for: endpoint),
                           admission: admission, now: Date())
    }

    #if DEBUG
    /// Whether the backoff lets the automatic refresh register this route's machine now.
    func ownedAutomaticAttemptAllowed(for endpoint: MachineEndpoint) -> Bool {
        guard let current = store, let host = current.notificationHostID(for: endpoint) else { return false }
        return retryPolicy.shouldAttempt(host: host, state: current.pairedNotificationState(for: endpoint),
                                         admission: current.notificationAdmissionEpoch(for: endpoint), now: Date())
    }
    #endif
    private func clientID() -> String {
        guard let preferences else { return UUID().uuidString.lowercased() }
        let key = "remi.native.client-id"
        if let value = preferences.string(forKey: key) { return value }
        let value = UUID().uuidString.lowercased()
        preferences.set(value, forKey: key)
        return value
    }
    private func startForegroundStoreIfNeeded() {
        guard foreground, !actionInFlight, !started, let store else { return }
        started = true
        store.start()
    }
    private func registerWithAPNs(force: Bool = false) {
        #if os(macOS) && DEBUG
        guard !fixtureRequested else { return }
        fixtureEntryProbe?("apns")
        #endif
        guard force || Date().timeIntervalSince(lastAPNsRegistration ?? .distantPast) >= 30 else { return }
        lastAPNsRegistration = Date()
        #if DEBUG
        ownedPushRegistrationRequestCount += 1
        guard !ownedTesting else { return }
        #endif
        #if os(iOS)
        UIApplication.shared.registerForRemoteNotifications()
        #elseif os(macOS)
        NSApplication.shared.registerForRemoteNotifications()
        #endif
    }
    private func requestPermission() async -> Bool {
        #if DEBUG
        if ownedTesting, let owned = ownedNotificationAuthorization { return owned }
        #endif
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                permissionWait = (id, continuation)
                permissionTimeout = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(60)) } catch { return }
                    self?.finishPermission(false, id: id)
                }
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { [weak self] allowed, _ in
                    Task { @MainActor in self?.finishPermission(allowed, id: id) }
                }
            }
        } onCancel: { [weak self] in
            Task { @MainActor in self?.finishPermission(false, id: id) }
        }
    }
    private func requestToken() async -> Data? {
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                tokenWait = (id, continuation)
                tokenTimeout = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(15)) } catch { return }
                    self?.finishToken(nil, id: id)
                }
                registerWithAPNs(force: true)
            }
        } onCancel: { [weak self] in
            Task { @MainActor in self?.finishToken(nil, id: id) }
        }
    }
    private func finishPermission(_ result: Bool, id: UUID? = nil) {
        guard let wait = permissionWait, id == nil || wait.0 == id else { return }
        permissionWait = nil; permissionTimeout?.cancel(); permissionTimeout = nil
        wait.1.resume(returning: result)
    }
    private func finishToken(_ result: Data?, id: UUID? = nil) {
        guard let wait = tokenWait, id == nil || wait.0 == id else { return }
        tokenWait = nil; tokenTimeout?.cancel(); tokenTimeout = nil
        wait.1.resume(returning: result)
    }
}
