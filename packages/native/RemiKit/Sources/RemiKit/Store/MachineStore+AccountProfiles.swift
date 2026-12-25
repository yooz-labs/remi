import Foundation

// MARK: - Account profiles (#1788, ADR 0051 A5)

/// Thread-safe revocable token bound to one store route admission. Revoked synchronously on the
/// main actor whenever that admission is replaced, disconnected, or superseded by another route,
/// and checked synchronously at `RemiConnection`'s final seal/write boundary.
final class ProfileRouteAdmissionToken: @unchecked Sendable {
    private let lock = NSLock()
    private var revoked = false

    var isActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !revoked
    }

    func revoke() {
        lock.lock()
        revoked = true
        lock.unlock()
    }

    /// Runs `body` while holding the admission lock if and only if this admission has not been
    /// revoked, preventing a concurrent `revoke()` on the main actor from racing between the
    /// active check, relay sealing, and socket enqueue.
    func withActiveLock<R>(_ body: () throws -> R) throws -> R {
        lock.lock()
        defer { lock.unlock() }
        guard !revoked else { throw RelayFailure.closed }
        return try body()
    }
}

/// One admission of a route: a reconnect on the same connection is a new admission.
struct AccountProfileAdmission: Equatable {
    let generation: UUID
    let id: UUID
    let token: ProfileRouteAdmissionToken

    init(generation: UUID, id: UUID = UUID(), token: ProfileRouteAdmissionToken = ProfileRouteAdmissionToken()) {
        self.generation = generation
        self.id = id
        self.token = token
    }

    static func == (lhs: AccountProfileAdmission, rhs: AccountProfileAdmission) -> Bool {
        lhs.generation == rhs.generation && lhs.id == rhs.id
    }
}

/// The admitted, active machine route a profile lookup or create is bound to. Two values are
/// equal only for the same machine lifetime, route, connection generation and admission.
public struct AccountProfileRoute: Sendable, Equatable, Hashable {
    public let machineID: String
    public let endpoint: MachineEndpoint
    let lifetime: UUID
    let generation: UUID
    let admission: UUID
    let admissionToken: ProfileRouteAdmissionToken

    init(
        machineID: String,
        endpoint: MachineEndpoint,
        lifetime: UUID,
        generation: UUID,
        admission: UUID,
        admissionToken: ProfileRouteAdmissionToken = ProfileRouteAdmissionToken()
    ) {
        self.machineID = machineID
        self.endpoint = endpoint
        self.lifetime = lifetime
        self.generation = generation
        self.admission = admission
        self.admissionToken = admissionToken
    }

    public static func == (lhs: AccountProfileRoute, rhs: AccountProfileRoute) -> Bool {
        lhs.machineID == rhs.machineID
            && lhs.endpoint == rhs.endpoint
            && lhs.lifetime == rhs.lifetime
            && lhs.generation == rhs.generation
            && lhs.admission == rhs.admission
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(machineID)
        hasher.combine(endpoint)
        hasher.combine(lifetime)
        hasher.combine(generation)
        hasher.combine(admission)
    }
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
    /// The requested model or effort is no longer offered (`CHOICE_UNAVAILABLE`, ADR 0056).
    case choiceUnavailable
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

/// Callers of profile requests run app code that may change the store, also remove the machine. So a
/// result found in the middle of a store change waits here until that change is complete.
struct ProfileReports {
    var depth = 0
    var isDraining = false
    var waiting: [@MainActor () -> Void] = []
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
    var awaitingSend: Bool = true
}

extension MachineStore {
    /// Whether `machineID` can take a profile lookup or create now, read from the live store:
    /// the active route must be connected and admitted, and its current `hello_ack` must list
    /// `session_profiles` (`HubSupport.check`).
    public func accountProfileSupport(machineID: String) -> AccountProfileSupport {
        guard let (route, ack) = admittedProfileRoute(machineID: machineID) else { return .unavailable }
        let support = HubSupport.check(ack, needs: [HubCapability.sessionProfiles])
        guard support.isSupported else { return .incapable(message: support.message ?? "") }
        return .capable(route)
    }

    /// The machine's active route while it is connected and admitted, with its current `hello_ack`.
    func admittedProfileRoute(machineID: String) -> (route: AccountProfileRoute, ack: HubSupportAck)? {
        guard let machine = machine(withIdentifier: machineID) else { return nil }
        let endpoint = machine.endpoint
        guard machine.status == .connected, let generation = connectionGenerations[endpoint],
              connections[endpoint] != nil, let admission = profileAdmissions[endpoint],
              admission.generation == generation, let ack = machine.helloAck
        else { return nil }
        return (AccountProfileRoute(machineID: machine.id, endpoint: endpoint,
            lifetime: machine.pairingLifetime, generation: generation, admission: admission.id,
            admissionToken: admission.token), ack)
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
        sendProfileFrame(request, on: route, isCurrent: { [weak self] in self?.isCurrentProfileRoute(route) == true }) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked, .deviceKeyUnproven: self?.finishProfileLookup(request.id, .failed(.notSent))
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
        let requiresSessionControls = submission.model != nil || submission.effort != nil
        if requiresSessionControls {
            guard sessionControlsSupport(machineID: route.machineID) == .capable(route) else {
                onResult(.routeChanged)
                return nil
            }
        }
        let request = CreateSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            directory: submission.directory,
            harness: submission.harness,
            args: submission.arguments.isEmpty ? nil : submission.arguments,
            workspace: submission.workspace,
            profile: profileID,
            model: submission.model,
            effort: submission.effort
        )
        let timeout = profileCreateTimeout
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.finishProfileCreate(request.id, .uncertain) }
        }
        pendingProfileCreates[request.id] = PendingAccountProfileCreate(route: route, onResult: onResult, timeout: timer)
        sendProfileFrame(
            request,
            on: route,
            requiresSessionControls: requiresSessionControls,
            isCurrent: { [weak self] in
                guard let self else { return false }
                guard self.isCurrentProfileRoute(route) else { return false }
                return !requiresSessionControls || self.sessionControlsSupport(machineID: route.machineID) == .capable(route)
            }
        ) { [weak self] result in
            guard let self else { return }
            self.pendingProfileCreates[request.id]?.awaitingSend = false
            switch result {
            case .handedOff:
                if !route.admissionToken.isActive {
                    self.finishProfileCreate(request.id, .uncertain)
                }
            case .notInvoked, .deviceKeyUnproven:
                self.finishProfileCreate(request.id, route.admissionToken.isActive ? .notSent : .routeChanged)
            case .uncertain:
                self.finishProfileCreate(request.id, .uncertain)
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

    /// Writes one frame to the socket of `route`, while `isCurrent` and the route's revocable
    /// admission token still hold all the way through `RemiConnection`'s final seal/write boundary.
    func sendProfileFrame<T: Encodable & Sendable>(
        _ message: T,
        on route: AccountProfileRoute,
        requiresSessionControls: Bool = false,
        isCurrent: @escaping @MainActor () -> Bool,
        completion: @escaping @MainActor (RemiConnection.ChatSendResult) -> Void
    ) {
        #if DEBUG
        if let profileFrameSender {
            guard isCurrent(), route.admissionToken.isActive else { completion(.notInvoked); return }
            guard let data = try? JSONEncoder().encode(message) else { completion(.notInvoked); return }
            completion(profileFrameSender(data))
            return
        }
        #endif
        guard let connection = connections[route.endpoint], route.admissionToken.isActive else {
            completion(.notInvoked)
            return
        }
        let gate = RemiConnection.ProfileSendGate(
            admissionToken: route.admissionToken,
            requiresSessionControls: requiresSessionControls
        )
        Task {
            // Bind the send to the socket admitted when the route is checked, and carry the
            // revocable route admission into `sendOnce` so a route switch while queued cannot send.
            guard let origin = await connection.chatOrigin(),
                  connections[route.endpoint] === connection,
                  route.admissionToken.isActive,
                  isCurrent()
            else {
                completion(.notInvoked)
                return
            }
            let result = await connection.sendOnce(message, origin: origin, profileGate: gate)
            completion(result)
        }
    }

    /// Starts a store change that may end profile requests. Pair it with `releaseProfileReports`, and hold
    /// before anything else in the function, so that its own `defer` blocks run first.
    func holdProfileReports() { profileReports.depth += 1 }

    /// Ends the change. The outermost one reports, in order.
    func releaseProfileReports() {
        profileReports.depth -= 1
        drainProfileReports()
    }

    /// One caller at a time: what a running caller sets off waits until that caller has returned.
    private func drainProfileReports() {
        guard profileReports.depth == 0, !profileReports.isDraining else { return }
        profileReports.isDraining = true
        while !profileReports.waiting.isEmpty { profileReports.waiting.removeFirst()() }
        profileReports.isDraining = false
    }

    /// Ends the requests of a route whose connection was retired or replaced, in the step that every such
    /// place shares. A change that holds the reports tells the callers at its end. Without one this may be
    /// the middle of a change, so they are told on the next turn of the main actor.
    func endProfileRequests(on route: MachineEndpoint, generation: UUID) {
        if profileAdmissions[route]?.generation == generation { profileAdmissions[route] = nil }
        profileReports.depth += 1
        failAccountProfileRequests { $0.endpoint == route && $0.generation == generation }
        profileReports.depth -= 1
        guard profileReports.depth == 0, !profileReports.waiting.isEmpty else { return }
        Task { [weak self] in self?.drainProfileReports() }
    }

    func reportProfile(_ report: @escaping @MainActor () -> Void) {
        holdProfileReports()
        profileReports.waiting.append(report)
        releaseProfileReports()
    }

    private func finishProfileLookup(_ requestID: String, _ outcome: AccountProfileLookupOutcome) {
        guard let pending = pendingProfileLookups.removeValue(forKey: requestID) else { return }
        pending.timeout?.cancel()
        reportProfile { pending.onResult(outcome) }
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
        reportProfile { pending.onResult(outcome) }
    }

    private func isCurrentProfileRoute(_ route: AccountProfileRoute) -> Bool {
        accountProfileSupport(machineID: route.machineID) == .capable(route)
    }

    /// Fails every pending profile request whose route matches: a create as uncertain, because it may
    /// already have reached the machine, and any other request as lost.
    func failAccountProfileRequests(where matches: (AccountProfileRoute) -> Bool) {
        failProfileStatusRequests(where: matches)
        failProfileUsageRequests(where: matches)
        failSessionChoicesRequests(where: matches)
        for (id, pending) in pendingProfileLookups where matches(pending.route) {
            finishProfileLookup(id, .failed(.connectionLost))
        }
        for (id, pending) in pendingProfileCreates where matches(pending.route) {
            if !pending.awaitingSend {
                finishProfileCreate(id, .uncertain)
            }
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
        } else if response.code == SessionChoicesCopy.choiceUnavailableCode {
            finishProfileCreate(response.requestId, .choiceUnavailable)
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

