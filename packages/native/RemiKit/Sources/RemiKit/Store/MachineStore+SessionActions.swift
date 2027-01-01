import Foundation

public struct SessionActionSheet: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let text: String?
    public let status: String?
    public let omissions: [HandoffOmission]
}

public struct SessionActionPresentation: Sendable, Equatable {
    public let compact: Bool
    public let brief: Bool
    public let compacting: Bool
    public let notice: String?
    public let sheet: SessionActionSheet?
}

struct SessionActionTarget: Sendable, Equatable {
    let endpoint: MachineEndpoint
    let socket: UUID
    let attachment: UUID
    let binding: ComposerBinding
}

struct SessionActionPending {
    let id: String
    let key: MachineSessionKey
    let kind: SessionActionKind
    let target: SessionActionTarget
    let permit: StructuredChatSendPermit
    let timeout: Task<Void, Never>
}

extension MachineStore {
    private func actionTarget(_ key: MachineSessionKey, _ kind: SessionActionKind) -> SessionActionTarget? {
        guard let machine = machine(withIdentifier: key.machineID),
              machine.sessions.contains(where: { $0.sessionId == key.sessionID && $0.source == "daemon" }),
              let endpoint = composerEndpoint(for: key, machine: machine),
              machine.connectionPreference.permits(endpoint),
              let route = currentComposerRoute(endpoint, machine: machine),
              let attachment = route.attachments[key.sessionID], attachment.isAttached,
              let binding = attachment.binding, binding.harnessSessionID?.isEmpty == false,
              HubSupport.check(attachment.ack, needs: [kind.capability]).isSupported
        else { return nil }
        if endpoint.relayPin != nil {
            guard let hub = helloAcksByEndpoint[endpoint], hub.generation == connectionGenerations[endpoint],
                  hub.sessionId == nil,
                  HubSupport.check(hub.ack, needs: [.sessionActionsRelay]).isSupported else { return nil }
        }
        return SessionActionTarget(endpoint: endpoint, socket: route.controller.socket,
                                   attachment: attachment.id, binding: binding)
    }

    public func sessionActions(machineID: String, sessionID: String) -> SessionActionPresentation {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        let compact = actionTarget(key, .compact)
        let brief = actionTarget(key, .brief)
        let visible = sessionActionPresentations[key].map { entry in
            actionTarget(key, entry.kind) == entry.target
        } ?? false
        return SessionActionPresentation(
            compact: compact != nil, brief: brief != nil,
            compacting: sessionActionPending.values.contains { $0.key == key && $0.kind == .compact && $0.target == compact },
            notice: visible || sessionActionPresentations[key] == nil ? sessionActionNotices[key] : nil,
            sheet: visible ? sessionActionSheets[key] : nil
        )
    }

    public func startSessionAction(_ kind: SessionActionKind, machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let target = actionTarget(key, kind), let connection = connections[target.endpoint],
              sessionActionPending.count < 64,
              !sessionActionPending.values.contains(where: { $0.key == key && $0.kind == kind && $0.target == target })
        else { return }
        let id = UUID().uuidString
        let permit = StructuredChatSendPermit()
        dismissSessionActions(machineID: machineID, sessionID: sessionID)
        sessionActionPresentations[key] = (id, kind, target)
        if kind == .brief {
            sessionActionSheets[key] = SessionActionSheet(id: id, title: "Handoff brief", text: nil,
                                                          status: "Reading handoff brief…", omissions: [])
        }
        let timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(kind == .compact ? 80 : 7)) } catch { return }
            self?.finishSessionAction(id, result: nil)
        }
        sessionActionPending[id] = SessionActionPending(id: id, key: key, kind: kind, target: target,
                                                        permit: permit, timeout: timeout)
        let request = SessionActionRequest(type: kind.requestType, id: id,
                                           timestamp: WireTimestamp.string(from: .now), sessionId: sessionID)
        Task { [weak self] in
            let result = await connection.sendSessionAction(request, kind: kind, target: target, permit: permit)
            if case .handedOff = result { return }
            self?.finishSessionAction(id, result: nil)
        }
    }

    public func dismissSessionActions(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        sessionActionPresentations[key] = nil
        sessionActionNotices[key] = nil
        sessionActionSheets[key] = nil
    }

    func receiveSessionAction(_ result: SessionActionResult, endpoint: MachineEndpoint, socket: UUID) {
        guard let pending = sessionActionPending[result.requestID], pending.target.endpoint == endpoint,
              pending.target.socket == socket, pending.kind == result.kind,
              WireGuards.same(pending.key.sessionID, result.sessionID) else { return }
        finishSessionAction(result.requestID, result: result)
    }

    func receiveSessionActionError(_ error: ErrorMessage, endpoint: MachineEndpoint, socket: UUID) -> Bool {
        guard case .string(let id)? = error.details?["requestId"],
              let pending = sessionActionPending[id],
              pending.target.endpoint == endpoint, pending.target.socket == socket,
              actionTarget(pending.key, pending.kind) == pending.target else { return false }
        if let session = error.details?["sessionId"] {
            guard case .string(let sessionID) = session,
                  WireGuards.same(pending.key.sessionID, sessionID) else { return false }
        }
        finishSessionAction(id, result: nil, refused: true)
        return true
    }

    func forgetSessionActionState(_ key: MachineSessionKey) {
        retireSessionActions { _, candidate in candidate == key }
        forgetSessionControlsUpdates(for: key)
        sessionActionNotices[key] = nil
        sessionContextReports[key] = nil
        sessionControlsBySession[key] = nil
        firstSessionHelloControlsBySession[key] = nil
    }

    func forgetSessionActionState(machineIDs: Set<String>) {
        retireSessionActions { _, key in machineIDs.contains(key.machineID) }
        forgetSessionControlsUpdates(machineIDs: machineIDs)
        sessionActionNotices = sessionActionNotices.filter { !machineIDs.contains($0.key.machineID) }
        sessionContextReports = sessionContextReports.filter { !machineIDs.contains($0.key.machineID) }
        sessionControlsBySession = sessionControlsBySession.filter { !machineIDs.contains($0.key.machineID) }
        firstSessionHelloControlsBySession = firstSessionHelloControlsBySession.filter { !machineIDs.contains($0.key.machineID) }
    }

    func retireSessionActions(
        showUnconfirmed: Bool = false, where retire: (SessionActionTarget, MachineSessionKey) -> Bool
    ) {
        var lost: Set<MachineSessionKey> = []
        for (id, pending) in sessionActionPending where retire(pending.target, pending.key) {
            if showUnconfirmed, pending.kind == .compact,
               sessionActionPresentations[pending.key]?.id == id {
                lost.insert(pending.key)
            }
            pending.permit.retire()
            pending.timeout.cancel()
            sessionActionPending[id] = nil
        }
        for (key, visible) in sessionActionPresentations where retire(visible.target, key) {
            dismissSessionActions(machineID: key.machineID, sessionID: key.sessionID)
        }
        for key in lost { sessionActionNotices[key] = Self.compactionNotice(nil) }
    }

    private func finishSessionAction(_ id: String, result: SessionActionResult?, refused: Bool = false) {
        guard let pending = sessionActionPending.removeValue(forKey: id) else { return }
        pending.permit.retire()
        pending.timeout.cancel()
        let key = pending.key
        guard actionTarget(key, pending.kind) == pending.target, sessionActionPresentations[key]?.id == id else { return }
        if pending.kind == .brief {
            let status = result?.outcome == "ready" ? nil :
                result?.code == "busy" ? "A handoff brief is already being read." : "The handoff brief is unavailable."
            sessionActionSheets[key] = SessionActionSheet(id: id, title: "Handoff brief", text: result?.text,
                                                          status: status, omissions: result?.omissions ?? [])
        } else {
            sessionActionNotices[key] = refused ? "The session could not compact." : Self.compactionNotice(result)
            if let text = result?.text, !text.isEmpty {
                sessionActionSheets[key] = SessionActionSheet(id: id, title: "Compaction summary",
                                                              text: text, status: nil, omissions: [])
            }
        }
    }

    static func compactionNotice(_ result: SessionActionResult?) -> String {
        guard let result, result.outcome != "not_confirmed" else { return "Compaction could not be confirmed." }
        if result.outcome == "completed" { return "Compaction completed." }
        let reason: String = switch result.code {
        case "not_attached": "Attach to this session before compacting."
        case "unavailable": "Compaction is unavailable for this session."
        case "already_running": "This session already has a compaction in progress."
        case "turn_running": "Wait for the current turn to finish before compacting."
        case "prompt_up": "Resolve the waiting prompt or approval before compacting."
        case "limit_wait": "Wait for the usage limit to reset before compacting."
        case "stale_binding": "The conversation changed before compaction could start."
        case "input_not_delivered": "The terminal could not receive the compaction command."
        case "rejected": "The session rejected the compaction request."
        default: "The session could not compact."
        }
        return result.terminalAdvisory
            ? reason + " Compaction text may remain in the terminal. Check it before continuing." : reason
    }

    public func contextUsage(machineID: String, sessionID: String) -> SessionContextUsage? {
        guard let machine = machine(withIdentifier: machineID), machine.status == .connected else { return nil }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        return sessionContextReports[key]
    }
}
