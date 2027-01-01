import Foundation
import RemiPush

extension MachineStore {
    func recovery() -> MachineRecoveryCoordinator {
        if let recoveryCoordinator { return recoveryCoordinator }
        let coordinator = MachineRecoveryCoordinator(identity: identity, clientVersion: clientVersion, clientID: clientId,
            snapshot: { [weak self] in self?.recoveryTargets() ?? [] },
            validate: { [weak self] target, endpoint in
                guard let self else { throw CancellationError() }
                try self.validateRecovery(target, endpoint: endpoint)
            }, admit: { [weak self] target, endpoint, discovered, connection, generation, hello, key in
                guard let self else { throw CancellationError() }
                try self.validateRecovery(target, endpoint: endpoint)
                return try self.admitRecovery(target: target, endpoint: endpoint, discovered: discovered,
                    connection: connection, generation: generation, hello: hello, key: key)
            }, forward: { [weak self] callback, adoption in
                switch callback {
                case .state(let state):
                    if let epoch = adoption.callbackEpoch, self?.directParentHelloFences[adoption.endpoint]?.isCurrent(epoch) != true { return }
                    self?.receive(state, from: adoption.endpoint, generation: adoption.generation)
                case .event(let event):
                    if case .hello = event, let epoch = adoption.callbackEpoch,
                       self?.directParentHelloFences[adoption.endpoint]?.isCurrent(epoch) != true { return }
                    self?.receive(event, from: adoption.endpoint, generation: adoption.generation, callbackEpoch: adoption.callbackEpoch)
                case .authenticationRetry: break
                }
            }, resume: { [weak self] adoption in
                self?.resumeRetiredForeground(adoption.endpoint, generation: adoption.generation)
            }, publish: { [weak self] id, progress in
                guard let self, let index = self.machines.firstIndex(where: { $0.id == id }),
                      self.recoveryTerminalRoot(for: self.machines[index]) == nil else { return }
                guard self.machines[index].needsRouteRecovery || progress.phase == .recovered else { return }
                self.machines[index].recoveryProgress = progress
                if progress.phase == .probing { self.recoveryRequestedLifetimes.insert(self.machines[index].pairingLifetime) }
                if self.machines[index].status != .connected {
                    switch progress.phase {
                    case .probing: self.machines[index].status = .connecting
                    case .waiting, .exhausted: self.machines[index].status = .unavailable(reason: progress.message)
                    default: break
                    }
                }
            })
        #if DEBUG
        coordinator.ownedBeforeAdmission = { [weak self] in await self?.ownedBeforeRecoveryAdmission?() }
        coordinator.ownedBeforeAdoptedReconnectState = { [weak self] in await self?.ownedBeforeParentReconnectState?() }
        #endif
        recoveryCoordinator = coordinator
        return coordinator
    }

    func recoveryTargets() -> [MachineRecoveryTarget] {
        guard running else { return [] }
        return machines.compactMap { machine in
            // Recovery and discovery probes dial plain routes; a secure profile is never probed (#1641).
            guard !machine.isSecureProfile, machine.configurationIssue == nil, machine.needsRouteRecovery else { return nil }
            if machine.status == .connecting, !recoveryRequestedLifetimes.contains(machine.pairingLifetime) { return nil }
            if pairingOriginLifetime == machine.pairingLifetime,
               pairingAttempts.last?.phase.isTerminal == false { return nil }
            guard recoveryTerminalRoot(for: machine) == nil else { return nil }
            let profile = MachineRouteProfile(machineID: machine.durableMachineID,
                routes: machine.routes.filter { !pendingRelayIDs.contains($0.id) },
                displayName: machine.usesConfiguredDisplayName ? machine.displayName : nil,
                connectionPreference: machine.connectionPreference, machinePublicKey: machine.durableMachinePublicKey,
                navigationID: machine.id)
            return MachineRecoveryTarget(profile: profile, lifetime: machine.pairingLifetime,
                revision: machine.recoveryRevision, healthyLayer: machine.activeConnectionLayer)
        }
    }

    /// Only owned root callbacks populate this cache. Compare route IDs because
    /// authenticated pin learning can change an endpoint's value (#1575).
    private func recoveryTerminalRoot(for machine: MachineState) -> MachineEndpoint? {
        let roots = Set(machine.routingRoutes.map(\.id))
        return terminalRootStates.first { route, state in
            guard roots.contains(route.id) else { return false }
            switch state {
            case .rejected, .awaitingLocalApproval, .awaitingRelayConfirmation: return true
            default: return false
            }
        }?.key
    }

    func validateRecovery(_ target: MachineRecoveryTarget, endpoint: MachineEndpoint) throws {
        guard running, let machine = machines.first(where: { $0.id == target.id && $0.pairingLifetime == target.lifetime }),
              recoveryTerminalRoot(for: machine) == nil,
              machine.configurationIssue == nil, machine.recoveryRevision == target.revision,
              machine.connectionPreference == target.profile.connectionPreference,
              machine.connectionPreference.permits(endpoint),
              machine.durableMachineID == target.machineID,
              machine.durableMachinePublicKey == RelayCrypto.b64(target.key),
              machine.activeConnectionLayer.map({ endpoint.connectionLayer < $0 }) ?? true,
              endpoint.relayPin == nil || machine.routes.contains(where: { $0.relayPin == endpoint.relayPin && !pendingRelayIDs.contains($0.id) }),
              pairingOriginLifetime != machine.pairingLifetime || pairingAttempts.last?.phase.isTerminal != false else {
            throw PairingAdmissionError.refused("The saved profile, connection policy or active route changed during recovery.")
        }
    }

    /// Called only inside the ordered bridge's synchronous validity fence, after
    /// full-key, machine-ID and session-less Hello verification on this socket.
    func admitRecovery(target: MachineRecoveryTarget, endpoint: MachineEndpoint, discovered: Bool,
                       connection: RemiConnection, generation: UUID, hello: HelloAckMessage, key: Data) throws -> PairingAdoption {
        holdProfileReports()
        defer { releaseProfileReports() }
        // The caller rechecked all mutable authority immediately before this
        // synchronous commit. Never add an await between that check and install.
        guard let index = machines.firstIndex(where: { $0.id == target.id && $0.pairingLifetime == target.lifetime }) else {
            throw CancellationError()
        }
        let hadConnection = parentByConnection.values.contains { machines[index].routingRoutes.contains($0) }
        let configured = machines[index].routes.first { $0.id == endpoint.id }
        let admitted = configured.map(target.pinned) ?? endpoint
        retireProfileConnections(machineIndex: index,
            reason: "The connection changed. Delivery is uncertain; check the session before resuming again.")
        // Retire the previous owner before replacing its value. A candidate
        // resolving to a configured route is still that route, not ephemeral.
        if configured != nil { machines[index].replaceRoute(admitted) }
        else if discovered { machines[index].installDiscoveredRoute(admitted) }
        machines[index].activate(admitted)
        recoveryRequestedLifetimes.remove(machines[index].pairingLifetime)
        connections[admitted] = connection
        connectionGenerations[admitted] = generation
        parentByConnection[admitted] = admitted
        if admitted.relayPin == nil { directParentHelloFences[admitted] = connection.directParentHelloFence }
        if hadConnection {
            latestOperationNotice = "The connection changed. Pending answers, Cancel, chat and session requests may be uncertain. Check the current session before trying again."
        }
        let adoption = PairingAdoption(endpoint: admitted, generation: generation, profileID: machines[index].id)
        receive(.hello(hello, authorityPublicKey: key), from: admitted, generation: generation,
            callbackEpoch: directParentHelloFences[admitted]?.snapshot().0)
        // The pairing socket completed admission before this route owned it.
        noteNotificationAdmission(admitted, generation: generation)
        if admitted.relayPin != nil, pushEnabled.contains(admitted.id) { Task { await refreshRelayRegistration(on: admitted, generation: generation) } }
        return adoption
    }

    func foregroundRecoveryActivated() {
        guard running else { return }
        #if DEBUG
        ownedForegroundRecoveryActivationCount += 1
        #endif
        let hasRecoverableOfflineMachine = recoveryTargets().contains { target in
            machines.first(where: { $0.id == target.id })?.status != .connected
        }
        guard hasRecoverableOfflineMachine else { return }
        recovery().start()
        recovery().trigger(newEpisode: true)
    }

    public func start() {
        running = true
        for index in machines.indices {
            startPermittedRoutes(machineIndex: index)
        }
        recovery().start()
    }

    func startPermittedRoutes(machineIndex index: Int) {
        guard machines[index].configurationIssue == nil else { return }
        let routes = machines[index].connectionPreference.orderedRoutes(machines[index].routes)
        let selected: MachineEndpoint?
        if let lastHealthyRouteID = machines[index].lastHealthyRouteID {
            if let healthy = routes.first(where: { $0.id == lastHealthyRouteID }) {
                selected = healthy
            } else {
                machines[index].lastHealthyRouteID = nil
                selected = routes.first
            }
        } else {
            selected = routes.first
        }
        guard let first = selected else {
            machines[index].status = .unavailable(reason:
                "No \(machines[index].connectionPreference.title) route is configured. Add that address or pair over that layer.")
            return
        }
        machines[index].activate(first)
        connect(first, parent: first)
    }

    /// A layer change is an explicit routing decision, never a replay of an
    /// outstanding operation. Retire generations before closing the sockets.
    public func setConnectionPreference(_ preference: MachineConnectionPreference, for endpoint: MachineEndpoint) {
        holdProfileReports()
        defer { releaseProfileReports() }
        guard let index = machineIndex(containing: endpoint) else { return }
        // A secure entry accepts only a choice that applies to its own wss:// routes (#1641).
        guard machines[index].applicableConnectionPreferences.contains(preference) else { return }
        if machines[index].connectionPreference != preference,
           pairingOriginLifetime == machines[index].pairingLifetime { pairingCoordinator?.cancel() }
        if !machines[index].isSecureProfile, let id = machines[index].policyMachineID {
            MachineConnectionPolicyFence.shared.publish(preference, machineID: id,
                owner: machines[index].policyOwner, explicit: true)
        }
        guard machines[index].connectionPreference != preference else { return }
        endTerminals(of: machines[index].id)
        composerClearStates = composerClearStates.filter { $0.key.machineID != machines[index].id }
        recoveryCoordinator?.invalidate()
        machines[index].recoveryRevision &+= 1
        machines[index].connectionPreference = preference
        machines[index].lastHealthyRouteID = nil
        retireProfileConnections(machineIndex: index,
            reason: "The connection layer changed. Check the session list before resuming again.")
        machines[index].clearDiscoveredRoutes()
        machines[index].recoveryProgress = nil
        machines[index].status = running ? .connecting : .disconnected
        machines[index].sessionConnectionIssue = nil
        if let selected = preference.orderedRoutes(machines[index].routes).first {
            machines[index].activate(selected)
        } else {
            machines[index].status = .unavailable(reason: "No \(preference.title) route is configured.")
        }
        if running { startPermittedRoutes(machineIndex: index); recovery().trigger(newEpisode: true) }
    }

    func retireProfileConnections(machineIndex index: Int, reason: String) {
        defer { invalidateLocalConfigIfStale() }
        let machineID = machines[index].id
        composerClearStates = composerClearStates.filter { $0.key.machineID != machineID }
        machines[index].sessionActivity.removeAll()
        machines[index].helloAck = nil
        machines[index].capabilities = []
        let roots = Set(machines[index].routingRoutes)
        failedDirectRoutes.subtract(roots)
        for root in roots {
            terminalRootStates[root] = nil
            helloAcksByEndpoint[root] = nil
        }
        let retired = parentByConnection.filter { roots.contains($0.value) }.map(\.key)
        let retiredSet = Set(retired)
        for answer in Array(pendingAnswers.values) where routeBySession[answer.key].map(retiredSet.contains) == true {
            finishAnswer(answer.id, outcome: "uncertain")
        }
        for (requestID, attempt) in Array(resumeAttemptsByRequest) where roots.contains(attempt.parent) {
            finishResume(requestID: requestID, error: reason)
        }
        var affectedKeys = Set(routeBySession.filter { retiredSet.contains($0.value) }.keys)
        affectedKeys.formUnion(transcriptsLoading.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptStaging.keys.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptLoadTimers.keys.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptLoadStartedOn.keys.filter { $0.machineID == machineID })
        affectedKeys.formUnion(transcriptKeyByRequest.values.filter { $0.machineID == machineID })
        for key in affectedKeys {
            finishTranscriptLoad(key)
            transcriptLoadedOn[key] = nil
            warmedPrioritizedTargets[key] = nil
        }
        // A lost connection leaves the last picture for a moment; a new route decides what becomes of it.
        for route in retired { terminalConnectionLost(route) }
        routeBySession = routeBySession.filter { !retiredSet.contains($0.value) }
        transcriptRouteGenerations = transcriptRouteGenerations.filter { routeBySession[$0.key] != nil }
        for route in retired {
            profileAdmissions[route] = nil
            loseChatMediaTransport(route)
            helloAcksByEndpoint[route] = nil
            if let key = brokerKey(route), let generation = connectionGenerations[route] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectedRoutes.remove(route)
            failedDirectRoutes.remove(route)
            connectionGenerations[route] = nil
            parentByConnection[route] = nil
            if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
        }
    }

    public func stop() {
        retireForeground(invalidateAnswers: true)
    }

    /// #1385: background suspension retires foreground sockets and prevents their
    /// restoration, while an independently owned, deadline-bound push action finishes.
    public func suspendForegroundConnections() {
        retireForeground(invalidateAnswers: false)
    }

    private func retireForeground(invalidateAnswers: Bool) {
        let activeConnections = retireForegroundState(invalidateAnswers: invalidateAnswers).connections
        guard !activeConnections.isEmpty else { return }
        Task {
            for connection in activeConnections {
                await connection.stop(retire: true)
            }
        }
    }

    /// Retires foreground state synchronously and drains every active socket and
    /// pairing retirement task concurrently, bounded by `timeout`.
    public func suspendForegroundConnectionsAndDrain(timeout: Duration = .seconds(3)) async {
        let retired = retireForegroundState(invalidateAnswers: false)
        guard !retired.connections.isEmpty || retired.pairingCancellation != nil else { return }
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                await withTaskGroup(of: Void.self) { stops in
                    for connection in retired.connections {
                        stops.addTask {
                            await connection.stop(retire: true)
                        }
                    }
                    if let pairingCancellation = retired.pairingCancellation {
                        stops.addTask {
                            await withTaskCancellationHandler {
                                await pairingCancellation.value
                            } onCancel: {
                                pairingCancellation.cancel()
                            }
                        }
                    }
                }
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
            }
            await group.next()
            group.cancelAll()
        }
    }

    @discardableResult
    private func retireForegroundState(invalidateAnswers: Bool) -> (connections: [RemiConnection], pairingCancellation: Task<Void, Never>?) {
        holdProfileReports()
        defer { releaseProfileReports() }
        selectLocalHubConfig(nil)
        let pairingCancellation = pairingCoordinator?.cancel()
        recoveryCoordinator?.stop()
        recoveryRequestedLifetimes.removeAll()
        for task in approvalPollTasks.values { task.cancel() }
        approvalPollTasks.removeAll()
        running = false
        registrationEpoch.replace()
        if invalidateAnswers { answerEpoch.replace() }
        for entry in transcriptLoadTimers.values { entry.task.cancel() }
        transcriptLoadTimers.removeAll()
        transcriptKeyByRequest.removeAll()
        transcriptsLoading.removeAll()
        transcriptStaging.removeAll()
        transcriptLoadStartedOn.removeAll()
        transcriptLoadedOn.removeAll()
        for answer in Array(pendingAnswers.values) {
            finishAnswer(answer.id, outcome: "uncertain")
        }
        for task in answerTimeoutTasks.values { task.cancel() }
        answerTimeoutTasks.removeAll()
        pendingAnswers.removeAll()
        for (endpoint, generation) in connectionGenerations {
            loseStructuredChatTransport(endpoint)
            loseComposerTransport(endpoint)
            loseChatMediaTransport(endpoint)
            if let key = brokerKey(endpoint) { RelayChannelBroker.shared.retire(key: key, id: generation) }
            panesConnectionLost(endpoint)
            imageAttachmentsConnectionLost(endpoint)
            for groupID in outgoingByGroup.keys {
                outgoingByGroup[groupID]?.connectionLost(endpoint: endpoint, connection: generation)
            }
        }
        retireImageAttachmentsForLifecycle()
        if invalidateAnswers { clearLocalSentImages() }
        composerClearStates.removeAll()
        for task in resumeTimeoutTasks.values { task.cancel() }
        resumeTimeoutTasks.removeAll()
        resumeAttemptsByRequest.removeAll()
        resumeRequestByChild.removeAll()
        resumingSessions.removeAll()
        resumeErrorsBySession.removeAll()
        let activeConnections = Array(connections.values) + retireAllTerminals()
        connectionGenerations.removeAll()
        for owner in directChildOwners.values {
            owner.signingFence.retire()
        }
        directChildOwners.removeAll()
        directParentAuthorities.removeAll()
        directParentHelloFences.removeAll()
        deferredDirectChildren.removeAll()
        chatAcceptanceGenerations.removeAll()
        routeBySession.removeAll()
        helloAcksByEndpoint.removeAll()
        transcriptRouteGenerations.removeAll()
        warmedPrioritizedTargets.removeAll()
        relayPairingContexts.removeAll()
        connections.removeAll()
        parentByConnection.removeAll()
        connectedRoutes.removeAll()
        failedDirectRoutes.removeAll()
        terminalRootStates.removeAll()
        failedChildConnections.removeAll()
        for index in machines.indices {
            machines[index].status = .disconnected
            machines[index].sessionActivity.removeAll()
            machines[index].sessionConnectionIssue = nil
            machines[index].recoveryProgress = nil
            machines[index].questionConnectionGenerations.removeAll()
        }
        for task in resolvedQuestionRemovalTasks.values { task.cancel() }
        resolvedQuestionRemovalTasks.removeAll()
        recentlyResolvedQuestions.removeAll()
        firstSessionHelloControlsBySession.removeAll()
        retireSessionControlsUpdates { _, _ in true }
        sessionControlsUpdates.removeAll()
        profileAdmissions.removeAll()
        failAccountProfileRequests { _ in true }
        return (activeConnections, pairingCancellation)
    }

    /// Retries a machine that is waiting for local approval a few seconds apart, for a bounded
    /// window, so approving the key on the machine connects without another tap (#1599). The
    /// loop ends when the machine leaves the waiting state, is removed, or the window closes.
    func startApprovalPolling(for endpoint: MachineEndpoint) {
        guard approvalPollTasks[endpoint] == nil else { return }
        let policy = approvalPollPolicy
        approvalPollTasks[endpoint] = Task { [weak self] in
            let start = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: policy.interval)
                guard !Task.isCancelled, let self else { return }
                guard self.isWaitingForApproval(endpoint),
                      policy.shouldContinue(elapsed: ContinuousClock.now - start)
                else {
                    self.approvalPollTasks[endpoint] = nil
                    return
                }
                self.retryApproval(for: endpoint)
            }
        }
    }

    private func isWaitingForApproval(_ endpoint: MachineEndpoint) -> Bool {
        guard let index = machineIndex(containing: endpoint) else { return false }
        if case .waitingForApproval = machines[index].status { return true }
        return false
    }

    public func retryApproval(for endpoint: MachineEndpoint) {
        guard let connection = connections[endpoint] else { return }
        Task { await connection.retryAfterApproval() }
    }

    public func retryConnection(for endpoint: MachineEndpoint) {
        guard let index = machineIndex(containing: endpoint) else { return }
        guard machines[index].configurationIssue == nil else { return }
        if machines[index].durableMachinePublicKey != nil, !machines[index].isSecureProfile {
            if connections[endpoint] != nil { retryFailedChildren(of: endpoint) }
            recoveryCoordinator?.invalidate()
            for route in machines[index].routingRoutes { terminalRootStates[route] = nil }
            recoveryRequestedLifetimes.insert(machines[index].pairingLifetime)
            recovery().start()
            recovery().trigger(newEpisode: true)
            return
        }
        terminalRootStates[endpoint] = nil
        guard let connection = connections[endpoint] else {
            failedDirectRoutes.subtract(machines[index].routes)
            machines[index].status = .connecting
            startPermittedRoutes(machineIndex: index)
            return
        }
        retryFailedChildren(of: endpoint)
        Task { await connection.retry() }
    }

    private func retryFailedChildren(of endpoint: MachineEndpoint) {
        // A healthy hub does not retry itself. Explicit Retry also replaces its
        // rejected session sockets, preserving their advertising machine pin.
        let children = failedChildConnections.filter { parentByConnection[$0]?.id == endpoint.id }
        for child in children {
            connectionGenerations[child] = nil
            parentByConnection[child] = nil
            failedChildConnections.remove(child)
            if let rejected = connections.removeValue(forKey: child) { Task { await rejected.stop() } }
            connect(child, parent: endpoint)
        }
        if !children.isEmpty, let index = machineIndex(containing: endpoint) {
            machines[index].sessionConnectionIssue = nil
            latestOperationError = nil
        }
    }

    /// What a successful create does on the machine, whichever sheet asked (#1788 keeps these).
    func applyCreateSuccess(_ response: CreateSessionResponseMessage, parent: MachineEndpoint) {
        latestOperationNotice = response.notice
        if parent.relayPin != nil { requestSessions(from: parent) }
        else if let port = response.port {
            if port == parent.port { latestOperationError = childAddressCollision }
            else {
                connect(parent.sessionChild(port: port), parent: parent)
                requestSessions(from: parent)
            }
        }
    }

    func childOwnedByCurrentParent(_ child: MachineEndpoint, parent: MachineEndpoint, index: Int) -> Bool {
        guard let owner = directChildOwners[child], let parentGeneration = connectionGenerations[parent] else { return false }
        if let fence = directParentHelloFences[parent] {
            let snapshot = fence.snapshot()
            guard case .admitted = snapshot.1, owner.parentEpoch == snapshot.0 else { return false }
        }
        return owner.parent == parent && owner.parentGeneration == parentGeneration &&
            owner.lifetime == machines[index].pairingLifetime
    }


    func childDeferredByAnotherParent(_ child: MachineEndpoint, parent: MachineEndpoint) -> Bool {
        deferredDirectChildren.contains { owner, pending in
            owner != parent && pending.keys.contains(where: { $0.id == child.id })
        }
    }

    private func enqueueDeferredChild(_ child: MachineEndpoint, parent: MachineEndpoint, epoch: UUID) {
        guard let index = machineIndex(containing: parent) else { return }
        if childDeferredByAnotherParent(child, parent: parent) {
            latestOperationError = childAddressCollision
            if let request = resumeRequestByChild[child], resumeAttemptsByRequest[request]?.parent == parent {
                finishResume(requestID: request, error: childAddressCollision)
            }
            return
        }
        var pending = deferredDirectChildren[parent, default: [:]]
        if pending.count >= 256 && pending[child] == nil {
            let reason = "Too many session connections are waiting for the machine. Refresh its session list."
            latestOperationError = reason
            if let request = resumeRequestByChild[child] { finishResume(requestID: request, error: reason) }
        } else {
            if let old = pending[child],
               (old.epoch != epoch || old.lifetime != machines[index].pairingLifetime),
               let request = old.resumeRequestID {
                finishResume(requestID: request, error: "The machine connection changed. Check the session before resuming again.")
            }
            pending[child] = DeferredDirectChild(epoch: epoch, lifetime: machines[index].pairingLifetime,
                resumeRequestID: resumeRequestByChild[child])
            deferredDirectChildren[parent] = pending
        }
    }

    func deferChildWhileParentAwaitsHello(_ child: MachineEndpoint, parent: MachineEndpoint) -> Bool {
        guard let fence = directParentHelloFences[parent] else { return false }
        let snapshot = fence.snapshot()
        guard case .waiting = snapshot.1 else { return false }
        enqueueDeferredChild(child, parent: parent, epoch: snapshot.0)
        return true
    }

    func connect(_ endpoint: MachineEndpoint, parent: MachineEndpoint) {
        guard running, let index = machineIndex(containing: parent),
              machines[index].configurationIssue == nil,
              machines[index].connectionPreference.permits(parent),
              let url = endpoint.webSocketURL else { return }
        let isDirectChild = endpoint != parent && parent.relayPin == nil && endpoint.relayPin == nil
        // A secure profile dials only its own secure routes, and a plain one never dials WSS (#1641).
        guard endpoint.secure == parent.secure, machines[index].admitsRoute(parent) else { return }
        if let refusal = SecureDirectIneligibility.routeRefusal(for: parent), !ownedLoopbackFixture {
            // A saved secure entry for this device's own address is stopped before any socket:
            // no dial, no retry and no other route (#1641).
            endTerminals(of: machines[index].id)
        composerClearStates = composerClearStates.filter { $0.key.machineID != machines[index].id }
            machines[index].configurationIssue = refusal.unavailableMessage
            machines[index].status = .unavailable(reason: refusal.unavailableMessage)
            return
        }
        if isDirectChild && childDeferredByAnotherParent(endpoint, parent: parent) {
            latestOperationError = childAddressCollision
            return
        }
        if isDirectChild && deferChildWhileParentAwaitsHello(endpoint, parent: parent) { return }
        let occupied = isDirectChild ? connections.keys.first(where: { $0.id == endpoint.id }) :
            (connections[endpoint] == nil ? nil : endpoint)
        if let occupied {
            if isDirectChild && !childOwnedByCurrentParent(occupied, parent: parent, index: index) {
                latestOperationError = childAddressCollision
            }
            return
        }
        let parentGeneration = isDirectChild ? connectionGenerations[parent] : nil
        if isDirectChild && parentGeneration == nil { return }
        var parentAuthority = directParentAuthorities[parent].flatMap { authority in
            authority.generation == parentGeneration && authority.lifetime == machines[index].pairingLifetime ? authority.key : nil
        }
        var parentEpoch: UUID?
        if isDirectChild, let helloFence = directParentHelloFences[parent] {
            let snapshot = helloFence.snapshot()
            switch snapshot.1 {
            case .waiting:
                enqueueDeferredChild(endpoint, parent: parent, epoch: snapshot.0)
                return
            case .admitted(let key):
                if let key, let saved = machines[index].durableMachinePublicKey,
                   (try? RelayCrypto.unb64(saved)) != key {
                    failClosed(parent, machineIndex: index, reason: "The machine public key does not match the saved identity.")
                    return
                }
                parentAuthority = key?.base64EncodedString()
                parentEpoch = snapshot.0
            }
        }
        // A secure child is signed only under its root's authenticated full key.
        if isDirectChild && endpoint.secure && parentAuthority == nil { return }
        let childFence = isDirectChild ? DirectChildSigningFence() : nil
        let childParentFence = isDirectChild ? directParentHelloFences[parent] : nil
        if let pin = endpoint.relayPin, let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
           suspendedRelayRooms.contains(room) { return }
        let pairing = relayPairingContexts.removeValue(forKey: endpoint)
        if pendingRelayIDs.contains(endpoint.id), pairing == nil {
            if let index = machines.firstIndex(where: { $0.endpoint == endpoint }) {
                machines[index].status = .unavailable(reason: "Pair again with a new relay token.")
            }
            return
        }
        // A secure root that has authenticated once is pinned to that full key on every later
        // socket, so it never signs a challenge from another key (#1641).
        let rootExpectedKey = endpoint.expectedPublicKey ?? (endpoint.secure
            ? machines[index].durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) }?.base64EncodedString() : nil)
        let generation = UUID()
        let trustIntent = pushTrustIntents.contains(endpoint)
        let pushGeneration: Int64? = (endpoint.relayPin != nil && trustIntent) ? (try? pushStore?.generation()) : nil
        #if DEBUG
        let beforeParentHello = ownedBeforeParentHello
        let beforeParentReconnectState = ownedBeforeParentReconnectState
        #endif
        connectionGenerations[endpoint] = generation
        parentByConnection[endpoint] = parent
        let parentHelloReference = endpoint == parent && endpoint.relayPin == nil ? DirectParentHelloReference() : nil
        if let childFence, let parentGeneration {
            directChildOwners[endpoint] = DirectChildOwner(parent: parent, parentGeneration: parentGeneration,
                lifetime: machines[index].pairingLifetime, key: parentAuthority, parentEpoch: parentEpoch, signingFence: childFence)
        }
        let connection = RemiConnection(
            configuration: RemiConnectionConfiguration(
                url: url,
                clientVersion: clientVersion,
                clientId: clientId,
                deviceId: clientId,
                expectedServerFingerprint: endpoint.expectedFingerprint,
                expectedServerPublicKey: isDirectChild ? parentAuthority : rootExpectedKey,
                pairingNonce: endpoint.pairingNonce,
                pairingLabel: endpoint.pairingLabel,
                expectedMachineID: machineIndex(containing: parent)
                    .flatMap { machines[$0].durableMachineID },
                relayPin: endpoint.relayPin,
                secureTransport: endpoint.secure,
                advertiseChatMedia: chatMediaEnabled
            ),
            identity: identity,
            relayPairingSecret: pairing?.0,
            relayPairingExpiresAt: pairing?.1,
            readyHandler: { [weak self] in
                try await self?.commitPushReady(endpoint, connection: generation,
                    explicit: trustIntent, ledgerGeneration: pushGeneration)
            },
            stateHandler: { [weak self] state in
                let epoch = parentHelloReference?.snapshot()?.0
                let publish = { @MainActor [weak self] in
                    if let epoch, parentHelloReference?.isCurrent(epoch) != true { return }
                    self?.receive(state, from: endpoint, generation: generation)
                }
                #if DEBUG
                if endpoint == parent, let beforeParentReconnectState {
                    switch state {
                    case .reachabilityFailed, .retrying:
                        Task { @MainActor in await beforeParentReconnectState(); publish() }
                        return
                    default: break
                    }
                }
                #endif
                // The actor emits state and wire events in order. Deliver both through the
                // same serial queue so an old close cannot retire a newer admission.
                DispatchQueue.main.async { publish() }
            },
            eventHandler: { [weak self] event in
                let epoch = parentHelloReference?.snapshot()?.0
                let publish = { @MainActor [weak self] in
                    if case .hello = event, let epoch, parentHelloReference?.isCurrent(epoch) != true { return }
                    self?.receive(event, from: endpoint, generation: generation, callbackEpoch: epoch)
                }
                #if DEBUG
                if endpoint == parent, case .hello = event, let beforeParentHello {
                    Task { @MainActor in await beforeParentHello(); publish() }
                    return
                }
                #endif
                DispatchQueue.main.async { publish() }
            }
        )
        if let parentHelloReference {
            parentHelloReference.bind(connection.directParentHelloFence)
            directParentHelloFences[endpoint] = connection.directParentHelloFence
        }
        connections[endpoint] = connection
        #if DEBUG
        ownedDialedEndpoints.append(endpoint)
        let session = ownedTestSession
        let beforeChildSignature = ownedBeforeChildSignature
        #endif
        let imagePolicy = paneTransportPolicy
        Task {
            await connection.setImageTransportPolicy(imagePolicy)
            if let childFence {
                do { try await connection.configureChildSigningFence(childFence,
                    parent: childParentFence, parentEpoch: parentEpoch) }
                catch { await connection.stop(); return }
            }
            #if DEBUG
            if let session { try? await connection.useOwnedTestSession(session) }
            if childFence != nil, let beforeChildSignature {
                do { try await connection.beforeOwnedChildSignature(beforeChildSignature) }
                catch { await connection.stop(); return }
            }
            #endif
            launchConnection(connection, endpoint: endpoint, generation: generation)
        }
    }

    func retireChildrenWithOldAuthority(parent: MachineEndpoint, key: String?, parentEpoch: UUID? = nil,
                                                retireAll: Bool = false, machineIndex: Int) {
        let children = directChildOwners.filter {
            $0.value.parent == parent && (retireAll || $0.value.key != key || (parentEpoch != nil && $0.value.parentEpoch != parentEpoch))
        }.map(\.key)
        guard !children.isEmpty else { return }
        let retired = Set(children)
        for answer in Array(pendingAnswers.values) where routeBySession[answer.key].map(retired.contains) == true {
            finishAnswer(answer.id, outcome: "uncertain")
        }
        let machineID = machines[machineIndex].id
        retireTerminalViews(on: retired)
        for child in children {
            loseChatMediaTransport(child)
            helloAcksByEndpoint[child] = nil
            if let request = resumeRequestByChild[child], deferredDirectChildren[parent]?[child]?.resumeRequestID != request {
                finishResume(requestID: request, error: "The machine identity changed. Check the session before resuming again.")
            }
            if let generation = connectionGenerations[child] {
                for group in outgoingByGroup.keys {
                    outgoingByGroup[group]?.connectionLost(endpoint: child, connection: generation)
                }
            }
            connectionGenerations[child] = nil
            parentByConnection[child] = nil
            failedChildConnections.remove(child)
            if let connection = connections.removeValue(forKey: child) { Task { await connection.stop() } }
        }
        machines[machineIndex].sessionActivity = machines[machineIndex].sessionActivity.filter { !retired.contains($0.value.origin) }
        routeBySession = routeBySession.filter { !retired.contains($0.value) }
        transcriptRouteGenerations = transcriptRouteGenerations.filter { routeBySession[$0.key] != nil }
    }

    func resumeDeferredChildren(parent: MachineEndpoint, machineIndex: Int) {
        guard let deferred = deferredDirectChildren.removeValue(forKey: parent) else { return }
        for (child, intent) in deferred {
            guard directParentHelloFences[parent]?.isCurrent(intent.epoch) == true,
                  machines[machineIndex].pairingLifetime == intent.lifetime else {
                let reason = "The machine connection changed. Refresh its session list before trying again."
                latestOperationError = reason
                if let request = intent.resumeRequestID { finishResume(requestID: request, error: reason) }
                continue
            }
            if let request = intent.resumeRequestID, resumeAttemptsByRequest[request] == nil { continue }
            if let request = intent.resumeRequestID,
               let occupied = connections.keys.first(where: { $0.id == child.id }) {
                guard childOwnedByCurrentParent(occupied, parent: parent, index: machineIndex) else {
                    finishResume(requestID: request, error: childAddressCollision)
                    continue
                }
                requestSessions(from: occupied)
            } else {
                connect(child, parent: parent)
            }
        }
    }

    func brokerKey(_ endpoint: MachineEndpoint) -> String? {
        guard let pin = endpoint.relayPin, let machine = try? RelayCrypto.unb64(pin.machinePublicKey) else { return nil }
        return RelayChannelBroker.key(device: identity.publicKeyRaw, room: RelayCrypto.room(machine))
    }
    private func launchConnection(_ connection: RemiConnection, endpoint: MachineEndpoint, generation: UUID) {
        guard running, connectionGenerations[endpoint] == generation else { Task { await connection.stop() }; return }
        #if DEBUG
        if ownedSuppressConnectionStart { return }
        #endif
        guard let key = brokerKey(endpoint) else {
            Task { [weak self] in
                await connection.startIf { [weak self] in
                    await self?.connectionIsCurrent(endpoint, generation: generation) == true
                }
            }
            return
        }
        let adopted = RelayChannelBroker.shared.adopt(key: key, id: generation, connection: connection,
            current: { [weak self] in await self?.connectionIsCurrent(endpoint, generation: generation) == true },
            resume: { [weak self] in await self?.resumeRetiredForeground(endpoint, generation: generation) })
        if adopted == nil { connections[endpoint] = nil; connectionGenerations[endpoint] = nil; parentByConnection[endpoint] = nil }
    }
    func connectionIsCurrent(_ endpoint: MachineEndpoint, generation: UUID) -> Bool {
        running && connectionGenerations[endpoint] == generation
    }
    private func resumeRetiredForeground(_ endpoint: MachineEndpoint, generation: UUID) {
        guard connectionIsCurrent(endpoint, generation: generation), !suspendedRelayRooms.contains(
            (try? RelayCrypto.room(RelayCrypto.unb64(endpoint.relayPin?.machinePublicKey ?? ""))) ?? Data()) else { return }
        connections[endpoint] = nil; connectionGenerations[endpoint] = nil; parentByConnection[endpoint] = nil
        connect(endpoint, parent: endpoint)
    }

    func machineIndex(containing route: MachineEndpoint) -> Int? {
        machines.firstIndex { $0.routingRoutes.contains(where: { $0.id == route.id }) }
    }

    func publishPolicy(machineIndex index: Int) {
        // A secure profile has no relay route and never shares the relay policy fence (#1641).
        guard !machines[index].isSecureProfile,
              machines[index].configurationIssue == nil, let id = machines[index].policyMachineID else { return }
        MachineConnectionPolicyFence.shared.publish(machines[index].connectionPreference,
            machineID: id, owner: machines[index].policyOwner)
    }

    /// Grouping is reached only after RemiConnection has verified the descriptor
    /// against this route's authenticated key (#1531). Names and addresses never enter it.
    /// Returns nil when the route was refused as a duplicate secure identity.
    func consolidateRoute(_ endpoint: MachineEndpoint, parent: MachineEndpoint,
                                  descriptor: MachineDescriptor, fallbackIndex: Int) -> Int? {
        // Secure and plain entries for one machine stay separate (#1641, J1). Two secure entries
        // for one machine key are a duplicate identity, refused rather than merged.
        let secure = machines[fallbackIndex].isSecureProfile
        guard let other = machines.firstIndex(where: {
            $0.durableMachineID == descriptor.id && !$0.routes.contains(where: { $0.id == endpoint.id })
                && $0.isSecureProfile == secure
        }), other != fallbackIndex else { return fallbackIndex }
        if secure {
            refuseDuplicateSecureProfile(machineIndex: fallbackIndex, parent: parent)
            return nil
        }

        // A merged profile is a different lifetime. Existing child signers
        // must not survive under its old owner, even when the routes match.
        endTerminals(of: machines[fallbackIndex].id)
        for route in machines[fallbackIndex].routingRoutes {
            helloAcksByEndpoint[route] = nil
            retireChildrenWithOldAuthority(parent: route, key: nil, retireAll: true, machineIndex: fallbackIndex)
        }
        var target = machines[other]
        let targetID = target.id
        let source = machines[fallbackIndex]
        if let sourceKey = outgoingAuthenticatedAuthorities[source.pairingLifetime],
           outgoingAuthenticatedAuthorities[target.pairingLifetime] == sourceKey {
            let targetScope = ensureOutgoingScope(for: target)
            let inherited = currentOutgoingScopes(for: source).filter { candidate in
                candidate.authenticatedAuthority == sourceKey && outgoingByGroup.keys.contains { $0.profile == candidate }
            }
            outgoingConsolidatedScopes[targetScope, default: []].formUnion(inherited)
        }
        // A previously unauthenticated target may inherit the live route's identity, but not
        // its legacy text namespace. This is also needed when a session-list descriptor, rather
        // than Hello, triggers the route merge. Without two independent proofs, prior groups
        // remain recoverable only in history.
        if let sourceKey = outgoingAuthenticatedAuthorities[source.pairingLifetime],
           outgoingAuthenticatedAuthorities[target.pairingLifetime] != sourceKey {
            outgoingAuthenticatedAuthorities[target.pairingLifetime] = sourceKey
            _ = ensureOutgoingScope(for: target)
        }
        // The source profile ceases to be configured, but its immutable retained groups survive.
        if let sourceScope = outgoingProfileScopes.removeValue(forKey: source.pairingLifetime) {
            outgoingConsolidatedScopes[sourceScope] = nil
        }
        outgoingAuthenticatedAuthorities[source.pairingLifetime] = nil
        target.policyOwner = max(target.policyOwner, source.policyOwner)
        for route in source.routes { target.addRoute(route) }
        if target.connectionPreference == .automatic { target.connectionPreference = source.connectionPreference }
        if target.durableMachinePublicKey == nil, let encoded = source.durableMachinePublicKey,
           let key = try? RelayCrypto.unb64(encoded) { target.bindAuthenticatedPublicKey(key) }
        if !target.usesConfiguredDisplayName && source.usesConfiguredDisplayName {
            target.displayName = source.displayName
            target.usesConfiguredDisplayName = true
        }
        target.sessions = mergeSessions(target.sessions, with: source.sessions)
        target.sessionActivity.merge(source.sessionActivity) { current, _ in current }
        for question in source.questions where target.questionIndex(
            sessionID: question.sessionId,
            questionID: question.question.id
        ) == nil {
            target.questions.append(question)
        }
        if endpoint == parent, target.connectionPreference.permits(endpoint),
           (!target.connectionPreference.permits(target.endpoint) || endpoint.connectionLayer <= target.endpoint.connectionLayer) {
            target.activate(endpoint)
        }
        if target.lastHealthyRouteID == nil, let sourceHealthy = source.lastHealthyRouteID,
           target.routes.contains(where: { $0.id == sourceHealthy && target.connectionPreference.permits($0) }) {
            target.lastHealthyRouteID = sourceHealthy
        } else if let currentHealthy = target.lastHealthyRouteID,
                  !target.routes.contains(where: { $0.id == currentHealthy && target.connectionPreference.permits($0) }) {
            target.lastHealthyRouteID = nil
        }
        machines[other] = target
        let removed = fallbackIndex
        machines.remove(at: removed)
        let finalIndex = other > removed ? other - 1 : other
        mergeProfileStatus(from: [source.id, targetID], into: machines[finalIndex])
        forgetProfileUsage(machineIDs: [source.id, targetID])
        // #1561: both profiles' routes are retained. Keep each socket's actual
        // owning route so child discovery and dispatch follow that transport.
        return finalIndex
    }

    func retireDisallowedRoutes(machineIndex: Int) {
        defer { invalidateLocalConfigIfStale() }
        if let lastHealthyRouteID = machines[machineIndex].lastHealthyRouteID,
           !machines[machineIndex].routes.contains(where: {
               $0.id == lastHealthyRouteID && machines[machineIndex].connectionPreference.permits($0)
           }) {
            machines[machineIndex].lastHealthyRouteID = nil
        }
        let forbidden = Set(machines[machineIndex].routingRoutes.filter {
            !machines[machineIndex].connectionPreference.permits($0)
        })
        let machineID = machines[machineIndex].id
        let routes = parentByConnection.filter({ forbidden.contains($0.value) }).map(\.key)
        let routeSet = Set(routes)
        retireTerminalViews(on: routeSet)
        for route in routes {
            profileAdmissions[route] = nil
            helloAcksByEndpoint[route] = nil
            machines[machineIndex].sessionActivity = machines[machineIndex].sessionActivity.filter { $0.value.origin != route }
            if let key = brokerKey(route), let generation = connectionGenerations[route] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectedRoutes.remove(route)
            connectionGenerations[route] = nil
            parentByConnection[route] = nil
            if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
        }
    }

    func routeDidConnect(_ endpoint: MachineEndpoint, machineIndex: Int) {
        connectedRoutes.insert(endpoint)
        terminalRootStates[endpoint] = nil
        failedDirectRoutes.remove(endpoint)
        let permitted = machines[machineIndex].connectionPreference.orderedRoutes(machines[machineIndex].routingRoutes)
        guard let first = permitted.first(where: { connectedRoutes.contains($0) }) else { return }
        let current = machines[machineIndex].endpoint
        let selected = connectedRoutes.contains(current) && current.connectionLayer == first.connectionLayer
            ? current : first
        if selected.id != current.id {
            // Switching active routes synchronously revokes any admission bound to the old route
            // before any queued write on that old socket can seal or write.
            profileAdmissions[current] = nil
        }
        machines[machineIndex].activate(selected)
        if machines[machineIndex].routes.contains(where: { $0.id == selected.id }) {
            machines[machineIndex].lastHealthyRouteID = selected.id
        }
        guard selected.relayPin == nil else { return }
        // Once direct is authenticated, retire the relay generation before closing it;
        // late relay events therefore cannot duplicate state or operations.
        for relay in machines[machineIndex].routes where relay.relayPin != nil {
            profileAdmissions[relay] = nil
            helloAcksByEndpoint[relay] = nil
            terminalConnectionLost(relay)
            connectedRoutes.remove(relay)
            guard let connection = connections.removeValue(forKey: relay) else { continue }
            if let key = brokerKey(relay), let generation = connectionGenerations[relay] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectionGenerations[relay] = nil
            parentByConnection[relay] = nil
            Task { await connection.stop() }
        }
    }

    func directRouteBecameUnreachable(_ endpoint: MachineEndpoint, machineIndex: Int) {
        guard endpoint.relayPin == nil else { return }
        connectedRoutes.remove(endpoint)
        failedDirectRoutes.insert(endpoint)
        if machines[machineIndex].isSecureProfile {
            // The connection keeps retrying the same wss:// URL with backoff and its states set the
            // status; a later signed Hello reconnects. No fallback: no other route, discovery,
            // recovery probe or relay is tried for a secure profile (#1641).
            let tls = connections[endpoint]?.secureNegotiation.value == true
            machines[machineIndex].status = .unavailable(reason: tls
                ? RemiConnection.secureNegotiationDescription : SecureDirectProfileStore.unreachableMessage)
            return
        }
        if machines[machineIndex].durableMachinePublicKey != nil {
            // A configured authentication/approval stop survives later socket
            // failures. Discovery cannot reinterpret it as permission to fall back.
            if let terminal = recoveryTerminalRoot(for: machines[machineIndex]),
               exposeTerminalState(terminal, machineIndex: machineIndex) { return }
            recoveryRequestedLifetimes.insert(machines[machineIndex].pairingLifetime)
            if machines[machineIndex].status != .connected || machines[machineIndex].endpoint.id == endpoint.id {
                retireProfileConnections(machineIndex: machineIndex,
                    reason: "The connection was lost. Delivery may be uncertain; check the session before trying again.")
                machines[machineIndex].status = .unavailable(reason: "The saved route is unreachable. Checking permitted routes.")
            }
            recovery().start(); recovery().trigger(newEpisode: false)
            return
        }
        let permitted = machines[machineIndex].connectionPreference.orderedRoutes(machines[machineIndex].routes)
        if let connected = permitted.first(where: { connectedRoutes.contains($0) }) {
            machines[machineIndex].activate(connected)
            machines[machineIndex].status = .connected
            return
        }
        if let next = permitted.first(where: { $0.relayPin == nil && !failedDirectRoutes.contains($0) }) {
            machines[machineIndex].activate(next)
            if exposeTerminalState(next, machineIndex: machineIndex) { return }
            machines[machineIndex].status = .connecting
            connect(next, parent: next)
            return
        }
        guard let relay = permitted.first(where: { $0.relayPin != nil }) else {
            let layer = machines[machineIndex].connectionPreference.title
            machines[machineIndex].status = .unavailable(reason: Self.unreachableMessage(layer: layer))
            return
        }
        machines[machineIndex].activate(relay)
        if exposeTerminalState(relay, machineIndex: machineIndex) { return }
        machines[machineIndex].status = .connecting
        connect(relay, parent: relay)
    }

    private func exposeTerminalState(_ endpoint: MachineEndpoint, machineIndex: Int) -> Bool {
        switch terminalRootStates[endpoint] {
        case .rejected(let reason): failClosed(endpoint, machineIndex: machineIndex, reason: reason)
        case .awaitingLocalApproval(let fingerprint): machines[machineIndex].status = .waitingForApproval(fingerprint: fingerprint)
        case .awaitingRelayConfirmation(let fingerprint): machines[machineIndex].status = .waitingForRelayConfirmation(fingerprint: fingerprint)
        default: return false
        }
        return true
    }

    func failClosed(_ endpoint: MachineEndpoint, machineIndex: Int, reason: String) {
        defer { invalidateLocalConfigIfStale() }
        let machineID = machines[machineIndex].id
        machines[machineIndex].status = .unavailable(reason: reason)
        machines[machineIndex].sessionActivity.removeAll()
        machines[machineIndex].helloAck = nil
        machines[machineIndex].capabilities = []
        endTerminals(of: machineID)
        clearOwnImages(machineIDs: [machineID])
        forgetSessionActionState(machineIDs: [machineID])
        composerClearStates = composerClearStates.filter { $0.key.machineID != machineID }
        retireImageAttachments(where: { $0.machineID == machineID })
        fileDownloads = fileDownloads.filter { $0.key.machineID != machineID }
        let roots = Set(machines[machineIndex].routingRoutes)
        for root in roots {
            helloAcksByEndpoint[root] = nil
        }
        for route in parentByConnection.filter({ roots.contains($0.value) }).map(\.key) {
            loseChatMediaTransport(route)
            helloAcksByEndpoint[route] = nil
            if let key = brokerKey(route), let generation = connectionGenerations[route] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectedRoutes.remove(route)
            if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
            connectionGenerations[route] = nil
            parentByConnection[route] = nil
        }
    }

}
