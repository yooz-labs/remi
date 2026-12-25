import Foundation

public enum ProfileUsageRefreshResult: Sendable, Equatable {
    case reported(OpenWireName<ProfileUsageOutcome>)
    case failed(ProfileRequestFailure)

    var hasNoLiveSession: Bool {
        if case .reported(let outcome) = self { return outcome.known == .noLiveSession }
        return false
    }
}

public struct ProfileUsageRefreshState: Sendable, Equatable {
    public internal(set) var isPending = false
    public internal(set) var result: ProfileUsageRefreshResult?
    public internal(set) var availableAt: Date?
    var sessionsAtRequest: Set<String> = []

    public init() {}
}

struct ProfileUsageState {
    struct Machine {
        let lifetime: UUID
        let machineKey: String?
        var profiles: [ProfileUsageRow] = []
        var subscribed: AccountProfileRoute?
        var listFailure: ProfileRequestFailure?
        var refresh: [String: ProfileUsageRefreshState] = [:]
        var hubAvailableAt: [String: Date] = [:]
    }

    struct Pending {
        let route: AccountProfileRoute
        let profileID: String?
        let timeout: Task<Void, Never>
    }

    var machines: [String: Machine] = [:]
    var pending: [String: Pending] = [:]
}

extension MachineStore {
    public static let profileUsageRefreshInterval: TimeInterval = 30

    public func supportsProfileUsage(machineID: String) -> Bool {
        guard let ack = machine(withIdentifier: machineID)?.helloAck else { return false }
        return HubSupport.check(ack, needs: [.profileUsage]).isSupported
    }

    public func profileUsageRoute(machineID: String) -> AccountProfileRoute? {
        guard supportsProfileUsage(machineID: machineID) else { return nil }
        return admittedProfileRoute(machineID: machineID)?.route
    }

    private func knownProfileUsage(machineID: String) -> ProfileUsageState.Machine? {
        guard let machine = machine(withIdentifier: machineID),
              let known = profileUsage.machines[machine.id],
              known.lifetime == machine.pairingLifetime,
              known.machineKey == machine.durableMachinePublicKey else { return nil }
        return known
    }

    public func lastKnownProfileUsage(machineID: String) -> [ProfileUsageRow] {
        guard supportsProfileUsage(machineID: machineID) else { return [] }
        return knownProfileUsage(machineID: machineID)?.profiles ?? []
    }

    public func profileUsageIsCurrent(machineID: String) -> Bool {
        guard let route = profileUsageRoute(machineID: machineID) else { return false }
        return knownProfileUsage(machineID: machineID)?.subscribed == route
    }

    public func profileUsageListFailure(machineID: String) -> ProfileRequestFailure? {
        knownProfileUsage(machineID: machineID)?.listFailure
    }

    public func profileUsageRefreshState(machineID: String, profileID: String) -> ProfileUsageRefreshState {
        guard let machine = knownProfileUsage(machineID: machineID) else { return .init() }
        var state = machine.refresh[profileID] ?? .init()
        state.availableAt = [state.availableAt, machine.hubAvailableAt[profileID]].compactMap { $0 }.max()
        return state
    }

    /// Ask for the current snapshot when a profile screen opens. The hub then pushes replacements
    /// on this admission. The wire has no unsubscribe request.
    public func requestProfileUsage(machineID: String) {
        guard let route = profileUsageRoute(machineID: machineID),
              !profileUsageIsCurrent(machineID: machineID),
              !profileUsage.pending.values.contains(where: { $0.route == route && $0.profileID == nil }),
              let machine = machine(withIdentifier: route.machineID) else { return }
        profileUsage.machines[route.machineID] = knownProfileUsage(machineID: route.machineID)
            ?? .init(lifetime: machine.pairingLifetime, machineKey: machine.durableMachinePublicKey)
        profileUsage.machines[route.machineID]?.listFailure = nil
        sendUsageRequest(on: route, profileID: nil)
    }

    public func canRefreshProfileUsage(machineID: String, profileID: String, now: Date) -> Bool {
        guard profileUsageIsCurrent(machineID: machineID),
              let row = lastKnownProfileUsage(machineID: machineID).first(where: { $0.id == profileID }),
              row.offersRefresh else { return false }
        let state = profileUsageRefreshState(machineID: machineID, profileID: profileID)
        return !state.isPending && (state.availableAt.map { now >= $0 } ?? true)
            && (state.result?.hasNoLiveSession != true
                || !liveUsageSessions(machineID: machineID, profileID: profileID).isSubset(of: state.sessionsAtRequest))
    }

    public func refreshProfileUsage(machineID: String, profileID: String) {
        let now = profileUsageNow()
        guard let route = profileUsageRoute(machineID: machineID),
              canRefreshProfileUsage(machineID: machineID, profileID: profileID, now: now) else { return }
        var refresh = ProfileUsageRefreshState()
        refresh.isPending = true
        refresh.availableAt = now.addingTimeInterval(Self.profileUsageRefreshInterval)
        refresh.sessionsAtRequest = liveUsageSessions(machineID: route.machineID, profileID: profileID)
        profileUsage.machines[route.machineID]?.refresh[profileID] = refresh
        sendUsageRequest(on: route, profileID: profileID)
    }

    private func liveUsageSessions(machineID: String, profileID: String) -> Set<String> {
        Set((machine(withIdentifier: machineID)?.activeSessions ?? []).filter {
            ($0.profile?.id ?? AccountProfileID.builtInDefault) == profileID
        }.map(\.id))
    }

    private func sendUsageRequest(on route: AccountProfileRoute, profileID: String?) {
        let request = ProfileUsageRequestMessage(profileID: profileID, now: profileUsageNow())
        let timeout = profileUsageTimeout
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            self?.failUsageRequest(request.id, .timedOut)
        }
        profileUsage.pending[request.id] = .init(route: route, profileID: profileID, timeout: timer)
        sendProfileFrame(request, on: route, isCurrent: { [weak self] in
            self?.profileUsageRoute(machineID: route.machineID) == route
        }) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked, .deviceKeyUnproven: self?.failUsageRequest(request.id, .notSent)
            case .uncertain: self?.failUsageRequest(request.id, .connectionLost)
            }
        }
    }

    private func takeUsageRequest(_ id: String) -> ProfileUsageState.Pending? {
        let pending = profileUsage.pending.removeValue(forKey: id)
        pending?.timeout.cancel()
        return pending
    }

    private func failUsageRequest(_ id: String, _ failure: ProfileRequestFailure) {
        guard let pending = takeUsageRequest(id) else { return }
        let machineID = pending.route.machineID
        if let profileID = pending.profileID {
            profileUsage.machines[machineID]?.refresh[profileID]?.isPending = false
            profileUsage.machines[machineID]?.refresh[profileID]?.result = .failed(failure)
            if failure == .notSent {
                profileUsage.machines[machineID]?.refresh[profileID]?.availableAt = nil
            }
        } else {
            profileUsage.machines[machineID]?.listFailure = failure
        }
    }

    func failProfileUsageRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in profileUsage.pending where matches(pending.route) {
            failUsageRequest(id, .connectionLost)
        }
        for (id, machine) in profileUsage.machines {
            if let route = machine.subscribed, matches(route) {
                profileUsage.machines[id]?.subscribed = nil
            }
        }
    }

    func forgetProfileUsage(machineIDs: Set<String>) {
        failProfileUsageRequests { machineIDs.contains($0.machineID) }
        for id in machineIDs { profileUsage.machines[id] = nil }
    }

    private func replaceUsage(_ rows: [ProfileUsageRow], timestamp: String, on route: AccountProfileRoute) {
        guard var machine = profileUsage.machines[route.machineID] else { return }
        var seen: Set<String> = []
        machine.profiles = rows.filter { seen.insert($0.id).inserted }
        machine.refresh = machine.refresh.filter { seen.contains($0.key) }
        // Compare two times from the hub before converting its remaining cooldown to our clock.
        if let sentAt = WireTimestamp.date(from: timestamp) {
            let now = profileUsageNow()
            machine.hubAvailableAt = machine.profiles.reduce(into: [:]) { deadlines, row in
                guard let at = row.refreshDate else { return }
                let remaining = Self.profileUsageRefreshInterval - sentAt.timeIntervalSince(at)
                if remaining > 0 {
                    deadlines[row.id] = now.addingTimeInterval(min(remaining, Self.profileUsageRefreshInterval))
                }
            }
        }
        profileUsage.machines[route.machineID] = machine
        for (id, pending) in profileUsage.pending where pending.route == route {
            if let profileID = pending.profileID, !seen.contains(profileID) { _ = takeUsageRequest(id) }
        }
    }

    func receiveProfileUsage(_ response: ProfileUsageResponseMessage, on route: AccountProfileRoute) {
        guard let pending = profileUsage.pending[response.requestId], pending.route == route,
              pending.profileID == response.refresh?.id else { return }
        _ = takeUsageRequest(response.requestId)
        replaceUsage(response.profiles, timestamp: response.timestamp, on: route)
        if let refresh = response.refresh {
            profileUsage.machines[route.machineID]?.refresh[refresh.id]?.isPending = false
            profileUsage.machines[route.machineID]?.refresh[refresh.id]?.result = .reported(refresh.outcome)
        } else {
            profileUsage.machines[route.machineID]?.subscribed = route
        }
    }

    func receiveProfileUsage(_ update: ProfileUsageUpdateMessage, on route: AccountProfileRoute) {
        guard profileUsage.machines[route.machineID]?.subscribed == route else { return }
        replaceUsage(update.profiles, timestamp: update.timestamp, on: route)
    }

    func receiveProfileUsageError(_ error: ErrorMessage, on route: AccountProfileRoute) -> Bool {
        guard case .string(let requestID)? = error.details?["requestId"],
              profileUsage.pending[requestID]?.route == route else { return false }
        failUsageRequest(requestID, .machineError)
        return true
    }
}
