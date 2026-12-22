import Foundation

// MARK: - Board delegated workers (M2, `subagent_board`)

extension MachineStore {
    /// Whether the person can take over or hand back this delegated worker now, and if not, why.
    /// The request must go on the connection attached to the worker: a signed direct route whose
    /// current admission attached the worker (`attachState: attached`, not ended since) and lists
    /// `subagent_board`. The daemon refuses every
    /// other route, so the app never offers one.
    public func subagentControlAvailability(machineID: String, sessionID: String) -> SubagentControlAvailability {
        guard let machine = machine(withIdentifier: machineID),
              let row = machine.sessions.first(where: { $0.sessionId == sessionID }),
              row.source == "daemon", let humanActive = row.humanActive
        else { return .notDelegated }
        let key = sessionKey(machineID: machine.id, sessionID: sessionID)
        let action: SubagentControlAction = humanActive ? .handBack : .takeOver
        if let pending = subagentControlPending[key] { return .pending(pending) }
        guard machine.status == .connected, let route = routeBySession[key], connections[route] != nil,
              let generation = connectionGenerations[route]
        else { return .readOnly(action, reason: SubagentControlCopy.offline) }
        guard route.relayPin == nil else { return .readOnly(action, reason: SubagentControlCopy.relay) }
        guard let hello = helloAcksByEndpoint[route], hello.generation == generation
        else { return .readOnly(action, reason: SubagentControlCopy.offline) }
        guard HubSupport.check(hello.ack, needs: [.subagentBoard]).isSupported
        else { return .readOnly(action, reason: SubagentControlCopy.olderDaemon) }
        guard hello.authorityKey != nil else { return .readOnly(action, reason: SubagentControlCopy.unsigned) }
        guard hello.attachedSessionID == sessionID else { return .readOnly(action, reason: SubagentControlCopy.notAttached) }
        return .available(action)
    }

    /// The session ended on `endpoint`: its socket no longer holds an attachment to it (M2).
    func endBoardAttachment(_ sessionID: String, on endpoint: MachineEndpoint) {
        guard helloAcksByEndpoint[endpoint]?.attachedSessionID == sessionID else { return }
        helloAcksByEndpoint[endpoint]?.attachedSessionID = nil
    }

    /// Asks the worker's daemon to take it over or hand it back. `action` is the one the person
    /// saw; when the state moved on since, nothing is sent. Returns whether the request went out.
    /// The result settles it; an uncertain result, a lost route or the timeout reads the state
    /// again and never retries.
    @discardableResult
    public func requestSubagentControl(machineID: String, sessionID: String, action: SubagentControlAction) async -> Bool {
        guard case .available(let current) = subagentControlAvailability(machineID: machineID, sessionID: sessionID),
              current == action else { return false }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let endpoint = routeBySession[key], let generation = connectionGenerations[endpoint],
              let connection = connections[endpoint] else { return false }
        var socket = await connection.signedBoardOrigin()
        #if DEBUG
        if let owned = ownedSubagentSocket { socket = owned }
        #endif
        // Everything may have moved while the connection answered.
        guard let socket, connectionGenerations[endpoint] == generation, connections[endpoint] === connection,
              routeBySession[key] == endpoint, subagentControlPending[key] == nil,
              case .available(action) = subagentControlAvailability(machineID: machineID, sessionID: sessionID)
        else {
            if subagentControlPending[key] == nil { showSubagentNotice(SubagentControlCopy.notSent, for: key) }
            return false
        }
        let request = SubagentControlRequestMessage(
            id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
            sessionId: sessionID, action: action)
        pendingSubagentControls[request.id] = PendingSubagentControl(
            requestID: request.id, key: key, action: action, endpoint: endpoint, generation: generation,
            socket: socket, stateVersion: subagentStateVersions[key, default: 0])
        subagentControlPending[key] = action
        subagentControlNotices[key] = nil
        let timeout = subagentControlTimeout
        subagentControlTimers[request.id] = Task { [weak self] in
            guard (try? await Task.sleep(for: timeout)) != nil else { return }
            self?.finishSubagentControl(request.id, outcome: .uncertain, humanActive: nil)
        }
        #if DEBUG
        if ownedSubagentSocket != nil {
            ownedSubagentRequests.append(request)
            return true
        }
        #endif
        do {
            try await connection.sendSubagentControl(request, origin: socket)
        } catch {
            // Written or not, the outcome is unknown: read the state again, never resend.
            finishSubagentControl(request.id, outcome: .uncertain, humanActive: nil)
        }
        return true
    }

    /// The short message a refused or uncertain request left, until it times out or is dismissed.
    public func subagentControlNotice(machineID: String, sessionID: String) -> String? {
        subagentControlNotices[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    public func dismissSubagentControlNotice(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        subagentControlNotices[key] = nil
        subagentNoticeTokens[key] = nil
    }

    /// The worker attention a parent session shows until the person opens it.
    public func subagentAttention(machineID: String, sessionID: String) -> SubagentAttentionMark? {
        subagentAttention[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    /// The person opened the parent: its attention indication is seen.
    public func acknowledgeSubagentAttention(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if subagentAttention[key] != nil { subagentAttention[key] = nil }
    }

    /// Settles one request. Only the first settlement counts; a later result, timeout or lost
    /// route for the same id finds nothing.
    func finishSubagentControl(_ requestID: String, outcome: SubagentControlOutcome, humanActive: Bool?) {
        guard let pending = pendingSubagentControls.removeValue(forKey: requestID) else { return }
        subagentControlTimers.removeValue(forKey: requestID)?.cancel()
        let key = pending.key
        if subagentControlPending[key] == pending.action,
           !pendingSubagentControls.values.contains(where: { $0.key == key }) {
            subagentControlPending[key] = nil
        }
        switch outcome {
        case .applied:
            guard let humanActive else {
                // Applied without the latch: read it rather than guess.
                refreshSubagentState(key)
                return
            }
            // A state that arrived after the send is newer than this result and stays.
            guard subagentStateVersions[key, default: 0] == pending.stateVersion,
                  let machineIndex = machines.firstIndex(where: { $0.id == key.machineID }),
                  let row = machines[machineIndex].sessions.firstIndex(where: { $0.sessionId == key.sessionID }),
                  machines[machineIndex].sessions[row].isDelegatedWorker,
                  machines[machineIndex].sessions[row].humanActive != humanActive
            else { return }
            machines[machineIndex].sessions[row].humanActive = humanActive
            subagentStateVersions[key, default: 0] += 1
        case .refused:
            showSubagentNotice(SubagentControlCopy.refused, for: key)
        case .uncertain:
            showSubagentNotice(SubagentControlCopy.uncertain, for: key)
            refreshSubagentState(key)
        }
    }

    /// A fresh read of the worker's own list, the authority on its delegation fields.
    private func refreshSubagentState(_ key: MachineSessionKey) {
        #if DEBUG
        ownedSubagentRefreshes.append(key)
        #endif
        guard let route = routeBySession[key], connections[route] != nil else { return }
        requestSessions(from: route)
    }

    private func showSubagentNotice(_ text: String, for key: MachineSessionKey) {
        let token = UUID()
        subagentNoticeTokens[key] = token
        subagentControlNotices[key] = text
        Task { [weak self] in
            try? await Task.sleep(for: MachineStore.transientErrorDuration)
            guard let self, self.subagentNoticeTokens[key] == token else { return }
            self.subagentNoticeTokens[key] = nil
            self.subagentControlNotices[key] = nil
        }
    }

    /// A session-bearing ack from a daemon that lists `subagent_board` states the session's
    /// delegation as its list entry does: absent fields clear it.
    func applyAckSubagentState(_ acknowledgment: HelloAckMessage, machineIndex index: Int) {
        guard let sessionID = acknowledgment.sessionId,
              acknowledgment.capabilities?.contains(where: { WireGuards.same($0, SubagentBoard.capability) }) == true,
              let row = machines[index].sessions.firstIndex(where: { $0.sessionId == sessionID })
        else { return }
        setSubagentFields(parent: acknowledgment.parentSessionId, humanActive: acknowledgment.humanActive,
                          row: row, machineIndex: index)
    }

    /// `subagent_session_state` from the worker's own route (or before any route is known).
    func receiveSubagentState(_ message: SubagentSessionStateMessage, from endpoint: MachineEndpoint, machineIndex index: Int) {
        let key = MachineSessionKey(machineID: machines[index].id, sessionID: message.sessionId)
        guard routeBySession[key] == nil || routeBySession[key] == endpoint,
              let row = machines[index].sessions.firstIndex(where: { $0.sessionId == message.sessionId })
        else { return }
        setSubagentFields(parent: message.parentSessionId, humanActive: message.humanActive,
                          row: row, machineIndex: index)
    }

    /// `subagent_attention` on the parent, shown once per event id.
    func receiveSubagentAttention(_ message: SubagentAttentionMessage, from endpoint: MachineEndpoint, machineIndex index: Int) {
        let key = MachineSessionKey(machineID: machines[index].id, sessionID: message.parentSessionId)
        guard routeBySession[key] == nil || routeBySession[key] == endpoint,
              subagentAttentionEvents.insert("\(machines[index].id)|\(message.eventId)")
        else { return }
        subagentAttention[key] = SubagentAttentionMark(
            workerSessionID: message.sessionId, reason: message.knownReason, eventID: message.eventId)
    }

    private func setSubagentFields(parent: String?, humanActive: Bool?, row: Int, machineIndex index: Int) {
        let current = machines[index].sessions[row]
        guard current.parentSessionId != parent || current.humanActive != humanActive else { return }
        machines[index].sessions[row].parentSessionId = parent
        machines[index].sessions[row].humanActive = humanActive
        subagentStateVersions[MachineSessionKey(machineID: machines[index].id, sessionID: current.sessionId),
                              default: 0] += 1
    }

    /// A route's complete list no longer names a session it hosted: that session is no delegated
    /// worker any more, so a reconnect cannot leave a stale badge or control. A session the list
    /// names as a transcript keeps its fields (a sibling daemon can list another's transcript); it
    /// is no live daemon row, so no badge or control reads them.
    func clearUnlistedSubagentState(from endpoint: MachineEndpoint, listed: [DiscoverableSession], machineIndex index: Int) {
        let machineID = machines[index].id
        let listedIDs = Set(listed.map(\.sessionId))
        for row in machines[index].sessions.indices {
            let session = machines[index].sessions[row]
            guard session.isDelegatedWorker, !listedIDs.contains(session.sessionId),
                  routeBySession[MachineSessionKey(machineID: machineID, sessionID: session.sessionId)] == endpoint
            else { continue }
            machines[index].sessions[row].parentSessionId = nil
            machines[index].sessions[row].humanActive = nil
        }
    }

    /// Counts a change of delegation fields made by a list merge, so a late result cannot undo it.
    func noteSubagentChanges(from previous: [DiscoverableSession], machineIndex index: Int) {
        let before = Dictionary(previous.map { ($0.sessionId, $0) }, uniquingKeysWith: { first, _ in first })
        for session in machines[index].sessions {
            let old = before[session.sessionId]
            guard old?.parentSessionId != session.parentSessionId || old?.humanActive != session.humanActive
            else { continue }
            subagentStateVersions[MachineSessionKey(machineID: machines[index].id, sessionID: session.sessionId),
                                  default: 0] += 1
        }
    }
}
