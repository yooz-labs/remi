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
        /// `checkedMeanwhile`: the profiles whose check was answered while this list was under way.
        case list(@MainActor (ProfileStatusOutcome) -> Void, checkedMeanwhile: Set<String> = [])
        /// `before` holds the check time of each harness that was known at the press.
        case check(profileID: String, before: [String: String], @MainActor (ProfileCheckOutcome) -> Void)
        case settings(profileID: String, @MainActor (ProfileSettingsOutcome) -> Void)
        case guide(@MainActor (ProfileGuideOutcome) -> Void)

        @MainActor func fail(_ failure: ProfileRequestFailure) {
            switch self {
            case .list(let onResult, _): onResult(.failed(failure))
            case .check(_, _, let onResult): onResult(.failed(failure))
            case .settings(_, let onResult): onResult(.failed(failure))
            case .guide(let onResult): onResult(.failed(failure))
            }
        }
    }

    struct Pending {
        let route: AccountProfileRoute
        var work: Work
        let timeout: Task<Void, Never>
    }

    var pending: [String: Pending] = [:]
    var known: [String: KnownProfileStatus] = [:]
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

    /// Whether a check of this profile runs on the machine's current connection.
    public func isCheckingProfile(machineID: String, profileID: String) -> Bool {
        guard let route = profileStatusSupport(machineID: machineID).route else { return false }
        return profileStatus.pending.values.contains { pending in
            guard case .check(let id, _, _) = pending.work else { return false }
            return pending.route == route && id == profileID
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
        sendProfileStatus(.guide(guide), .guide(onResult), machineID: machineID, timeout: profileSettingsTimeout)
    }

    private func sendProfileStatus(_ request: ProfileStatusRequest, _ work: ProfileStatusState.Work,
                                   machineID: String, timeout: Duration) -> ProfileRequestTicket? {
        guard let route = profileStatusSupport(machineID: machineID).route else { return nil }
        // A request on a route that is no longer the machine's can get no answer.
        failProfileStatusRequests { $0.machineID == route.machineID && $0 != route }
        let message = ProfileStatusRequestMessage(request)
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            self?.takeProfileStatusRequest(message.id)?.fail(.timedOut)
        }
        profileStatus.pending[message.id] = .init(route: route, work: work, timeout: timer)
        sendProfileFrame(message, on: route, isCurrent: { [weak self] in
            self?.profileStatusSupport(machineID: route.machineID) == .capable(route)
        }) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked, .deviceKeyUnproven: self?.takeProfileStatusRequest(message.id)?.fail(.notSent)
            // None of these requests changes the machine, so an unknown send is simply lost.
            case .uncertain: self?.takeProfileStatusRequest(message.id)?.fail(.connectionLost)
            }
        }
        return ProfileRequestTicket(requestID: message.id, route: route)
    }

    // MARK: Replies

    /// Ends the request: whoever takes it reports its one result.
    private func takeProfileStatusRequest(_ requestID: String) -> ProfileStatusState.Work? {
        guard let pending = profileStatus.pending.removeValue(forKey: requestID) else { return nil }
        pending.timeout.cancel()
        return pending.work
    }

    func failProfileStatusRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in profileStatus.pending where matches(pending.route) {
            takeProfileStatusRequest(id)?.fail(.connectionLost)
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
        takeProfileStatusRequest(requestID)?.fail(.machineError)
        return true
    }

    func receiveProfileStatus(_ reply: ProfileStatusReply, from endpoint: MachineEndpoint, generation: UUID,
                              machineIndex index: Int, currentParentSocket: Bool) {
        guard let pending = pendingProfileStatus(reply.requestID, from: endpoint, generation: generation, machineIndex: index),
              let work = takeProfileStatusRequest(reply.requestID) else { return }
        let machineID = pending.route.machineID
        guard currentParentSocket, profileStatusSupport(machineID: machineID) == .capable(pending.route) else {
            work.fail(.connectionLost)
            return
        }
        let key = helloAcksByEndpoint[endpoint]?.authorityKey.map(RelayCrypto.b64)
        switch (work, reply) {
        case (.list(let onResult, let checked), .status(let response)):
            if let refused = response.refused { return onResult(.refused(refused)) }
            // A check that was answered while the machine made this list is the newer of the two.
            let newer = (lastKnownProfileStatus(machineID: machineID)?.profiles ?? []).filter { checked.contains($0.id) }
            let known = KnownProfileStatus(
                profiles: response.profiles.map { entry in newer.first { $0.id == entry.id } ?? entry },
                observedAt: Date(), machineKey: key)
            profileStatus.known[machineID] = known
            let listed = Set(known.profiles.map(\.id))
            profileStatus.settings[machineID] = profileStatus.settings[machineID]?.filter { listed.contains($0.key) }
            saveProfileStatus()
            onResult(.answered(known))

        case (.check(let profileID, let before, let onResult), .status(let response)):
            if let refused = response.refused {
                if refused.known == .unknownProfile { forgetProfile(profileID, machineID: machineID) }
                return onResult(.refused(refused))
            }
            guard let entry = response.profiles.first(where: { $0.id == profileID }) else { return onResult(.failed(.unreadable)) }
            noteCheckedProfile(entry, on: pending.route)
            onResult(.answered(.init(entry: entry, isEarlierResult: !before.isEmpty && entry.checkTimes == before)))

        case (.settings(let profileID, let onResult), .settings(let response)):
            guard response.profileId == profileID else { return onResult(.failed(.unreadable)) }
            if let refused = response.refused {
                if refused.known == .unknownProfile { forgetProfile(profileID, machineID: machineID) }
                return onResult(.refused(refused))
            }
            let known = KnownProfileSettings(settings: response, observedAt: Date(), machineKey: key)
            profileStatus.settings[machineID, default: [:]][profileID] = known
            onResult(.answered(known))

        case (.guide(let onResult), .guide(let response)):
            if let refused = response.refused { onResult(.refused(refused)) } else { onResult(.answered(response.steps ?? [])) }

        default:
            work.fail(.unreadable)
        }
    }

    /// Puts one checked profile into the known list. Without a list it stays with the caller: one profile
    /// is not the machine's list.
    private func noteCheckedProfile(_ entry: ProfileStatusEntry, on route: AccountProfileRoute) {
        for (id, pending) in profileStatus.pending where pending.route == route {
            if case .list(let onResult, let checked) = pending.work {
                profileStatus.pending[id]?.work = .list(onResult, checkedMeanwhile: checked.union([entry.id]))
            }
        }
        guard var known = lastKnownProfileStatus(machineID: route.machineID) else { return }
        if let row = known.profiles.firstIndex(where: { $0.id == entry.id }) {
            known.profiles[row] = entry
        } else {
            known.profiles.append(entry)
        }
        profileStatus.known[route.machineID] = known
        saveProfileStatus()
    }

    /// The machine says that it has no such profile for this device: it was removed or hidden.
    private func forgetProfile(_ profileID: String, machineID: String) {
        profileStatus.settings[machineID]?[profileID] = nil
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
        saveProfileStatus()
    }

    /// Forgets everything about these machines, on disk too.
    func forgetProfileStatus(machineIDs: Set<String>) {
        failProfileStatusRequests { machineIDs.contains($0.machineID) }
        profileStatus.known = profileStatus.known.filter { !machineIDs.contains($0.key) }
        profileStatus.settings = profileStatus.settings.filter { !machineIDs.contains($0.key) }
        saveProfileStatus()
    }

    /// Two entries became one: the newest list that its key vouches for stays.
    func mergeProfileStatus(from machineIDs: [String], into machine: MachineState) {
        failProfileStatusRequests { machineIDs.contains($0.machineID) }
        let lists = machineIDs.compactMap { profileStatus.known.removeValue(forKey: $0) }
        let settings = machineIDs.compactMap { profileStatus.settings.removeValue(forKey: $0) }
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
                ProfileStatusCache.Record(machineID: id, machineKey: key,
                    observedAt: Int64((known.observedAt.timeIntervalSince1970 * 1000).rounded()), profiles: known.profiles)
            }
        }.sorted { $0.machineID < $1.machineID }
    }

    private func saveProfileStatus() {
        guard let profileStatusCache else { return }
        dropUnownedProfileStatus()
        profileStatusCache.save(profileStatusRecords)
    }
}

private extension ProfileStatusEntry {
    /// The check time of each harness, or none when a harness has none.
    var checkTimes: [String: String] {
        let times = harnesses.compactMap { harness in harness.checkedAt.map { (harness.harness, $0) } }
        return times.count == harnesses.count ? Dictionary(times) { first, _ in first } : [:]
    }
}
