import Foundation

/// How the app reaches a session of an older daemon, or one behind an older hub: the rules of
/// v0.9.7, which go by the harness's name. This is the only file that chooses a way in by a name.
///
/// A session whose daemon speaks the composer contract (ADR 0053), and whose hub does on the relay,
/// never comes here; `MachineStore.composerPath` decides that once per socket and session.
public enum LegacyComposer {
    /// The one harness that `chat_submit_request` reaches (ADR 0043).
    static let structuredHarness = "codex"
    /// A session that names no harness is Claude's: only a daemon older than the field omits it.
    public static let unnamedHarness = "claude"

    public static func sendsStructured(_ harness: String?) -> Bool { harness?.lowercased() == structuredHarness }

    /// An older daemon takes no message for Antigravity, whatever it says about a chat mode.
    static func isAlwaysReadOnly(_ harness: String?) -> Bool { harness?.lowercased() == "agy" }

    /// `image_insert_request` writes into Claude's own draft only (ADR 0042).
    static func insertsImages(_ harness: String?) -> Bool {
        harness.map { WireGuards.same($0, unnamedHarness) } ?? false
    }

    /// The fallback for a daemon that omits `acceptsTypedChat`.
    static func hasChatWriter(_ harness: String?) -> Bool {
        harness == nil || sendsStructured(harness) || harness?.lowercased() == unnamedHarness
    }
}

extension SessionChatMode {
    /// Derives the chat mode for an older daemon that omits `chatMode` or sends an unknown value.
    public static func legacy(harness: String?, acceptsTypedChat: Bool?) -> SessionChatMode {
        if LegacyComposer.isAlwaysReadOnly(harness) { return .readOnly }
        if LegacyComposer.sendsStructured(harness) { return acceptsTypedChat == false ? .readOnly : .structured }
        if LegacyComposer.hasChatWriter(harness) { return acceptsTypedChat == false ? .readOnly : .ptyGuarded }
        return acceptsTypedChat == true ? .ptyGuarded : .readOnly
    }
}

extension DiscoverableSession {
    /// Compatibility check for legacy typed chat. Codex readiness requires a verified structured attachment.
    public static func supportsNativeChat(harness: String?, hasWriter: Bool = true) -> Bool {
        hasWriter && !LegacyComposer.sendsStructured(harness)
    }

    /// The fallback for a daemon that omits `acceptsTypedChat`.
    public static func legacyHarnessHasChatWriter(_ harness: String?) -> Bool {
        LegacyComposer.hasChatWriter(harness)
    }
}

extension MachineStore {
    /// A current Hello can identify Codex before the same session's list row does.
    public func nativeChatHarness(machineID: String, session: DiscoverableSession) -> String? {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        return nativeChatHarness(for: key, listedHarness: session.harness)
    }

    private func nativeChatHarness(for key: MachineSessionKey, listedHarness: String?) -> String? {
        if let endpoint = routeBySession[key] {
            if structuredChatRoutes[endpoint]?.attachments[key.sessionID]?.harness == LegacyComposer.structuredHarness {
                return LegacyComposer.structuredHarness
            }
            if let hello = helloAcksByEndpoint[endpoint], hello.generation == connectionGenerations[endpoint],
               let sessionID = hello.sessionId, WireGuards.same(sessionID, key.sessionID),
               LegacyComposer.sendsStructured(hello.harness) {
                return hello.harness
            }
        }
        return listedHarness
    }

    private func isLiveConnectedRoute(_ endpoint: MachineEndpoint) -> Bool {
        guard connections[endpoint] != nil, let generation = connectionGenerations[endpoint] else {
            return false
        }
        return connectedRoutes.contains(endpoint)
            || helloAcksByEndpoint[endpoint]?.generation == generation
    }

    private func resolvedChatMode(
        for key: MachineSessionKey,
        session: DiscoverableSession,
        machine: MachineState?
    ) -> SessionChatMode {
        let harness = nativeChatHarness(for: key, listedHarness: session.harness)?.lowercased()
        let route = routeBySession[key]
        let liveHello: EndpointHelloRecord? = route.flatMap { route in
            guard connections[route] != nil, let generation = connectionGenerations[route],
                  let hello = helloAcksByEndpoint[route], hello.generation == generation,
                  let sid = hello.sessionId, WireGuards.same(sid, key.sessionID) else { return nil }
            return hello
        }
        let structuredEndpoint = machine.flatMap { composerEndpoint(for: key, machine: $0) }
        let liveStructuredState: StructuredChatRouteState? = structuredEndpoint.flatMap { endpoint in
            guard let machine, connections[endpoint] != nil, let generation = connectionGenerations[endpoint],
                  let state = structuredChatRoutes[endpoint],
                  state.lifetime == machine.pairingLifetime,
                  state.connection == generation else { return nil }
            return state
        }
        let childAttachment = liveStructuredState?.attachments[key.sessionID]
        let explicitMode = session.chatMode ?? childAttachment?.chatMode ?? liveHello?.chatMode
        if LegacyComposer.isAlwaysReadOnly(harness) { return .readOnly }
        return explicitMode
            ?? SessionChatMode.legacy(harness: harness, acceptsTypedChat: session.acceptsTypedChat)
    }

    public func composerReadiness(machineID: String, session: DiscoverableSession) -> UnifiedComposerReadiness {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        let harness = nativeChatHarness(for: key, listedHarness: session.harness)?.lowercased()
        let machine = machine(withIdentifier: machineID)
        let route = routeBySession[key]
        let liveHello: EndpointHelloRecord? = route.flatMap { route in
            guard connections[route] != nil, let generation = connectionGenerations[route],
                  let hello = helloAcksByEndpoint[route], hello.generation == generation,
                  let sid = hello.sessionId, WireGuards.same(sid, key.sessionID) else { return nil }
            return hello
        }
        let structuredEndpoint = machine.flatMap { composerEndpoint(for: key, machine: $0) }
        let liveStructuredState: StructuredChatRouteState? = structuredEndpoint.flatMap { endpoint in
            guard let machine, connections[endpoint] != nil, let generation = connectionGenerations[endpoint],
                  let state = structuredChatRoutes[endpoint],
                  state.lifetime == machine.pairingLifetime,
                  state.connection == generation else { return nil }
            return state
        }
        let childAttachment = liveStructuredState?.attachments[key.sessionID]
        let mode = resolvedChatMode(for: key, session: session, machine: machine)
        let routeMode: ComposerRouteMode
        if let route {
            routeMode = route.relayPin != nil ? .relay : .direct
        } else if let machine {
            routeMode = machine.endpoint.relayPin != nil ? .relay : .direct
        } else {
            routeMode = .offline
        }
        let connectionState: ComposerConnectionState
        if let machine {
            switch machine.status {
            case .connecting:
                connectionState = .connecting
            case .connected:
                if let route {
                    if isLiveConnectedRoute(route) {
                        connectionState = .connected
                    } else if connections[route] != nil, connectionGenerations[route] != nil,
                              !failedDirectRoutes.contains(route), !failedChildConnections.contains(route) {
                        connectionState = .connecting
                    } else {
                        connectionState = .offline
                    }
                } else if machine.endpoint.relayPin != nil
                    || session.wsPort == nil
                    || session.wsPort == machine.endpoint.port {
                    connectionState = isLiveConnectedRoute(machine.endpoint) ? .connected : .offline
                } else if let port = session.wsPort {
                    let child = machine.endpoint.sessionChild(port: port)
                    if isLiveConnectedRoute(child) {
                        connectionState = .connected
                    } else if connections[child] != nil, connectionGenerations[child] != nil,
                              !failedChildConnections.contains(child) {
                        connectionState = .connecting
                    } else {
                        connectionState = .offline
                    }
                } else {
                    connectionState = .offline
                }
            default:
                connectionState = .offline
            }
        } else {
            connectionState = .offline
        }
        let isQueued = liveHello?.attachState == "queued" || childAttachment?.attachState == "queued"
        let structuredState = mode == .structured
            ? structuredChatComposerState(machineID: machineID, session: session)
            : nil
        return UnifiedComposerReadiness.project(
            chatMode: mode,
            routeMode: routeMode,
            harness: harness,
            connectionState: connectionState,
            isLiveSession: session.source == "daemon",
            isQueued: isQueued,
            acceptsTypedChat: session.acceptsTypedChat,
            structuredState: structuredState
        )
    }

    public func structuredChatComposerState(machineID: String, session: DiscoverableSession) -> StructuredChatComposerState? {
        let key = sessionKey(machineID: machineID, sessionID: session.sessionId)
        guard LegacyComposer.sendsStructured(nativeChatHarness(for: key, listedHarness: session.harness)) else { return nil }
        guard session.source == "daemon", session.canAttach != false,
              let machine = machine(withIdentifier: machineID) else { return .unavailable }
        guard let route = composerEndpoint(for: key, machine: machine) else {
            return machine.status == .connecting ? .connecting : .unavailable
        }
        if structuredChatReconnects[route]?.lifetime == machine.pairingLifetime { return .connecting }
        if blockedStructuredChat[route] == machine.pairingLifetime { return .needsReconnect }
        guard let state = structuredChatRoutes[route], state.lifetime == machine.pairingLifetime,
              state.connection == connectionGenerations[route] else {
            if machine.status == .connecting || (connections[route] != nil && helloAcksByEndpoint[route] == nil
                && !failedChildConnections.contains(route) && machine.status == .connected) { return .connecting }
            return .unavailable
        }
        if state.controller.blocked { return .needsReconnect }
        if state.controller.isSubmitting { return .submitting }
        guard let attachment = state.attachments[key.sessionID] else {
            if route.relayPin != nil, !state.unavailableChildren.contains(key.sessionID) { return .connecting }
            return .unavailable
        }
        guard attachment.supportsChat, state.controller.sequenceRefusal(for: key.sessionID) == nil else { return .unavailable }
        if attachment.threadID == nil { return .waitingForThread }
        return structuredChatContext(for: key, on: route) == nil ? .unavailable : .ready
    }

    func structuredChatContext(for key: MachineSessionKey, on endpoint: MachineEndpoint) -> StructuredChatController.Context? {
        guard routeBySession[key] == endpoint, let machine = machine(withIdentifier: key.machineID),
              machine.status == .connected, let state = structuredChatRoutes[endpoint],
              state.connection == connectionGenerations[endpoint], state.lifetime == machine.pairingLifetime,
              let session = machine.sessions.first(where: { $0.sessionId == key.sessionID }),
              session.source == "daemon", session.canAttach != false,
              resolvedChatMode(for: key, session: session, machine: machine) == .structured,
              let threadID = state.attachments[key.sessionID]?.boundThread else { return nil }
        return .init(generation: state.controller.generation, sessionID: key.sessionID, threadID: threadID)
    }

    public func structuredChatTransportID(machineID: String, sessionID: String) -> UUID? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID), machine.endpoint.relayPin != nil,
              let endpoint = composerEndpoint(for: key, machine: machine),
              let state = structuredChatRoutes[endpoint], state.lifetime == machine.pairingLifetime,
              state.connection == connectionGenerations[endpoint] else { return nil }
        return state.controller.generation
    }

    /// Relay attachment is a metadata-only Hello on the already admitted machine channel.
    public func prepareStructuredChat(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { $0.sessionId == sessionID }),
              session.source == "daemon", session.canAttach != false,
              nativeChatHarness(machineID: machineID, session: session) == LegacyComposer.structuredHarness,
              let route = composerEndpoint(for: key, machine: machine), route.relayPin != nil,
              let connection = connections[route], let state = structuredChatRoutes[route],
              state.connection == connectionGenerations[route], state.lifetime == machine.pairingLifetime,
              blockedStructuredChat[route] != machine.pairingLifetime, !state.controller.blocked,
              state.attachments[sessionID]?.attached != true, !state.requestedChildren.contains(sessionID) else { return }
        structuredChatRoutes[route]?.requestedChildren.insert(sessionID)
        structuredChatRoutes[route]?.unavailableChildren.remove(sessionID)
        let socket = state.controller.generation
        Task { [weak self] in
            guard await !connection.attachRelayStructuredChat(sessionID: sessionID, generation: socket),
                  let self, self.structuredChatRoutes[route]?.controller.generation == socket else { return }
            self.structuredChatRoutes[route]?.unavailableChildren.insert(sessionID)
        }
    }

    public func reconnectStructuredChat(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let session = machine.sessions.first(where: { $0.sessionId == sessionID }),
              structuredChatComposerState(machineID: machineID, session: session) == .needsReconnect,
              let route = composerEndpoint(for: key, machine: machine),
              let connection = connections[route], let generation = connectionGenerations[route],
              structuredChatReconnects[route] == nil else { return }
        let attempt = StructuredChatReconnect(lifetime: machine.pairingLifetime, connection: generation,
                                             sessionID: sessionID)
        structuredChatReconnects[route] = attempt
        blockedStructuredChat[route] = attempt.lifetime
        Task { [weak self] in
            await connection.stop()
            guard let self, self.connectionIsCurrent(route, generation: generation),
                  self.connections[route] === connection, self.structuredChatReconnects[route]?.id == attempt.id else { return }
            await connection.startIf(structuredChatReconnect: attempt.id) { [weak self] in
                await self?.connectionIsCurrent(route, generation: generation) == true
            }
            do { try await Task.sleep(for: .seconds(35)) } catch { return }
            if self.structuredChatReconnects[route]?.id == attempt.id {
                self.structuredChatReconnects[route] = nil
            }
        }
    }

    func loseStructuredChatTransport(_ endpoint: MachineEndpoint, blockIfUsed: Bool = false) {
        guard let state = structuredChatRoutes.removeValue(forKey: endpoint) else { return }
        state.controller.transportLost(blockIfUsed: blockIfUsed)
        if state.controller.blocked { blockedStructuredChat[endpoint] = state.lifetime }
    }

    func revalidateStructuredChat(on endpoint: MachineEndpoint, machineID: String) {
        guard let state = structuredChatRoutes[endpoint], let sessionID = state.controller.pendingSessionID else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        state.controller.updateContext(structuredChatContext(for: key, on: endpoint), sessionID: sessionID)
    }

    private func sendStructuredChat(_ content: String, key: MachineSessionKey, machine: MachineState) -> Bool {
        if let listed = machine.sessions.first(where: { WireGuards.same($0.sessionId, key.sessionID) }),
           resolvedChatMode(for: key, session: listed, machine: machine) != .structured {
            setTransientOperationError("This session cannot accept chat on its current connection. Your draft is still here.")
            return false
        }
        guard let endpoint = routeBySession[key], let connection = connections[endpoint],
              let state = structuredChatRoutes[endpoint], blockedStructuredChat[endpoint] != machine.pairingLifetime,
              structuredChatReconnects[endpoint] == nil else {
            setTransientOperationError("Codex chat is unavailable on this connection. Your draft is still here.")
            return false
        }
        let scope = ensureOutgoingScope(for: machine)
        let groupID = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let socket = state.controller.generation
        let origin = OutgoingOrigin(endpoint: endpoint, connection: state.connection, socket: socket)
        var requestID: String?
        let priorityActive = beginChatMediaPriority(for: endpoint)
        let refusal = state.controller.submit(content, in: structuredChatContext(for: key, on: endpoint),
                                               timeout: structuredChatTimeout) { request in
            requestID = request.header.id
            return trackOutgoing(key: key, id: request.header.id, content: request.content, origin: origin,
                                 scope: scope, relayAwaitsAcceptance: false, delivery: .structuredPending)
        } send: { [weak self] submission in
            let result = await connection.sendStructuredChat(submission, generation: socket)
            await self?.endChatMediaPriority(for: endpoint, active: priorityActive)
            if result == .deviceKeyUnproven {
                await self?.refuseStructuredChat(submission.request.header.id, in: groupID, origin: origin, .deviceKeyUnproven)
            }
            return result
        } settled: { [weak self] outcome in
            guard let requestID else { return }
            self?.outgoingByGroup[groupID]?.settleStructured(id: requestID, origin: origin, outcome: outcome)
            if case .accepted = outcome { self?.reconcileAcceptedOutgoing(for: key) }
        }
        if let refusal {
            endChatMediaPriority(for: endpoint, active: priorityActive)
            let reason = switch refusal {
            case .malformed: "Enter nonblank Codex chat text of at most 16 KiB without null characters."
            case .busy: "A Codex message is still awaiting a result."
            case .sequence: "The Codex chat sequence is exhausted."
            default: "Codex chat cannot send on this attachment."
            }
            setTransientOperationError("\(reason) Your draft is still here.")
            return false
        }
        return true
    }

    /// Nothing was written. The row says why and keeps the message, which has left the draft.
    private func refuseStructuredChat(_ id: String, in group: OutgoingGroupID, origin: OutgoingOrigin, _ notice: ComposerNotice) {
        outgoingByGroup[group]?.refuseStructured(id: id, origin: origin, notice)
        latestOperationError = notice.sentence
    }

    /// The v0.9.7 way in: `user_input` or `chat_submit_request`, by the harness. Never called for a
    /// session whose daemon, and hub on the relay, speak the composer contract.
    func sendLegacyChat(_ intent: SessionSendIntent, machine: MachineState, claudeSessionId: String?) async -> Bool {
        let key = intent.key, content = intent.text
        // The text never goes out without the image that is on its draft, unless a person removes that.
        guard imageAttachments[key]?.holdsText != true else {
            setTransientOperationError(ComposerCopy.removeImage)
            return false
        }
        // An image that Claude's own draft holds goes out with any text. So it must be there exactly as it
        // was at the tap, and an image that was on the draft then must still be the same one.
        let image = attachedImage(for: key), inserted = image.state.canSendImageOnly
        if inserted || intent.image.state.canSendImageOnly || intent.image.isOnDraft,
           image.uploadID != intent.image.uploadID || inserted != intent.image.state.canSendImageOnly {
            setTransientOperationError(ComposerNotice.refused(.attachmentUnavailable).sentence)
            return refuseToSend(intent, .refused(.attachmentUnavailable))
        }
        let sessionId = key.sessionID
        let listed = machine.sessions.first { WireGuards.same($0.sessionId, key.sessionID) }
        if let listed {
            let readiness = composerReadiness(machineID: machine.id, session: listed)
            switch readiness.chatMode {
            case .readOnly:
                setTransientOperationError("This session cannot accept chat on its current connection. Your draft is still here.")
                return false
            case .structured:
                return sendStructuredChat(content, key: key, machine: machine)
            case .ptyGuarded:
                break
            }
        } else if LegacyComposer.sendsStructured(nativeChatHarness(for: key, listedHarness: nil)) {
            return sendStructuredChat(content, key: key, machine: machine)
        }
        guard let endpoint = routeBySession[key], let generation = connectionGenerations[endpoint],
              let connection = connections[endpoint], let chat = await connection.chatOrigin(for: sessionId),
              connectionGenerations[endpoint] == generation, connections[endpoint] === connection,
              routeBySession[key] == endpoint, let current = self.machine(withIdentifier: key.machineID) else {
            latestOperationError = "Cannot send message: this session is unavailable."
            return false
        }
        let currentSession = current.sessions.first { WireGuards.same($0.sessionId, key.sessionID) }
        let currentHarness = nativeChatHarness(for: key, listedHarness: currentSession?.harness)
        guard !LegacyComposer.sendsStructured(currentHarness),
              currentSession.map({
                  let readiness = composerReadiness(machineID: current.id, session: $0)
                  return readiness.chatMode == .ptyGuarded && readiness.isReady
              }) ?? (currentHarness == nil) else {
            setTransientOperationError("This session cannot accept chat on its current connection. Your draft is still here.")
            return false
        }
        let scope = ensureOutgoingScope(for: current)
        let groupID = OutgoingGroupID(profile: scope, sessionID: key.sessionID)
        let origin = OutgoingOrigin(endpoint: endpoint, connection: generation, socket: chat.socket)
        let messageID = UUID().uuidString.lowercased()
        let isEmptyImageOnly = content.isEmpty
        let claim = claimInsertedImageDraftForSend(
            machineID: machine.id,
            sessionID: sessionId,
            messageID: messageID,
            origin: origin,
            contentIsEmpty: isEmptyImageOnly,
            requestedClaudeSessionId: claudeSessionId
        )
        let effectiveClaudeSessionID: String?
        let imageSendPermit: RemiConnection.ImageSendPermit?
        switch claim {
        case .blocked(let reason):
            latestOperationError = reason
            return false
        case .notApplicable:
            effectiveClaudeSessionID = claudeSessionId
            imageSendPermit = nil
        case .claimed(let permit, let bindingID):
            effectiveClaudeSessionID = bindingID
            imageSendPermit = permit
        }
        let message = UserInputMessage(
            id: messageID,
            timestamp: Date().ISO8601Format(),
            sessionId: sessionId,
            content: content,
            claudeSessionId: effectiveClaudeSessionID
        )
        let displayContent = isEmptyImageOnly ? "[Image draft]" : content
        guard trackOutgoing(key: key, id: message.id, content: displayContent, origin: origin, scope: scope,
                            relayAwaitsAcceptance: endpoint.relayPin == nil ? nil : chat.relayAwaitsAcceptance) else {
            finishImageDraftSend(machineID: machine.id, sessionID: sessionId, messageID: message.id, result: .notInvoked)
            latestOperationError = Self.outgoingCapacityMessage
            return false
        }
        // The transport fences the actual invocation to this concrete socket, including a
        // queued relay send, and for claimed image drafts also enforces the revocable permit,
        // direct WSS Claude child binding, and expiry right before the socket write. Returning
        // true transfers draft ownership to this retained row; it is not an acceptance claim and
        // never triggers a retry.
        let priorityActive = beginChatMediaPriority(for: endpoint)
        defer { endChatMediaPriority(for: endpoint, active: priorityActive) }
        let sendResult = await connection.sendChat(message, origin: chat.socket, imageSendPermit: imageSendPermit)
        finishImageDraftSend(machineID: machine.id, sessionID: sessionId, messageID: message.id, result: sendResult)
        return recordOutgoingSendResult(sendResult, groupID: groupID, messageID: message.id, origin: origin)
    }
}
