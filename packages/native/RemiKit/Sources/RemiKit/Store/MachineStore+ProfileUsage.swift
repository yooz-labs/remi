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
    struct Snapshot {
        var profiles: [ProfileUsageRow] = []
        var hasSnapshot = false
        var listFailure: ProfileRequestFailure?
        var refresh: [String: ProfileUsageRefreshState] = [:]
        var hubClockOffset: TimeInterval = 0
        var hasClockOffset = false
    }

    struct Machine {
        let lifetime: UUID
        let machineKey: String?
        var profiles: [ProfileUsageRow] = []
        var hubClockOffset: TimeInterval = 0
    }

    struct Pending {
        let route: AccountProfileRoute
        let profileID: String?
        let timeout: Task<Void, Never>
    }

    var machines: [String: Machine] = [:]
    /// Live per-socket snapshots and request states, cleared when that socket closes or is replaced.
    var sockets: [AccountProfileRoute: Snapshot] = [:]
    var pending: [String: Pending] = [:]
}

extension MachineStore {
    public static let profileUsageRefreshInterval: TimeInterval = 30

    public func supportsProfileUsage(machineID: String) -> Bool {
        guard let machine = machine(withIdentifier: machineID) else { return false }
        let ack = machine.status == .connected ? (helloAcksByEndpoint[machine.endpoint]?.ack ?? machine.helloAck) : machine.helloAck
        guard let ack, HubSupport.check(ack, needs: [.profileStatus, .profileUsage]).isSupported else { return false }
        return machine.status != .connected || helloAcksByEndpoint[machine.endpoint]?.authorityKey != nil
    }

    /// Equal for every hello of one socket, because the machine subscribes the socket.
    public func profileUsageRoute(machineID: String) -> AccountProfileRoute? {
        guard supportsProfileUsage(machineID: machineID),
              let route = profileStatusSupport(machineID: machineID).route else { return nil }
        return AccountProfileRoute(machineID: route.machineID, endpoint: route.endpoint, lifetime: route.lifetime,
                                   generation: route.generation,
                                   admission: helloAcksByEndpoint[route.endpoint]?.socket.id ?? route.admission)
    }

    /// Route for any live, admitted parent socket of `machines[index]`, active or inactive.
    func profileUsageRoute(for endpoint: MachineEndpoint, generation: UUID, machineIndex index: Int) -> AccountProfileRoute? {
        let machine = machines[index]
        guard connections[endpoint] != nil, connectionGenerations[endpoint] == generation,
              let hello = helloAcksByEndpoint[endpoint], hello.generation == generation,
              hello.authorityKey != nil,
              HubSupport.check(hello.ack, needs: [.profileStatus, .profileUsage]).isSupported
        else { return nil }
        return AccountProfileRoute(machineID: machine.id, endpoint: endpoint, lifetime: machine.pairingLifetime,
                                   generation: generation, admission: hello.socket.id)
    }

    private func isLiveUsageRoute(_ route: AccountProfileRoute) -> Bool {
        guard let index = machineIndex(containing: route.endpoint),
              machines[index].id == route.machineID else { return false }
        return profileUsageRoute(for: route.endpoint, generation: route.generation, machineIndex: index) == route
    }

    private func socketIsSubscribed(_ route: AccountProfileRoute) -> Bool {
        profileUsage.sockets[route]?.hasSnapshot == true
            && helloAcksByEndpoint[route.endpoint]?.socket.usage == .subscribed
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
        if let route = profileUsageRoute(machineID: machineID),
           let snapshot = profileUsage.sockets[route], snapshot.hasSnapshot {
            return snapshot.profiles
        }
        return knownProfileUsage(machineID: machineID)?.profiles ?? []
    }

    public func profileUsageIsCurrent(machineID: String) -> Bool {
        guard let route = profileUsageRoute(machineID: machineID) else { return false }
        return socketIsSubscribed(route)
    }

    public func profileUsageListFailure(machineID: String) -> ProfileRequestFailure? {
        guard let route = profileUsageRoute(machineID: machineID) else { return nil }
        return profileUsage.sockets[route]?.listFailure
    }

    public func profileUsageRefreshState(machineID: String, profileID: String) -> ProfileUsageRefreshState {
        guard let route = profileUsageRoute(machineID: machineID) else { return .init() }
        return profileUsage.sockets[route]?.refresh[profileID] ?? .init()
    }

    public func profileUsageClockOffset(machineID: String) -> TimeInterval {
        if let route = profileUsageRoute(machineID: machineID),
           let snapshot = profileUsage.sockets[route], snapshot.hasSnapshot {
            return snapshot.hubClockOffset
        }
        return knownProfileUsage(machineID: machineID)?.hubClockOffset ?? 0
    }

    public func profileUsageHubTime(machineID: String, deviceNow: Date) -> Date {
        deviceNow.addingTimeInterval(profileUsageClockOffset(machineID: machineID))
    }

    /// Ask for the current snapshot when a profile screen opens. The hub then pushes replacements
    /// on this admission. The wire has no unsubscribe request.
    public func requestProfileUsage(machineID: String) {
        guard let route = profileUsageRoute(machineID: machineID),
              !profileUsageIsCurrent(machineID: machineID),
              !profileUsage.pending.values.contains(where: { $0.route == route && $0.profileID == nil })
        else { return }
        profileUsage.sockets[route, default: .init()].listFailure = nil
        helloAcksByEndpoint[route.endpoint]?.socket.usage = .asked
        sendUsageRequest(on: route, profileID: nil)
    }

    /// For a list of sessions on the screen: one request for each socket, also when it failed.
    public func requestProfileUsageOnce(machineID: String) {
        guard let route = profileUsageRoute(machineID: machineID),
              helloAcksByEndpoint[route.endpoint]?.socket.usage == .notAsked
        else { return }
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
        profileUsage.sockets[route, default: .init()].refresh[profileID] = refresh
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
            self?.isLiveUsageRoute(route) == true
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
        guard let pending = takeUsageRequest(id), isLiveUsageRoute(pending.route) else { return }
        var snapshot = profileUsage.sockets[pending.route] ?? .init()
        if let profileID = pending.profileID {
            snapshot.refresh[profileID]?.isPending = false
            snapshot.refresh[profileID]?.result = .failed(failure)
        } else {
            snapshot.listFailure = failure
        }
        profileUsage.sockets[pending.route] = snapshot
    }

    func failProfileUsageRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in profileUsage.pending where matches(pending.route) {
            _ = takeUsageRequest(id)
        }
        for route in Array(profileUsage.sockets.keys) where matches(route) {
            profileUsage.sockets[route] = nil
        }
    }

    func forgetProfileUsage(machineIDs: Set<String>) {
        failProfileUsageRequests { machineIDs.contains($0.machineID) }
        for id in machineIDs { profileUsage.machines[id] = nil }
    }

    private func replaceUsage(_ rows: [ProfileUsageRow], timestamp: String, on route: AccountProfileRoute) {
        guard let machine = machine(withIdentifier: route.machineID),
              machine.pairingLifetime == route.lifetime else { return }
        var snapshot = profileUsage.sockets[route] ?? .init()
        let seen = Set(rows.map(\.id))
        snapshot.profiles = rows
        snapshot.hasSnapshot = true
        snapshot.refresh = snapshot.refresh.filter { seen.contains($0.key) }
        if let sentAt = WireTimestamp.date(from: timestamp) ?? (try? Date(timestamp, strategy: .iso8601)) {
            // Delayed frames only lower this estimate. Device wall-clock jumps are not handled.
            let offset = sentAt.timeIntervalSince(profileUsageNow())
            snapshot.hubClockOffset = snapshot.hasClockOffset ? max(snapshot.hubClockOffset, offset) : offset
            snapshot.hasClockOffset = true
        }
        profileUsage.sockets[route] = snapshot
        if machine.endpoint == route.endpoint || knownProfileUsage(machineID: machine.id) == nil {
            profileUsage.machines[machine.id] = .init(
                lifetime: machine.pairingLifetime,
                machineKey: machine.durableMachinePublicKey,
                profiles: snapshot.profiles,
                hubClockOffset: snapshot.hubClockOffset
            )
        }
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
            profileUsage.sockets[route]?.refresh[refresh.id]?.isPending = false
            profileUsage.sockets[route]?.refresh[refresh.id]?.result = .reported(refresh.outcome)
        } else {
            helloAcksByEndpoint[route.endpoint]?.socket.usage = .subscribed
        }
    }

    func receiveProfileUsage(_ update: ProfileUsageUpdateMessage, on route: AccountProfileRoute) {
        guard socketIsSubscribed(route) else { return }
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
            helloAcksByEndpoint[route.endpoint]?.socket.usage = .asked
            profileUsage.sockets[route, default: .init()].listFailure = .machineError
        }
        return true
    }
}
