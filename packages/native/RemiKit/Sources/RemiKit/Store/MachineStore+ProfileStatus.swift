import Foundation

// MARK: - Profile status, settings and guides (#1789, ADR 0051 A2 to A4)

/// Whether a machine can show and check the sign-in of its profiles right now.
public enum ProfileStatusSupport: Sendable, Equatable {
    case capable(AccountProfileRoute)
    /// The admitted route's `hello_ack` lacks `profile_status`; `message` is `HubSupport`'s.
    case incapable(message: String)
    /// No admitted, active route: offline, connecting, or still waiting for its hello.
    case unavailable

    public var route: AccountProfileRoute? {
        if case .capable(let route) = self { return route }
        return nil
    }
}

public enum ProfileRequestFailure: Sendable, Equatable {
    /// The request never reached the socket.
    case notSent
    /// The connection or its admission changed before the answer arrived.
    case connectionLost
    case timedOut
    /// The machine answered with an error in place of a reply.
    case machineError
    /// The machine sent an answer that this app cannot read.
    case unreadable

    public var message: String {
        switch self {
        case .notSent: "The request could not be sent to this machine. Try again."
        case .connectionLost: AccountProfileCopy.connectionClosed
        case .timedOut: AccountProfileCopy.lookupTimedOut
        case .machineError: "This machine could not answer the request. Try again."
        case .unreadable: "This app could not read the machine's answer. Update this app and remi on that machine."
        }
    }
}

/// How one request ended. Each request ends once.
public enum ProfileReply<Value: Sendable & Equatable, Refusal>: Sendable, Equatable
where Refusal: RawRepresentable & Sendable & Equatable, Refusal.RawValue == String {
    case answered(Value)
    case refused(OpenWireName<Refusal>)
    case failed(ProfileRequestFailure)
}

public typealias ProfileStatusOutcome = ProfileReply<KnownProfileStatus, ProfileStatusRefusal>
public typealias ProfileCheckOutcome = ProfileReply<ProfileCheckResult, ProfileStatusRefusal>
public typealias ProfileSettingsOutcome = ProfileReply<KnownProfileSettings, ProfileStatusRefusal>
public typealias ProfileGuideOutcome = ProfileReply<[ProfileGuideStep], ProfileGuideRefusal>

public struct ProfileRequestTicket: Sendable, Equatable {
    public let requestID: String
    public let route: AccountProfileRoute
}

/// What a press on Check did.
public enum ProfileCheckStart: Sendable, Equatable {
    case sent(ProfileRequestTicket)
    /// A check of this profile is running on this machine; nothing was sent.
    case alreadyRunning
    /// The machine cannot take the request now; nothing was sent.
    case unavailable
}

public struct ProfileCheckResult: Sendable, Equatable {
    public let entry: ProfileStatusEntry
    /// The machine did not check again, because it did so moments ago: this is the result the app
    /// already had, with its age in `checkedDate`. The wire has no field for this; it is read from check
    /// times that did not change, so it is false when the app knew no earlier result.
    public let isEarlierResult: Bool
}

/// The profiles a machine listed, and when. For display only: whether a session may start in a profile
/// is the machine's own answer at that moment.
public struct KnownProfileStatus: Sendable, Equatable {
    public internal(set) var profiles: [ProfileStatusEntry]
    /// When the whole list arrived, on this device's clock. A check of one profile does not move it.
    public let observedAt: Date
    /// The key the machine proved on the connection that sent the list; nil without authentication.
    let machineKey: String?
}

public struct KnownProfileSettings: Sendable, Equatable {
    public let settings: ProfileSettingsResponseMessage
    public let observedAt: Date
    let machineKey: String?
}

/// The store's own state for profile status, by `MachineState.id`.
struct ProfileStatusState {
    enum Work {
        case list(@MainActor (ProfileStatusOutcome) -> Void)
        /// `before` holds the check time of each harness that was known at the press.
        case check(profileID: String, before: [String: String], @MainActor (ProfileCheckOutcome) -> Void)
        case settings(profileID: String, @MainActor (ProfileSettingsOutcome) -> Void)
        case guide(profileID: String?, @MainActor (ProfileGuideOutcome) -> Void)

        @MainActor func fail(_ failure: ProfileRequestFailure) {
            switch self {
            case .list(let onResult): onResult(.failed(failure))
            case .check(_, _, let onResult): onResult(.failed(failure))
            case .settings(_, let onResult): onResult(.failed(failure))
            case .guide(_, let onResult): onResult(.failed(failure))
            }
        }

        /// The same work for an answer nobody waits for any more; nil when it would change nothing.
        var withoutCaller: Work? {
            switch self {
            case .list: .list { _ in }
            case .check(let profileID, let before, _): .check(profileID: profileID, before: before) { _ in }
            case .settings(let profileID, _): .settings(profileID: profileID) { _ in }
            case .guide: nil
            }
        }

        /// Whether a late answer to `other` would update the same as one to this.
        func isSameRequest(as other: Work) -> Bool {
            switch (self, other) {
            case (.list, .list): true
            case (.check(let mine, _, _), .check(let theirs, _, _)): mine == theirs
            case (.settings(let mine, _), .settings(let theirs, _)): mine == theirs
            default: false
            }
        }
    }

    struct Pending {
        let route: AccountProfileRoute
        var work: Work
        let timeout: Task<Void, Never>
        /// Rows that came while this request was under way, by profile: for a list those of checks, for a
        /// check those of its own profile.
        var arrived: [String: ProfileStatusEntry] = [:]
        /// Set once the caller was told that the time ran out; the answer still updates what is known. Later
        /// requests have higher numbers.
        var lateNumber: Int?
        var isLate: Bool { lateNumber != nil }
    }

    static let maximumLate = 16

    var pending: [String: Pending] = [:]
    var lateCount = 0
    var known: [String: KnownProfileStatus] = [:]
    /// Profiles whose status came from a live, successful list or check on the current route with
    /// no later failure. Controls plain row wording vs "when last checked". Never persisted.
    var liveRoutes: [String: [String: AccountProfileRoute]] = [:]
    /// Profiles confirmed by a Check (`profile_check_request`) sent on the current route that the
    /// hub did not mark as an earlier result. Controls Create blocking and guide "Ready". Never persisted.
    var freshCheckRoutes: [String: [String: AccountProfileRoute]] = [:]
    /// Held in memory only.
    var settings: [String: [String: KnownProfileSettings]] = [:]
}

extension MachineStore {
    /// Whether `machineID` can take a profile status request now. A session daemon never lists the
    /// capability, so only a hub's own connection, direct or over the relay, is capable.
    public func profileStatusSupport(machineID: String) -> ProfileStatusSupport {
        guard let (route, ack) = admittedProfileRoute(machineID: machineID) else { return .unavailable }
        let support = HubSupport.check(ack, needs: [HubCapability.profileStatus])
        guard support.isSupported else { return .incapable(message: support.message ?? "") }
        return .capable(route)
    }

    // MARK: Last known

    /// The last list this machine sent, also while it is offline. Nil once its key is another one.
    public func lastKnownProfileStatus(machineID: String) -> KnownProfileStatus? {
        guard let machine = machine(withIdentifier: machineID), let known = profileStatus.known[machine.id],
              known.machineKey == machine.durableMachinePublicKey else { return nil }
        return known
    }

    /// The last settings this machine sent for a profile since the app started.
    public func lastKnownProfileSettings(machineID: String, profileID: String) -> KnownProfileSettings? {
        guard let machine = machine(withIdentifier: machineID),
              let known = profileStatus.settings[machine.id]?[profileID],
              known.machineKey == machine.durableMachinePublicKey else { return nil }
        return known
    }

    /// Whether `profileID`'s sign-in status came from a live, successful list or check on the
    /// machine's current connection with no later failure. Offline, cached, reconnected, or failed
    /// entries return false so rows say "when last checked".
    public func isProfileStatusCurrent(machineID: String, profileID: String) -> Bool {
        guard let machine = machine(withIdentifier: machineID),
              let activeRoute = profileStatusSupport(machineID: machine.id).route,
              lastKnownProfileStatus(machineID: machine.id) != nil else { return false }
        return profileStatus.liveRoutes[machine.id]?[profileID] == activeRoute
    }

    /// Whether `profileID` was confirmed by a Check (`profile_check_request`) sent on the machine's
    /// current connection that the hub did not return as an earlier result. A list never sets this.
    public func isProfileCheckFresh(machineID: String, profileID: String) -> Bool {
        guard let machine = machine(withIdentifier: machineID),
              let activeRoute = profileStatusSupport(machineID: machine.id).route else { return false }
        return profileStatus.freshCheckRoutes[machine.id]?[profileID] == activeRoute
    }

    /// Whether a check of this profile runs on the machine's current connection.
    public func isCheckingProfile(machineID: String, profileID: String) -> Bool {
        guard let route = profileStatusSupport(machineID: machineID).route else { return false }
        return profileStatus.pending.values.contains { pending in
            guard case .check(let id, _, _) = pending.work else { return false }
            return !pending.isLate && pending.route == route && id == profileID
        }
    }

    /// Reads the lists of earlier runs, and saves every later change there. An app calls it once, when it
    /// starts. Without it the lists live in memory.
    public func restoreProfileStatus(from cache: ProfileStatusCache) {
        profileStatusCache = cache
        let records = cache.load()
        for record in records where profileStatus.known[record.machineID] == nil {
            profileStatus.known[record.machineID] = KnownProfileStatus(profiles: record.profiles,
                observedAt: Date(timeIntervalSince1970: Double(record.observedAt) / 1000), machineKey: record.machineKey)
        }
        dropUnownedProfileStatus()
        if profileStatusRecords != records { saveProfileStatus() }
    }

    // MARK: Requests

    /// Asks for the sign-in state of every profile devices may see. The machine checks a profile that it
    /// never checked before it answers. Nil when the machine cannot take the request now: nothing was
    /// sent. `onResult` runs once, and before this returns when the send fails at once
    /// (`AccountProfileReplyGate`).
    @discardableResult
    public func requestProfileStatus(
        machineID: String, onResult: @escaping @MainActor (ProfileStatusOutcome) -> Void
    ) -> ProfileRequestTicket? {
        sendProfileStatus(.status, .list(onResult), machineID: machineID, timeout: profileStatusTimeout)
    }

    /// Asks the machine to check one profile again. A second call while that check runs sends nothing.
    @discardableResult
    public func checkProfile(
        machineID: String, profileID: String, onResult: @escaping @MainActor (ProfileCheckOutcome) -> Void
    ) -> ProfileCheckStart {
        guard !isCheckingProfile(machineID: machineID, profileID: profileID) else { return .alreadyRunning }
        let known = lastKnownProfileStatus(machineID: machineID)?.profiles.first { $0.id == profileID }
        let before = known?.checkTimes ?? [:]
        return sendProfileStatus(.check(profileID: profileID), .check(profileID: profileID, before: before, onResult),
                                 machineID: machineID, timeout: profileStatusTimeout).map(ProfileCheckStart.sent) ?? .unavailable
    }

    @discardableResult
    public func requestProfileSettings(
        machineID: String, profileID: String, onResult: @escaping @MainActor (ProfileSettingsOutcome) -> Void
    ) -> ProfileRequestTicket? {
        sendProfileStatus(.settings(profileID: profileID), .settings(profileID: profileID, onResult),
                          machineID: machineID, timeout: profileSettingsTimeout)
    }

    /// Asks the machine for the commands of a guide. They go to the caller only; the store keeps none.
    @discardableResult
    public func requestProfileGuide(
        machineID: String, guide: ProfileGuide, onResult: @escaping @MainActor (ProfileGuideOutcome) -> Void
    ) -> ProfileRequestTicket? {
        sendProfileStatus(.guide(guide), .guide(profileID: guide.targetProfileID, onResult),
                          machineID: machineID, timeout: profileSettingsTimeout)
    }

    private func sendProfileStatus(_ request: ProfileStatusRequest, _ work: ProfileStatusState.Work,
                                   machineID: String, timeout: Duration) -> ProfileRequestTicket? {
        guard let route = profileStatusSupport(machineID: machineID).route else { return nil }
        holdProfileReports()
        defer { releaseProfileReports() }
        // A request on a route that is no longer the machine's can get no answer.
        failProfileStatusRequests { $0.machineID == route.machineID && $0 != route }
        let message = ProfileStatusRequestMessage(request)
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            self?.expireProfileStatusRequest(message.id)
        }
        profileStatus.pending[message.id] = .init(route: route, work: work, timeout: timer)
        sendProfileFrame(message, on: route, isCurrent: { [weak self] in
            self?.profileStatusSupport(machineID: route.machineID) == .capable(route)
        }) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked, .deviceKeyUnproven: self?.failProfileStatusRequest(message.id, .notSent)
            // None of these requests changes the machine, so an unknown send is simply lost.
            case .uncertain: self?.failProfileStatusRequest(message.id, .connectionLost)
            }
        }
        return ProfileRequestTicket(requestID: message.id, route: route)
    }

    // MARK: Replies

    /// Ends the request: whoever takes it reports its one result.
    private func takeProfileStatusRequest(_ requestID: String) -> ProfileStatusState.Pending? {
        guard let pending = profileStatus.pending.removeValue(forKey: requestID) else { return nil }
        pending.timeout.cancel()
        return pending
    }

    private func failProfileStatusRequest(_ requestID: String, _ failure: ProfileRequestFailure) {
        guard let pending = takeProfileStatusRequest(requestID) else { return }
        markProfileStatusNotCurrent(for: pending.work, machineID: pending.route.machineID)
        reportProfile { pending.work.fail(failure) }
    }

    /// The caller waited long enough. The machine may still answer on this connection, so the request stays
    /// without its caller: the latest one of its kind for each profile, and a bounded number for a machine.
    private func expireProfileStatusRequest(_ requestID: String) {
        guard var pending = takeProfileStatusRequest(requestID) else { return }
        let work = pending.work
        markProfileStatusNotCurrent(for: work, machineID: pending.route.machineID)
        if let silent = work.withoutCaller {
            profileStatus.lateCount += 1
            pending.work = silent
            pending.lateNumber = profileStatus.lateCount
            var late = profileStatus.pending.filter { $0.value.isLate && $0.value.route.machineID == pending.route.machineID }
            for (id, other) in late where other.work.isSameRequest(as: silent) {
                late[id] = nil
                profileStatus.pending[id] = nil
            }
            if late.count >= ProfileStatusState.maximumLate,
               let oldest = late.min(by: { $0.value.lateNumber ?? 0 < $1.value.lateNumber ?? 0 })?.key {
                profileStatus.pending[oldest] = nil
            }
            profileStatus.pending[requestID] = pending
        }
        reportProfile { work.fail(.timedOut) }
    }

    private func markProfileStatusNotCurrent(for work: ProfileStatusState.Work, machineID: String) {
        switch work {
        case .list:
            profileStatus.liveRoutes[machineID] = nil
            profileStatus.freshCheckRoutes[machineID] = nil
        case .check(let profileID, _, _):
            profileStatus.liveRoutes[machineID]?[profileID] = nil
            profileStatus.freshCheckRoutes[machineID]?[profileID] = nil
        case .settings, .guide:
            break
        }
    }

    /// Ends every request whose route matches, also one whose caller is gone.
    func failProfileStatusRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in profileStatus.pending where matches(pending.route) {
            failProfileStatusRequest(id, .connectionLost)
        }
    }

    /// The request an answer belongs to. Only the socket the request went out on may answer it.
    private func pendingProfileStatus(_ requestID: String, from endpoint: MachineEndpoint, generation: UUID,
                                      machineIndex index: Int) -> ProfileStatusState.Pending? {
        guard let pending = profileStatus.pending[requestID], pending.route.endpoint == endpoint,
              pending.route.generation == generation, pending.route.machineID == machines[index].id else { return nil }
        return pending
    }

    /// An `error` frame that names one of these requests ends it. True when it did, so that no banner
    /// repeats what the screen that asked says.
    func receiveProfileStatusError(_ error: ErrorMessage, from endpoint: MachineEndpoint, generation: UUID,
                                   machineIndex index: Int) -> Bool {
        guard case .string(let requestID)? = error.details?["requestId"],
              pendingProfileStatus(requestID, from: endpoint, generation: generation, machineIndex: index) != nil
        else { return false }
        failProfileStatusRequest(requestID, .machineError)
        return true
    }

    func receiveProfileStatus(_ reply: ProfileStatusReply, from endpoint: MachineEndpoint, generation: UUID,
                              machineIndex index: Int, currentParentSocket: Bool) {
        guard pendingProfileStatus(reply.requestID, from: endpoint, generation: generation, machineIndex: index) != nil,
              let pending = takeProfileStatusRequest(reply.requestID) else { return }
        holdProfileReports()
        defer { releaseProfileReports() }
        let machineID = pending.route.machineID
        func fail(_ failure: ProfileRequestFailure) {
            markProfileStatusNotCurrent(for: pending.work, machineID: machineID)
            reportProfile { pending.work.fail(failure) }
        }
        guard currentParentSocket, profileStatusSupport(machineID: machineID) == .capable(pending.route) else {
            return fail(.connectionLost)
        }
        let key = helloAcksByEndpoint[endpoint]?.authorityKey.map(RelayCrypto.b64)
        switch (pending.work, reply) {
        case (.list(let onResult), .status(let response)):
            if let refused = response.refused {
                profileStatus.liveRoutes[machineID] = nil
                profileStatus.freshCheckRoutes[machineID] = nil
                return reportProfile { onResult(.refused(refused)) }
            }
            // Arrival order: a list asked before a Check answered does not replace that Check's row.
            let rows = response.profiles.map { pending.arrived[$0.id] ?? $0 }
            let known = KnownProfileStatus(profiles: rows, observedAt: Date(), machineKey: key)
            profileStatus.known[machineID] = known
            let listed = Set(rows.map(\.id))
            profileStatus.liveRoutes[machineID] = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, pending.route) })
            // A list never creates fresh Check confirmation; keep only rows preserved from a Check
            // that arrived while this list was in flight.
            let preservedFresh = profileStatus.freshCheckRoutes[machineID]?.filter { id, route in
                listed.contains(id) && pending.arrived[id] != nil && route == pending.route
            }
            profileStatus.freshCheckRoutes[machineID] = preservedFresh?.isEmpty == false ? preservedFresh : nil
            profileStatus.settings[machineID] = profileStatus.settings[machineID]?.filter { listed.contains($0.key) }
            // A list without a profile makes every open check, settings or guide request for it void.
            voidProfileRequests(notIn: listed, machineID: machineID)
            saveProfileStatus()
            reportProfile { onResult(.answered(known)) }

        case (.check(let profileID, let before, let onResult), .status(let response)):
            if let refused = response.refused {
                profileStatus.liveRoutes[machineID]?[profileID] = nil
                profileStatus.freshCheckRoutes[machineID]?[profileID] = nil
                if refused.known == .unknownProfile { forgetProfile(profileID, machineID: machineID) }
                return reportProfile { onResult(.refused(refused)) }
            }
            guard let row = response.profiles.first(where: { $0.id == profileID }) else { return fail(.unreadable) }
            // Arrival order: the answer to a Check always replaces what is there regardless of hub clock.
            let entry = row
            noteCheckArrived(entry, on: pending.route)
            // Without a list the row stays with the caller: one profile is not the machine's list.
            if var known = lastKnownProfileStatus(machineID: machineID) {
                if let index = known.profiles.firstIndex(where: { $0.id == profileID }) {
                    known.profiles[index] = entry
                } else {
                    known.profiles.append(entry)
                }
                profileStatus.known[machineID] = known
                saveProfileStatus()
            }
            let isEarlierResult = !before.isEmpty && entry.checkTimes == before
            profileStatus.liveRoutes[machineID, default: [:]][profileID] = pending.route
            if isEarlierResult {
                profileStatus.freshCheckRoutes[machineID]?[profileID] = nil
            } else {
                profileStatus.freshCheckRoutes[machineID, default: [:]][profileID] = pending.route
            }
            let result = ProfileCheckResult(entry: entry, isEarlierResult: isEarlierResult)
            reportProfile { onResult(.answered(result)) }

        case (.settings(let profileID, let onResult), .settings(let response)):
            guard response.profileId == profileID else { return fail(.unreadable) }
            if let refused = response.refused {
                if refused.known == .unknownProfile { forgetProfile(profileID, machineID: machineID) }
                return reportProfile { onResult(.refused(refused)) }
            }
            let known = KnownProfileSettings(settings: response, observedAt: Date(), machineKey: key)
            profileStatus.settings[machineID, default: [:]][profileID] = known
            reportProfile { onResult(.answered(known)) }

        case (.guide(_, let onResult), .guide(let response)):
            reportProfile { onResult(response.refused.map { .refused($0) } ?? .answered(response.steps ?? [])) }

        default:
            fail(.unreadable)
        }
    }

    /// Records a Check answer on every pending list request of the same route so a list asked before
    /// this Check answered cannot overwrite it when the list later arrives.
    private func noteCheckArrived(_ row: ProfileStatusEntry, on route: AccountProfileRoute) {
        for (id, pending) in profileStatus.pending where pending.route == route {
            if case .list = pending.work {
                profileStatus.pending[id]?.arrived[row.id] = row
            }
        }
    }

    /// Voids every open check, settings, or profile-scoped guide request (including late silent ones)
    /// for profiles absent from the latest confirmed list, so a stale reply cannot put a removed
    /// profile back or deliver commands for it.
    private func voidProfileRequests(notIn listed: Set<String>, machineID: String) {
        let toVoid: [String] = profileStatus.pending.compactMap { id, pending in
            guard pending.route.machineID == machineID else { return nil }
            switch pending.work {
            case .check(let profileID, _, _) where !listed.contains(profileID): return id
            case .settings(let profileID, _) where !listed.contains(profileID): return id
            case .guide(let profileID?, _) where !listed.contains(profileID): return id
            default: return nil
            }
        }
        let unknownStatus = OpenWireName<ProfileStatusRefusal>(.unknownProfile)
        let unknownGuide = OpenWireName<ProfileGuideRefusal>(.unknownProfile)
        for id in toVoid {
            guard let removed = takeProfileStatusRequest(id) else { continue }
            switch removed.work {
            case .check(_, _, let onResult): reportProfile { onResult(.refused(unknownStatus)) }
            case .settings(_, let onResult): reportProfile { onResult(.refused(unknownStatus)) }
            case .guide(_, let onResult): reportProfile { onResult(.refused(unknownGuide)) }
            case .list: break
            }
        }
    }

    /// The machine says that it has no such profile for this device: it was removed or hidden.
    private func forgetProfile(_ profileID: String, machineID: String) {
        profileStatus.liveRoutes[machineID]?[profileID] = nil
        profileStatus.freshCheckRoutes[machineID]?[profileID] = nil
        profileStatus.settings[machineID]?[profileID] = nil
        let remaining = Set((profileStatus.known[machineID]?.profiles ?? []).map(\.id)).subtracting([profileID])
        voidProfileRequests(notIn: remaining, machineID: machineID)
        guard profileStatus.known[machineID]?.profiles.contains(where: { $0.id == profileID }) == true else { return }
        profileStatus.known[machineID]?.profiles.removeAll { $0.id == profileID }
        saveProfileStatus()
    }

    // MARK: Lifetime

    /// Drops what an earlier key's machine sent, once a hello has settled the machine's key.
    func dropProfileStatusOfAnotherKey(machineIndex index: Int) {
        let machine = machines[index]
        profileStatus.settings[machine.id] = profileStatus.settings[machine.id]?
            .filter { $0.value.machineKey == machine.durableMachinePublicKey }
        guard let known = profileStatus.known[machine.id], known.machineKey != machine.durableMachinePublicKey else { return }
        profileStatus.known[machine.id] = nil
        profileStatus.liveRoutes[machine.id] = nil
        profileStatus.freshCheckRoutes[machine.id] = nil
        saveProfileStatus()
    }

    /// Forgets everything about these machines, on disk too.
    func forgetProfileStatus(machineIDs: Set<String>) {
        failProfileStatusRequests { machineIDs.contains($0.machineID) }
        profileStatus.known = profileStatus.known.filter { !machineIDs.contains($0.key) }
        profileStatus.liveRoutes = profileStatus.liveRoutes.filter { !machineIDs.contains($0.key) }
        profileStatus.freshCheckRoutes = profileStatus.freshCheckRoutes.filter { !machineIDs.contains($0.key) }
        profileStatus.settings = profileStatus.settings.filter { !machineIDs.contains($0.key) }
        saveProfileStatus()
    }

    /// Two entries became one: the newest list that its key vouches for stays.
    func mergeProfileStatus(from machineIDs: [String], into machine: MachineState) {
        failProfileStatusRequests { machineIDs.contains($0.machineID) }
        let lists = machineIDs.compactMap { profileStatus.known.removeValue(forKey: $0) }
        let settings = machineIDs.compactMap { profileStatus.settings.removeValue(forKey: $0) }
        for id in machineIDs {
            profileStatus.liveRoutes[id] = nil
            profileStatus.freshCheckRoutes[id] = nil
        }
        profileStatus.known[machine.id] = lists.filter { $0.machineKey == machine.durableMachinePublicKey }
            .max { $0.observedAt < $1.observedAt }
        profileStatus.settings[machine.id] = settings.reduce(into: [:]) { merged, next in
            merged.merge(next.filter { $0.value.machineKey == machine.durableMachinePublicKey }) {
                $0.observedAt < $1.observedAt ? $1 : $0
            }
        }
        saveProfileStatus()
    }

    /// A list whose machine is not configured has no owner. Secure entries join later than the others, so
    /// until they were read a list may still be theirs.
    private func dropUnownedProfileStatus() {
        profileStatus.known = profileStatus.known.filter { id, known in
            guard let machine = machines.first(where: { $0.id == id }) else { return !secureProfilesReconciled }
            return machine.durableMachinePublicKey == nil || known.machineKey == machine.durableMachinePublicKey
        }
    }

    /// Only a list from a machine that proved its key is saved: nothing could tell whose the others are.
    private var profileStatusRecords: [ProfileStatusCache.Record] {
        profileStatus.known.compactMap { id, known in
            known.machineKey.map { key in
                ProfileStatusCache.Record(
                    machineID: id,
                    machineKey: key,
                    observedAt: Int64((known.observedAt.timeIntervalSince1970 * 1000).rounded()),
                    profiles: known.profiles.map(\.sanitizedForStorage)
                )
            }
        }.sorted { $0.machineID < $1.machineID }
    }

    private func saveProfileStatus() {
        guard let profileStatusCache else { return }
        dropUnownedProfileStatus()
        profileStatusCache.save(profileStatusRecords)
    }
}

extension ProfileStatusEntry {
    /// The check time of each harness, or none when a harness has none.
    var checkTimes: [String: String] {
        let times = harnesses.compactMap { harness in harness.checkedAt.map { (harness.harness, $0) } }
        return times.count == harnesses.count ? Dictionary(times) { first, _ in first } : [:]
    }
}
