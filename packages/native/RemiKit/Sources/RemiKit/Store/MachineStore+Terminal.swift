import Foundation

/// What Terminal shows in its place.
public enum TerminalPane: Sendable, Equatable {
    case opening
    /// `staleSince` is the time of the last answer while the connection is coming back, nil while live.
    case picture(SessionTerminalSnapshot, staleSince: Date?)
    case reason(TerminalReason)
}

/// Everything about one look at a session's terminal that is not in its `TerminalViewController`.
struct TerminalWatch: Equatable {
    var viewers: Set<UUID> = []
    /// Where the present view was opened. Another connection, route or conversation is another view.
    var route: TerminalRoute.ID?
    /// The signed admission that the view was opened with; checked again before each frame.
    var admission: SecureDirectAdmission?
    /// So that a late failure of an old view does not end a new one.
    var epoch = UUID()
    /// A refusal or a timeout on this route. It stays until the route changes or the person tries again.
    var issue: TerminalReason?
    var waitingSince: TimeInterval?
    var waitingFor: TerminalReason?
    var mayOpenAt: TimeInterval = 0
    var askedAgainAfterMalformed = false
    var lastPicture: SessionTerminalSnapshot?
    var lastAnswerAt = Date.distantPast
}

struct TerminalRoute {
    struct ID: Equatable {
        let endpoint: MachineEndpoint
        let connection: UUID
        /// The admitted relay channel; a direct route has its admission for that.
        let socket: UUID?
        let binding: AttachedBinding
    }
    let id: ID
    let connection: RemiConnection
    let admission: SecureDirectAdmission?
}

/// The terminal picture of a session (ADR 0047), for as long as someone looks at it.
///
/// **Route.** A picture travels over an admitted signed `wss://` connection or over the encrypted relay,
/// never over plain `ws://`. A computer with a `wss://` entry uses that. Otherwise it is the relay that
/// this device is paired with: the channel that chat already uses, or a `TerminalRelayLink` beside a
/// plain direct connection. Chat, its order and its drafts stay where they are either way.
///
/// **Lifetime.** `openTerminal` and `leaveTerminal` count who looks. The first one opens the view, the
/// last one closes it at once, and between them `tickPanes` keeps it going: it reads again, waits for a
/// connection to come back and opens a new view on it. Nothing is asked for while nobody looks.
///
/// **What is shown** is `terminalPane`: a picture, or one closed reason. The last picture stays for ten
/// seconds while a connection comes back. It goes at once when the authority, the route or the
/// conversation is another one. No picture is stored or logged.
extension MachineStore {
    public enum TerminalStart: Sendable, Equatable {
        case started
        /// The connection for it is on its way.
        case waiting
        case blocked(TerminalReason)
    }

    enum TerminalRouteResult {
        case ready(TerminalRoute)
        /// Not yet; the reason is what to say when it takes too long.
        case waiting(TerminalReason)
        case blocked(TerminalReason)
    }

    /// How long the last picture stays while a connection comes back.
    static let terminalPictureLife: TimeInterval = 10
    /// How long a connection may be on its way before its place says so.
    static let terminalPatience: TimeInterval = 15
    /// Neither of these two is a connection on its way: one comes with the conversation, the other in a
    /// moment or not at all.
    static func terminalPatience(for reason: TerminalReason) -> TimeInterval {
        reason == .notStarted || reason == .unavailable ? 2 : terminalPatience
    }
    /// How long the channel beside chat stays after the last look, so that going back and forth between
    /// Chat and Terminal opens no new one. No view is open on it, and nothing is asked.
    static let terminalLinkLinger: Duration = .seconds(20)
    /// The one viewer of a caller that has no windows to tell apart.
    public nonisolated static let soleTerminalViewer = UUID()

    // MARK: Looking

    /// What Terminal shows in its place. `opening` until the first look has got anywhere.
    public func terminalPane(machineID: String, sessionID: String) -> TerminalPane {
        terminalPanes[sessionKey(machineID: machineID, sessionID: sessionID)] ?? .opening
    }

    /// Someone looks at this session's terminal, or asks once more after a reason.
    @discardableResult
    public func openTerminal(machineID: String, sessionID: String, viewer: UUID = soleTerminalViewer) -> TerminalStart {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        var watch = terminalWatches[key] ?? TerminalWatch()
        watch.viewers.insert(viewer)
        if terminalViews[key]?.isActive != true {
            watch.issue = nil
            watch.askedAgainAfterMalformed = false
            watch.waitingSince = nil
            watch.mayOpenAt = 0
            if let link = terminalLinks[key.machineID] {
                if case .refused = link.phase { stopTerminalLink(key.machineID) }
                link.forgetUnreachable(sessionID)
            }
        }
        terminalWatches[key] = watch
        advanceTerminal(key)
        if case .blocked(let reason) = terminalRoute(key) { return .blocked(reason) }
        if let issue = terminalWatches[key]?.issue { return .blocked(issue) }
        return terminalViews[key]?.isActive == true ? .started : .waiting
    }

    /// This viewer looks away. The last one closes the view at once.
    public func leaveTerminal(machineID: String, sessionID: String, viewer: UUID = soleTerminalViewer) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var watch = terminalWatches[key], watch.viewers.remove(viewer) != nil else { return }
        terminalWatches[key] = watch
        guard watch.viewers.isEmpty else { return }
        terminalWatches[key]?.lastPicture = nil
        terminalPanes[key] = nil
        if var controller = terminalViews[key] {
            let actions = controller.handle(.leave, now: terminalClock(), date: Date())
            terminalViews[key] = controller
            sendTerminal(actions, for: key)
        }
        forgetSettledTerminal(key)
        closeUnusedTerminalLink(key.machineID)
    }

    func terminalView(machineID: String, sessionID: String) -> TerminalViewController? {
        terminalViews[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    func tickTerminals() {
        for key in Array(terminalWatches.keys) { advanceTerminal(key) }
    }

    /// One step: end what the present route no longer carries, open what is missing, read what is due.
    private func advanceTerminal(_ key: MachineSessionKey) {
        guard let watch = terminalWatches[key] else { return }
        defer { presentTerminal(key) }
        let now = terminalClock()
        switch terminalRoute(key) {
        case .blocked(let reason):
            // Only a lost connection leaves the picture; any other reason is about what it may show.
            endTerminalView(key, keepingPicture: reason == .offline)
        case .waiting(let reason):
            endTerminalView(key, keepingPicture: true)
            if watch.viewers.isEmpty { return }
            if watch.waitingSince == nil || watch.waitingFor != reason {
                terminalWatches[key]?.waitingSince = now
                terminalWatches[key]?.waitingFor = reason
            }
            prepareTerminalRoute(key)
        case .ready(let route):
            terminalWatches[key]?.waitingSince = nil
            if let old = watch.route, old != route.id {
                endTerminalView(key, keepingPicture: old.endpoint == route.id.endpoint && old.binding == route.id.binding)
            }
            guard var controller = terminalViews[key], !controller.isSettled else {
                openTerminalView(key, on: route, now: now)
                return
            }
            // A connection has one read at a time, whichever sessions it carries.
            let taken = terminalViews.contains { other, view in
                other != key && view.isReading && terminalWatches[other]?.route.map {
                    $0.connection == route.id.connection && $0.socket == route.id.socket
                } == true
            }
            let wasActive = controller.isActive
            let actions = controller.handle(taken ? .wait : .tick, now: now, date: Date())
            setTerminalView(key, controller)
            sendTerminal(actions, for: key)
            if wasActive, !controller.isActive { settleTerminalView(key, controller) }
        }
        if let last = terminalWatches[key]?.lastAnswerAt, terminalWatches[key]?.lastPicture != nil,
           !isTerminalLive(key), Date().timeIntervalSince(last) >= Self.terminalPictureLife {
            terminalWatches[key]?.lastPicture = nil
            // The view that is over holds the same picture.
            if terminalViews[key]?.isSettled == true { terminalViews[key] = nil }
        }
        forgetSettledTerminal(key)
    }

    private func openTerminalView(_ key: MachineSessionKey, on route: TerminalRoute, now: TimeInterval) {
        guard var watch = terminalWatches[key], !watch.viewers.isEmpty, watch.issue == nil, now >= watch.mayOpenAt else { return }
        var controller = TerminalViewController(sessionId: key.sessionID)
        let actions = controller.handle(.open, now: now, date: Date())
        watch.route = route.id
        watch.admission = route.admission
        watch.epoch = UUID()
        terminalWatches[key] = watch
        terminalViews[key] = controller
        sendTerminal(actions, for: key)
    }

    private func isTerminalLive(_ key: MachineSessionKey) -> Bool {
        guard case .open(_, .some) = terminalViews[key]?.state else { return false }
        return true
    }

    /// Published only when it changes, so that a read a second redraws nothing.
    private func presentTerminal(_ key: MachineSessionKey) {
        guard let watch = terminalWatches[key], !watch.viewers.isEmpty else { return }
        let pane: TerminalPane
        if let picture = watch.lastPicture {
            pane = .picture(picture, staleSince: isTerminalLive(key) ? nil : watch.lastAnswerAt)
        } else if let issue = watch.issue {
            pane = .reason(issue)
        } else {
            switch terminalRoute(key) {
            case .blocked(let reason): pane = .reason(reason)
            case .waiting(let reason):
                let waited = watch.waitingSince.map { terminalClock() - $0 } ?? 0
                pane = waited >= Self.terminalPatience(for: reason) ? .reason(reason) : .opening
            case .ready: pane = .opening
            }
        }
        if terminalPanes[key] != pane { terminalPanes[key] = pane }
    }

    private func setTerminalView(_ key: MachineSessionKey, _ controller: TerminalViewController) {
        if terminalViews[key] != controller { terminalViews[key] = controller }
    }

    // MARK: Endings

    /// The view ended by itself on a route that still stands.
    private func settleTerminalView(_ key: MachineSessionKey, _ controller: TerminalViewController) {
        guard var watch = terminalWatches[key] else { return }
        switch controller.state {
        case .opening, .open, .closed: return
        case .expired, .interrupted: watch.issue = .stopped
        case .refused(.malformed) where !watch.askedAgainAfterMalformed: watch.askedAgainAfterMalformed = true
        case .refused(let code):
            watch.lastPicture = nil
            switch code {
            case .malformed: watch.issue = .appOutdated
            case .busy: watch.issue = .busy
            case .expired: watch.issue = .stopped
            case .unsupportedScreen: watch.issue = .unsupportedScreen
            case .unavailable: watch.issue = .unavailable
            case .bindingChanged:
                watch.issue = .conversationChanged
                // The list names the conversation of now, and the view for it opens by itself.
                if let endpoint = routeBySession[key] { requestSessions(from: endpoint) }
            }
        }
        terminalWatches[key] = watch
    }

    /// The connection of the view is gone, or may not carry it any more. The host ends it with that.
    private func endTerminalView(_ key: MachineSessionKey, keepingPicture: Bool) {
        guard var watch = terminalWatches[key] else { return }
        if watch.route != nil {
            paneSendTails.removeValue(forKey: key)?.cancel()
            terminalViews[key]?.markDisconnected()
            watch.route = nil
            watch.admission = nil
            watch.epoch = UUID()
            watch.issue = nil
            watch.askedAgainAfterMalformed = false
        }
        if !keepingPicture {
            watch.lastPicture = nil
            terminalViews[key] = nil
        }
        terminalWatches[key] = watch
    }

    /// The authority behind these views is gone: their pictures go now. A look goes on, and says why.
    func retireTerminalViews(where predicate: (MachineSessionKey) -> Bool) {
        for key in Set(terminalViews.keys).union(terminalWatches.keys) where predicate(key) {
            terminalViews[key] = nil
            paneSendTails.removeValue(forKey: key)?.cancel()
            guard var watch = terminalWatches[key] else { continue }
            guard !watch.viewers.isEmpty else {
                terminalWatches[key] = nil
                continue
            }
            watch = TerminalWatch(viewers: watch.viewers)
            terminalWatches[key] = watch
            terminalPanes[key] = .opening
        }
    }

    /// Everything about one computer's terminals: its trust or its routes are decided anew.
    func endTerminals(of machineID: String) {
        retireTerminalViews { $0.machineID == machineID }
        stopTerminalLink(machineID)
    }

    /// The same for the views that one of these connections carries.
    func retireTerminalViews(on endpoints: Set<MachineEndpoint>) {
        retireTerminalViews { key in terminalWatches[key]?.route.map { endpoints.contains($0.endpoint) } == true }
    }

    /// A connection of the store went away. Its views end, and their last picture stays for a moment.
    func terminalConnectionLost(_ endpoint: MachineEndpoint) {
        for (key, watch) in terminalWatches where watch.route?.endpoint == endpoint
            && terminalLinks[key.machineID]?.id != watch.route?.connection {
            endTerminalView(key, keepingPicture: true)
            presentTerminal(key)
            forgetSettledTerminal(key)
        }
    }

    /// Something was heard that a view depends on.
    func terminalFactsChanged(_ key: MachineSessionKey) {
        if terminalWatches[key] != nil { advanceTerminal(key) }
    }

    private func forgetSettledTerminal(_ key: MachineSessionKey) {
        guard terminalWatches[key]?.viewers.isEmpty == true, terminalViews[key]?.isSettled != false else { return }
        terminalWatches[key] = nil
    }

    /// The app goes to the background or stops. Returns the channels that are left to close.
    func retireAllTerminals() -> [RemiConnection] {
        let connections = terminalLinks.values.compactMap(\.connection)
        for machineID in Array(terminalLinks.keys) { stopTerminalLink(machineID) }
        for task in paneSendTails.values { task.cancel() }
        paneSendTails.removeAll()
        terminalViews.removeAll()
        terminalWatches.removeAll()
        terminalPanes.removeAll()
        return connections
    }

    // MARK: The way

    /// Where a picture of this session can travel now. It changes nothing.
    func terminalRoute(_ key: MachineSessionKey) -> TerminalRouteResult {
        guard running, let machine = machine(withIdentifier: key.machineID) else { return .blocked(.offline) }
        switch machine.status {
        case .connected: break
        case .connecting: return .waiting(.offline)
        case .disconnected, .unavailable: return .blocked(.offline)
        case .waitingForApproval, .waitingForRelayConfirmation: return .blocked(.approval)
        }
        guard machine.sessions.contains(where: { $0.sessionId == key.sessionID && $0.source == "daemon" }) else {
            // Its own connection can be there before the list that names it.
            let isListed = machine.sessions.contains { $0.sessionId == key.sessionID }
            return machine.hasLoadedSessions && (isListed || routeBySession[key] == nil)
                ? .blocked(.sessionEnded) : .waiting(.sessionUnreachable)
        }
        let result = machine.isSecureProfile ? secureTerminalRoute(key, machine) : relayTerminalRoute(key, machine)
        // The view stays bound to the exact sockets and key that it was opened with.
        if case .ready = result, let admission = terminalWatches[key]?.admission,
           revalidateSecureDirectAdmission(admission) != nil { return .blocked(.identityChanged) }
        return result
    }

    private func secureTerminalRoute(_ key: MachineSessionKey, _ machine: MachineState) -> TerminalRouteResult {
        guard let endpoint = routeBySession[key], let connection = connections[endpoint],
              let generation = connectionGenerations[endpoint],
              let hello = helloAcksByEndpoint[endpoint], hello.generation == generation
        else { return .waiting(.sessionUnreachable) }
        guard paneTransportPolicy.reason(for: endpoint, needs: .terminalView) == nil else { return .blocked(.needsEncryption) }
        guard let named = hello.sessionId, WireGuards.same(named, key.sessionID) else { return .blocked(.identityChanged) }
        if let reason = Self.terminalReason(of: hello.ack, unavailable: hello.terminalUnavailable) { return .blocked(reason) }
        guard let binding = attachedBinding(of: machine, sessionID: key.sessionID) else { return .waiting(.notStarted) }
        guard Self.offersTerminal(hello.ack) else { return .waiting(.unavailable) }
        let admission: SecureDirectAdmission
        switch secureDirectAdmission(machineID: machine.id, sessionID: key.sessionID) {
        case .success(let admitted): admission = admitted
        case .failure: return .blocked(.identityChanged)
        }
        // The list and the session's own ack can be one message apart.
        guard hello.harness.map({ WireGuards.same($0, binding.harness.rawValue) }) ?? true,
              hello.harnessSessionId.map({ WireGuards.same($0, binding.harnessSessionId) }) ?? true
        else { return .waiting(.sessionUnreachable) }
        return .ready(TerminalRoute(id: .init(endpoint: endpoint, connection: generation, socket: nil, binding: binding),
                                    connection: connection, admission: admission))
    }

    private func relayTerminalRoute(_ key: MachineSessionKey, _ machine: MachineState) -> TerminalRouteResult {
        let chatIsOnRelay = machine.endpoint.relayPin != nil
        // The computer says the same on every connection, so nothing has to be opened to hear it.
        guard let hub = machine.helloAck else { return .waiting(.offline) }
        // A session daemon without a hub has no relay either.
        guard helloAcksByEndpoint[machine.endpoint]?.isSessionlessHub != false else { return .blocked(.unavailable) }
        if let reason = Self.outdated(hub, needs: .terminalViewRelay) { return .blocked(reason) }
        if !chatIsOnRelay, let child = routeBySession[key], let hello = helloAcksByEndpoint[child],
           hello.generation == connectionGenerations[child], let reason = hello.terminalUnavailable {
            return .blocked(TerminalReason(reason))
        }
        guard let relay = chatIsOnRelay ? machine.endpoint : pairedRelay(of: machine) else { return .blocked(.needsEncryption) }
        guard machine.connectionPreference.permits(relay) else { return .blocked(.relayNotAllowed) }
        guard paneTransportPolicy.reason(for: relay, needs: .terminalView) == nil else { return .blocked(.needsEncryption) }

        let connection: RemiConnection, generation: UUID, socket: UUID
        let child: ComposerAttachment?, isUnreachable: Bool
        if chatIsOnRelay {
            guard let current = connections[relay], let route = currentComposerRoute(relay, machine: machine) else {
                return .waiting(.offline)
            }
            (connection, generation, socket) = (current, route.connection, route.controller.socket)
            (child, isUnreachable) = (route.attachments[key.sessionID], route.unreachable.contains(key.sessionID))
        } else {
            guard let link = terminalLinks[machine.id], isCurrent(link, of: machine, relay: relay) else {
                return .waiting(.relayUnreachable)
            }
            switch link.phase {
            case .connecting, .stopped: return .waiting(.relayUnreachable)
            case .refused(let reason): return .blocked(reason)
            case .admitted(let admitted, let hub):
                if let reason = Self.outdated(hub, needs: .terminalViewRelay) { return .blocked(reason) }
                (connection, generation, socket) = (link.connection, link.id, admitted)
                (child, isUnreachable) = (link.children[key.sessionID], link.unreachable.contains(key.sessionID))
            }
        }
        guard let child else { return isUnreachable ? .blocked(.sessionUnreachable) : .waiting(.sessionUnreachable) }
        guard child.isAttached else { return .blocked(.sessionUnreachable) }
        if let reason = Self.terminalReason(of: child.ack, unavailable: child.terminalUnavailable) { return .blocked(reason) }
        guard let binding = attachedBinding(of: machine, sessionID: key.sessionID) else { return .waiting(.notStarted) }
        guard Self.offersTerminal(child.ack) else { return .waiting(.unavailable) }
        guard let own = child.binding, WireGuards.same(own.harness, binding.harness.rawValue),
              own.harnessSessionID.map({ WireGuards.same($0, binding.harnessSessionId) }) == true
        else { return .waiting(.sessionUnreachable) }
        return .ready(TerminalRoute(id: .init(endpoint: relay, connection: generation, socket: socket, binding: binding),
                                    connection: connection, admission: nil))
    }

    /// The enrolled relay route of a computer whose chat runs elsewhere, under the same machine key.
    private func pairedRelay(of machine: MachineState) -> MachineEndpoint? {
        machine.routes.first { route in
            guard let pin = route.relayPin, !pendingRelayIDs.contains(route.id),
                  let key = try? RelayCrypto.unb64(pin.machinePublicKey) else { return false }
            return machine.durableMachinePublicKey.flatMap { try? RelayCrypto.unb64($0) } == key
        }
    }

    private static func outdated(_ ack: HubSupportAck, needs capability: HubCapability) -> TerminalReason? {
        guard case .unsupported(let reason, _, _) = HubSupport.check(ack, needs: [capability]) else { return nil }
        if reason == .protocolVersion, case .number(let theirs) = ack.protocolVersion,
           theirs > Double(ProtocolVersion.current) { return .appOutdated }
        return .machineOutdated
    }

    private static func offersTerminal(_ ack: HubSupportAck) -> Bool { outdated(ack, needs: .terminalView) == nil }

    /// Why this session's own ack offers no terminal. Only what it says itself is named. Without a word it
    /// may still come: a session offers its terminal once its conversation has a name, a moment after that.
    private static func terminalReason(of ack: HubSupportAck, unavailable: TerminalUnavailable?) -> TerminalReason? {
        guard !offersTerminal(ack) else { return nil }
        if let unavailable { return TerminalReason(unavailable) }
        guard case .number(let version) = ack.protocolVersion else { return .sessionOutdated }
        return version == Double(ProtocolVersion.current) ? nil : outdated(ack, needs: .terminalView)
    }

    // MARK: The channel beside chat

    private func prepareTerminalRoute(_ key: MachineSessionKey) {
        guard let machine = machine(withIdentifier: key.machineID), machine.status == .connected, !machine.isSecureProfile else { return }
        if machine.endpoint.relayPin != nil {
            prepareComposer(machineID: machine.id, sessionID: key.sessionID)
            return
        }
        guard let relay = pairedRelay(of: machine), machine.connectionPreference.permits(relay) else { return }
        if let link = terminalLinks[machine.id], isCurrent(link, of: machine, relay: relay), link.phase != .stopped {
            link.attach(key.sessionID)
        } else {
            startTerminalLink(machine, relay: relay)
        }
    }

    private func isCurrent(_ link: TerminalRelayLink, of machine: MachineState, relay: MachineEndpoint) -> Bool {
        link.lifetime == machine.pairingLifetime && link.relay == relay
    }

    /// One attempt a second at most. The connection itself waits longer after each failure.
    private func startTerminalLink(_ machine: MachineState, relay: MachineEndpoint) {
        let now = terminalClock(), machineID = machine.id
        guard now >= terminalLinkMayStartAt[machineID] ?? 0, let pin = relay.relayPin, let url = relay.webSocketURL,
              let key = brokerKey(relay), let room = try? RelayCrypto.room(RelayCrypto.unb64(pin.machinePublicKey)),
              !suspendedRelayRooms.contains(room) else { return }
        stopTerminalLink(machineID)
        terminalLinkMayStartAt[machineID] = now + 1
        let link = TerminalRelayLink(
            relay: relay, lifetime: machine.pairingLifetime,
            configuration: .terminalPictures(over: pin, url: url, clientVersion: clientVersion, clientId: clientId,
                                             expectedMachineID: machine.durableMachineID),
            identity: identity,
            changed: { [weak self] in self?.terminalLinkChanged($0, machineID: machineID) },
            received: { [weak self] in self?.receiveTerminalView($1, on: $0.relay, connection: $0.id, machineID: machineID) })
        terminalLinks[machineID] = link
        #if DEBUG
        if ownedSuppressConnectionStart { return }
        let session = ownedTestSession
        #endif
        Task { [weak self] in
            #if DEBUG
            if let session { try? await link.connection.useOwnedTestSession(session) }
            #endif
            guard let self, self.terminalLinks[machineID] === link else { return }
            // The device has one channel to a computer. Whoever needs it next closes this one first.
            let id = link.id
            let started = RelayChannelBroker.shared.adopt(key: key, id: id, connection: link.connection,
                current: { [weak self] in await self?.terminalLinks[machineID]?.id == id }, resume: {})
            if started == nil { self.terminalLinks[machineID] = nil }
        }
    }

    private func terminalLinkChanged(_ link: TerminalRelayLink, machineID: String) {
        guard terminalLinks[machineID] === link else { return }
        if link.phase == .stopped { terminalLinks[machineID] = nil }
        for key in Array(terminalWatches.keys) where key.machineID == machineID { advanceTerminal(key) }
    }

    func stopTerminalLink(_ machineID: String) {
        guard let link = terminalLinks.removeValue(forKey: machineID) else { return }
        link.closing?.cancel()
        if let key = brokerKey(link.relay) { RelayChannelBroker.shared.retire(key: key, id: link.id) }
        if let connection = link.connection { Task { await connection.stop() } }
    }

    private func closeUnusedTerminalLink(_ machineID: String) {
        guard let link = terminalLinks[machineID] else { return }
        link.closing?.cancel()
        link.closing = Task { [weak self, weak link] in
            do { try await Task.sleep(for: Self.terminalLinkLinger) } catch { return }
            guard let self, let link, self.terminalLinks[machineID] === link,
                  !self.terminalWatches.contains(where: { $0.key.machineID == machineID && !$0.value.viewers.isEmpty })
            else { return }
            self.stopTerminalLink(machineID)
        }
    }

    // MARK: Frames

    private func sendTerminal(_ actions: [TerminalViewController.Action], for key: MachineSessionKey) {
        guard !actions.isEmpty else { return }
        // Decided again for each frame: only the connection that the view was opened on may carry it.
        guard let watch = terminalWatches[key], case .ready(let route) = terminalRoute(key), route.id == watch.route else {
            endTerminalView(key, keepingPicture: true)
            return
        }
        let stamp = WireTimestamp.string()
        var frames: [String] = []
        for action in actions {
            let message: TerminalViewMessage = switch action {
            case .open(let id):
                .open(SessionTerminalOpen(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                          binding: route.id.binding))
            case .read(let id, let viewId, let after):
                .read(SessionTerminalRead(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                          viewId: viewId, afterRevision: after))
            case .close(let id, let viewId):
                .close(SessionTerminalClose(header: WireHeader(id: id, timestamp: stamp, sessionId: key.sessionID),
                                            viewId: viewId))
            }
            guard let frame = try? message.encodedFrame() else { return failTerminal(key, epoch: watch.epoch) }
            frames.append(frame)
        }
        if let paneFrameSender {
            for frame in frames { paneFrameSender(frame) }
            return
        }
        let policy = paneTransportPolicy, connection = route.connection, epoch = watch.epoch, prior = paneSendTails[key]
        paneSendTails[key] = Task { [weak self] in
            await prior?.value
            for frame in frames {
                guard !Task.isCancelled else { return }
                do { try await connection.sendEncodedFrame(frame, policy: policy) } catch {
                    if !Task.isCancelled { self?.failTerminal(key, epoch: epoch) }
                    return
                }
            }
        }
    }

    /// A frame did not go out, so its connection is failing. The next one starts with a new view.
    private func failTerminal(_ key: MachineSessionKey, epoch: UUID) {
        guard terminalWatches[key]?.epoch == epoch, var controller = terminalViews[key] else { return }
        controller.interrupt()
        setTerminalView(key, controller)
        terminalWatches[key]?.mayOpenAt = terminalClock() + 1
        forgetSettledTerminal(key)
        presentTerminal(key)
    }

    func receiveTerminalView(_ message: TerminalViewMessage, on endpoint: MachineEndpoint, connection: UUID, machineID: String) {
        guard let sessionID = message.sessionId else { return }
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        // Only the connection that the view was opened on may answer for it.
        guard let watch = terminalWatches[key], let opened = watch.route, opened.endpoint == endpoint,
              opened.connection == connection, var controller = terminalViews[key] else { return }
        guard case .ready(let route) = terminalRoute(key), route.id == opened else {
            retireTerminalViews { $0 == key }
            return
        }
        let now = terminalClock(), date = Date(), wasActive = controller.isActive
        let actions = controller.handle(.message(message), now: now, date: date)
        setTerminalView(key, controller)
        if controller.isActive, let screen = controller.screen {
            switch message {
            case .snapshot, .unchanged:
                terminalWatches[key]?.lastPicture = screen
                terminalWatches[key]?.lastAnswerAt = date
            default: break
            }
        }
        sendTerminal(actions, for: key)
        if wasActive, !controller.isActive { settleTerminalView(key, controller) }
        forgetSettledTerminal(key)
        presentTerminal(key)
    }
}
