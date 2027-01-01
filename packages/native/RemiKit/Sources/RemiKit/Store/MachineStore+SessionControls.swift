import Foundation

// MARK: - Session controls (ADR 0056, capability `session_controls`)

/// Whether a machine can answer `session_choices_request` and accept model/effort on create right now.
public enum SessionControlsSupport: Sendable, Equatable {
    case capable(AccountProfileRoute)
    /// The admitted route's `hello_ack` lacks `session_controls`; `message` is `HubSupport`'s.
    case incapable(message: String)
    /// No admitted, active route: offline, connecting, or still waiting for its hello.
    case unavailable

    public var route: AccountProfileRoute? {
        if case .capable(let route) = self { return route }
        return nil
    }
}

public enum SessionChoicesFailure: Sendable, Equatable {
    case notSent
    case connectionLost
    case timedOut
    case unavailable
}

public enum SessionChoicesOutcome: Sendable, Equatable {
    case response(SessionChoicesResponseMessage)
    case failed(SessionChoicesFailure)
}

public struct SessionChoicesTicket: Sendable, Equatable {
    public let requestID: String
    public let route: AccountProfileRoute
    public let profileID: String
    public let harness: String
}

struct PendingSessionChoices {
    let route: AccountProfileRoute
    let profileID: String
    let harness: String
    let onResult: @MainActor (SessionChoicesOutcome) -> Void
    let timeout: Task<Void, Never>?
}

extension MachineStore {
    /// Whether `machineID` can answer `session_choices_request` right now: active, admitted route
    /// whose current `hello_ack` lists `session_controls`.
    public func sessionControlsSupport(machineID: String) -> SessionControlsSupport {
        guard let (route, ack) = admittedProfileRoute(machineID: machineID) else { return .unavailable }
        let support = HubSupport.check(ack, needs: [HubCapability.sessionControls])
        guard support.isSupported else { return .incapable(message: support.message ?? "") }
        return .capable(route)
    }

    /// The latest reported model and effort for a session, from its `hello_ack` or daemon row.
    /// Nil means "Model unreported".
    public func sessionControls(machineID: String, sessionID: String) -> SessionControls? {
        guard let machine = machine(withIdentifier: machineID) else { return nil }
        let key = MachineSessionKey(machineID: machine.id, sessionID: sessionID)
        return sessionControlsBySession[key]
            ?? machine.sessions.first(where: { $0.sessionId == sessionID })?.controls
    }

    /// The `controls` carried by the first admitted session-bearing `hello_ack` for this session
    /// (direct child, standalone daemon, or relay child). Outer `nil` means no session `hello_ack`
    /// has been admitted yet; `.some(nil)` means the admitted `hello_ack` omitted `controls`.
    func firstAdmittedSessionHelloControls(machineID: String, sessionID: String) -> SessionControls?? {
        guard let machine = machine(withIdentifier: machineID) else { return nil }
        let key = MachineSessionKey(machineID: machine.id, sessionID: sessionID)
        return firstSessionHelloControlsBySession[key]
    }

    /// Asks a `session_controls`-capable hub for the model and effort choices of one `(profileID, harness)`
    /// pair on its current route. Nil when the machine cannot take the request now: nothing is sent.
    @discardableResult
    public func requestSessionChoices(
        machineID: String,
        profileID: String,
        harness: String,
        route: AccountProfileRoute? = nil,
        onResult: @escaping @MainActor (SessionChoicesOutcome) -> Void
    ) -> SessionChoicesTicket? {
        let support = sessionControlsSupport(machineID: machineID)
        guard case .capable(let activeRoute) = support else { return nil }
        if let route, route != activeRoute { return nil }
        let request = SessionChoicesRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            profileId: profileID,
            harness: harness
        )
        let timeout = sessionChoicesTimeout
        let timer = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.finishSessionChoices(request.id, .failed(.timedOut)) }
        }
        pendingSessionChoices[request.id] = PendingSessionChoices(
            route: activeRoute,
            profileID: profileID,
            harness: harness,
            onResult: onResult,
            timeout: timer
        )
        sendProfileFrame(
            request,
            on: activeRoute,
            requiresSessionControls: true,
            isCurrent: { [weak self] in self?.isCurrentSessionControlsRoute(activeRoute) == true }
        ) { [weak self] result in
            switch result {
            case .handedOff: break
            case .notInvoked, .deviceKeyUnproven:
                self?.finishSessionChoices(request.id, .failed(.notSent))
            case .uncertain:
                self?.finishSessionChoices(request.id, .failed(.connectionLost))
            }
        }
        return SessionChoicesTicket(
            requestID: request.id,
            route: activeRoute,
            profileID: profileID,
            harness: harness
        )
    }

    public func cancelSessionChoices(_ ticket: SessionChoicesTicket) {
        guard let pending = pendingSessionChoices[ticket.requestID], pending.route == ticket.route else { return }
        pendingSessionChoices[ticket.requestID] = nil
        pending.timeout?.cancel()
    }

    private func isCurrentSessionControlsRoute(_ route: AccountProfileRoute) -> Bool {
        sessionControlsSupport(machineID: route.machineID) == .capable(route)
    }

    private func finishSessionChoices(_ requestID: String, _ outcome: SessionChoicesOutcome) {
        guard let pending = pendingSessionChoices.removeValue(forKey: requestID) else { return }
        pending.timeout?.cancel()
        reportProfile { pending.onResult(outcome) }
    }

    func failSessionChoicesRequests(where matches: (AccountProfileRoute) -> Bool) {
        for (id, pending) in pendingSessionChoices where matches(pending.route) {
            finishSessionChoices(id, .failed(.connectionLost))
        }
    }

    func receiveSessionChoicesResponse(
        _ response: SessionChoicesResponseMessage,
        from endpoint: MachineEndpoint,
        generation: UUID,
        machineIndex index: Int,
        currentParentSocket: Bool
    ) {
        guard let pending = pendingSessionChoices[response.requestId],
              pending.route.endpoint == endpoint,
              pending.route.generation == generation,
              pending.route.machineID == machines[index].id,
              WireGuards.same(pending.profileID, response.profileId),
              WireGuards.same(pending.harness, response.harness)
        else { return }
        guard currentParentSocket, isCurrentSessionControlsRoute(pending.route) else {
            finishSessionChoices(response.requestId, .failed(.connectionLost))
            return
        }
        finishSessionChoices(response.requestId, .response(response))
    }

    func receiveSessionChoicesUnreadable(
        requestID: String,
        from endpoint: MachineEndpoint,
        generation: UUID,
        machineIndex index: Int
    ) {
        guard let pending = pendingSessionChoices[requestID],
              pending.route.endpoint == endpoint,
              pending.route.generation == generation,
              pending.route.machineID == machines[index].id
        else { return }
        finishSessionChoices(requestID, .failed(.unavailable))
    }

    func receiveSessionChoicesError(
        _ error: ErrorMessage,
        from endpoint: MachineEndpoint,
        generation: UUID,
        machineIndex index: Int
    ) -> Bool {
        guard case .string(let requestID)? = error.details?["requestId"],
              let pending = pendingSessionChoices[requestID],
              pending.route.endpoint == endpoint,
              pending.route.generation == generation,
              pending.route.machineID == machines[index].id
        else { return false }
        finishSessionChoices(requestID, .failed(.unavailable))
        return true
    }

    /// Updates reported controls from a session-bearing `hello_ack` (direct child, standalone daemon,
    /// or relay child). Nil clears an earlier report for that session.
    func noteSessionControls(_ controls: SessionControls?, machineIndex index: Int, sessionID: String) {
        let machineID = machines[index].id
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        let previous = sessionControlsBySession[key]
        if firstSessionHelloControlsBySession[key] == nil {
            firstSessionHelloControlsBySession[key] = controls
        }
        sessionControlsBySession[key] = controls
        if let row = machines[index].sessions.firstIndex(where: { $0.sessionId == sessionID }) {
            machines[index].sessions[row].controls = controls
        }
        if controls != previous, sessionControlsUpdates[key]?.isNextTurn == true {
            sessionControlsUpdates[key] = nil
        }
    }

    /// Updates reported controls from a `session_list_response`. A live daemon row (`source == "daemon"`)
    /// is authoritative (an absent `controls` clears the report, e.g. on app-server disconnect); a
    /// transcript-only row never clears a live report.
    func applyControlsCensus(_ sessions: [DiscoverableSession], machineIndex index: Int) {
        let machineID = machines[index].id
        for session in sessions {
            let key = MachineSessionKey(machineID: machineID, sessionID: session.sessionId)
            let previous = sessionControlsBySession[key]
            if session.source == "daemon" {
                sessionControlsBySession[key] = session.controls
                if session.controls != previous, sessionControlsUpdates[key]?.isNextTurn == true {
                    sessionControlsUpdates[key] = nil
                }
            } else if let controls = session.controls {
                sessionControlsBySession[key] = controls
                if controls != previous, sessionControlsUpdates[key]?.isNextTurn == true {
                    sessionControlsUpdates[key] = nil
                }
            }
        }
    }
}
