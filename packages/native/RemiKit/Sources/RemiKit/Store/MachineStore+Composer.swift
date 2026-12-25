import Foundation

/// The composer contract (ADR 0053) in the store: which way a session is reached, what its message box
/// shows, and one send. Nothing here reads the harness's name.
extension MachineStore {
    /// What ties a clear offer to one exact connection, attachment and conversation (#2008).
    struct ComposerClearTarget: Equatable {
        let endpoint: MachineEndpoint
        let connection: UUID
        let socket: UUID
        let attachmentID: UUID
        let binding: ComposerBinding
    }

    struct ComposerClearState: Equatable {
        let id = UUID()
        let target: ComposerClearTarget
        var phase: ComposerClearPresentation.Phase
        /// Keeps the uncertain sentence visible when a clear in flight lost its socket, while
        /// preventing any later action from sending on a new socket.
        var settledByDisconnect = false

        var presentation: ComposerClearPresentation {
            ComposerClearPresentation(id: id, phase: phase)
        }
    }

    /// One admitted socket or relay channel.
    struct ComposerRoute {
        let lifetime: UUID
        let connection: UUID
        let controller: UnifiedComposerController
        var paths: ComposerPaths
        var attachments: [String: ComposerAttachment] = [:]
        /// Relay sessions whose own Hello is on its way, and those the hub could not reach.
        var requested: Set<String> = []
        var unreachable: Set<String> = []
    }

    // MARK: The path

    /// The endpoint that carries this session, also before its first list row arrived there.
    func composerEndpoint(for key: MachineSessionKey, machine: MachineState) -> MachineEndpoint? {
        if let route = routeBySession[key] { return route }
        if machine.endpoint.relayPin != nil { return machine.endpoint }
        guard let port = machine.sessions.first(where: { $0.sessionId == key.sessionID })?.wsPort else { return nil }
        return port == machine.endpoint.port ? machine.endpoint : machine.endpoint.sessionChild(port: port)
    }

    func currentComposerRoute(_ endpoint: MachineEndpoint, machine: MachineState) -> ComposerRoute? {
        guard let route = composerRoutes[endpoint], route.lifetime == machine.pairingLifetime,
              route.connection == connectionGenerations[endpoint] else { return nil }
        return route
    }

    /// How a message reaches this session: one decision per socket and session, from the session's own
    /// `hello_ack` there and, on the relay, the hub's.
    func composerPath(for key: MachineSessionKey, machine: MachineState) -> ComposerPath {
        guard let endpoint = composerEndpoint(for: key, machine: machine) else { return .wait }
        if let route = currentComposerRoute(endpoint, machine: machine) { return route.paths.path(for: key.sessionID) }
        // The Hello event of a socket comes just before its admission event.
        guard let hello = helloAcksByEndpoint[endpoint], hello.generation == connectionGenerations[endpoint] else { return .wait }
        let own = hello.sessionId.map { WireGuards.same($0, key.sessionID) } == true ? hello.ack : nil
        return endpoint.relayPin == nil
            ? .choose(route: .direct, hub: nil, session: own) : .choose(route: .relay, hub: hello.ack, session: nil)
    }

    func isReachedThroughComposer(_ key: MachineSessionKey) -> Bool {
        machine(withIdentifier: key.machineID).map { composerPath(for: key, machine: $0) } == .unified
    }

    // MARK: The message box

    /// The message box of a live session, or nil when an older daemon or hub makes it the older one.
    public func composerPresentation(machineID: String, session: DiscoverableSession) -> ComposerPresentation? {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        guard session.source == "daemon", let machine = machine(withIdentifier: machineID) else { return nil }
        let endpoint = composerEndpoint(for: key, machine: machine)
        switch composerPath(for: key, machine: machine) {
        case .legacy: return nil
        // The older path waits for its own reconnect across the socket's end.
        case .wait where endpoint.map({ isWaitingForLegacyReconnect($0, machine: machine) }) == true: return nil
        case .wait, .unified: break
        }
        let attachment = endpoint.flatMap { currentComposerRoute($0, machine: machine) }?.attachments[session.sessionId]
        return ComposerPresentation(
            state: composerState(key: key, session: session, endpoint: endpoint, machine: machine),
            notice: composerNotices[key],
            clear: activeClearPresentation(for: key, endpoint: endpoint, machine: machine),
            promptWaiting: machine.questions.contains { $0.sessionId == session.sessionId },
            takesImages: attachment?.takesImages == true
                && endpoint.map { paneTransportPolicy.reason(for: $0, needs: .imageStaging) == nil } == true,
            image: ComposerImage(imageAttachments[key] ?? .idle))
    }

    /// Whether Send is on for this session, whichever way it is reached.
    public func nativeChatAvailable(machineID: String, session: DiscoverableSession) -> Bool {
        if let box = composerPresentation(machineID: machineID, session: session) { return box.state == .ready }
        return composerReadiness(machineID: machineID, session: session).isReady
    }

    private func isWaitingForLegacyReconnect(_ endpoint: MachineEndpoint, machine: MachineState) -> Bool {
        blockedStructuredChat[endpoint] == machine.pairingLifetime
            || structuredChatReconnects[endpoint]?.lifetime == machine.pairingLifetime
    }

    private func composerState(key: MachineSessionKey, session: DiscoverableSession, endpoint: MachineEndpoint?,
                               machine: MachineState) -> ComposerPresentation.State {
        guard session.canAttach != false else { return .unavailable }
        let waiting: ComposerPresentation.State = machine.status == .connected || machine.status == .connecting ? .connecting : .offline
        guard let endpoint else { return waiting }
        if composerReconnects[endpoint]?.lifetime == machine.pairingLifetime { return .connecting }
        if let block = composerBlocks[endpoint], block.lifetime == machine.pairingLifetime {
            return .needsReconnect(block.reason.sentence)
        }
        if failedChildConnections.contains(endpoint) { return .offline }
        guard let route = currentComposerRoute(endpoint, machine: machine) else { return waiting }
        if let reason = route.controller.block { return .needsReconnect(reason.sentence) }
        guard let attachment = route.attachments[key.sessionID] else {
            return route.unreachable.contains(key.sessionID) ? .unavailable : .connecting
        }
        guard attachment.sendBinding != nil else { return .unavailable }
        if let pending = route.controller.pendingSessionID { return pending == key.sessionID ? .sending : .sendingElsewhere }
        return .ready
    }

    // MARK: Events of the connection

    func admitComposer(on endpoint: MachineEndpoint, socket: UUID, hub: HubSupportAck?, reconnectID: UUID?,
                       machine: MachineState) {
        guard let connection = connectionGenerations[endpoint] else { return }
        loseComposerTransport(endpoint)
        composerClearStates = composerClearStates.filter { _, state in
            state.target.endpoint != endpoint || state.target.socket == socket || state.settledByDisconnect
        }
        composerRoutes[endpoint] = ComposerRoute(
            lifetime: machine.pairingLifetime, connection: connection, controller: .init(socket: socket),
            paths: ComposerPaths(route: endpoint.relayPin == nil ? .direct : .relay, hub: hub))
        guard let reconnect = composerReconnects[endpoint], reconnect.id == reconnectID,
              reconnect.connection == connection, reconnect.lifetime == machine.pairingLifetime else { return }
        composerReconnects[endpoint] = nil
        composerBlocks[endpoint] = nil
        prepareComposer(machineID: machine.id, sessionID: reconnect.sessionID)
    }

    func updateComposerAttachment(_ sessionID: String, _ attachment: ComposerAttachment?, on endpoint: MachineEndpoint,
                                  socket: UUID, machineID: String) {
        guard composerRoutes[endpoint]?.controller.socket == socket else { return }
        if attachment == nil {
            composerRoutes[endpoint]?.controller.disconnectClear(sessionID: sessionID)
        }
        composerRoutes[endpoint]?.attachments[sessionID] = attachment
        composerRoutes[endpoint]?.requested.remove(sessionID)
        if let attachment {
            composerRoutes[endpoint]?.paths.note(attachment.ack, for: sessionID)
            composerRoutes[endpoint]?.unreachable.remove(sessionID)
        } else {
            composerRoutes[endpoint]?.unreachable.insert(sessionID)
        }
        // The next words of the box are about the connection as it is now.
        clearComposerNotice(.connecting, sessionID: sessionID, machineID: machineID)
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        reconcileClearState(for: key, endpoint: endpoint, attachment: attachment)
        retireUnroutedComposerImage(key)
        terminalFactsChanged(key)
    }

    /// The socket ended. What was on its way is unknown, and only the person may go on after that.
    func loseComposerTransport(_ endpoint: MachineEndpoint) {
        guard let route = composerRoutes.removeValue(forKey: endpoint) else { return }
        route.controller.transportLost()
        if let reason = route.controller.block { composerBlocks[endpoint] = (route.lifetime, reason) }
        composerNotices = composerNotices.filter { routeBySession[$0.key] != endpoint }
        composerClearStates = composerClearStates.filter { _, state in
            state.target.endpoint != endpoint || state.settledByDisconnect
        }
    }

    func clearComposerNotice(_ notice: ComposerNotice, sessionID: String, machineID: String) {
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        if composerNotices[key] == notice { composerNotices[key] = nil }
    }

    /// The turn that a message was refused for is over: the box offers Send again and sends nothing.
    func noteComposerActivity(_ status: String, sessionID: String, machineID: String) {
        if status == "idle" { clearComposerNotice(.refused(.busy), sessionID: sessionID, machineID: machineID) }
    }

    // MARK: Attaching and reconnecting

    /// Changes with each relay channel, so that a screen asks again for its session on the new one.
    public func composerTransportID(machineID: String, sessionID: String) -> UUID? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine), endpoint.relayPin != nil else { return nil }
        return currentComposerRoute(endpoint, machine: machine)?.controller.socket
    }

    /// On the relay a session's own ack comes only after a metadata-only Hello that names it.
    /// This is needed behind older hubs too. A direct session has its own connection.
    public func prepareComposer(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { $0.sessionId == sessionID }),
              session.source == "daemon", session.canAttach != false,
              let endpoint = composerEndpoint(for: key, machine: machine), endpoint.relayPin != nil,
              let connection = connections[endpoint], let route = currentComposerRoute(endpoint, machine: machine)
        else { return }
        guard route.paths.path(for: sessionID) != .legacy else {
            prepareStructuredChat(machineID: machineID, sessionID: sessionID)
            return
        }
        guard route.attachments[sessionID] == nil, !route.requested.contains(sessionID) else { return }
        composerRoutes[endpoint]?.requested.insert(sessionID)
        composerRoutes[endpoint]?.unreachable.remove(sessionID)
        let socket = route.controller.socket
        Task { [weak self] in
            guard await !connection.attachRelayComposer(sessionID: sessionID, socket: socket),
                  let self, self.composerRoutes[endpoint]?.controller.socket == socket else { return }
            self.composerRoutes[endpoint]?.requested.remove(sessionID)
            self.composerRoutes[endpoint]?.unreachable.insert(sessionID)
        }
    }

    /// The person's own step after an unknown outcome: another socket with a sequence of its own.
    /// Nothing is sent again.
    public func reconnectComposer(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { $0.sessionId == sessionID }) else { return }
        guard let box = composerPresentation(machineID: machineID, session: session) else {
            reconnectStructuredChat(machineID: machineID, sessionID: sessionID)
            return
        }
        guard box.needsReconnect, let endpoint = composerEndpoint(for: key, machine: machine),
              let connection = connections[endpoint], let generation = connectionGenerations[endpoint] else { return }
        let attempt = StructuredChatReconnect(lifetime: machine.pairingLifetime, connection: generation, sessionID: sessionID)
        composerReconnects[endpoint] = attempt
        Task { [weak self] in
            await connection.stop()
            guard let self, self.connectionIsCurrent(endpoint, generation: generation),
                  self.connections[endpoint] === connection, self.composerReconnects[endpoint]?.id == attempt.id else { return }
            await connection.startIf(structuredChatReconnect: attempt.id) { [weak self] in
                await self?.connectionIsCurrent(endpoint, generation: generation) == true
            }
            do { try await Task.sleep(for: .seconds(35)) } catch { return }
            if self.composerReconnects[endpoint]?.id == attempt.id { self.composerReconnects[endpoint] = nil }
        }
    }

    // MARK: Sending

    /// One explicit send. It returns with the first result, so a refused message never leaves the draft.
    func sendComposer(_ intent: SessionSendIntent) async -> Bool {
        if isClearingComposer(for: intent.key) { return refuseToSend(intent, .clearing) }
        composerNotices[intent.key] = nil
        composerClearStates[intent.key] = nil
        let image: ClaimedComposerImage?
        switch await claimComposerImage(of: intent) {
        case .none: image = nil
        case .claimed(let claimed): image = claimed
        case .refused(let notice): return refuseToSend(intent, notice)
        }
        return await withCheckedContinuation { continuation in
            var first: CheckedContinuation<Bool, Never>? = continuation
            let notice = startComposerSend(intent, image: image) { settlement in
                first?.resume(returning: settlement.refusal == nil)
                first = nil
            }
            guard let notice else { return }
            first?.resume(returning: refuseToSend(intent, notice, image: image))
            first = nil
        }
    }

    /// Nothing was started.
    func refuseToSend(_ intent: SessionSendIntent, _ notice: ComposerNotice, image: ClaimedComposerImage? = nil) -> Bool {
        takeBack(intent, to: drafts[intent.key], leftAt: intent.revision, image: image, notice, row: nil)
        return false
    }

    private typealias OutgoingRow = (group: OutgoingGroupID, id: String, origin: OutgoingOrigin)

    /// Nothing of the message was written. It goes back as a whole, and only into the draft that it left.
    /// A draft that anyone touched since stays as it is, and a row keeps the message.
    private func takeBack(_ intent: SessionSendIntent, to draft: SessionDraft, leftAt left: UInt64,
                          image: ClaimedComposerImage?, _ notice: ComposerNotice, row: OutgoingRow?) {
        composerNotices[intent.key] = notice
        if draft.revision == left {
            if draft.isEmpty { draft.text = intent.text }
            if let image { returnComposerImage(image, notice) }
            if let row { dismissOutgoing(groupID: row.group, messageID: row.id) }
            return
        }
        let row = row ?? trackUnsent(intent, notice)
        let kept = row.map { row in
            outgoingByGroup[row.group]?.keepUnsent(id: row.id, origin: row.origin, UnsentMessage(
                text: intent.text, image: image != nil ? .kept : intent.image.isOnDraft ? .dropped : .none)) == true
        } == true
        if let image { setAsideComposerImage(image, notice, for: kept ? row?.id : nil) }
    }

    /// A row for a message that no socket has carried.
    private func trackUnsent(_ intent: SessionSendIntent, _ notice: ComposerNotice) -> OutgoingRow? {
        guard let machine = machine(withIdentifier: intent.key.machineID) else { return nil }
        let scope = ensureOutgoingScope(for: machine), id = UUID().uuidString.lowercased()
        let origin = OutgoingOrigin(endpoint: composerEndpoint(for: intent.key, machine: machine) ?? machine.endpoint,
                                    connection: UUID(), socket: UUID())
        guard trackOutgoing(key: intent.key, id: id, content: intent.text.isEmpty ? "[Image]" : intent.text, origin: origin,
                            scope: scope, relayAwaitsAcceptance: false, delivery: .notSent(notice),
                            hasImage: intent.image.isOnDraft) else { return nil }
        return (OutgoingGroupID(profile: scope, sessionID: intent.key.sessionID), id, origin)
    }

    /// Everything from the checks to the handoff happens in one step on the main actor. A returned
    /// notice means that nothing was started and `settled` never runs.
    private func startComposerSend(
        _ intent: SessionSendIntent, image: ClaimedComposerImage?,
        settled: @escaping @MainActor (UnifiedComposerController.Settlement) -> Void
    ) -> ComposerNotice? {
        let key = intent.key, content = intent.text
        guard let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine), let connection = connections[endpoint],
              composerReconnects[endpoint] == nil, composerBlocks[endpoint]?.lifetime != machine.pairingLifetime,
              let route = currentComposerRoute(endpoint, machine: machine), route.paths.path(for: key.sessionID) == .unified,
              let binding = route.attachments[key.sessionID]?.sendBinding else { return .refused(.unavailable) }
        let controller = route.controller, socket = controller.socket
        let clearTarget = composerClearTarget(for: key.sessionID, on: endpoint, route: route)
        let scope = ensureOutgoingScope(for: machine)
        let group = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let origin = OutgoingOrigin(endpoint: endpoint, connection: route.connection, socket: socket)
        let draft = drafts[key]
        var requestID = ""
        /// The draft as this message left it: still holding the text, or emptied once it was taken.
        var left = intent.revision
        var taken = false
        let priority = beginChatMediaPriority(on: connection)
        let refusal = controller.submit(content, attachments: image.map { [$0.artifactID] }, sessionID: key.sessionID,
                                        binding: binding, timeout: composerTimeout) { request in
            requestID = request.header.id
            return trackOutgoing(key: key, id: requestID, content: content.isEmpty ? "[Image]" : content, origin: origin,
                                 scope: scope, relayAwaitsAcceptance: false, delivery: .composerPending, hasImage: image != nil)
        } send: { submission in
            let result = await connection.sendComposer(submission, socket: socket)
            priority?.endPriority()
            return result
        } settled: { [weak self] settlement in
            guard let self else { return }
            defer { settled(settlement) }
            self.outgoingByGroup[group]?.settleComposer(id: requestID, origin: origin, settlement: settlement)
            guard let refusal = settlement.refusal else {
                if !taken, draft.clear(ifUntouchedSince: left) { left = draft.revision }
                taken = true
                if let image { self.settleSentComposerImage(image, settlement) }
                if case .result(.accepted) = settlement, !settlement.isQueued {
                    self.reconcileAcceptedOutgoing(for: key)
                    // The first message of a session may have given it its conversation.
                    if binding.harnessSessionID == nil { self.requestSessions(from: endpoint) }
                }
                return
            }
            self.takeBack(intent, to: draft, leftAt: left, image: image, refusal, row: (group, requestID, origin))
            if refusal == .refused(.tuiBusy), let clearTarget,
               self.currentComposerClearTarget(for: key) == clearTarget {
                self.composerClearStates[key] = ComposerClearState(target: clearTarget, phase: .offer)
            }
            // The list names the conversation of now, for the next explicit send.
            if refusal == .refused(.bindingChanged) { self.requestSessions(from: endpoint) }
        }
        if refusal != nil { priority?.endPriority() }
        return refusal
    }

    // MARK: Clear the computer draft (#2008)

    private func composerClearTarget(
        for sessionID: String, on endpoint: MachineEndpoint, route: ComposerRoute
    ) -> ComposerClearTarget? {
        guard let attachment = route.attachments[sessionID],
              let binding = attachment.sendBinding,
              route.paths.supportsClear(for: sessionID, attachment: attachment)
        else { return nil }
        return ComposerClearTarget(
            endpoint: endpoint, connection: route.connection, socket: route.controller.socket,
            attachmentID: attachment.id, binding: binding)
    }

    private func currentComposerClearTarget(for key: MachineSessionKey) -> ComposerClearTarget? {
        guard let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine),
              let route = currentComposerRoute(endpoint, machine: machine) else { return nil }
        return composerClearTarget(for: key.sessionID, on: endpoint, route: route)
    }

    private func isClearingComposer(for key: MachineSessionKey) -> Bool {
        if composerClearStates[key]?.phase == .waiting { return true }
        guard let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine),
              let route = currentComposerRoute(endpoint, machine: machine) else { return false }
        return route.controller.isClearing
    }

    private func activeClearPresentation(
        for key: MachineSessionKey, endpoint: MachineEndpoint?, machine: MachineState
    ) -> ComposerClearPresentation? {
        guard let state = composerClearStates[key] else { return nil }
        if state.settledByDisconnect { return state.presentation }
        guard let endpoint, let route = currentComposerRoute(endpoint, machine: machine),
              composerClearTarget(for: key.sessionID, on: endpoint, route: route) == state.target else { return nil }
        return state.presentation
    }

    private func reconcileClearState(
        for key: MachineSessionKey, endpoint: MachineEndpoint, attachment: ComposerAttachment?
    ) {
        guard let state = composerClearStates[key], state.target.endpoint == endpoint else { return }
        if state.settledByDisconnect {
            if let binding = attachment?.binding, binding != state.target.binding {
                composerClearStates[key] = nil
            }
            return
        }
        guard currentComposerClearTarget(for: key) != state.target else { return }
        composerClearStates[key] = nil
        if composerNotices[key] == .refused(.tuiBusy) { composerNotices[key] = nil }
    }

    /// Opens the inline confirmation question in place of the offer or retryable outcome.
    public func askClearComputerDraft(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var state = composerClearStates[key], state.presentation.canRetry else { return }
        if !state.settledByDisconnect, currentComposerClearTarget(for: key) != state.target {
            composerClearStates[key] = nil
            return
        }
        state.phase = .confirm
        composerClearStates[key] = state
    }

    /// Closes the confirmation question and keeps the draft at the computer untouched.
    public func keepComputerDraft(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var state = composerClearStates[key], state.phase == .confirm else { return }
        if !state.settledByDisconnect, currentComposerClearTarget(for: key) != state.target {
            composerClearStates[key] = nil
            return
        }
        state.phase = state.settledByDisconnect ? .finished(.uncertain) : .offer
        composerClearStates[key] = state
    }

    /// Dismisses the clear notice and the `tui_busy` refusal that raised it.
    public func closeClearComputerDraft(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard composerClearStates[key]?.phase != .waiting else { return }
        composerClearStates[key] = nil
        if composerNotices[key] == .refused(.tuiBusy) { composerNotices[key] = nil }
    }

    /// Sends one `composer_clear_request` for the confirmed offer, leaving the local draft and image untouched.
    public func confirmClearComputerDraft(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var state = composerClearStates[key], state.phase == .confirm else { return }
        guard !state.settledByDisconnect,
              let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine),
              let connection = connections[endpoint],
              let route = currentComposerRoute(endpoint, machine: machine),
              composerClearTarget(for: key.sessionID, on: endpoint, route: route) == state.target
        else {
            state.phase = .finished(.refused(.unavailable))
            composerClearStates[key] = state
            return
        }
        let stateID = state.id, socket = route.controller.socket
        state.phase = .waiting
        composerClearStates[key] = state
        if let immediate = route.controller.clear(
            sessionID: key.sessionID, binding: state.target.binding, timeout: composerTimeout,
            send: { submission in await connection.sendComposerClear(submission, socket: socket) },
            settled: { [weak self] outcome, disconnected in
                guard let self, var current = self.composerClearStates[key], current.id == stateID else { return }
                if outcome == .cleared {
                    self.composerClearStates[key] = nil
                    if self.composerNotices[key] == .refused(.tuiBusy) { self.composerNotices[key] = nil }
                } else {
                    current.phase = .finished(outcome)
                    if disconnected { current.settledByDisconnect = true }
                    self.composerClearStates[key] = current
                }
            }
        ) {
            state.phase = .finished(immediate)
            composerClearStates[key] = state
        }
    }

    // MARK: A refused message that could not go back by itself

    /// Whether a person can put this refused message back now. Nil when its row keeps none, or when its
    /// session has no message box any more.
    public func putBackState(of message: OutgoingMessage) -> PutBackState? {
        guard message.unsent != nil, let group = message.groupID, let key = outgoingLabels[group]?.key,
              let machine = machine(withIdentifier: key.machineID),
              machine.sessions.contains(where: { $0.sessionId == key.sessionID && $0.source == "daemon" }) else { return nil }
        return drafts[key].isEmpty && ComposerImage(imageAttachments[key] ?? .idle) == .none ? .offered : .draftInTheWay
    }

    /// The person's own step: the text and the image together, into an empty draft. Nothing is sent.
    public func putBackOutgoing(presentationID: String) {
        guard let (group, message) = outgoingByGroup.lazy.compactMap({ group, messages in
            messages.items.first { $0.presentationID == presentationID }.map { (group, $0) }
        }).first, putBackState(of: message) == .offered, let unsent = message.unsent, let key = outgoingLabels[group]?.key else { return }
        drafts[key].text = unsent.text
        if unsent.image != .none { putBackSetAsideComposerImage(of: message.id, for: key) }
        composerNotices[key] = nil
        dismissOutgoing(groupID: group, messageID: message.id)
    }
}

extension ComposerBlock {
    var sentence: String {
        switch self {
        case .unknown(let code): ComposerCopy.sentence(code)
        case .lostWhileQueued: ComposerCopy.lostWhileQueued
        case .sequence: "This connection cannot send any more. Reconnect to go on."
        }
    }
}
