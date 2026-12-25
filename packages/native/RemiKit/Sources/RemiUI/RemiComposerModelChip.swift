import RemiKit
import SwiftUI

@MainActor
public struct RemiComposerModelActions {
    let store: MachineStore
    let machineID: String
    let sessionID: String
    let newSession: () -> Void

    public init(store: MachineStore, machineID: String, sessionID: String, newSession: @escaping () -> Void) {
        self.store = store
        self.machineID = machineID
        self.sessionID = sessionID
        self.newSession = newSession
    }

    var target: ComposerModelTarget? { store.composerModelTarget(machineID: machineID, sessionID: sessionID) }

    func reconcile() { store.reconcileComposerModel(machineID: machineID, sessionID: sessionID) }
}

struct RemiComposerModelChip: View {
    let controls: SessionControls?
    let draft: SessionDraft
    let actions: RemiComposerModelActions?
    let usage: RemiSessionProfileUsage?
    @State private var showing = false
    @State private var choices: SessionChoicesState?
    @State private var ticket: SessionChoicesTicket?
    @ScaledMetric(relativeTo: .caption) private var maxWidth = 132.0
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    private var compact: Bool { horizontalSizeClass == .compact }
    #endif

    private var modelChoice: ComposerDraftModelChoice? { draft.modelChoice }

    private var title: String {
        guard let choice = modelChoice, actions?.target != nil else {
            return RemiSessionModelHeader.displayText(for: controls)
        }
        let controls = SessionControls(model: .init(id: choice.selection.model, label: choice.label),
                                       effort: choice.selection.effort)
        let label = RemiSessionModelHeader.displayText(for: controls)
        switch choice.state {
        case .pending: return "Next: \(label)"
        case .confirmed: return label
        case .unconfirmed: return "Unconfirmed: \(label)"
        case .unavailable: return "Reselect: \(label)"
        }
    }

    var body: some View {
        Group {
            if let actions, let target = actions.target {
                #if os(iOS)
                if compact {
                    button(actions: actions, target: target)
                        .sheet(isPresented: $showing) { NavigationStack { picker(actions: actions, target: target) } }
                } else {
                    button(actions: actions, target: target)
                        .popover(isPresented: $showing) { picker(actions: actions, target: target).frame(width: 360, height: 420) }
                }
                #else
                button(actions: actions, target: target)
                    .popover(isPresented: $showing) { picker(actions: actions, target: target).frame(width: 360, height: 420) }
                #endif
            } else {
                Text(verbatim: title)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: maxWidth)
                    .accessibilityLabel(Text(verbatim: RemiSessionModelHeader.accessibilityLabel(for: controls)))
            }
        }
        .onChange(of: actions?.target, initial: true) {
            actions?.reconcile()
            showing = false
            choices = nil
        }
        .onChange(of: showing) {
            if !showing, let ticket {
                actions?.store.cancelSessionChoices(ticket)
                self.ticket = nil
            }
        }
    }

    private func button(actions: RemiComposerModelActions, target: ComposerModelTarget) -> some View {
        Button {
            choices = nil
            ticket = actions.store.requestComposerModels(
                machineID: actions.machineID, sessionID: actions.sessionID, target: target
            ) { outcome in
                ticket = nil
                switch outcome {
                case .response(let response):
                    switch response.status {
                    case .listed: choices = .listed(response.models)
                    case .notOffered: choices = .notOffered
                    case .signedOut: choices = .signedOut
                    case .unavailable: choices = .unavailable
                    }
                case .failed: choices = .unavailable
                }
            }
            choices = ticket.map { .loading(requestID: $0.requestID) } ?? .unavailable
            showing = true
        } label: {
            HStack(spacing: RemiTheme.Spacing.xxs) {
                if modelChoice?.state == .pending {
                    Image(systemName: "clock").accessibilityHidden(true)
                }
                Text(verbatim: title).lineLimit(1)
                Image(systemName: "chevron.down").accessibilityHidden(true)
            }
            .font(.caption)
            .frame(maxWidth: maxWidth, minHeight: RemiTheme.Size.minimumTapTarget)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Choose model")
        .accessibilityValue(Text(verbatim: title))
    }

    private func picker(actions: RemiComposerModelActions, target: ComposerModelTarget) -> some View {
        RemiComposerModelPicker(
            profileLabel: target.profileLabel, usage: usage, choices: choices, selected: modelChoice?.selection,
            close: { showing = false },
            newSession: {
                showing = false
                actions.newSession()
            }
        ) { selection, models in
            actions.store.stageComposerModel(machineID: actions.machineID, sessionID: actions.sessionID,
                                             target: target, selection: selection, models: models)
            if selection.model == nil || target.mode == .message { showing = false }
        }
    }
}

struct RemiComposerModelPicker: View {
    let profileLabel: String
    let usage: RemiSessionProfileUsage?
    let choices: SessionChoicesState?
    let selected: ComposerModelSelection?
    let close: () -> Void
    let newSession: () -> Void
    let select: (SessionChoiceSelection, [SessionModelChoice]) -> Void

    var body: some View {
        let models: [SessionModelChoice] = if case .listed(let models) = choices { models } else { [] }
        let choice = SessionChoiceSelection(model: selected?.model, effort: selected?.effort)
        let chosen = choice.selectedModel(in: models)
        let status: String? = switch choices {
        case .loading: "Asking for the models..."
        case .notOffered: "No choices are offered for this profile."
        case .signedOut: "This profile is signed out on the computer."
        case .unavailable: "The models could not be read."
        case .listed, nil: nil
        }
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            HStack {
                let label = Text(verbatim: "Profile · \(SessionChoicesCopy.choiceText(profileLabel))")
                if let usage { RemiProfileUsageBadge(usage: usage) { label } }
                else { label }
                Spacer()
                Button("Done", action: close)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            }
            .padding(.horizontal, RemiTheme.Spacing.m)
            Text("Used from your next message.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, RemiTheme.Spacing.m)
            RemiModelPicker(models: models, chosenModel: chosen, selectedEffort: selected?.effort,
                            status: status, choices: choices, inSession: true, selectedModelID: selected?.model) { selection in
                select(selection, models)
            }
            Button("New session on another profile", action: newSession)
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .padding(.horizontal, RemiTheme.Spacing.m)
        }
        .padding(.vertical, RemiTheme.Spacing.s)
    }
}
