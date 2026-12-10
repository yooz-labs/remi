import Foundation

/// Terminal-view and file-download sessions hosted by the store (#1639, #1641).
///
/// Every entry point checks, in order: the machine is connected; the session's active route and
/// socket generation received a `hello_ack` advertising the capability (`HubSupport.check`, never
/// a daemon version); the route satisfies `PaneTransportPolicy` (direct `wss://` for
/// `terminal_view`; file downloads and relay panes remain disabled); N1 `SecureDirectAdmission`
/// admits (or revalidates) the exact root and child sockets under the full machine key; and the
/// session reported its daemon-owned harness conversation id to bind to. Any failure returns the
/// reason in plain words and sends nothing.
extension MachineStore {
    public enum PaneStart: Sendable, Equatable {
        case started
        case blocked(String)
        case invalidPath(FileDownloadPathIssue)
    }

    private struct PaneRoute {
        let key: MachineSessionKey
        let endpoint: MachineEndpoint
        let generation: UUID
        let connection: RemiConnection
        let binding: AttachedBinding
        let admission: SecureDirectAdmission?
    }

    private static var monotonicNow: TimeInterval { ProcessInfo.processInfo.systemUptime }

    // MARK: Gate

    /// Why a pane cannot be used for this session right now, nil when it can.
    public func paneBlock(machineID: String, sessionID: String, needs capability: HubCapability) -> String? {
        if case .blocked(let reason) = paneRoute(machineID: machineID, sessionID: sessionID, needs: capability) {
            return reason
        }
        return nil
    }

    /// Snapshot of this session's own route ack, connection readiness, and per-pane transport/admission blocks.
    public func paneAvailabilityInputs(
        machineID: String,
        sessionID: String
    ) -> (ack: HubSupportAck?, isConnected: Bool, terminalBlock: String?, filesBlock: String?) {
        guard let machine = machine(withIdentifier: machineID), machine.status == .connected else {
            return (nil, false, nil, nil)
        }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        let route = routeBySession[key]
        let routeRecord = route.flatMap { endpoint -> EndpointHelloRecord? in
            guard let generation = connectionGenerations[endpoint],
                  let record = helloAcksByEndpoint[endpoint],
                  record.generation == generation
            else { return nil }
            return record
        }
        let filesReason = PaneTransportPolicy.blockReason(for: route ?? machine.endpoint, needs: .fileDownload)
            ?? PaneTransportPolicy.fileDownloadDisabledReason
        let terminalReason = paneBlock(machineID: machineID, sessionID: sessionID, needs: .terminalView)
        return (routeRecord?.ack, routeRecord != nil, terminalReason, filesReason)
    }

    func retireTerminalViews(where predicate: (MachineSessionKey) -> Bool) {
        for key in Array(terminalViews.keys) where predicate(key) {
            terminalViews[key] = nil
            terminalAdmissions[key] = nil
            paneSendTails[key] = nil
        }
    }

    private enum RouteResult {
        case ready(PaneRoute)
        case blocked(String)
    }

    private func paneRoute(machineID: String, sessionID: String, needs capability: HubCapability) -> RouteResult {
        guard let machine = machine(withIdentifier: machineID), machine.status == .connected else {
            return .blocked("Connect to this machine to use this view.")
        }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let route = routeBySession[key],
              let connection = connections[route],
              let generation = connectionGenerations[route]
        else { return .blocked("This session is not connected.") }
        guard let hello = helloAcksByEndpoint[route], hello.generation == generation else {
            return .blocked("This session has not finished connecting yet. Try again in a moment.")
        }
        if let reason = paneTransportPolicy.reason(for: route, needs: capability) { return .blocked(reason) }
        if let message = HubSupport.check(hello.ack, needs: [capability]).message { return .blocked(message) }
        if capability == .terminalView,
           let ackSessionID = hello.sessionId,
           !WireGuards.same(ackSessionID, sessionID) {
            return .blocked("This session route does not match the selected session.")
        }
        var verifiedAdmission: SecureDirectAdmission?
        if route.relayPin == nil {
            switch secureDirectAdmission(machineID: machine.id, sessionID: sessionID) {
            case .failure(let ineligibility):
                return .blocked(ineligibility.unavailableMessage)
            case .success(let admission):
                if capability == .terminalView, let existing = terminalAdmissions[key],
                   let replacement = revalidateSecureDirectAdmission(existing) {
                    retireTerminalViews { $0 == key }
                    return .blocked(replacement.unavailableMessage)
                }
                verifiedAdmission = admission
            }
        }
        guard let binding = attachedBinding(of: machine, sessionID: sessionID) else {
            return .blocked("This session has not reported its conversation yet. Try again in a moment.")
        }
        return .ready(PaneRoute(
            key: key, endpoint: route, generation: generation, connection: connection,
            binding: binding, admission: verifiedAdmission))
    }

    /// The conversation a request names: the daemon's own session, with the harness's own id.
    func attachedBinding(of machine: MachineState, sessionID: String) -> AttachedBinding? {
        guard let session = machine.sessions.first(where: { $0.sessionId == sessionID && $0.source == "daemon" }),
            let harness = AttachedHarness(rawValue: session.harness ?? "claude")
        else { return nil }
        let id = session.harnessSessionId ?? (harness == .claude ? session.claudeSessionId : nil)
        guard let id, WireGuards.isHarnessSessionId(id) else { return nil }
        return AttachedBinding(harness: harness, harnessSessionId: id)
    }

    private static func stamp() -> String { WireTimestamp.string() }

    private static func newID() -> String { UUID().uuidString.lowercased() }

    // MARK: Terminal

    @discardableResult
    public func openTerminal(machineID: String, sessionID: String) -> PaneStart {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if terminalViews[key]?.isActive != true {
            terminalAdmissions[key] = nil
        }
        switch paneRoute(machineID: machineID, sessionID: sessionID, needs: .terminalView) {
        case .blocked(let reason): return .blocked(reason)
        case .ready(let route):
            if let admission = route.admission { terminalAdmissions[route.key] = admission }
            var controller = terminalViews[route.key] ?? TerminalViewController(sessionId: sessionID)
            let actions = controller.handle(.open, now: Self.monotonicNow, date: Date())
            terminalViews[route.key] = controller
            sendTerminal(actions, route: route)
            return .started
        }
    }

    public func leaveTerminal(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var controller = terminalViews[key] else {
            terminalAdmissions[key] = nil
            return
        }
        let actions = controller.handle(.leave, now: Self.monotonicNow, date: Date())
        terminalViews[key] = controller
        sendTerminal(actions, key: key)
        terminalAdmissions[key] = nil
    }

    public func terminalView(machineID: String, sessionID: String) -> TerminalViewController? {
        terminalViews[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    private func sendTerminal(_ actions: [TerminalViewController.Action], key: MachineSessionKey) {
        guard !actions.isEmpty else { return }
        switch paneRoute(machineID: key.machineID, sessionID: key.sessionID, needs: .terminalView) {
        case .ready(let route): sendTerminal(actions, route: route)
        case .blocked:
            // No route can carry a close; the host retires a view with its connection (ADR 0047).
            terminalViews[key]?.markDisconnected()
            terminalAdmissions[key] = nil
        }
    }

    private func sendTerminal(_ actions: [TerminalViewController.Action], route: PaneRoute) {
        guard !actions.isEmpty else { return }
        let sessionID = route.key.sessionID
        let stamp = Self.stamp()
        var frames: [String] = []
        for action in actions {
            let message: TerminalViewMessage
            switch action {
            case .open(let id):
                message = .open(
                    SessionTerminalOpen(
                        header: WireHeader(id: id, timestamp: stamp, sessionId: sessionID), binding: route.binding))
            case .read(let id, let viewId, let after):
                message = .read(
                    SessionTerminalRead(
                        header: WireHeader(id: id, timestamp: stamp, sessionId: sessionID), viewId: viewId,
                        afterRevision: after))
            case .close(let id, let viewId):
                message = .close(
                    SessionTerminalClose(header: WireHeader(id: id, timestamp: stamp, sessionId: sessionID), viewId: viewId))
            }
            guard let frame = try? message.encodedFrame() else {
                _ = terminalViews[route.key]?.interrupt()
                terminalAdmissions[route.key] = nil
                return
            }
            frames.append(frame)
        }
        if let paneFrameSender {
            for frame in frames { paneFrameSender(frame) }
            return
        }
        let policy = paneTransportPolicy
        let prior = paneSendTails[route.key]
        let key = route.key
        let endpoint = route.endpoint
        let generation = route.generation
        paneSendTails[key] = Task { [weak self] in
            await prior?.value
            for frame in frames {
                do { try await route.connection.sendEncodedFrame(frame, policy: policy) } catch {
                    // The close a failed send could return cannot go out on a channel that just failed.
                    await MainActor.run {
                        guard let self, self.connectionGenerations[endpoint] == generation else { return }
                        _ = self.terminalViews[key]?.interrupt()
                        self.terminalAdmissions[key] = nil
                    }
                    return
                }
            }
        }
    }

    func receiveTerminalView(_ message: TerminalViewMessage, from endpoint: MachineEndpoint, machineIndex: Int) {
        guard let sessionID = message.sessionId else { return }
        let key = MachineSessionKey(machineID: machines[machineIndex].id, sessionID: sessionID)
        // Only the admitted current socket owning this session may answer for it.
        guard routeBySession[key] == endpoint,
              let generation = connectionGenerations[endpoint],
              let hello = helloAcksByEndpoint[endpoint], hello.generation == generation,
              HubSupport.check(hello.ack, needs: [.terminalView]).isSupported,
              paneTransportPolicy.reason(for: endpoint, needs: .terminalView) == nil,
              var controller = terminalViews[key]
        else { return }
        if endpoint.relayPin == nil {
            guard let admission = terminalAdmissions[key],
                  revalidateSecureDirectAdmission(admission) == nil
            else {
                retireTerminalViews { $0 == key }
                return
            }
        }
        let actions = controller.handle(.message(message), now: Self.monotonicNow, date: Date())
        terminalViews[key] = controller
        if !controller.isActive {
            terminalAdmissions[key] = nil
        }
        sendTerminal(actions, key: key)
    }

    // MARK: Files

    @discardableResult
    public func beginFileDownload(machineID: String, sessionID: String, path: String) -> PaneStart {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if let existing = fileDownloads[key], !existing.isFinished {
            return .blocked("A download is already running for this session.")
        }
        switch paneRoute(machineID: machineID, sessionID: sessionID, needs: .fileDownload) {
        case .blocked(let reason): return .blocked(reason)
        case .ready(let route):
            let result = FileDownloadFlow.begin(
                path: path, binding: route.binding, sessionId: sessionID, requestId: Self.newID(),
                timestamp: Self.stamp(), now: Self.monotonicNow)
            switch result {
            case .failure(let issue): return .invalidPath(issue)
            case .success(let started):
                fileDownloads[key] = started.flow
                sendFile([started.message], route: route)
                return .started
            }
        }
    }

    public func cancelFileDownload(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        applyFile(.cancelRequested, key: key)
    }

    /// Drops the download and its bytes: after Save, or when the sheet is dismissed. A transfer
    /// still running is cancelled first.
    public func discardFileDownload(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if fileDownloads[key]?.isFinished == false { applyFile(.cancelRequested, key: key) }
        fileDownloads[key] = nil
    }

    public func fileDownload(machineID: String, sessionID: String) -> FileDownloadFlow? {
        fileDownloads[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    private func applyFile(_ event: FileFetchStateMachine.Event, key: MachineSessionKey) {
        guard var flow = fileDownloads[key] else { return }
        let messages = flow.handle(event, now: Self.monotonicNow, makeID: Self.newID, timestamp: Self.stamp())
        fileDownloads[key] = flow
        guard !messages.isEmpty else { return }
        guard case .ready(let route) = paneRoute(machineID: key.machineID, sessionID: key.sessionID, needs: .fileDownload)
        else {
            fileDownloads[key]?.markDisconnected(now: Self.monotonicNow)
            return
        }
        sendFile(messages, route: route)
    }

    private func sendFile(_ messages: [FileFetchMessage], route: PaneRoute) {
        var frames: [String] = []
        for message in messages {
            guard let frame = try? message.encodedFrame() else {
                fileDownloads[route.key]?.markDisconnected(now: Self.monotonicNow)
                return
            }
            frames.append(frame)
        }
        if let paneFrameSender {
            for frame in frames { paneFrameSender(frame) }
            return
        }
        let policy = paneTransportPolicy
        Task { [weak self] in
            for frame in frames {
                do { try await route.connection.sendEncodedFrame(frame, policy: policy) } catch {
                    await MainActor.run { self?.fileDownloads[route.key]?.markDisconnected(now: Self.monotonicNow) }
                    return
                }
            }
        }
    }

    func receiveFileFetch(_ message: FileFetchMessage, from endpoint: MachineEndpoint, machineIndex: Int) {
        guard let sessionID = message.sessionId else { return }
        let key = MachineSessionKey(machineID: machines[machineIndex].id, sessionID: sessionID)
        guard routeBySession[key] == endpoint,
              paneTransportPolicy.reason(for: endpoint, needs: .fileDownload) == nil
        else { return }
        applyFile(.message(message), key: key)
    }

    // MARK: Time and connection loss

    /// Call about twice a second while a pane is on screen: it paces terminal reads and ends a
    /// download or view that has gone quiet.
    public func tickPanes() {
        let now = Self.monotonicNow
        for key in Array(terminalViews.keys) where terminalViews[key]?.isActive == true {
            guard var controller = terminalViews[key] else { continue }
            let actions = controller.handle(.tick, now: now, date: Date())
            terminalViews[key] = controller
            sendTerminal(actions, key: key)
        }
        for key in Array(fileDownloads.keys) where fileDownloads[key]?.isFinished == false {
            applyFile(.tick, key: key)
        }
    }

    /// A session connection went away: a view is interrupted and a download is discarded, never resumed.
    func panesConnectionLost(_ endpoint: MachineEndpoint) {
        for (key, route) in routeBySession where route == endpoint {
            if terminalViews[key]?.isActive == true { terminalViews[key]?.markDisconnected() }
            if fileDownloads[key]?.isFinished == false { fileDownloads[key]?.markDisconnected(now: Self.monotonicNow) }
        }
    }
}

extension TerminalViewMessage {
    /// The session the frame names.
    var sessionId: String? {
        switch self {
        case .open(let m): m.header.sessionId
        case .opened(let m): m.header.sessionId
        case .read(let m): m.header.sessionId
        case .snapshot(let m): m.header.sessionId
        case .unchanged(let m): m.header.sessionId
        case .close(let m): m.header.sessionId
        case .closed(let m): m.header.sessionId
        case .refused(let m): m.header.sessionId
        }
    }
}

extension FileFetchMessage {
    var sessionId: String? {
        switch self {
        case .begin(let m): m.header.sessionId
        case .accepted(let m): m.header.sessionId
        case .read(let m): m.header.sessionId
        case .chunk(let m): m.header.sessionId
        case .complete(let m): m.header.sessionId
        case .result(let m): m.header.sessionId
        case .cancel(let m): m.header.sessionId
        case .cancelResult(let m): m.header.sessionId
        case .refused(let m): m.header.sessionId
        }
    }
}
