import Foundation

/// File downloads of a session (#1639, #1641), the clock of all panes and what a lost connection ends.
/// The terminal is in `MachineStore+Terminal.swift`.
///
/// A download checks, in order: the machine is connected; the session's active route and socket
/// generation received a `hello_ack` advertising `file_download` (`HubSupport.check`, never a daemon
/// version); `PaneTransportPolicy` allows it on the route, which it does on none today; and the
/// session reported the conversation to bind to. Any failure returns the reason and sends nothing.
extension MachineStore {
    public enum PaneStart: Sendable, Equatable {
        case started
        case blocked(String)
        case invalidPath(FileDownloadPathIssue)
    }

    private struct PaneRoute {
        let key: MachineSessionKey
        let connection: RemiConnection
        let binding: AttachedBinding
    }

    static var monotonicNow: TimeInterval { ProcessInfo.processInfo.systemUptime }

    // MARK: Gate

    /// Why no file can be downloaded from this session right now, nil when one can.
    public func fileDownloadBlock(machineID: String, sessionID: String) -> String? {
        if case .blocked(let reason) = fileRoute(machineID: machineID, sessionID: sessionID) { return reason }
        return nil
    }

    func assignSessionRoute(_ endpoint: MachineEndpoint, for key: MachineSessionKey) {
        let previous = routeBySession.updateValue(endpoint, forKey: key)
        if let previous, previous != endpoint {
            retireSessionActions { target, candidate in candidate == key && target.endpoint == previous }
            sessionContextReports[key] = nil
            if terminalWatches[key]?.route?.endpoint == previous { retireTerminalViews { $0 == key } }
            chatMediaRouteChanged(key, previous: previous, current: endpoint)
        }
    }

    private enum RouteResult {
        case ready(PaneRoute)
        case blocked(String)
    }

    private func fileRoute(machineID: String, sessionID: String) -> RouteResult {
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
        if let reason = paneTransportPolicy.reason(for: route, needs: .fileDownload) { return .blocked(reason) }
        if let message = HubSupport.check(hello.ack, needs: [.fileDownload]).message { return .blocked(message) }
        if route.relayPin == nil,
           case .failure(let ineligibility) = secureDirectAdmission(machineID: machine.id, sessionID: sessionID) {
            return .blocked(ineligibility.unavailableMessage)
        }
        guard let binding = attachedBinding(of: machine, sessionID: sessionID) else {
            return .blocked("This session has not reported its conversation yet. Try again in a moment.")
        }
        guard AttachedHarness.fileFetch.contains(binding.harness) else {
            return .blocked("File downloads are not available for this session.")
        }
        return .ready(PaneRoute(key: key, connection: connection, binding: binding))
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

    // MARK: Files

    @discardableResult
    public func beginFileDownload(machineID: String, sessionID: String, path: String) -> PaneStart {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if let existing = fileDownloads[key], !existing.isFinished {
            return .blocked("A download is already running for this session.")
        }
        switch fileRoute(machineID: machineID, sessionID: sessionID) {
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
        guard case .ready(let route) = fileRoute(machineID: key.machineID, sessionID: key.sessionID)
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

    /// Call about ten times a second while a pane is on screen: it paces terminal reads, asks a busy
    /// machine again in time, and ends a download or view that has gone quiet.
    public func tickPanes() {
        tickTerminals()
        for key in Array(fileDownloads.keys) where fileDownloads[key]?.isFinished == false {
            applyFile(.tick, key: key)
        }
    }

    /// A session connection went away: a view ends and a download is discarded, never resumed.
    func panesConnectionLost(_ endpoint: MachineEndpoint) {
        terminalConnectionLost(endpoint)
        for (key, route) in routeBySession where route == endpoint {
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
        case .read(let m), .readStyled(let m): m.header.sessionId
        case .snapshot(let m), .styledSnapshot(let m): m.header.sessionId
        case .readHistory(let m): m.header.sessionId
        case .historyPage(let m): m.header.sessionId
        case .unchanged(let m): m.header.sessionId
        case .input(let m): m.header.sessionId
        case .inputResult(let m): m.header.sessionId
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
