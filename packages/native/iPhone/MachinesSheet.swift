import RemiKit
import RemiUI
import SwiftUI
import UIKit

/// The machines sheet: every machine with its connection controls, recovery and approval
/// help. It takes plain values and closures and never reads the store.
///
/// Add machine and Pair again present pairing on top of this sheet, so closing pairing
/// returns here. `pairingContent` builds the pairing screen; its argument closes it.
struct PhoneMachinesSheet<PairingContent: View>: View {
    let machines: [RemiMachineSummary]
    let states: [MachineState]
    let publicIdentity: PublicClientIdentity?
    let enablingRelayNotifications: Bool
    let onRemove: (String) -> Void
    let onRetryApproval: (MachineEndpoint) -> Void
    let onRetryConnection: (MachineEndpoint) -> Void
    let onSetConnectionPreference: (MachineEndpoint, MachineConnectionPreference) -> Void
    let onEnableRelayNotifications: (MachineEndpoint) -> Void
    let onDone: () -> Void
    @ViewBuilder let pairingContent: (_ close: @escaping () -> Void) -> PairingContent
    @State private var showsPairing = false
    var notificationStates: [String: PairedNotificationState] = [:]
    var onRevokeNotifications: (MachineEndpoint) -> Void = { _ in }
    /// The read-only Profiles list of a machine (#1788), and the note its entry shows (a machine
    /// without `session_profiles` gets the update and restart explanation there).
    var profiles: PhoneMachineProfilesEntry?

    var body: some View {
        NavigationStack {
            ScrollView {
                MachinesSection(
                    machines: machines,
                    states: states,
                    publicIdentity: publicIdentity,
                    onRemove: onRemove,
                    onRetryApproval: onRetryApproval,
                    onRetryConnection: onRetryConnection,
                    onSetConnectionPreference: onSetConnectionPreference,
                    onPairAgain: { showsPairing = true },
                    onEnableRelayNotifications: onEnableRelayNotifications,
                    enablingRelayNotifications: enablingRelayNotifications,
                    showsTitle: false,
                    notificationStates: notificationStates,
                    onRevokeNotifications: onRevokeNotifications,
                    profiles: profiles
                )
                .padding(RemiTheme.Spacing.m)
            }
            .navigationTitle("Machines")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onDone)
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("Add machine", systemImage: "desktopcomputer.and.arrow.down") { showsPairing = true }
                }
            }
        }
        .sheet(isPresented: $showsPairing) {
            pairingContent { showsPairing = false }
        }
    }
}

struct MachinesSection: View {
    let machines: [RemiMachineSummary]
    let states: [MachineState]
    let publicIdentity: PublicClientIdentity?
    let onRemove: (String) -> Void
    let onRetryApproval: (MachineEndpoint) -> Void
    let onRetryConnection: (MachineEndpoint) -> Void
    let onSetConnectionPreference: (MachineEndpoint, MachineConnectionPreference) -> Void
    let onPairAgain: () -> Void
    let onEnableRelayNotifications: (MachineEndpoint) -> Void
    let enablingRelayNotifications: Bool
    let showsTitle: Bool
    @State private var pendingRemoval: RemiMachineSummary?
    var notificationStates: [String: PairedNotificationState] = [:]
    var onRevokeNotifications: (MachineEndpoint) -> Void = { _ in }
    var profiles: PhoneMachineProfilesEntry?

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            if showsTitle {
                Text("Machines").font(.title2.weight(.bold))
            }
            if machines.isEmpty {
                ContentUnavailableView {
                    Label("No machines", systemImage: "desktopcomputer")
                } description: {
                    Text("Add a machine to see its sessions and answer the moments that need you.")
                } actions: {
                    Button("Add machine", systemImage: "desktopcomputer.and.arrow.down", action: onPairAgain)
                        .buttonStyle(.glass)
                }
                .frame(maxWidth: .infinity)
            }
            ForEach(machines) { machine in
                let state = states.first { $0.id == machine.id }
                PhoneMachineManagementRow(
                    machine: machine,
                    state: state,
                    enablingRelayNotifications: enablingRelayNotifications,
                    onEnableRelayNotifications: onEnableRelayNotifications,
                    onRetryConnection: onRetryConnection,
                    onSetConnectionPreference: onSetConnectionPreference,
                    onRemove: { pendingRemoval = machine },
                    notificationState: notificationStates[machine.id],
                    onRevokeNotifications: onRevokeNotifications
                )
                if let profiles, let state = states.first(where: { $0.id == machine.id }) {
                    PhoneMachineProfilesLink(
                        machineName: machine.name,
                        count: profiles.count(state),
                        note: profiles.note(state)
                    ) {
                        profiles.content(state)
                    }
                }
                if let state = states.first(where: { $0.id == machine.id }),
                   case .waitingForApproval(let fingerprint) = state.status {
                    ApprovalHelp(
                        machineName: machine.name,
                        fingerprint: fingerprint,
                        command: publicIdentity?.authorizeCommand(label: UIDevice.current.name),
                        onRetry: { onRetryApproval(state.endpoint) }
                    )
                }
                if let state = states.first(where: { $0.id == machine.id }),
                   case .waitingForRelayConfirmation(let fingerprint) = state.status {
                    RelayConfirmationHelp(machineName: machine.name, fingerprint: fingerprint)
                }
                if let state = states.first(where: { $0.id == machine.id }) {
                    PhoneMachineRecoveryHelp(
                        machineName: machine.name,
                        state: RemiMachineRecoveryState.resolve(
                            status: state.status,
                            isRelay: state.endpoint.relayPin != nil
                        ),
                        onRetry: state.allowsConnectionRetry ? { onRetryConnection(state.endpoint) } : nil,
                        onPairAgain: onPairAgain
                    )
                }
                if machine.id != machines.last?.id { Divider() }
            }
        }
        .alert(
            "Remove machine?",
            isPresented: Binding(
                get: { pendingRemoval != nil },
                set: { if !$0 { pendingRemoval = nil } }
            ),
            presenting: pendingRemoval
        ) { machine in
            Button("Remove", role: .destructive) {
                onRemove(machine.id)
                pendingRemoval = nil
            }
            Button("Cancel", role: .cancel) { pendingRemoval = nil }
        } message: { machine in
            Text("Remi will forget \(machine.name) and its cached conversations on this device. Sessions on the machine keep running.")
        }
    }
}

/// How the Machines sheet reaches a machine's Profiles manager without reading the store itself.
struct PhoneMachineProfilesEntry {
    let count: (MachineState) -> Int?
    let note: (MachineState) -> String?
    let content: (MachineState) -> AnyView
}

/// The Profiles entry under a machine: a calm row with an optional count and disclosure chevron.
private struct PhoneMachineProfilesLink<Destination: View>: View {
    let machineName: String
    let count: Int?
    let note: String?
    @ViewBuilder let destination: () -> Destination

    var body: some View {
        NavigationLink {
            destination()
                .navigationTitle("Profiles")
                .navigationBarTitleDisplayMode(.inline)
        } label: {
            HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    Label("Profiles", systemImage: "person.crop.rectangle.stack")
                        .foregroundStyle(.primary)
                    if let note {
                        Text(verbatim: note)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: RemiTheme.Spacing.xs)
                if let count {
                    Text(count, format: .number)
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
            .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: accessibilityLabel))
    }

    private var accessibilityLabel: String {
        var parts = ["Profiles on \(machineName)"]
        if let count { parts.append(count == 1 ? "1 profile" : "\(count) profiles") }
        if let note { parts.append(note) }
        return parts.joined(separator: ", ")
    }
}

struct PhoneMachineRecoveryHelp: View {
    let machineName: String
    let state: RemiMachineRecoveryState
    /// Nil when a retry cannot help, such as a secure entry for this device's own address.
    let onRetry: (() -> Void)?
    let onPairAgain: () -> Void

    var body: some View {
        switch state {
        case .retryableOffline:
            recoveryCard(
                title: "Machine offline",
                detail: "Remi is not connected to \(machineName).",
                actionTitle: onRetry == nil ? nil : "Retry connection",
                systemImage: "arrow.clockwise",
                action: onRetry
            )
        case .retryableUnavailable(let reason):
            recoveryCard(
                title: "Machine unavailable",
                detail: reason ?? "Remi could not connect to \(machineName).",
                actionTitle: onRetry == nil ? nil : "Retry connection",
                systemImage: "arrow.clockwise",
                action: onRetry
            )
        case .relayOffline:
            recoveryCard(
                title: "Relay machine offline",
                detail: "Remi will reconnect through the relay when \(machineName) becomes available."
            )
        case .relayNeedsFreshPairing(let reason):
            recoveryCard(
                title: "Relay pairing unavailable",
                detail: relayPairingDetail(reason),
                actionTitle: "Pair again",
                systemImage: "arrow.trianglehead.2.clockwise.rotate.90",
                action: onPairAgain
            )
        case .none, .waitingForDirectApproval, .waitingForRelayConfirmation:
            EmptyView()
        }
    }

    private func recoveryCard(
        title: LocalizedStringKey,
        detail: String,
        actionTitle: LocalizedStringKey? = nil,
        systemImage: String = "network.slash",
        action: (() -> Void)? = nil
    ) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            Label(title, systemImage: "desktopcomputer.trianglebadge.exclamationmark")
                .font(.headline)
            Text(detail)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            if let actionTitle, let action {
                Button(actionTitle, systemImage: systemImage, action: action)
                    .buttonStyle(.glass)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    .contentShape(.rect)
            }
        }
        .padding(RemiTheme.Spacing.m)
        .background(.quaternary.opacity(0.45), in: .rect(cornerRadius: RemiTheme.Radius.control))
    }

    private func relayPairingDetail(_ reason: String?) -> String {
        let instruction = "Create a fresh relay pairing token on \(machineName)."
        guard let reason, !reason.isEmpty else { return instruction }
        return "\(reason) \(instruction)"
    }
}

struct RelayConfirmationHelp: View {
    let machineName: String
    let fingerprint: String

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            Label("Terminal confirmation needed", systemImage: "checkmark.shield")
                .font(.headline)

            Text("On \(machineName), compare this fingerprint before approving the relay connection.")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            Text(fingerprint)
                .font(.system(.body, design: .monospaced, weight: .semibold))
                .textSelection(.enabled)

            Text("The pairing token does not authorize this phone by itself.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(RemiTheme.Spacing.m)
        .background(.quaternary.opacity(0.45), in: .rect(cornerRadius: RemiTheme.Radius.control))
    }
}

struct PhoneMachineManagementRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let machine: RemiMachineSummary
    let state: MachineState?
    let enablingRelayNotifications: Bool
    let onEnableRelayNotifications: (MachineEndpoint) -> Void
    let onRetryConnection: (MachineEndpoint) -> Void
    let onSetConnectionPreference: (MachineEndpoint, MachineConnectionPreference) -> Void
    let onRemove: () -> Void
    var notificationState: PairedNotificationState? = nil
    var onRevokeNotifications: (MachineEndpoint) -> Void = { _ in }

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.s))
            : AnyLayout(HStackLayout(alignment: .center, spacing: RemiTheme.Spacing.s))

        layout {
            RemiMachineRow(machine: machine)
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(1)

            Menu {
                if let state {
                    // A secure entry offers only the choices its own wss:// routes can use (#1641).
                    Picker("Connection layer", selection: Binding(
                        get: { state.connectionPreference },
                        set: { onSetConnectionPreference(state.endpoint, $0) }
                    )) {
                        ForEach(state.applicableConnectionPreferences) { preference in
                            Text(preference.title).tag(preference)
                        }
                    }
                    Divider()
                    if state.isSecureProfile {
                        Label("Secure (WSS) only", systemImage: "lock.fill")
                    }
                    Text("Active: \(activeText(state))")
                    if let attempted = state.attemptedConnectionLayer { Text("Attempting: \(attempted.title)") }
                    if let progress = state.recoveryProgress { Text(progress.message) }
                }
                if let state, canRetryConnection(state) {
                    Button("Retry connection", systemImage: "arrow.clockwise") {
                        onRetryConnection(state.endpoint)
                    }
                }
                if let state {
                    PairedNotificationControls(state: notificationState, busy: enablingRelayNotifications,
                        connected: state.status == .connected,
                        enable: { onEnableRelayNotifications(state.endpoint) },
                        revoke: { onRevokeNotifications(state.endpoint) })
                }
                Button("Remove machine", systemImage: "trash", role: .destructive) {
                    onRemove()
                }
            } label: {
                if dynamicTypeSize.isAccessibilitySize {
                    Label("Machine actions", systemImage: "ellipsis.circle")
                } else {
                    Label("Machine actions", systemImage: "ellipsis.circle")
                        .labelStyle(.iconOnly)
                        .font(.title3)
                        .frame(
                            width: RemiTheme.Size.minimumTapTarget,
                            height: RemiTheme.Size.minimumTapTarget
                        )
                        .contentShape(.rect)
                }
            }
        }
    }

    private func activeText(_ state: MachineState) -> String {
        guard let layer = state.activeConnectionLayer else { return "Not connected" }
        return state.isSecureProfile ? "Secure (WSS) over \(layer.title)" : layer.title
    }

    private func canRetryConnection(_ state: MachineState) -> Bool {
        guard state.allowsConnectionRetry else { return false }
        return state.sessionConnectionIssue != nil || state.recoveryProgress?.allowsRetry == true || RemiMachineRecoveryState.resolve(
            status: state.status,
            isRelay: state.endpoint.relayPin != nil
        ).allowsConnectionRetry
    }
}

struct ApprovalHelp: View {
    let machineName: String
    let fingerprint: String
    let command: String?
    let onRetry: () -> Void
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            Label("Approval needed", systemImage: "person.badge.key")
                .font(.headline)
            Text("On \(machineName), compare this fingerprint and authorize this iPhone.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            Text(fingerprint)
                .font(.system(.body, design: .monospaced).weight(.semibold))
                .textSelection(.enabled)

            if let command {
                Text(command)
                    .font(.system(.footnote, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(RemiTheme.Spacing.s)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.background, in: .rect(cornerRadius: RemiTheme.Radius.control))

                Button(copied ? "Command copied" : "Copy authorization command", systemImage: copied ? "checkmark" : "doc.on.doc") {
                    UIPasteboard.general.string = command
                    copied = true
                }
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .contentShape(.rect)
            }
            Button("Retry connection", systemImage: "arrow.clockwise", action: onRetry)
                .buttonStyle(.glass)
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .contentShape(.rect)
        }
        .padding(RemiTheme.Spacing.m)
        .background(.quaternary.opacity(0.45), in: .rect(cornerRadius: RemiTheme.Radius.control))
    }
}
