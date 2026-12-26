import RemiKit
import RemiUI
import SwiftUI

struct PhoneNewSessionSheet: View {
    @Environment(\.dismiss) private var dismiss

    let machineLabels: [String: String]
    let preferredMachineID: String?
    let onCreate: (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void

    @State private var draft: NewSessionDraft

    init(
        machines: [MachineState],
        recentRepositories: [String: [RecentRepository]],
        machineLabels: [String: String] = [:],
        preferredMachineID: String? = nil,
        preferredRepository: String? = nil,
        store: MachineStore? = nil,
        onCreate: @escaping (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void
    ) {
        self.machineLabels = machineLabels
        self.preferredMachineID = preferredMachineID
        self.onCreate = onCreate
        _draft = State(initialValue: NewSessionDraft(
            machines: machines,
            recentRepositoriesByMachine: recentRepositories,
            preferredMachineID: preferredMachineID,
            preferredRepository: preferredRepository,
            store: store
        ))
    }

    var body: some View {
        RemiNewSessionSheet(
            draft: draft,
            machineLabels: machineLabels,
            preferredMachineID: preferredMachineID,
            onCreate: onCreate,
            onDismiss: { dismiss() }
        )
    }
}

#if DEBUG
private var newSessionPreviewMachine: MachineState {
    var machine = MachineState(
        endpoint: MachineEndpoint(host: "studio.local", port: 18765),
        displayName: "Studio"
    )
    machine.status = .connected
    machine.capabilities = ["workspaces"]
    machine.harnesses = ["claude", "codex"]
    return machine
}

#Preview("New session") {
    PhoneNewSessionSheet(
        machines: [newSessionPreviewMachine],
        recentRepositories: [
            newSessionPreviewMachine.id: [
                RecentRepository(
                    repository: "/Users/yahya/Projects/remi",
                    name: "remi",
                    lastUsedAt: "2026-10-08T20:00:00.000Z"
                ),
            ],
        ],
        onCreate: { _, _, _, _, _ in }
    )
}

#Preview("New session · Accessibility") {
    PhoneNewSessionSheet(
        machines: [newSessionPreviewMachine],
        recentRepositories: [:],
        onCreate: { _, _, _, _, _ in }
    )
    .environment(\.dynamicTypeSize, .accessibility5)
}
#endif
