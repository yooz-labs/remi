import Foundation

public struct ComposerModelTarget: Sendable, Equatable {
    let socket: UUID
    let attachment: UUID
    let catalogRoute: AccountProfileRoute
    let binding: ComposerBinding
    public let mode: ComposerModelSelectionMode
    public let profileID: String
    public let profileLabel: String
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
    public func composerModelTarget(machineID: String, sessionID: String) -> ComposerModelTarget? {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let machine = machine(withIdentifier: key.machineID),
              let endpoint = composerEndpoint(for: key, machine: machine),
              let route = currentComposerRoute(endpoint, machine: machine),
              let attachment = route.attachments[sessionID], let binding = attachment.sendBinding,
              let mode = route.paths.modelSelection(for: sessionID, attachment: attachment),
              let catalogRoute = sessionControlsSupport(machineID: machine.id).route,
              let catalogHello = helloAcksByEndpoint[catalogRoute.endpoint], catalogHello.isSessionlessHub,
              let authority = catalogHello.authorityKey,
              helloAcksByEndpoint[endpoint]?.authorityKey == authority else { return nil }
        if endpoint.relayPin != nil {
            guard let latestHub = helloAcksByEndpoint[endpoint]?.ack, latestHub.composerModelSelection == .relay,
                  HubSupport.check(latestHub, needs: [.sessionControls, .unifiedComposer]).isSupported else { return nil }
        }
        let profile = sessionProfileRecords[key]?.profile
        guard profile == nil || profile?.state == .current else { return nil }
        return ComposerModelTarget(socket: route.controller.socket, attachment: attachment.id,
                                   catalogRoute: catalogRoute, binding: binding, mode: mode,
                                   profileID: profile?.id ?? AccountProfileID.builtInDefault,
                                   profileLabel: profile?.label ?? "Default profile")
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
            guard let requested = selection.effort ?? model.defaultEffort, model.efforts.contains(requested) else {
                draft.modelChoiceNotice = "Choose a listed effort for this model."
                return
            }
            effort = requested
        } else {
            effort = nil
        }
        draft.modelChoice = ComposerDraftModelChoice(target: target,
            selection: .init(model: model.id, effort: effort), label: model.label)
        draft.modelChoiceNotice = nil
    }

    public func reconcileComposerModel(machineID: String, sessionID: String) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let draft = drafts.existing(key) else { return }
        if let choice = draft.modelChoice, choice.target != composerModelTarget(machineID: machineID, sessionID: sessionID) {
            draft.modelChoice = nil
            draft.modelChoiceNotice = "The model choice was cleared when the session connection or profile changed."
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
