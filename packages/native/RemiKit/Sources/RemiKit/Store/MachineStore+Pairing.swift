import Foundation
import RemiPush

extension MachineStore {
    public func addMachine(_ endpoint: MachineEndpoint, displayName: String? = nil) {
        // One secure entry per address, compared after normalization (case, IPv6 spelling,
        // IPv4-mapped form), never by DNS. A second entry is refused, not merged (#1641).
        if endpoint.secure, let message = secureAddressConflict(endpoint) {
            latestOperationError = message
            if let id = machines.first(where: { $0.secureProfile != nil && $0.routes.contains {
                $0.pairingAddressIdentity == endpoint.pairingAddressIdentity } })?.secureProfile?.id {
                secureDuplicateNotice = (message, [id])
            }
            return
        }
        running = true
        recoveryCoordinator?.invalidate()
        defer { recoveryCoordinator?.trigger(newEpisode: true) }
        if let index = machineIndex(containing: endpoint) {
            guard machines[index].configurationIssue == nil else {
                latestOperationError = machines[index].configurationIssue
                return
            }
            let existing = machines[index]
            machines[index].recoveryRevision &+= 1
            guard let oldRoute = existing.routes.first(where: { $0.id == endpoint.id }) else { return }
            let expected = existing.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0).base64EncodedString() }
                ?? oldRoute.expectedPublicKey
            guard endpoint.expectedPublicKey == nil || expected == nil || endpoint.expectedPublicKey == expected else {
                latestOperationError = "The scanned machine key differs from the saved pin. Forget the profile only if you intended to replace that machine."
                return
            }
            let replacement = endpoint.relayPin == nil ? MachineEndpoint(host: endpoint.host, port: endpoint.port,
                expectedFingerprint: oldRoute.expectedFingerprint ?? endpoint.expectedFingerprint,
                expectedPublicKey: expected ?? endpoint.expectedPublicKey,
                pairingNonce: endpoint.pairingNonce, pairingLabel: endpoint.pairingLabel,
                secure: endpoint.secure) : endpoint.publicConfiguration
            // Re-pairing refreshes a rendezvous, preserving policy and trust.
            let preference = existing.connectionPreference
            setConnectionPreference(preference, for: oldRoute)
            let affected = parentByConnection.filter { $0.value.id == oldRoute.id }.map(\.key)
            let affectedSet = Set(affected)
            for answer in Array(pendingAnswers.values) where routeBySession[answer.key].map(affectedSet.contains) == true {
                finishAnswer(answer.id, outcome: "uncertain")
            }
            for (requestID, attempt) in Array(resumeAttemptsByRequest) where attempt.parent.id == oldRoute.id {
                finishResume(requestID: requestID, error: "The pairing connection changed. Check the session before resuming again.")
            }
            for route in affected {
                helloAcksByEndpoint[route] = nil
                loseChatMediaTransport(route)
                if let key = brokerKey(route), let generation = connectionGenerations[route] {
                    RelayChannelBroker.shared.retire(key: key, id: generation)
                }
                connectionGenerations[route] = nil; parentByConnection[route] = nil
                connectedRoutes.remove(route); failedDirectRoutes.remove(route); terminalRootStates[route] = nil
                if let connection = connections.removeValue(forKey: route) { Task { await connection.stop() } }
            }
            endTerminals(of: existing.id)
            retireImageAttachments(where: { $0.machineID == existing.id })
            clearOwnImages(machineIDs: [existing.id])
            routeBySession = routeBySession.filter { !affectedSet.contains($0.value) }
            machines[index].replaceRoute(replacement)
            removeReplacedChatMediaKeys(previous: existing, current: machines[index])
            if let displayName { machines[index].displayName = displayName; machines[index].usesConfiguredDisplayName = true }
            if let secret = endpoint.relayPairingSecret {
                // Keep an enrolled route durable during a memory-only refresh.
                // A genuinely new pending route remains in pendingRelayIDs.
                relayPairingContexts[replacement] = (secret, endpoint.relayPairingExpiresAt)
                pushTrustIntents.insert(replacement)
            }
            startPermittedRoutes(machineIndex: index)
            return
        }
        let publicEndpoint = endpoint.publicConfiguration
        if let secret = endpoint.relayPairingSecret {
            pendingRelayIDs.insert(publicEndpoint.id)
            relayPairingContexts[publicEndpoint] = (secret, endpoint.relayPairingExpiresAt)
            pushTrustIntents.insert(publicEndpoint)
        }
        var added = MachineState(
            endpoint: publicEndpoint,
            displayName: displayName ?? endpoint.displayAddress,
            configuredDisplayName: displayName != nil
        )
        if endpoint.secure {
            // A new secure entry is a new profile with a new incarnation (#1641). It is never
            // merged into a plain profile, and it is saved only in the secure profile store.
            guard secureProfilesReconciled else {
                latestOperationError = SecureDirectProfileStore.notReconciledMessage
                return
            }
            added.secureProfile = SecureDirectProfileIdentity(id: UUID(), incarnation: nextSecureIncarnation())
        }
        machines.append(added)
        publishPolicy(machineIndex: machines.count - 1)
        connect(publicEndpoint, parent: publicEndpoint)
    }

    public func pairingAttempt(id: UUID) -> PairingAttemptState? {
        pairingAttempts.first { $0.id == id }
    }

    public func cancelPairing(_ id: UUID) {
        guard pairingCoordinator?.id == id else { return }
        pairingCoordinator?.cancel()
    }

    struct PairingOrigin: Equatable {
        let lifetime: UUID
        let preference: MachineConnectionPreference
    }

    /// Select policy before any dial. Pins and endpoint ownership must agree across
    /// every hint; a QR never chooses between conflicting or ambiguous profiles.
    private func pairingOrigin(hints: [MachineEndpoint], key: Data, machineID: String) throws -> PairingOrigin? {
        let addresses = Set(hints.map(\.pairingAddressIdentity))
        let matches = machines.filter { machine in
            machine.durableMachineID == machineID
                || machine.durableMachinePublicKey == RelayCrypto.b64(key)
                || machine.routes.contains { route in
                    addresses.contains(route.pairingAddressIdentity)
                        || route.expectedPublicKey == key.base64EncodedString()
                        || route.relayPin?.machinePublicKey == RelayCrypto.b64(key)
                }
        }
        guard matches.count <= 1 else { throw PairingAdmissionError.refused("Several saved profiles match this pairing code. Resolve them before pairing.") }
        guard let machine = matches.first else { return nil }
        if let issue = machine.configurationIssue { throw PairingAdmissionError.refused(issue) }
        guard machine.durableMachineID == nil || machine.durableMachineID == machineID,
              machine.durableMachinePublicKey == nil || machine.durableMachinePublicKey == RelayCrypto.b64(key),
              machine.routes.allSatisfy({ route in
                  (route.expectedPublicKey == nil || route.expectedPublicKey == key.base64EncodedString())
                      && (route.expectedFingerprint == nil || route.expectedFingerprint == ClientIdentity.fingerprint(ofPublicKeyRaw: key))
                      && (route.relayPin == nil || route.relayPin?.machinePublicKey == RelayCrypto.b64(key))
              }) else {
            throw PairingAdmissionError.refused("The pairing key conflicts with the saved machine pin. Forget only if you intend to replace that machine.")
        }
        return PairingOrigin(lifetime: machine.pairingLifetime, preference: machine.connectionPreference)
    }

    private func publishPairing(_ state: PairingAttemptState) {
        pairingAttempts.removeAll { $0.id == state.id }
        pairingAttempts.append(state)
        while pairingAttempts.filter({ $0.phase.isTerminal }).count > 8 {
            if let index = pairingAttempts.firstIndex(where: { $0.phase.isTerminal }) { pairingAttempts.remove(at: index) }
        }
    }

    @discardableResult
    public func beginPairing(_ payload: PairingPayload, label: String,
                             newProfilePreference: MachineConnectionPreference = .automatic) -> UUID {
        recoveryCoordinator?.invalidate()
        let retirement = pairingCoordinator?.cancel()
        let id = UUID()
        pairingOriginLifetime = nil
        do {
            guard let key = Data(base64Encoded: payload.daemonPublicKey), key.count == 32,
                  key.base64EncodedString() == payload.daemonPublicKey,
                  ClientIdentity.fingerprint(ofPublicKeyRaw: key) == payload.daemonFingerprint else {
                throw PairingAdmissionError.refused("The pairing authority is invalid.")
            }
            let machineID = try MachineIdentityVerifier.machineID(forPublicKey: key)
            let endpoints = payload.candidateEndpoints(pairingLabel: label)
            let hints = endpoints.map(\.withoutPairingContext)
            let origin = try pairingOrigin(hints: hints, key: key, machineID: machineID)
            let preference = origin?.preference ?? newProfilePreference
            let candidates = preference.orderedRoutes(endpoints)
            guard !candidates.isEmpty else { throw PairingAdmissionError.refused("The pairing code has no address permitted by \(preference.title). Choose that layer explicitly before pairing.") }
            guard PairingPayload.isValidLabel(label), payload.expiresAt.addingTimeInterval(120) > Date() else {
                throw PairingAdmissionError.refused("The pairing code expired or the device label is invalid.")
            }
            pairingOriginLifetime = origin?.lifetime
            let validate: () throws -> Void = { [weak self] in
                guard let self, self.pairingCoordinator?.id == id,
                      try self.pairingOrigin(hints: hints, key: key, machineID: machineID) == origin else {
                    throw PairingAdmissionError.refused("The saved profile or connection layer changed. Start pairing again.")
                }
            }
            let coordinator = PairingAttemptCoordinator(id: id, candidates: candidates, authority: key,
                machineID: machineID, deadline: payload.expiresAt.addingTimeInterval(120), identity: identity,
                clientVersion: clientVersion, clientID: clientId, validate: validate,
                publish: { [weak self] in self?.publishPairing($0) },
                admit: { [weak self] connection, endpoint, hello, authority in
                    try validate()
                    guard let self else { throw RelayFailure.closed }
                    return self.admitPairing(connection, endpoint: endpoint, hints: hints, hello: hello,
                        authority: authority, origin: origin, preference: preference)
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
                })
            #if DEBUG
            coordinator.ownedBeforeAdmission = ownedBeforePairingAdmission
            coordinator.ownedBeforeAdoptedReconnectState = { [weak self] in await self?.ownedBeforeParentReconnectState?() }
            #endif
            pairingCoordinator = coordinator
            publishPairing(.init(id: id, address: nil, layer: nil, phase: .connecting))
            coordinator.start(after: retirement)
        } catch {
            publishPairing(.init(id: id, address: nil, layer: nil, phase: .failed(reason: error.localizedDescription)))
        }
        if running { recoveryCoordinator?.trigger(newEpisode: true) }
        return id
    }

    func admitPairing(_ connection: RemiConnection, endpoint: MachineEndpoint, hints: [MachineEndpoint],
                              hello: HelloAckMessage, authority: Data, origin: PairingOrigin?,
                              preference: MachineConnectionPreference) -> PairingAdoption {
        holdProfileReports()
        defer { releaseProfileReports() }
        let index: Int
        if let origin, let existing = machines.firstIndex(where: { $0.pairingLifetime == origin.lifetime }) {
            index = existing
            retireProfileConnections(machineIndex: index,
                reason: "The pairing connection changed. Check the session before resuming again.")
        } else {
            machines.append(MachineState(endpoint: endpoint, displayName: endpoint.displayAddress))
            index = machines.count - 1
            machines[index].connectionPreference = preference
        }
        let previous = machines[index]
        let navigationID = previous.id
        for hint in hints {
            if machines[index].routes.contains(where: { $0.id == hint.id }) { machines[index].replaceRoute(hint) }
            else { machines[index].appendPairingHint(hint) }
        }
        machines[index].preserveNavigationID(navigationID)
        machines[index].bindAuthenticatedPublicKey(authority)
        removeReplacedChatMediaKeys(previous: previous, current: machines[index])
        if origin != nil {
            retireImageAttachments(where: { $0.machineID == previous.id })
            clearOwnImages(machineIDs: [previous.id])
        }
        machines[index].activate(endpoint)
        let generation = UUID()
        running = true
        connections[endpoint] = connection
        connectionGenerations[endpoint] = generation
        parentByConnection[endpoint] = endpoint
        if endpoint.relayPin == nil { directParentHelloFences[endpoint] = connection.directParentHelloFence }
        let adoption = PairingAdoption(endpoint: endpoint, generation: generation, profileID: machines[index].id)
        receive(.hello(hello, authorityPublicKey: authority), from: endpoint, generation: generation,
            callbackEpoch: directParentHelloFences[endpoint]?.snapshot().0)
        recovery().start()
        return adoption
    }

    public func renameMachine(_ endpoint: MachineEndpoint, to proposedName: String) {
        let name = proposedName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 80,
              let index = machines.firstIndex(where: { $0.endpoint == endpoint }) else { return }
        machines[index].displayName = name
        machines[index].usesConfiguredDisplayName = true
    }

    @discardableResult public func removeMachine(_ endpoint: MachineEndpoint) -> Bool {
        holdProfileReports()
        defer { releaseProfileReports() }
        recoveryCoordinator?.invalidate()
        defer {
            invalidateLocalConfigIfStale()
            if running { recoveryCoordinator?.trigger(newEpisode: true) }
        }
        registrationEpoch.replace(); answerEpoch.replace()
        let removedMachine = machines.first { $0.routingRoutes.contains(where: { $0.id == endpoint.id }) }
        if let removedMachine {
            supersedeNotificationEnables(host: removedMachine.id)
            notificationAttempts[removedMachine.id] = nil
            pairedNotificationStates[removedMachine.id] = nil
        }
        if removedMachine?.pairingLifetime == pairingOriginLifetime { pairingCoordinator?.cancel() }
        let configuredRoutes = removedMachine?.routingRoutes ?? [endpoint]
        for route in configuredRoutes {
            approvalPollTasks.removeValue(forKey: route)?.cancel()
            if let pin = route.relayPin, let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
               verifiedRelayNotification?.machine.room == room { verifiedRelayNotification = nil }
            pushTrustIntents.remove(route); pushRenewalIntents.remove(route)
            pendingRelayIDs.remove(route.id)
            relayPairingContexts.removeValue(forKey: route)
        }
        let answerIDs: [String] = pendingAnswers.compactMap { id, answer in
            let route = routeBySession[answer.key] ?? endpoint
            guard let parent = parentByConnection[route],
                  configuredRoutes.contains(where: { $0.id == parent.id }) else { return nil }
            return id
        }
        for id in answerIDs {
            pendingAnswers.removeValue(forKey: id)
            answerTimeoutTasks.removeValue(forKey: id)?.cancel()
        }
        let resumeRequestIDs = resumeAttemptsByRequest.compactMap { requestID, attempt in
            configuredRoutes.contains(where: { $0.id == attempt.parent.id }) ? requestID : nil
        }
        for requestID in resumeRequestIDs {
            finishResume(requestID: requestID, error: nil)
        }
        let machineIDs = Set(configuredRoutes.map(\.id) + [removedMachine?.machineID].compactMap { $0 })
        resumeErrorsBySession = resumeErrorsBySession.filter { !machineIDs.contains($0.key.machineID) }
        if let destination = resumedSessionDestination, machineIDs.contains(destination.machineID) {
            resumedSessionDestination = nil
        }
        let resolvedIDs = recentlyResolvedQuestions.filter { machineIDs.contains($0.machineID) }.map(\.id)
        recentlyResolvedQuestions.removeAll { machineIDs.contains($0.machineID) }
        for id in resolvedIDs {
            resolvedQuestionRemovalTasks.removeValue(forKey: id)?.cancel()
        }
        // Per-session tables are keyed by the machine profile id (`MachineState.id`), the same id
        // `sessionKey(machineID:sessionID:)` resolves to; the route and wire ids are covered too.
        let keyMachineIDs = machineIDs.union([removedMachine?.id].compactMap { $0 })
        let endpoints = parentByConnection.compactMap { connection, parent in
            configuredRoutes.contains(where: { $0.id == parent.id }) ? connection : nil
        }
        let mediaKeys: Set<Data> = chatMediaEnabled
            ? Set(endpoints.compactMap { chatMediaRoutes[$0]?.authorityKey }.filter { $0.count == 32 })
                .union(removedMachine.map(chatMediaKeys(of:)) ?? [])
            : []
        for child in endpoints {
            if let generation = connectionGenerations[child] {
                for key in outgoingByGroup.keys {
                    outgoingByGroup[key]?.connectionLost(endpoint: child, connection: generation)
                }
            }
            if let key = brokerKey(child), let generation = connectionGenerations[child] {
                RelayChannelBroker.shared.retire(key: key, id: generation)
            }
            connectionGenerations.removeValue(forKey: child)
            if let connection = connections.removeValue(forKey: child) {
                Task { await connection.stop() }
            }
            parentByConnection[child] = nil
            failedChildConnections.remove(child)
        }
        // Callback/reconnect authority is invalidated before durable forget.
        if let pushStore {
            do {
                if let removedMachine {
                    for room in notificationRooms(for: removedMachine) { try pushStore.forgetMachine(room: room) }
                }
                for pin in configuredRoutes.compactMap(\.relayPin) {
                    try pushStore.forgetMachine(room: RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)))
                }
            } catch {
                latestOperationError = "The relay notification trust could not be removed. Try Forget again."
                if let index = machines.firstIndex(where: {
                    $0.routes.contains(where: { $0.id == endpoint.id })
                }) {
                    machines[index].status = .unavailable(reason: latestOperationError)
                }
                return false
            }
        }
        if let removedMachine, !removedMachine.isSecureProfile, let id = removedMachine.policyMachineID {
            MachineConnectionPolicyFence.shared.remove(machineID: id, owner: removedMachine.policyOwner)
        }
        for route in configuredRoutes {
            connectedRoutes.remove(route); failedDirectRoutes.remove(route); terminalRootStates[route] = nil
        }
        let retiredScopes: Set<OutgoingProfileScope>
        if let removedMachine {
            let retired = currentOutgoingScopes(for: removedMachine)
            retiredScopes = retired
            if let scope = outgoingProfileScopes.removeValue(forKey: removedMachine.pairingLifetime) { outgoingConsolidatedScopes[scope] = nil }
            outgoingAuthenticatedAuthorities[removedMachine.pairingLifetime] = nil
            for scope in outgoingConsolidatedScopes.keys { outgoingConsolidatedScopes[scope]?.subtract(retired) }
        } else {
            retiredScopes = []
        }
        // A secure profile forgotten in this session is never re-added from an older file (#1641).
        if let forgotten = removedMachine?.secureProfile?.id {
            forgottenSecureProfiles.insert(forgotten)
            // A refusal that names the removed entry no longer applies.
            if let notice = secureDuplicateNotice, notice.profiles.contains(forgotten) {
                if latestOperationError == notice.message { latestOperationError = nil }
                secureDuplicateNotice = nil
            }
            // Forgetting the entry in conflict lets the file's version be read again.
            if secureConflicts.remove(forgotten) != nil, secureConflicts.isEmpty {
                secureConflictIssue = nil
                secureProfilesReconciled = false
                secureReloadAfterConflict = true
                secureSaveDirty = true
            }
        }
        // An error a removed machine's socket sent is withdrawn with the machine (#1641).
        if let removedMachine, let scope = latestErrorScope, scope.lifetime == removedMachine.pairingLifetime
            || removedMachine.routingRoutes.contains(scope.route) {
            latestError = nil
        }
        machines.removeAll { state in state.routingRoutes.contains(where: { $0.id == endpoint.id }) }
        for route in configuredRoutes {
            pushEnabled.remove(route.id)
            helloAcksByEndpoint[route] = nil
        }
        for route in endpoints {
            profileAdmissions[route] = nil
            helloAcksByEndpoint[route] = nil
        }
        forgetChatMediaForMachine(machineIDs: keyMachineIDs, endpoints: endpoints, machineKeys: mediaKeys)
        clearOwnImages(machineIDs: keyMachineIDs, profileScopes: retiredScopes)
        for route in endpoints {
            loseStructuredChatTransport(route)
            blockedStructuredChat[route] = nil
            structuredChatReconnects[route] = nil
            loseComposerTransport(route)
            composerBlocks[route] = nil
            composerReconnects[route] = nil
        }
        routeBySession = routeBySession.filter { _, route in !endpoints.contains(route) }
        sessionByKillRequest = sessionByKillRequest.filter { !keyMachineIDs.contains($0.value.machineID) }
        // Terminal text and partial file bytes go with the machine.
        for machineID in keyMachineIDs { endTerminals(of: machineID) }
        retireImageAttachments(where: { keyMachineIDs.contains($0.machineID) }, sessionEnded: true)
        cancelActiveImageAdmissions { keyMachineIDs.contains($0.machineID) }
        for (key, ids) in retiredImageCleanupRecordIDs where keyMachineIDs.contains(key.machineID) {
            rehydratedBlockingImageRecordIDs.formUnion(ids)
            retiredImageCleanupRecordIDs[key] = nil
        }
        imageAttachments = imageAttachments.filter { !keyMachineIDs.contains($0.key.machineID) }
        composerNotices = composerNotices.filter { !keyMachineIDs.contains($0.key.machineID) }
        composerClearStates = composerClearStates.filter { !keyMachineIDs.contains($0.key.machineID) }
        drafts.forget { keyMachineIDs.contains($0.machineID) }
        fileDownloads = fileDownloads.filter { !keyMachineIDs.contains($0.key.machineID) }
        transcriptsBySession = transcriptsBySession.filter { !keyMachineIDs.contains($0.key.machineID) }
        userArrivals = userArrivals.filter { !keyMachineIDs.contains($0.key.machineID) }
        transcriptStaging = transcriptStaging.filter { !keyMachineIDs.contains($0.key.machineID) }
        transcriptLoadedOn = transcriptLoadedOn.filter { !keyMachineIDs.contains($0.key.machineID) }
        warmedPrioritizedTargets = warmedPrioritizedTargets.filter { !keyMachineIDs.contains($0.key.machineID) }
        prioritizedTranscripts.removeAll { keyMachineIDs.contains($0.machineID) }
        sessionViewsBySession = sessionViewsBySession.filter { !keyMachineIDs.contains($0.key.machineID) }
        for key in transcriptsLoading where keyMachineIDs.contains(key.machineID) { finishTranscriptLoad(key) }
        for machineID in machineIDs { recentRepositoriesByMachine[machineID] = nil }
        sessionProfileRecords = sessionProfileRecords.filter { !keyMachineIDs.contains($0.key.machineID) }
        retireSessionActions { _, key in keyMachineIDs.contains(key.machineID) }
        sessionActionNotices = sessionActionNotices.filter { !keyMachineIDs.contains($0.key.machineID) }
        sessionContextReports = sessionContextReports.filter { !keyMachineIDs.contains($0.key.machineID) }
        sessionControlsBySession = sessionControlsBySession.filter { !keyMachineIDs.contains($0.key.machineID) }
        firstSessionHelloControlsBySession = firstSessionHelloControlsBySession.filter { !keyMachineIDs.contains($0.key.machineID) }
        forgetUncertainProfileCreates(machineIDs: keyMachineIDs)
        accountProfileSharing = accountProfileSharing.filter { !keyMachineIDs.contains($0.key) }
        forgetProfileStatus(machineIDs: keyMachineIDs)
        forgetProfileUsage(machineIDs: keyMachineIDs)
        if let removedMachine { forgetUsageNotices(of: removedMachine.durableMachinePublicKey ?? removedMachine.id) }
        return true
    }

}
