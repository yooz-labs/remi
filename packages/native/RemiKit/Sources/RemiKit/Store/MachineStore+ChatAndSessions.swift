import Foundation

extension MachineStore {
    public var outgoingCount: Int { outgoingByGroup.values.reduce(0) { $0 + $1.items.count } }
    /// The current profiles' conversation snapshots. Earlier or forgotten profiles are history only.
    public var outgoingBySession: [MachineSessionKey: OutgoingMessages] {
        var result: [MachineSessionKey: OutgoingMessages] = [:]
        for machine in machines {
            let scopes = currentOutgoingScopes(for: machine)
            let sessions = Set(outgoingByGroup.keys.filter { scopes.contains($0.profile) }.map(\.sessionID))
            for session in sessions {
                let key = MachineSessionKey(machineID: machine.id, sessionID: session)
                result[key] = OutgoingMessages(retainedItems: outgoingItems(in: scopes, sessionID: session))
            }
        }
        return result
    }
    public var outgoingHistory: [OutgoingMessageGroup] {
        let current = machines.reduce(into: Set<OutgoingProfileScope>()) { $0.formUnion(currentOutgoingScopes(for: $1)) }
        return outgoingByGroup.compactMap { id, messages in
            guard !messages.items.isEmpty, let label = outgoingLabels[id] else { return nil }
            let related = quotaScopes(containing: id.profile)
            let retained = outgoingItems(in: related, sessionID: id.sessionID).count
            return OutgoingMessageGroup(id: id, key: label.key, machineName: label.machine,
                sessionName: label.session, messages: messages.items, isCurrentProfile: current.contains(id.profile),
                remainingSessionCapacity: max(0, OutgoingMessages.limit - retained))
        }.sorted { ($0.messages.first?.createdAt ?? .distantPast) < ($1.messages.first?.createdAt ?? .distantPast) }
    }

    public func isLoadingTranscript(machineID: String, sessionID: String) -> Bool {
        transcriptsLoading.contains(sessionKey(machineID: machineID, sessionID: sessionID))
    }

    public func transcriptRouteGeneration(machineID: String, sessionID: String) -> UUID? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let route = routeBySession[key], let current = connectionGenerations[route],
              transcriptRouteGenerations[key] == current else { return nil }
        return current
    }

    @discardableResult
    public func loadTranscript(machineID: String, sessionId: String) -> String? {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        guard let connection = connection(for: key) else { return nil }
        if transcriptsLoading.contains(key) || transcriptStaging[key] != nil {
            finishTranscriptLoad(key)
        }
        let request = TranscriptLoadRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId
        )
        transcriptsLoading.insert(key)
        if let route = routeBySession[key] { transcriptLoadStartedOn[key] = connectionGenerations[route] }
        if let previous = transcriptLoadTimers[key] { transcriptKeyByRequest[previous.requestID] = nil }
        transcriptLoadTimers[key]?.task.cancel()
        transcriptKeyByRequest[request.id] = key
        noteChatMediaTranscriptLoadStarted(key: key, requestID: request.id)
        Task { [weak self] in
            do {
                #if DEBUG
                if let send = self?.ownedTranscriptSend { try await send(request); return }
                #endif
                try await connection.send(request)
            } catch { self?.finishTranscriptLoad(key, requestID: request.id) }
        }
        // The completion message is the normal end; this keeps a lost one from showing a spinner forever.
        let timeout = transcriptLoadTimeoutOverride ?? Self.transcriptLoadTimeout
        transcriptLoadTimers[key] = (request.id, Task { [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            self?.finishTranscriptLoad(key, requestID: request.id)
        })
        return request.id
    }

    /// Ends a load. With a request id, only the load that request started: a stale timer or
    /// failure from a replaced request must not end the newer one.
    func finishTranscriptLoad(_ key: MachineSessionKey, requestID: String? = nil, completed: Bool = false) {
        if let requestID, transcriptLoadTimers[key]?.requestID != requestID { return }
        let failedRequestID = completed ? nil : transcriptLoadTimers[key]?.requestID
        transcriptLoadTimers.removeValue(forKey: key)?.task.cancel()
        transcriptKeyByRequest = transcriptKeyByRequest.filter { $0.value != key }
        // What arrived is shown even when the load did not finish; only a complete one counts as cached.
        let staged = transcriptStaging.removeValue(forKey: key)
        if let staged {
            let transcript: RemiOrderedTranscript
            if let published = transcriptsBySession[key] {
                transcript = published
                if completed {
                    transcript.reconcileCompletedReplay(with: staged)
                } else {
                    for message in staged {
                        if transcript.hasEntry(message.entryUuid) {
                            transcript.updateInPlace(message)
                        } else {
                            transcript.apply(message)
                        }
                    }
                }
            } else {
                // A first load can transfer its staged instance without applying every entry again.
                transcript = staged
            }
            // Store the transcript so Observation publishes it: the staged instance on a first load,
            // otherwise the already published reference again, which copies nothing.
            transcriptsBySession[key] = transcript
            reconcileAcceptedOutgoing(for: key)
        }
        transcriptLoadStartedOn[key] = nil
        if completed, let route = routeBySession[key], let generation = connectionGenerations[route],
           isLiveSession(key) {
            transcriptLoadedOn[key] = generation
        }
        transcriptsLoading.remove(key)
        if let id = requestID ?? failedRequestID {
            noteChatMediaTranscriptLoadFinished(key: key, requestID: id, completed: completed, replay: staged)
        }
    }

    /// Whether the key is a session of its machine's own daemon (listed with source "daemon").
    private func isLiveSession(_ key: MachineSessionKey) -> Bool {
        machines.first { $0.id == key.machineID }?.activeSessions.contains { $0.sessionId == key.sessionID } == true
    }

    /// Loads a session's transcript unless this connection already holds it whole or is loading
    /// it on the current connection. Only a live session of the machine is kept (see
    /// `transcriptLoadedOn`); a subagent or ended session is read again each time. A load that
    /// started on a connection that has since been replaced does not count as loading.
    /// Returns whether a request went out.
    @discardableResult
    public func ensureTranscript(machineID: String, sessionId: String) -> Bool {
        let key = sessionKey(machineID: machineID, sessionID: sessionId)
        let current = routeBySession[key].flatMap { connectionGenerations[$0] }
        if transcriptsLoading.contains(key), transcriptLoadStartedOn[key] == current { return false }
        if let current, transcriptLoadedOn[key] == current { return false }
        return loadTranscript(machineID: machineID, sessionId: sessionId) != nil
    }

    /// The most loads one `warmActiveTranscripts` call starts, so a machine with many sessions
    /// does not hold them all.
    nonisolated static let warmTranscriptLimit = 24

    /// The order warming visits sessions: one from each machine in turn, so no machine uses up
    /// the limit before the others get a session.
    nonisolated static func warmOrder(_ lists: [(machineID: String, sessionIDs: [String])]) -> [(machineID: String, sessionID: String)] {
        var order: [(machineID: String, sessionID: String)] = []
        var round = 0
        while lists.contains(where: { round < $0.sessionIDs.count }) {
            for list in lists where round < list.sessionIDs.count { order.append((list.machineID, list.sessionIDs[round])) }
            round += 1
        }
        return order
    }

    /// Prioritizes the currently viewed session (and optional subagent conversation) ahead
    /// of the round-robin `warmActiveTranscripts()` batch.
    public func prioritizeTranscript(machineID: String, sessionID: String, conversationID: String? = nil) {
        var prioritized: [(machineID: String, sessionID: String)] = []
        if let conversationID, !conversationID.isEmpty, conversationID != sessionID {
            prioritized.append((machineID: machineID, sessionID: conversationID))
        }
        prioritized.append((machineID: machineID, sessionID: sessionID))
        prioritizedTranscripts = prioritized
        warmedPrioritizedTargets.removeAll()
    }

    public func clearPrioritizedTranscript() {
        prioritizedTranscripts.removeAll()
        warmedPrioritizedTargets.removeAll()
    }

    /// Loads the transcript of live sessions on connected machines that are not loaded yet, in
    /// `warmOrder`, stopping after `warmTranscriptLimit` loads started in this call. Sessions
    /// already loaded or loading do not count toward the limit. Cheap to call again.
    public func warmActiveTranscripts() {
        warmTranscripts(in: machines.filter { $0.status == .connected }.map { ($0.id, $0.activeSessions.map(\.sessionId)) })
    }

    /// The loading half of `warmActiveTranscripts`, over the given machines' session ids.
    func warmTranscripts(in lists: [(machineID: String, sessionIDs: [String])]) {
        var started = 0
        for target in prioritizedTranscripts {
            guard started < Self.warmTranscriptLimit else { return }
            let key = sessionKey(machineID: target.machineID, sessionID: target.sessionID)
            guard machines.first(where: { $0.id == key.machineID })?.status == .connected else { continue }
            guard let route = routeBySession[key], let generation = connectionGenerations[route] else { continue }
            if warmedPrioritizedTargets[key] == generation { continue }
            if ensureTranscript(machineID: key.machineID, sessionId: key.sessionID) {
                warmedPrioritizedTargets[key] = generation
                started += 1
            } else if (transcriptsLoading.contains(key) && transcriptLoadStartedOn[key] == generation)
                        || transcriptLoadedOn[key] == generation {
                warmedPrioritizedTargets[key] = generation
            }
        }
        for (machineID, sessionID) in Self.warmOrder(lists) {
            guard started < Self.warmTranscriptLimit else { return }
            if ensureTranscript(machineID: machineID, sessionId: sessionID) { started += 1 }
        }
    }

    func hasStagedTranscript(for key: MachineSessionKey) -> Bool { transcriptStaging[key] != nil }

    nonisolated static let transcriptLoadTimeout: Duration = .seconds(45)

    public func outgoingMessages(machineID: String, sessionID: String) -> [OutgoingMessage] {
        outgoingBySession[sessionKey(machineID: machineID, sessionID: sessionID)]?.items ?? []
    }

    /// Sends one message the one way its session is reached (`composerPath`). True once the message has
    /// left the draft: a row in the conversation holds it, with what is known about it. False keeps
    /// the draft, because nothing of it was written. The caller ends the intent with this result.
    @discardableResult
    public func send(_ intent: SessionSendIntent, claudeSessionId: String? = nil) async -> Bool {
        let key = intent.key
        guard let machine = machine(withIdentifier: key.machineID), drafts[key].isSending(intent) else {
            latestOperationError = "Cannot send message: this session is unavailable."
            return false
        }
        if composerClearStates[key]?.isWaiting == true { return false }
        if case .disconnectedUncertain = composerClearStates[key] {
            composerClearStates[key] = nil
        }
        if intent.modelChoice != nil && composerPath(for: key, machine: machine) != .unified {
            reconcileComposerModel(machineID: key.machineID, sessionID: key.sessionID)
            return refuseToSend(intent, .refused(.unsupported))
        }
        switch composerPath(for: key, machine: machine) {
        case .legacy: return await sendLegacyChat(intent, machine: machine, claudeSessionId: claudeSessionId)
        case .unified: return await sendComposer(intent)
        case .wait: return refuseToSend(intent, .connecting)
        }
    }

    /// The result reduces into the namespace captured before invocation, even if routing or the
    /// configured profile changes while the transport is suspended.
    func recordOutgoingSendResult(_ result: RemiConnection.ChatSendResult, groupID: OutgoingGroupID,
                                  messageID: String, origin: OutgoingOrigin) -> Bool {
        switch result {
        case .handedOff:
            outgoingByGroup[groupID]?.markHandedOff(id: messageID, origin: origin)
            if let message = outgoingByGroup[groupID]?.message(id: messageID, origin: origin),
               message.awaitsAcceptance, message.delivery == .handedOff {
                let delay = outgoingAcceptanceDelay
                Task { [weak self] in
                    do { try await Task.sleep(for: delay) } catch { return }
                    self?.outgoingByGroup[groupID]?.markUncertain(id: messageID, origin: origin)
                }
            }
        case .uncertain:
            outgoingByGroup[groupID]?.markUncertain(id: messageID, origin: origin)
        case .notInvoked:
            dismissOutgoing(groupID: groupID, messageID: messageID)
            setTransientOperationError("Message was not handed to the connection. Your draft is still here.")
            return false
        case .deviceKeyUnproven:
            dismissOutgoing(groupID: groupID, messageID: messageID)
            latestOperationError = ComposerNotice.deviceKeyUnproven.sentence
            return false
        }
        return true
    }

    /// How long a "try again" error stays up before it clears itself.
    public nonisolated static let transientErrorDuration: Duration = .seconds(12)

    /// Shows `message` as the latest operation error and clears it after `duration`, unless
    /// something else has replaced it by then. For an error the person can simply retry, like a
    /// message that did not send, which should not sit on screen for good. Other errors keep
    /// needing a dismiss.
    func setTransientOperationError(_ message: String, for duration: Duration = MachineStore.transientErrorDuration) {
        let token = UUID()
        transientOperationErrorToken = token
        latestOperationError = message
        Task { [weak self] in
            try? await Task.sleep(for: duration)
            guard let self, self.transientOperationErrorToken == token,
                  self.latestOperationError == message else { return }
            self.latestOperationError = nil
        }
    }

    func ensureOutgoingScope(for machine: MachineState) -> OutgoingProfileScope {
        let authority = outgoingAuthenticatedAuthorities[machine.pairingLifetime]
        if let existing = outgoingProfileScopes[machine.pairingLifetime], existing.authenticatedAuthority == authority { return existing }
        if let old = outgoingProfileScopes[machine.pairingLifetime] { outgoingConsolidatedScopes[old] = nil }
        let scope = OutgoingProfileScope(profileLifetime: machine.pairingLifetime, authenticatedAuthority: authority)
        outgoingProfileScopes[machine.pairingLifetime] = scope
        return scope
    }

    func currentOutgoingScopes(for machine: MachineState) -> Set<OutgoingProfileScope> {
        guard let own = outgoingProfileScopes[machine.pairingLifetime] else { return [] }
        return (outgoingConsolidatedScopes[own] ?? []).union([own])
    }

    private func outgoingItems(in scopes: Set<OutgoingProfileScope>, sessionID: String) -> [OutgoingMessage] {
        outgoingByGroup.filter { scopes.contains($0.key.profile) && $0.key.sessionID == sessionID }
            .flatMap { $0.value.items }.sorted { $0.createdAt < $1.createdAt }
    }

    /// Profiles share a send budget only after actual authenticated route consolidation.
    /// Existing rows above the merged cap survive; further sends wait for explicit dismissal.
    private func quotaScopes(containing scope: OutgoingProfileScope) -> Set<OutgoingProfileScope> {
        var related: Set<OutgoingProfileScope> = [scope]
        for machine in machines {
            let current = currentOutgoingScopes(for: machine)
            if current.contains(scope) { related.formUnion(current) }
        }
        return related
    }

    /// Tracks a single explicit intent. No timer, transcript match or reconnect removes it.
    /// An explicit scope is used by state-only controls without a configured machine.
    @discardableResult
    func trackOutgoing(key: MachineSessionKey, id: String, content: String, origin: OutgoingOrigin,
                       scope suppliedScope: OutgoingProfileScope? = nil,
                       relayAwaitsAcceptance: Bool? = nil, delivery: OutgoingMessage.Delivery = .sending,
                       hasImage: Bool = false, isImageOnly: Bool = false) -> Bool {
        let machine = machine(withIdentifier: key.machineID)
        guard let scope = suppliedScope ?? machine.map({ ensureOutgoingScope(for: $0) }) else { return false }
        let groupID = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let related = quotaScopes(containing: scope)
        makeRoomForOutgoing(groupID: groupID, scopes: related, sessionID: key.sessionID)
        let retained = outgoingItems(in: related, sessionID: key.sessionID).count
        guard outgoingCount < Self.outgoingRowLimit, retained < OutgoingMessages.limit,
              outgoingByGroup[groupID] != nil || outgoingByGroup.count < Self.outgoingSessionLimit else { return false }
        let awaitsAcceptance = relayAwaitsAcceptance ??
            (chatAcceptanceGenerations[origin.endpoint] == origin.connection)
        guard outgoingByGroup[groupID, default: OutgoingMessages()].add(
            id: id, content: content, origin: origin, groupID: groupID, awaitsAcceptance: awaitsAcceptance,
            delivery: delivery, arrivalAtSend: userArrivals[key]?.count ?? 0,
            hasImage: hasImage, isImageOnly: isImageOnly) else { return false }
        if outgoingLabels[groupID] == nil {
            outgoingLabels[groupID] = (key, machine?.displayName ?? key.machineID,
                machine?.sessions.first { $0.sessionId == key.sessionID }?.name ?? key.sessionID)
        }
        if delivery != .sending { return true }
        // The receipt deadline covers the wait for the transport handoff. A message that was handed
        // to a daemon that reports acceptance is then governed by the longer acceptance wait,
        // armed at the handoff (`recordOutgoingSendResult`), so the 15 seconds never cuts it short.
        let delay = outgoingUncertaintyDelay
        Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self else { return }
            if let message = self.outgoingByGroup[groupID]?.message(id: id, origin: origin),
               message.awaitsAcceptance, message.delivery == .handedOff { return }
            self.outgoingByGroup[groupID]?.markUncertain(id: id, origin: origin)
        }
        return true
    }

    public func dismissOutgoing(groupID: OutgoingGroupID, messageID: String) {
        outgoingByGroup[groupID]?.dismiss(id: messageID)
        forgetOwnImage(groupID: groupID, requestID: messageID)
        retireOutgoingGroupIfEmpty(groupID)
        dropSetAsideComposerImage(of: messageID)
    }

    /// How far a transcript entry's own clock may precede the app's when it is matched to a message
    /// sent from here. The entry is stamped by the agent's machine and the message by this device;
    /// a larger skew leaves an accepted bubble until it is dismissed, which is harmless.
    nonisolated static let acceptedClockSkew: TimeInterval = 120

    private static let fractionalISO8601: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let plainISO8601 = ISO8601DateFormatter()
    static func parseISO8601(_ text: String) -> Date? {
        fractionalISO8601.date(from: text) ?? plainISO8601.date(from: text)
    }

    /// Removes this session's accepted messages that the transcript now shows: a user entry with the
    /// same text, stamped no earlier than the message was created (less clock skew). This is display
    /// reconciliation only, not a delivery claim: acceptance already came from a daemon result, and
    /// matching text proves nothing about delivery (#1710). Without a loaded transcript nothing
    /// matches and the message stays as an accepted bubble until dismissed or the session ends.
    func reconcileAcceptedOutgoing(for key: MachineSessionKey) {
        guard var arrivals = userArrivals[key], !arrivals.entries.isEmpty else { return }
        var rows: [(group: OutgoingGroupID, message: OutgoingMessage)] = []
        for groupID in outgoingByGroup.keys where outgoingLabels[groupID]?.key == key {
            rows += (outgoingByGroup[groupID]?.acceptedMessages ?? []).map { (groupID, $0) }
        }
        rows.sort { $0.message.createdAt < $1.message.createdAt }
        var retired: [OutgoingGroupID: Set<String>] = [:]
        for (groupID, message) in rows {
            let text = message.content.trimmingCharacters(in: .whitespacesAndNewlines)
            let earliest = message.createdAt.addingTimeInterval(-Self.acceptedClockSkew)
            // The entry must be one the client first received after this message was tracked, and
            // each entry shows one message, the oldest accepted first, so neither an earlier
            // identical prompt nor one entry for two identical messages can retire a row early.
            guard let entry = arrivals.entries.firstIndex(where: {
                !$0.consumed && $0.sequence > message.arrivalAtSend
                    && ($0.text == text || (message.hasImage && !text.isEmpty && $0.text.contains(text)))
                    && $0.createdAt.map { $0 >= earliest } == true
            }) else { continue }
            arrivals.entries[entry].consumed = true
            retired[groupID, default: []].insert(message.id)
        }
        userArrivals[key] = arrivals
        for (groupID, ids) in retired {
            outgoingByGroup[groupID]?.removeAccepted(ids: ids)
            forgetOwnImages(groupID: groupID, requestIDs: ids)
            retireOutgoingGroupIfEmpty(groupID)
        }
    }

    /// The session is gone: its accepted messages were proven delivered and have nothing left to show.
    func dropAcceptedOutgoing(for key: MachineSessionKey) {
        for groupID in Array(outgoingByGroup.keys) where outgoingLabels[groupID]?.key == key {
            let removed = Set((outgoingByGroup[groupID]?.acceptedMessages ?? []).map(\.id))
            outgoingByGroup[groupID]?.removeAccepted { _ in true }
            forgetOwnImages(groupID: groupID, requestIDs: removed)
            retireOutgoingGroupIfEmpty(groupID)
        }
    }

    /// Whether one more message fits under the three bounds: this session's retained rows, all rows,
    /// and the number of sessions with rows.
    private func outgoingFits(_ groups: [OutgoingGroupID: OutgoingMessages], groupID: OutgoingGroupID,
                              scopes: Set<OutgoingProfileScope>, sessionID: String) -> Bool {
        let live = groups.filter { !$0.value.items.isEmpty }
        let total = live.values.reduce(0) { $0 + $1.items.count }
        let retained = live.filter { scopes.contains($0.key.profile) && $0.key.sessionID == sessionID }
            .values.reduce(0) { $0 + $1.items.count }
        return total < Self.outgoingRowLimit && retained < OutgoingMessages.limit
            && (live[groupID] != nil || live.count < Self.outgoingSessionLimit)
    }

    /// An accepted message is given up only when that makes a new send fit: a send that would still
    /// be refused by unsettled rows, or by another bound, evicts nothing (#1818). The eviction is
    /// planned on a copy and committed only if the copy fits.
    private func makeRoomForOutgoing(groupID: OutgoingGroupID, scopes: Set<OutgoingProfileScope>, sessionID: String) {
        guard !outgoingFits(outgoingByGroup, groupID: groupID, scopes: scopes, sessionID: sessionID) else { return }
        var plan = outgoingByGroup
        // Oldest accepted message among `plan`'s groups that `qualifies`, removed from the plan.
        func evict(_ qualifies: (OutgoingGroupID, OutgoingMessages) -> Bool) -> Bool {
            let oldest = plan.compactMap { id, messages in
                qualifies(id, messages) ? messages.oldestAcceptedAt.map { (id, $0) } : nil
            }.min { $0.1 < $1.1 }
            guard let (id, _) = oldest else { return false }
            plan[id]?.evictOldestAccepted()
            return true
        }
        // Each pass fixes one bound; at most three bounds exist.
        for _ in 0..<3 where !outgoingFits(plan, groupID: groupID, scopes: scopes, sessionID: sessionID) {
            let live = plan.filter { !$0.value.items.isEmpty }
            let retained = live.filter { scopes.contains($0.key.profile) && $0.key.sessionID == sessionID }
                .values.reduce(0) { $0 + $1.items.count }
            let total = live.values.reduce(0) { $0 + $1.items.count }
            let evicted: Bool
            if retained >= OutgoingMessages.limit {
                evicted = evict { id, _ in scopes.contains(id.profile) && id.sessionID == sessionID }
            } else if total >= Self.outgoingRowLimit {
                evicted = evict { _, _ in true }
            } else {
                // The session bound: only a session whose last row is accepted frees a slot.
                evicted = evict { _, messages in messages.items.count == 1 }
            }
            if !evicted { return }
        }
        guard outgoingFits(plan, groupID: groupID, scopes: scopes, sessionID: sessionID) else { return }
        let before = outgoingByGroup
        outgoingByGroup = plan
        for id in before.keys where before[id]?.items.count != plan[id]?.items.count {
            let previousIDs = Set(before[id]?.items.map(\.id) ?? [])
            let remainingIDs = Set(plan[id]?.items.map(\.id) ?? [])
            forgetOwnImages(groupID: id, requestIDs: previousIDs.subtracting(remainingIDs))
            retireOutgoingGroupIfEmpty(id)
        }
    }

    /// A group with no message left is forgotten, whether its last message was dismissed or accepted.
    private func retireOutgoingGroupIfEmpty(_ groupID: OutgoingGroupID) {
        if outgoingByGroup[groupID]?.items.isEmpty == true {
            outgoingByGroup[groupID] = nil
            outgoingLabels[groupID] = nil
            if !outgoingByGroup.keys.contains(where: { $0.profile == groupID.profile }) {
                for scope in outgoingConsolidatedScopes.keys { outgoingConsolidatedScopes[scope]?.remove(groupID.profile) }
            }
        }
    }

    /// Opaque row identity includes its retained group. A stale screen cannot dismiss a new
    /// profile's message just because it reuses the same endpoint, session or message ID.
    public func dismissOutgoing(presentationID: String) {
        for (groupID, messages) in outgoingByGroup {
            if let message = messages.items.first(where: { $0.presentationID == presentationID }) {
                dismissOutgoing(groupID: groupID, messageID: message.id)
                return
            }
        }
    }

    public func terminateSession(machineID: String, sessionId: String) {
        guard let connection = connection(for: sessionKey(machineID: machineID, sessionID: sessionId)) else {
            latestOperationError = "Cannot exit session: its daemon is unavailable."
            return
        }
        let request = KillSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId
        )
        sessionByKillRequest[request.id] = sessionKey(machineID: machineID, sessionID: sessionId)
        Task {
            do {
                try await connection.sendKillSession(request)
            } catch {
                await MainActor.run {
                    self.sessionByKillRequest[request.id] = nil
                    self.latestOperationError = "Cannot exit session: its daemon is unavailable."
                }
            }
        }
    }

    public func resumeSession(on endpoint: MachineEndpoint, sessionId: String) {
        guard endpoint.relayPin == nil else {
            let reason = "Resume is unavailable over the relay. Resume this session on the machine."
            latestOperationError = reason
            let machineID = machine(withIdentifier: endpoint.id)?.id ?? endpoint.id
            resumeErrorsBySession[ResumeSessionKey(machineID: machineID, sessionID: sessionId)] = reason
            return
        }
        guard let connection = connections[endpoint] else {
            latestOperationError = "Cannot resume session: its machine is unavailable."
            return
        }
        let key = ResumeSessionKey(machineID: machine(withIdentifier: endpoint.id)?.id ?? endpoint.id,
            sessionID: sessionId)
        guard !resumingSessions.contains(key) else { return }

        latestOperationError = nil
        latestOperationNotice = nil
        resumeErrorsBySession[key] = nil
        let request = ResumeSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId
        )
        resumeAttemptsByRequest[request.id] = ResumeAttempt(
            parent: endpoint,
            requestedSessionID: sessionId,
            resolvedSessionID: nil
        )
        resumingSessions.insert(key)
        resumeTimeoutTasks[request.id] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.expireResume(requestID: request.id) }
        }

        Task {
            do {
                try await connection.send(request)
            } catch {
                await MainActor.run {
                    self.finishResume(
                        requestID: request.id,
                        error: "Cannot resume session: its machine is unavailable."
                    )
                }
            }
        }
    }

    public func consumeResumedSessionDestination(id: UUID) {
        guard resumedSessionDestination?.id == id else { return }
        resumedSessionDestination = nil
    }

    public func createSession(
        on endpoint: MachineEndpoint,
        directory: String,
        harness: String,
        args: [String] = [],
        workspace: WorkspaceRequest? = nil
    ) {
        guard let connection = connections[endpoint] else { return }
        latestOperationError = nil
        latestOperationNotice = nil
        let request = CreateSessionRequestMessage(
            id: UUID().uuidString.lowercased(),
            timestamp: Date().ISO8601Format(),
            directory: directory,
            harness: harness,
            args: args.isEmpty ? nil : args,
            workspace: workspace
        )
        Task {
            do {
                try await connection.send(request)
            } catch {
                await MainActor.run {
                    self.latestOperationError = "Could not create session: the machine is unavailable."
                }
            }
        }
    }

    /// An error that names a transcript request (`details.requestId`, as the relay's delivery
    /// errors do) or a session (`details.sessionId`) ends that load, so a refused request does
    /// not leave a spinner until the timeout. No other wire field is read.
    func finishTranscriptLoadFailed(by error: ErrorMessage, machineID: String) {
        if case .string(let requestID)? = error.details?["requestId"],
           let key = transcriptKeyByRequest[requestID], key.machineID == machineID {
            finishTranscriptLoad(key, requestID: requestID)
        }
        if case .string(let sessionID)? = error.details?["sessionId"] {
            finishTranscriptLoad(MachineSessionKey(machineID: machineID, sessionID: sessionID))
        }
    }

    func handleResumeResponse(
        _ response: ResumeSessionResponseMessage,
        from endpoint: MachineEndpoint,
        parent: MachineEndpoint
    ) {
        guard var attempt = resumeAttemptsByRequest[response.requestId], endpoint == attempt.parent else {
            return
        }
        guard response.success else {
            finishResume(
                requestID: response.requestId,
                error: response.error ?? "The daemon could not resume this session."
            )
            return
        }

        let sessionID = response.sessionId ?? attempt.requestedSessionID
        attempt.resolvedSessionID = sessionID
        resumeAttemptsByRequest[response.requestId] = attempt
        requestSessions(from: parent)
        guard let port = response.port else {
            let machineID = machine(withIdentifier: parent.id)?.id ?? parent.id
            assignSessionRoute(endpoint, for: MachineSessionKey(machineID: machineID, sessionID: sessionID))
            completeResume(requestID: response.requestId, sessionID: sessionID)
            return
        }

        let child = parent.sessionChild(port: port)
        if childDeferredByAnotherParent(child, parent: parent) {
            finishResume(requestID: response.requestId, error: childAddressCollision)
            return
        }
        resumeRequestByChild[child] = response.requestId
        if deferChildWhileParentAwaitsHello(child, parent: parent) { return }
        if let occupied = connections.keys.first(where: { $0.id == child.id }),
           let index = machineIndex(containing: parent),
           !childOwnedByCurrentParent(occupied, parent: parent, index: index) {
            latestOperationError = childAddressCollision
            finishResume(requestID: response.requestId, error: childAddressCollision)
            return
        }
        if connections[child] == nil {
            connect(child, parent: parent)
        } else {
            requestSessions(from: child)
        }
    }

    func completeResume(requestID: String, sessionID: String) {
        guard let attempt = resumeAttemptsByRequest[requestID] else { return }
        resumedSessionDestination = ResumedSessionDestination(
            id: UUID(),
            machineID: machine(withIdentifier: attempt.parent.id)?.id ?? attempt.parent.id,
            requestedSessionID: attempt.requestedSessionID,
            sessionID: sessionID
        )
        finishResume(requestID: requestID, error: nil)
    }

    private func expireResume(requestID: String) {
        finishResume(
            requestID: requestID,
            error: "The resumed session did not become available within 30 seconds."
        )
    }

    func finishResume(requestID: String, error: String?) {
        guard let attempt = resumeAttemptsByRequest.removeValue(forKey: requestID) else { return }
        resumeTimeoutTasks.removeValue(forKey: requestID)?.cancel()
        resumeRequestByChild = resumeRequestByChild.filter { $0.value != requestID }
        let key = ResumeSessionKey(
            machineID: machine(withIdentifier: attempt.parent.id)?.id ?? attempt.parent.id,
            sessionID: attempt.requestedSessionID
        )
        resumingSessions.remove(key)
        if let error {
            latestOperationError = error
            resumeErrorsBySession[key] = error
        }
    }

    /// Applies an admitted ack's `acceptsTypedChat` and `chatMode` to the row of the session it
    /// names (#1881 P2). Both fields describe the session's composer mode, so a reconnect ack
    /// restores them before (or without) the list response that would otherwise carry them. A row
    /// not listed yet takes the fields from its own list entry.
    func applyAckChatAcceptance(_ acknowledgment: HelloAckMessage, machineIndex index: Int) {
        guard let sessionID = acknowledgment.sessionId else { return }
        applyChatMetadata(
            sessionID: sessionID,
            acceptsTypedChat: acknowledgment.acceptsTypedChat,
            chatMode: acknowledgment.chatMode,
            machineIndex: index
        )
    }

    func applyChatMetadata(
        sessionID: String,
        acceptsTypedChat: Bool?,
        chatMode: SessionChatMode?,
        machineIndex index: Int
    ) {
        guard let row = machines[index].sessions.firstIndex(where: { $0.sessionId == sessionID }) else { return }
        if let accepts = acceptsTypedChat,
           machines[index].sessions[row].acceptsTypedChat != accepts {
            machines[index].sessions[row].acceptsTypedChat = accepts
        }
        if let mode = chatMode,
           machines[index].sessions[row].chatMode != mode {
            machines[index].sessions[row].chatMode = mode
        }
    }

    /// Merges a list response into the stored rows. An entry that omits `acceptsTypedChat` or
    /// `chatMode` (a hub listing a session another daemon hosts, or an older daemon) keeps the
    /// value a list entry or ack already gave the same session (#1881 P2).
    func mergeSessions(
        _ existing: [DiscoverableSession],
        with incoming: [DiscoverableSession]
    ) -> [DiscoverableSession] {
        var sessions = Dictionary(uniqueKeysWithValues: existing.map { ($0.sessionId, $0) })
        for var session in incoming {
            if session.acceptsTypedChat == nil {
                session.acceptsTypedChat = sessions[session.sessionId]?.acceptsTypedChat
            }
            if session.chatMode == nil {
                session.chatMode = sessions[session.sessionId]?.chatMode
            }
            // Only a session's own daemon (its `source: "daemon"` entry) states its delegation
            // (M2), and there an absent field clears it; any other entry keeps what is known.
            if session.source != "daemon", let known = sessions[session.sessionId] {
                session.parentSessionId = known.parentSessionId
                session.humanActive = known.humanActive
                if session.controls == nil {
                    session.controls = known.controls
                }
            }
            sessions[session.sessionId] = session
        }
        return sessions.values.sorted { $0.projectPath < $1.projectPath }
    }
}

/// User transcript entries a session's client received, in arrival order. An entry is first seen
/// once, even when the daemon re-sends it as an update, and retires at most one accepted message.
struct UserEntryArrivals {
    struct Entry {
        let uuid: String
        let sequence: Int
        let text: String
        let createdAt: Date?
        var consumed = false
    }

    static let limit = 256
    private(set) var count = 0
    var entries: [Entry] = []

    mutating func note(uuid: String, text: String, createdAt: Date?) {
        guard !entries.contains(where: { $0.uuid == uuid }) else { return }
        count += 1
        entries.append(Entry(uuid: uuid, sequence: count, text: text, createdAt: createdAt))
        if entries.count > Self.limit { entries.removeFirst(entries.count - Self.limit) }
    }
}


struct ResumeAttempt {
    let parent: MachineEndpoint
    let requestedSessionID: String
    var resolvedSessionID: String?
}

