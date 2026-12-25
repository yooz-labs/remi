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
        let filesReason = paneTransportPolicy.reason(for: route ?? machine.endpoint, needs: .fileDownload)
        let terminalReason = paneBlock(machineID: machineID, sessionID: sessionID, needs: .terminalView)
        return (routeRecord?.ack, routeRecord != nil, terminalReason, filesReason)
    }

    func retireTerminalViews(where predicate: (MachineSessionKey) -> Bool) {
        let trackedKeys = Set(terminalViews.keys)
            .union(terminalAdmissions.keys)
            .union(terminalViewEpochs.keys)
            .union(activeTerminalOpenRequestIDs.keys)
            .union(abandonedTerminalOpenRequestIDs.keys)
            .union(paneSendTails.keys)
        for key in trackedKeys where predicate(key) {
            terminalViews[key] = nil
            terminalAdmissions[key] = nil
            terminalViewEpochs[key] = nil
            activeTerminalOpenRequestIDs[key] = nil
            abandonedTerminalOpenRequestIDs[key] = nil
            paneSendTails[key]?.cancel()
            paneSendTails[key] = nil
        }
    }

    func assignSessionRoute(_ endpoint: MachineEndpoint, for key: MachineSessionKey) {
        if let existing = routeBySession[key], existing != endpoint {
            retireTerminalViews { $0 == key }
        }
        routeBySession[key] = endpoint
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
        if capability == .terminalView {
            guard let ackSessionID = hello.sessionId, WireGuards.same(ackSessionID, sessionID) else {
                return .blocked("This session route does not match the selected session.")
            }
            if let harness = hello.harness.flatMap(AttachedHarness.init), !AttachedHarness.terminalView.contains(harness) {
                return .blocked("Terminal views are not available for this session.")
            }
        }
        var verifiedAdmission: SecureDirectAdmission?
        if route.relayPin == nil {
            switch secureDirectAdmission(machineID: machine.id, sessionID: sessionID) {
            case .failure(let ineligibility):
                return .blocked(ineligibility.unavailableMessage)
            case .success(let admission):
                if capability == .terminalView,
                   terminalViews[key]?.isActive == true,
                   let existing = terminalAdmissions[key],
                   let replacement = revalidateSecureDirectAdmission(existing) {
                    return .blocked(replacement.unavailableMessage)
                }
                verifiedAdmission = admission
            }
        }
        guard let binding = attachedBinding(of: machine, sessionID: sessionID) else {
            return .blocked("This session has not reported its conversation yet. Try again in a moment.")
        }
        if capability == .fileDownload, !AttachedHarness.fileFetch.contains(binding.harness) {
            return .blocked("File downloads are not available for this session.")
        }
        if capability == .terminalView {
            if let helloHarness = hello.harness, !WireGuards.same(helloHarness, binding.harness.rawValue) {
                return .blocked("This session is still syncing its conversation. Try again in a moment.")
            }
            if let helloHarnessSessionID = hello.harnessSessionId,
               !WireGuards.same(helloHarnessSessionID, binding.harnessSessionId) {
                return .blocked("This session is still syncing its conversation. Try again in a moment.")
            }
        }
        return .ready(PaneRoute(
            key: key, endpoint: route, generation: generation, connection: connection,
            binding: binding, admission: verifiedAdmission))
    }

    /// The conversation a request names: the daemon's own session, with the harness's own id.
    func attachedBinding(of machine: MachineState, sessionID: String) -> AttachedBinding? {
        guard let session = machine.sessions.first(where: { $0.sessionId == sessionID && $0.source == "daemon" }),
            let harness = AttachedHarness(rawValue: session.harness ?? LegacyComposer.unnamedHarness)
        else { return nil }
        let id = session.harnessSessionId ?? (harness == .claude ? session.claudeSessionId : nil)
        guard let id, WireGuards.isHarnessSessionId(id) else { return nil }
        return AttachedBinding(harness: harness, harnessSessionId: id)
    }

    private static func stamp() -> String { WireTimestamp.string() }

    private static func newID() -> String { UUID().uuidString.lowercased() }

    // MARK: Terminal

    private func revalidateTerminalAdmissionOrRetire(for key: MachineSessionKey) -> Bool {
        if routeBySession[key]?.relayPin == nil,
           let existing = terminalAdmissions[key],
           revalidateSecureDirectAdmission(existing) != nil {
            retireTerminalViews { $0 == key }
            return false
        }
        return true
    }

    private func recordTerminalOpenRequests(_ actions: [TerminalViewController.Action], for key: MachineSessionKey) {
        for action in actions {
            if case .open(let requestID) = action {
                activeTerminalOpenRequestIDs[key] = requestID
            }
        }
    }

    private func clearInactiveTerminalTrackingIfSettled(for key: MachineSessionKey) {
        if terminalViews[key]?.isActive != true && abandonedTerminalOpenRequestIDs[key] == nil {
            terminalAdmissions[key] = nil
            terminalViewEpochs[key] = nil
            activeTerminalOpenRequestIDs[key] = nil
        }
    }

    @discardableResult
    public func openTerminal(machineID: String, sessionID: String) -> PaneStart {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if terminalViews[key]?.isActive == true || abandonedTerminalOpenRequestIDs[key] != nil {
            _ = revalidateTerminalAdmissionOrRetire(for: key)
        } else {
            terminalAdmissions[key] = nil
            terminalViewEpochs[key] = nil
        }
        switch paneRoute(machineID: machineID, sessionID: sessionID, needs: .terminalView) {
        case .blocked(let reason): return .blocked(reason)
        case .ready(let route):
            if let admission = route.admission { terminalAdmissions[route.key] = admission }
            var controller = terminalViews[route.key] ?? TerminalViewController(sessionId: sessionID)
            let actions = controller.handle(.open, now: Self.monotonicNow, date: Date())
            recordTerminalOpenRequests(actions, for: route.key)
            if terminalViewEpochs[route.key] == nil { terminalViewEpochs[route.key] = UUID() }
            terminalViews[route.key] = controller
            sendTerminal(actions, route: route)
            clearInactiveTerminalTrackingIfSettled(for: route.key)
            return .started
        }
    }

    public func leaveTerminal(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard var controller = terminalViews[key] else {
            clearInactiveTerminalTrackingIfSettled(for: key)
            return
        }
        let wasOpening = (controller.state == .opening)
        let actions = controller.handle(.leave, now: Self.monotonicNow, date: Date())
        if wasOpening {
            abandonedTerminalOpenRequestIDs[key] = activeTerminalOpenRequestIDs.removeValue(forKey: key)
        } else {
            activeTerminalOpenRequestIDs[key] = nil
        }
        terminalViews[key] = controller
        sendTerminal(actions, key: key)
        clearInactiveTerminalTrackingIfSettled(for: key)
    }

    public func terminalView(machineID: String, sessionID: String) -> TerminalViewController? {
        terminalViews[sessionKey(machineID: machineID, sessionID: sessionID)]
    }

    private func sendTerminal(_ actions: [TerminalViewController.Action], key: MachineSessionKey) {
        guard !actions.isEmpty else { return }
        guard revalidateTerminalAdmissionOrRetire(for: key) else { return }
        switch paneRoute(machineID: key.machineID, sessionID: key.sessionID, needs: .terminalView) {
        case .ready(let route): sendTerminal(actions, route: route)
        case .blocked:
            // No route can carry a close; the host retires a view with its connection (ADR 0047).
            terminalViews[key]?.markDisconnected()
            activeTerminalOpenRequestIDs[key] = nil
            abandonedTerminalOpenRequestIDs[key] = nil
            clearInactiveTerminalTrackingIfSettled(for: key)
        }
    }

    private func sendTerminal(_ actions: [TerminalViewController.Action], route: PaneRoute) {
        guard !actions.isEmpty else { return }
        let sessionID = route.key.sessionID
        let stamp = Self.stamp()
        var frames: [String] = []
        let viewEpoch = terminalViewEpochs[route.key] ?? {
            let epoch = UUID()
            terminalViewEpochs[route.key] = epoch
            return epoch
        }()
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
                activeTerminalOpenRequestIDs[route.key] = nil
                abandonedTerminalOpenRequestIDs[route.key] = nil
                clearInactiveTerminalTrackingIfSettled(for: route.key)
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
                guard !Task.isCancelled else { return }
                do { try await route.connection.sendEncodedFrame(frame, policy: policy) } catch {
                    // Only interrupt if this controller lifetime still owns the session route.
                    await MainActor.run {
                        guard !Task.isCancelled,
                              let self,
                              self.connectionGenerations[endpoint] == generation,
                              self.routeBySession[key] == endpoint,
                              self.terminalViewEpochs[key] == viewEpoch
                        else { return }
                        _ = self.terminalViews[key]?.interrupt()
                        self.activeTerminalOpenRequestIDs[key] = nil
                        self.abandonedTerminalOpenRequestIDs[key] = nil
                        self.clearInactiveTerminalTrackingIfSettled(for: key)
                    }
                    return
                }
            }
        }
    }

    func receiveTerminalView(_ message: TerminalViewMessage, from endpoint: MachineEndpoint, machineIndex: Int) {
        guard let sessionID = message.sessionId else { return }
        let machine = machines[machineIndex]
        let key = MachineSessionKey(machineID: machine.id, sessionID: sessionID)
        // Only the admitted current socket owning this session may answer for it.
        guard routeBySession[key] == endpoint,
              let generation = connectionGenerations[endpoint],
              let hello = helloAcksByEndpoint[endpoint], hello.generation == generation,
              let ackSessionID = hello.sessionId, WireGuards.same(ackSessionID, sessionID),
              HubSupport.check(hello.ack, needs: [.terminalView]).isSupported,
              paneTransportPolicy.reason(for: endpoint, needs: .terminalView) == nil,
              var controller = terminalViews[key]
        else { return }
        if let binding = attachedBinding(of: machine, sessionID: sessionID) {
            if let helloHarness = hello.harness, !WireGuards.same(helloHarness, binding.harness.rawValue) {
                retireTerminalViews { $0 == key }
                return
            }
            if let helloHarnessSessionID = hello.harnessSessionId,
               !WireGuards.same(helloHarnessSessionID, binding.harnessSessionId) {
                retireTerminalViews { $0 == key }
                return
            }
        } else {
            retireTerminalViews { $0 == key }
            return
        }
        if endpoint.relayPin == nil {
            guard let admission = terminalAdmissions[key],
                  revalidateSecureDirectAdmission(admission) == nil
            else {
                retireTerminalViews { $0 == key }
                return
            }
        }
        switch message {
        case .opened(let opened):
            if let abandoned = abandonedTerminalOpenRequestIDs[key], WireGuards.same(opened.requestId, abandoned) {
                abandonedTerminalOpenRequestIDs[key] = nil
            } else if let active = activeTerminalOpenRequestIDs[key], WireGuards.same(opened.requestId, active) {
                activeTerminalOpenRequestIDs[key] = nil
            }
        case .refused(let refused):
            if let abandoned = abandonedTerminalOpenRequestIDs[key], WireGuards.same(refused.requestId, abandoned) {
                abandonedTerminalOpenRequestIDs[key] = nil
            } else if let active = activeTerminalOpenRequestIDs[key], WireGuards.same(refused.requestId, active) {
                activeTerminalOpenRequestIDs[key] = nil
            }
        default: break
        }
        let actions = controller.handle(.message(message), now: Self.monotonicNow, date: Date())
        recordTerminalOpenRequests(actions, for: key)
        terminalViews[key] = controller
        sendTerminal(actions, key: key)
        clearInactiveTerminalTrackingIfSettled(for: key)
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
        let activeOrAbandoned = Set(terminalViews.keys).union(abandonedTerminalOpenRequestIDs.keys)
        for key in activeOrAbandoned where terminalViews[key]?.isActive == true || abandonedTerminalOpenRequestIDs[key] != nil {
            guard revalidateTerminalAdmissionOrRetire(for: key),
                  terminalViews[key]?.isActive == true,
                  var controller = terminalViews[key]
            else { continue }
            let actions = controller.handle(.tick, now: now, date: Date())
            recordTerminalOpenRequests(actions, for: key)
            terminalViews[key] = controller
            sendTerminal(actions, key: key)
            clearInactiveTerminalTrackingIfSettled(for: key)
        }
        for key in Array(fileDownloads.keys) where fileDownloads[key]?.isFinished == false {
            applyFile(.tick, key: key)
        }
    }

    /// A session connection went away: a view is interrupted and a download is discarded, never resumed.
    func panesConnectionLost(_ endpoint: MachineEndpoint) {
        for (key, route) in routeBySession where route == endpoint {
            if terminalViews[key]?.isActive == true { terminalViews[key]?.markDisconnected() }
            activeTerminalOpenRequestIDs[key] = nil
            abandonedTerminalOpenRequestIDs[key] = nil
            clearInactiveTerminalTrackingIfSettled(for: key)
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

/// Which transport gate produced a terminal-pane block (T1), so a menu can name the fix in a few
/// words. Classified from the exact reason `MachineStore.paneBlock` returned, never a second copy
/// of the gate: nil means the block came from somewhere else (capability, binding, connection).
public enum PaneTransportBlock: Sendable, Equatable {
    /// The route is a relay, which carries no terminal view (`PaneTransportPolicy`).
    case relay
    /// The route is plain `ws://` (`PaneTransportPolicy.insecureDirectReason`).
    case notSecureDirect

    /// A `SecureDirectAdmission` failure is nil, not `.notSecureDirect`: its message is shared by
    /// a secure profile whose key or signed Hello did not check out, so it is shown verbatim
    /// rather than rewritten into TLS setup advice for someone who already has a WSS profile.
    public init?(terminalBlock reason: String) {
        if reason == PaneTransportPolicy.relayBlockedReason {
            self = .relay
        } else if reason == PaneTransportPolicy.insecureDirectReason {
            self = .notSecureDirect
        } else {
            return nil
        }
    }
}
