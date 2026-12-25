import Foundation

public enum ProfileUsageRefreshResult: Sendable, Equatable {
    case reported(OpenWireName<ProfileUsageOutcome>)
    case failed(ProfileRequestFailure)

}

public struct ProfileUsageRefreshState: Sendable, Equatable {
    public internal(set) var isPending = false
    public internal(set) var result: ProfileUsageRefreshResult?
    public internal(set) var availableAt: ContinuousClock.Instant?

    public init() {}
}

struct ProfileUsageState {
    struct Machine {
        let lifetime: UUID
        let machineKey: String?
        var profiles: [ProfileUsageRow] = []
        var route: AccountProfileRoute
        var subscribed = false
        var listFailure: ProfileRequestFailure?
        var refresh: [String: ProfileUsageRefreshState] = [:]
        var hubClockOffset: TimeInterval = 0
        var clockRoute: AccountProfileRoute?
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
        guard let machine = machine(withIdentifier: machineID), let ack = machine.helloAck,
              HubSupport.check(ack, needs: [.profileStatus, .profileUsage]).isSupported else { return false }
        return machine.status != .connected || helloAcksByEndpoint[machine.endpoint]?.authorityKey != nil
    }

    /// Equal for every hello of one socket, because the machine subscribes the socket.
    public func profileUsageRoute(machineID: String) -> AccountProfileRoute? {
        guard supportsProfileUsage(machineID: machineID),
              let route = profileStatusSupport(machineID: machineID).route else { return nil }
        return AccountProfileRoute(machineID: route.machineID, endpoint: route.endpoint, lifetime: route.lifetime,
                                   generation: route.generation,
                                   admission: profileAdmissions[route.endpoint]?.socket ?? route.admission)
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
        guard let known = knownProfileUsage(machineID: machineID) else { return false }
        return known.route == route && known.subscribed
    }

    public func profileUsageListFailure(machineID: String) -> ProfileRequestFailure? {
        knownProfileUsage(machineID: machineID)?.listFailure
    }

    public func profileUsageRefreshState(machineID: String, profileID: String) -> ProfileUsageRefreshState {
        knownProfileUsage(machineID: machineID)?.refresh[profileID] ?? .init()
    }

    public func profileUsageClockOffset(machineID: String) -> TimeInterval {
        knownProfileUsage(machineID: machineID)?.hubClockOffset ?? 0
    }

    public func profileUsageHubTime(machineID: String, deviceNow: Date) -> Date {
        deviceNow.addingTimeInterval(profileUsageClockOffset(machineID: machineID))
    }

    /// Ask for the current snapshot when a profile screen opens. The hub then pushes replacements
    /// on this admission. The wire has no unsubscribe request.
    public func requestProfileUsage(machineID: String) {
        guard let route = profileUsageRoute(machineID: machineID),
              !profileUsageIsCurrent(machineID: machineID),
              !profileUsage.pending.values.contains(where: { $0.route == route && $0.profileID == nil }),
              let machine = machine(withIdentifier: route.machineID) else { return }
        profileUsage.machines[route.machineID] = knownProfileUsage(machineID: route.machineID)
            ?? .init(lifetime: machine.pairingLifetime, machineKey: machine.durableMachinePublicKey, route: route)
        profileUsage.machines[route.machineID]?.route = route
        profileUsage.machines[route.machineID]?.listFailure = nil
        sendUsageRequest(on: route, profileID: nil)
    }

    /// For a list of sessions on the screen: one request for each connection, also when it failed.
    public func requestProfileUsageOnce(machineID: String) {
        guard let route = profileUsageRoute(machineID: machineID),
              knownProfileUsage(machineID: machineID)?.route != route else { return }
        requestProfileUsage(machineID: machineID)
    }

    public func canRefreshProfileUsage(machineID: String, profileID: String, now: ContinuousClock.Instant) -> Bool {
        guard profileUsageIsCurrent(machineID: machineID),
              let row = lastKnownProfileUsage(machineID: machineID).first(where: { $0.id == profileID }),
              row.offersRefresh else { return false }
        let state = profileUsageRefreshState(machineID: machineID, profileID: profileID)
        return !state.isPending && (state.availableAt.map { now >= $0 } ?? true)

    }

    public func refreshProfileUsage(machineID: String, profileID: String) {
        let now = profileUsageUptime()
        guard let route = profileUsageRoute(machineID: machineID),
              canRefreshProfileUsage(machineID: machineID, profileID: profileID, now: now) else { return }
        var refresh = ProfileUsageRefreshState()
        refresh.isPending = true
        refresh.availableAt = now.advanced(by: .seconds(Self.profileUsageRefreshInterval))
        profileUsage.machines[route.machineID]?.refresh[profileID] = refresh
        sendUsageRequest(on: route, profileID: profileID)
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
        } else {
            profileUsage.machines[machineID]?.listFailure = failure
        }
    }

    func failProfileUsageRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in profileUsage.pending where matches(pending.route) {
            _ = takeUsageRequest(id)
        }
        for (id, machine) in profileUsage.machines where matches(machine.route) {
            profileUsage.machines[id]?.subscribed = false
            profileUsage.machines[id]?.listFailure = nil
            profileUsage.machines[id]?.refresh = [:]
        }
    }

    func forgetProfileUsage(machineIDs: Set<String>) {
        failProfileUsageRequests { machineIDs.contains($0.machineID) }
        for id in machineIDs { profileUsage.machines[id] = nil }
    }

    private func replaceUsage(_ rows: [ProfileUsageRow], timestamp: String, on route: AccountProfileRoute) {
        guard var machine = profileUsage.machines[route.machineID] else { return }
        let seen = Set(rows.map(\.id))
        machine.profiles = rows
        machine.refresh = machine.refresh.filter { seen.contains($0.key) }
        if let sentAt = WireTimestamp.date(from: timestamp) ?? (try? Date(timestamp, strategy: .iso8601)) {
            // Delayed frames only lower this estimate. Device wall-clock jumps are not handled.
            let offset = sentAt.timeIntervalSince(profileUsageNow())
            machine.hubClockOffset = machine.clockRoute == route ? max(machine.hubClockOffset, offset) : offset
            machine.clockRoute = route
        }
        profileUsage.machines[route.machineID] = machine
        for (id, pending) in profileUsage.pending where pending.route == route {
            if let profileID = pending.profileID, !seen.contains(profileID) { _ = takeUsageRequest(id) }
        }
    }

    func receiveProfileUsage(_ response: ProfileUsageResponseMessage, on route: AccountProfileRoute) {
        guard let pending = profileUsage.pending[response.requestId], pending.route == route,
              pending.profileID == response.refresh?.id else {
            receiveUnreadableProfileUsage(response.requestId, on: route)
            return
        }
        _ = takeUsageRequest(response.requestId)
        replaceUsage(response.profiles, timestamp: response.timestamp, on: route)
        if let refresh = response.refresh {
            profileUsage.machines[route.machineID]?.refresh[refresh.id]?.isPending = false
            profileUsage.machines[route.machineID]?.refresh[refresh.id]?.result = .reported(refresh.outcome)
        } else {
            profileUsage.machines[route.machineID]?.subscribed = true
        }
    }

    func receiveProfileUsage(_ update: ProfileUsageUpdateMessage, on route: AccountProfileRoute) {
        guard let known = knownProfileUsage(machineID: route.machineID), known.route == route, known.subscribed
        else { return }
        replaceUsage(update.profiles, timestamp: update.timestamp, on: route)
    }

    func receiveUnreadableProfileUsage(_ requestID: String, on route: AccountProfileRoute) {
        guard profileUsage.pending[requestID]?.route == route else { return }
        failUsageRequest(requestID, .unreadable)
    }

    func receiveProfileUsageError(_ error: ErrorMessage, on route: AccountProfileRoute) -> Bool {
        guard case .string(let requestID)? = error.details?["requestId"],
              profileUsage.pending[requestID]?.route == route else { return false }
        failUsageRequest(requestID, .machineError)
        if error.code == "AUTH_REQUIRED" {
            // Like profile status, keep the last-known rows and stop treating the route as current.
            profileUsage.machines[route.machineID]?.subscribed = false
            profileUsage.machines[route.machineID]?.listFailure = .machineError
        }
        return true
    }
}
