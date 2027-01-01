import Foundation

/// Keyed on stable endpoint, socket, catalog route, binding, mode, and profile (not per-ack
/// `attachment.id` UUID) so benign `hello_ack` refreshes preserve in-flight control updates
/// and open pickers.
public struct ComposerModelTarget: Sendable, Equatable {
    let endpoint: MachineEndpoint
    let socket: UUID
    let catalogRoute: AccountProfileRoute
    let binding: ComposerBinding
    public let mode: ComposerModelSelectionMode
    public let profileID: String
    public let profileLabel: String
}

struct SessionControlsUpdateTarget: Sendable, Equatable {
    let endpoint: MachineEndpoint
    let socket: UUID
    let binding: ComposerBinding
}

public struct SessionControlsUpdateState: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case pending(selection: ComposerModelSelection, label: String)
        case nextTurn(selection: ComposerModelSelection, label: String)
    }

    public let phase: Phase
    let target: ComposerModelTarget

    public var isPending: Bool {
        if case .pending = phase { return true }
        return false
    }

    public var isNextTurn: Bool {
        if case .nextTurn = phase { return true }
        return false
    }

    public var selection: ComposerModelSelection {
        switch phase {
        case .pending(let selection, _), .nextTurn(let selection, _): selection
        }
    }

    public var label: String {
        switch phase {
        case .pending(_, let label), .nextTurn(_, let label): label
        }
    }
}

struct PendingSessionControlsUpdate {
    let id: String
    let key: MachineSessionKey
    let target: ComposerModelTarget
    let updateTarget: SessionControlsUpdateTarget
    let selection: ComposerModelSelection
    let label: String
    let previousNextTurn: (selection: ComposerModelSelection, label: String)?
    let permit: StructuredChatSendPermit
    let timeout: Task<Void, Never>
}

public struct ComposerDraftModelChoice: Sendable, Equatable {
    public enum State: Sendable, Equatable { case pending, confirmed, unconfirmed, unavailable }
    let revision = UUID()
    let target: ComposerModelTarget
    public let selection: ComposerModelSelection
    public let label: String
    public internal(set) var state: State = .pending
}

extension MachineStore {
    static let controlsUpdateUncertainNotice = "Could not confirm model change. Check the session's current settings."
    static let controlsUpdateFailedNotice = "Could not update model."

    public func composerModelTarget(machineID: String, sessionID: String) -> ComposerModelTarget? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine),
              machine.connectionPreference.permits(endpoint),
              let route = currentComposerRoute(endpoint, machine: machine),
              let attachment = route.attachments[sessionID],
              let mode = route.paths.modelSelection(for: sessionID, attachment: attachment),
              let catalogRoute = sessionControlsSupport(machineID: machine.id).route,
              let catalogHello = helloAcksByEndpoint[catalogRoute.endpoint], catalogHello.isSessionlessHub,
              let authority = catalogHello.authorityKey,
              helloAcksByEndpoint[endpoint]?.authorityKey == authority else { return nil }
        let binding: ComposerBinding
        if mode == .thread {
            guard attachment.isAttached, let current = attachment.binding,
                  current.harnessSessionID?.isEmpty == false else { return nil }
            binding = current
        } else {
            guard let current = attachment.sendBinding, current.harnessSessionID?.isEmpty == false else { return nil }
            binding = current
        }
        if endpoint.relayPin != nil {
            guard let latestHub = helloAcksByEndpoint[endpoint]?.ack,
                  latestHub.composerModelSelection == .relay else { return nil }
            let needed: [HubCapability] = mode == .thread
                ? [.sessionActionsRelay, .sessionControlsUpdate, .sessionControls]
                : [.sessionControls, .unifiedComposer]
            guard HubSupport.check(latestHub, needs: needed).isSupported else { return nil }
        }
        let profile = sessionProfileRecords[key]?.profile
        guard profile == nil || profile?.state == .current else { return nil }
        return ComposerModelTarget(endpoint: endpoint, socket: route.controller.socket,
                                   catalogRoute: catalogRoute, binding: binding, mode: mode,
                                   profileID: profile?.id ?? AccountProfileID.builtInDefault,
                                   profileLabel: profile?.label ?? "Default profile")
    }

    public func sessionControlsUpdateState(machineID: String, sessionID: String) -> SessionControlsUpdateState? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let state = sessionControlsUpdates[key],
              composerModelTarget(machineID: machineID, sessionID: sessionID) == state.target else { return nil }
        return state
    }

    public func isSessionWorking(machineID: String, sessionID: String) -> Bool {
        guard let machine = machine(withIdentifier: machineID) else { return false }
        let status = machine.sessionActivity[sessionID]?.status
            ?? machine.sessions.first(where: { $0.sessionId == sessionID })?.status
        return status == "thinking" || status == "executing"
    }

    @discardableResult
    public func requestComposerModels(
        machineID: String, sessionID: String, target: ComposerModelTarget,
        onResult: @escaping @MainActor (SessionChoicesOutcome) -> Void
    ) -> SessionChoicesTicket? {
        guard composerModelTarget(machineID: machineID, sessionID: sessionID) == target else { return nil }
        return requestSessionChoices(machineID: machineID, profileID: target.profileID,
                                     harness: target.binding.harness, route: target.catalogRoute) { [weak self] outcome in
            guard self?.composerModelTarget(machineID: machineID, sessionID: sessionID) == target else { return }
            onResult(outcome)
        }
    }

    public func stageComposerModel(
        machineID: String, sessionID: String, target: ComposerModelTarget,
        selection: SessionChoiceSelection, models: [SessionModelChoice]
    ) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard composerModelTarget(machineID: machineID, sessionID: sessionID) == target else { return }
        let draft = drafts[key]
        guard let model = selection.selectedModel(in: models) else {
            if selection.model == nil {
                draft.modelChoice = nil
                draft.modelChoiceNotice = nil
            }
            return
        }
        let effort: String?
        if target.mode == .thread {
            if model.efforts.isEmpty {
                effort = nil
            } else {
                guard let requested = selection.effort ?? model.defaultEffort ?? model.efforts.first,
                      model.efforts.contains(where: { WireGuards.same($0, requested) }) else {
                    draft.modelChoiceNotice = "Choose a listed effort for this model."
                    return
                }
                effort = requested
            }
        } else {
            effort = nil
        }
        draft.modelChoice = ComposerDraftModelChoice(target: target,
            selection: .init(model: model.id, effort: effort), label: model.label)
        draft.modelChoiceNotice = nil
    }

    /// Sends one standalone `session_controls_update_request` for a `.thread` session,
    /// reconciling effort across models and encoding explicit `"effort": null` when a model
    /// has empty `efforts`. Never auto-replays on failure, timeout, or `.uncertain`.
    public func updateSessionControls(
        machineID: String, sessionID: String, target: ComposerModelTarget,
        selection: SessionChoiceSelection, models: [SessionModelChoice]
    ) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard target.mode == .thread,
              composerModelTarget(machineID: machineID, sessionID: sessionID) == target,
              pendingSessionControlsUpdates.count < 64,
              !pendingSessionControlsUpdates.values.contains(where: { $0.key == key }),
              let model = selection.selectedModel(in: models) else { return }

        let draft = drafts[key]
        let currentEffort: String?
        if let existing = sessionControlsUpdates[key], existing.target == target {
            currentEffort = existing.selection.effort
        } else {
            currentEffort = sessionControls(machineID: machineID, sessionID: sessionID)?.effort
        }

        let resolvedEffort: String?
        let wireEffort: SessionControlsUpdateEffort
        if model.efforts.isEmpty {
            resolvedEffort = nil
            wireEffort = .clear
        } else if let explicit = selection.effort {
            guard model.efforts.contains(where: { WireGuards.same($0, explicit) }) else {
                draft.modelChoiceNotice = "Choose a listed effort for this model."
                return
            }
            resolvedEffort = explicit
            wireEffort = .set(explicit)
        } else {
            let reconciled: String?
            if let currentEffort, model.efforts.contains(where: { WireGuards.same($0, currentEffort) }) {
                reconciled = currentEffort
            } else if let defaultEffort = model.defaultEffort,
                      model.efforts.contains(where: { WireGuards.same($0, defaultEffort) }) {
                reconciled = defaultEffort
            } else {
                reconciled = model.efforts.first
            }
            resolvedEffort = reconciled
            wireEffort = reconciled.map { .set($0) } ?? .unchanged
        }

        let requestedSelection = ComposerModelSelection(model: model.id, effort: resolvedEffort)
        let effectiveSelection: ComposerModelSelection?
        if let existing = sessionControlsUpdates[key], existing.target == target {
            effectiveSelection = existing.selection
        } else if let reported = sessionControls(machineID: machineID, sessionID: sessionID) {
            effectiveSelection = ComposerModelSelection(model: reported.model.id, effort: reported.effort)
        } else {
            effectiveSelection = nil
        }
        if effectiveSelection == requestedSelection {
            return
        }
        let requestID = UUID().uuidString.lowercased()
        let request = SessionControlsUpdateRequest(
            id: requestID,
            timestamp: WireTimestamp.string(),
            sessionId: sessionID,
            model: model.id,
            effort: wireEffort
        )
        let updateTarget = SessionControlsUpdateTarget(
            endpoint: target.endpoint,
            socket: target.socket,
            binding: target.binding
        )
        let previousNextTurn: (selection: ComposerModelSelection, label: String)?
        if let existing = sessionControlsUpdates[key], existing.target == target,
           case .nextTurn(let prevSel, let prevLabel) = existing.phase {
            previousNextTurn = (prevSel, prevLabel)
        } else {
            previousNextTurn = nil
        }
        let permit = StructuredChatSendPermit()
        draft.modelChoiceNotice = nil
        sessionControlsUpdates[key] = SessionControlsUpdateState(
            phase: .pending(selection: requestedSelection, label: model.label),
            target: target
        )

        let timeoutDuration = sessionControlsUpdateTimeout
        let timeout = Task { [weak self] in
            do { try await Task.sleep(for: timeoutDuration) } catch { return }
            self?.finishSessionControlsUpdateUncertain(requestID)
        }
        pendingSessionControlsUpdates[requestID] = PendingSessionControlsUpdate(
            id: requestID,
            key: key,
            target: target,
            updateTarget: updateTarget,
            selection: requestedSelection,
            label: model.label,
            previousNextTurn: previousNextTurn,
            permit: permit,
            timeout: timeout
        )

        #if DEBUG
        if let sender = sessionControlsUpdateSender {
            let result = sender(request, updateTarget)
            handleSessionControlsUpdateSendResult(requestID, result: result)
            return
        }
        #endif

        guard let connection = connections[target.endpoint] else {
            finishSessionControlsUpdateFailed(requestID, notice: Self.controlsUpdateFailedNotice)
            return
        }
        Task { [weak self] in
            let result = await connection.sendSessionControlsUpdate(request, target: updateTarget, permit: permit)
            self?.handleSessionControlsUpdateSendResult(requestID, result: result)
        }
    }

    private func handleSessionControlsUpdateSendResult(_ requestID: String, result: RemiConnection.ChatSendResult) {
        switch result {
        case .handedOff: break
        case .notInvoked, .deviceKeyUnproven:
            finishSessionControlsUpdateFailed(requestID, notice: Self.controlsUpdateFailedNotice)
        case .uncertain:
            finishSessionControlsUpdateUncertain(requestID)
        }
    }

    func receiveSessionControlsUpdateResult(
        _ result: SessionControlsUpdateResult, endpoint: MachineEndpoint, socket: UUID
    ) {
        guard let pending = pendingSessionControlsUpdates[result.requestId],
              pending.updateTarget.endpoint == endpoint,
              pending.updateTarget.socket == socket,
              WireGuards.same(pending.key.sessionID, result.sessionId) else { return }
        pendingSessionControlsUpdates.removeValue(forKey: result.requestId)
        pending.permit.retire()
        pending.timeout.cancel()

        let key = pending.key
        guard composerModelTarget(machineID: key.machineID, sessionID: key.sessionID) == pending.target else {
            if sessionControlsUpdates[key]?.target == pending.target { sessionControlsUpdates[key] = nil }
            return
        }

        let draft = drafts[key]
        switch result.outcome {
        case .accepted:
            draft.modelChoiceNotice = nil
            let appliedOn = result.appliedOn ?? .immediate
            if appliedOn == .immediate {
                sessionControlsUpdates[key] = nil
                let updated: SessionControls
                if let reported = result.controls {
                    let label = reported.model.label ?? (WireGuards.same(reported.model.id, pending.selection.model)
                        ? pending.label : nil)
                    updated = SessionControls(
                        model: .init(id: reported.model.id, label: label),
                        effort: reported.effort
                    )
                } else {
                    updated = SessionControls(
                        model: .init(id: pending.selection.model, label: pending.label),
                        effort: pending.selection.effort
                    )
                }
                if let index = machines.firstIndex(where: { $0.id == key.machineID }) {
                    noteSessionControls(updated, machineIndex: index, sessionID: key.sessionID)
                }
            } else {
                let nextSelection: ComposerModelSelection
                let nextLabel: String
                if let reported = result.controls {
                    nextSelection = ComposerModelSelection(model: reported.model.id, effort: reported.effort)
                    nextLabel = reported.model.label ?? (WireGuards.same(reported.model.id, pending.selection.model)
                        ? pending.label : reported.model.id)
                } else {
                    nextSelection = pending.selection
                    nextLabel = pending.label
                }
                sessionControlsUpdates[key] = SessionControlsUpdateState(
                    phase: .nextTurn(selection: nextSelection, label: nextLabel),
                    target: pending.target
                )
            }
        case .uncertain:
            sessionControlsUpdates[key] = nil
            draft.modelChoiceNotice = Self.controlsUpdateUncertainNotice
        case .refused, .unavailable, .failed:
            if let prev = pending.previousNextTurn {
                sessionControlsUpdates[key] = SessionControlsUpdateState(
                    phase: .nextTurn(selection: prev.selection, label: prev.label),
                    target: pending.target
                )
            } else {
                sessionControlsUpdates[key] = nil
            }
            let sanitized = result.reason.flatMap { raw -> String? in
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : HubText.oneLine(trimmed, limit: 256)
            }
            draft.modelChoiceNotice = sanitized ?? Self.controlsUpdateFailedNotice
        }
    }

    func receiveSessionControlsUpdateError(
        _ error: ErrorMessage, endpoint: MachineEndpoint, socket: UUID
    ) -> Bool {
        guard case .string(let id)? = error.details?["requestId"],
              let pending = pendingSessionControlsUpdates[id],
              pending.updateTarget.endpoint == endpoint,
              pending.updateTarget.socket == socket
        else { return false }
        if let session = error.details?["sessionId"] {
            guard case .string(let sessionID) = session,
                  WireGuards.same(pending.key.sessionID, sessionID) else { return false }
        }
        pendingSessionControlsUpdates.removeValue(forKey: id)
        pending.permit.retire()
        pending.timeout.cancel()

        let key = pending.key
        guard composerModelTarget(machineID: key.machineID, sessionID: key.sessionID) == pending.target else {
            if sessionControlsUpdates[key]?.target == pending.target { sessionControlsUpdates[key] = nil }
            return true
        }
        if sessionControlsUpdates[key]?.target == pending.target {
            if let prev = pending.previousNextTurn {
                sessionControlsUpdates[key] = SessionControlsUpdateState(
                    phase: .nextTurn(selection: prev.selection, label: prev.label),
                    target: pending.target
                )
            } else {
                sessionControlsUpdates[key] = nil
            }
        }
        let message = error.message.trimmingCharacters(in: .whitespacesAndNewlines)
        let notice = message.isEmpty ? Self.controlsUpdateFailedNotice : HubText.oneLine(message, limit: 256)
        drafts[key].modelChoiceNotice = notice
        return true
    }

    private func finishSessionControlsUpdateUncertain(_ requestID: String) {
        guard let pending = pendingSessionControlsUpdates.removeValue(forKey: requestID) else { return }
        pending.permit.retire()
        pending.timeout.cancel()
        if sessionControlsUpdates[pending.key]?.target == pending.target {
            sessionControlsUpdates[pending.key] = nil
        }
        drafts[pending.key].modelChoiceNotice = Self.controlsUpdateUncertainNotice
    }

    private func finishSessionControlsUpdateFailed(_ requestID: String, notice: String) {
        guard let pending = pendingSessionControlsUpdates.removeValue(forKey: requestID) else { return }
        pending.permit.retire()
        pending.timeout.cancel()
        if sessionControlsUpdates[pending.key]?.target == pending.target {
            if let prev = pending.previousNextTurn {
                sessionControlsUpdates[pending.key] = SessionControlsUpdateState(
                    phase: .nextTurn(selection: prev.selection, label: prev.label),
                    target: pending.target
                )
            } else {
                sessionControlsUpdates[pending.key] = nil
            }
        }
        drafts[pending.key].modelChoiceNotice = notice
    }

    func retireSessionControlsUpdates(
        showUncertain: Bool = false,
        where matches: (SessionControlsUpdateTarget, MachineSessionKey) -> Bool
    ) {
        var lost: Set<MachineSessionKey> = []
        for (id, pending) in pendingSessionControlsUpdates where matches(pending.updateTarget, pending.key) {
            if showUncertain { lost.insert(pending.key) }
            pending.permit.retire()
            pending.timeout.cancel()
            pendingSessionControlsUpdates[id] = nil
        }
        for (key, state) in sessionControlsUpdates {
            let target = SessionControlsUpdateTarget(
                endpoint: state.target.endpoint,
                socket: state.target.socket,
                binding: state.target.binding
            )
            if matches(target, key) {
                sessionControlsUpdates[key] = nil
            }
        }
        for key in lost {
            drafts[key].modelChoiceNotice = Self.controlsUpdateUncertainNotice
        }
    }

    func forgetSessionControlsUpdates(for key: MachineSessionKey) {
        retireSessionControlsUpdates { _, candidate in candidate == key }
        sessionControlsUpdates[key] = nil
    }

    func forgetSessionControlsUpdates(machineIDs: Set<String>) {
        retireSessionControlsUpdates { _, key in machineIDs.contains(key.machineID) }
        sessionControlsUpdates = sessionControlsUpdates.filter { !machineIDs.contains($0.key.machineID) }
    }

    public func reconcileComposerModel(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        let currentTarget = composerModelTarget(machineID: machineID, sessionID: sessionID)
        if let draft = drafts.existing(key),
           let choice = draft.modelChoice, choice.target != currentTarget {
            draft.modelChoice = nil
            draft.modelChoiceNotice = "The model choice was cleared when the session connection or profile changed."
        }
        var hadPendingLost = false
        for (id, pending) in pendingSessionControlsUpdates
        where pending.key == key && pending.target != currentTarget {
            hadPendingLost = true
            pending.permit.retire()
            pending.timeout.cancel()
            pendingSessionControlsUpdates[id] = nil
        }
        if let state = sessionControlsUpdates[key], state.target != currentTarget {
            sessionControlsUpdates[key] = nil
        }
        if hadPendingLost {
            drafts[key].modelChoiceNotice = Self.controlsUpdateUncertainNotice
        }
    }

    func currentComposerModel(_ intent: SessionSendIntent) -> Bool {
        guard let choice = intent.modelChoice else { return true }
        return choice.state != .unavailable && drafts[intent.key].modelChoice?.revision == choice.revision &&
            composerModelTarget(machineID: intent.key.machineID, sessionID: intent.key.sessionID) == choice.target
    }

    func confirmComposerModel(_ intent: SessionSendIntent) {
        guard let choice = intent.modelChoice, currentComposerModel(intent) else { return }
        let draft = drafts[intent.key]
        if choice.target.mode == .thread { draft.modelChoice = nil }
        else { draft.modelChoice?.state = .confirmed }
    }

    func settleComposerModel(_ intent: SessionSendIntent, _ settlement: UnifiedComposerController.Settlement) {
        guard intent.modelChoice != nil, currentComposerModel(intent) else { return }
        let draft = drafts[intent.key]
        switch settlement {
        case .result(.uncertain), .lostWhileQueued:
            draft.modelChoice?.state = .unconfirmed
        case .result(.refused(.unavailable)), .result(.refused(.unsupported)), .result(.refused(.bindingChanged)):
            draft.modelChoice?.state = .unavailable
        default:
            break
        }
    }
}
