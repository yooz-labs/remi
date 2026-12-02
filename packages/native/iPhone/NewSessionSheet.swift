import RemiKit
import RemiUI
import SwiftUI

struct PhoneNewSessionSheet: View {
    @Environment(\.dismiss) private var dismiss

    let machines: [MachineState]
    let recentRepositories: [String: [RecentRepository]]
    /// Display labels by machine id, from `RemiMachineStripPresentation.uniqueLabels`, so two
    /// machines with the same name read differently. A machine missing here uses its own name.
    let machineLabels: [String: String]
    /// The machine the person narrowed the drawer to, which may not be offered here.
    let preferredMachineID: String?
    let onCreate: (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void

    @State private var draft: NewSessionDraft
    @FocusState private var repositoryFocused: Bool

    init(
        machines: [MachineState],
        recentRepositories: [String: [RecentRepository]],
        machineLabels: [String: String] = [:],
        preferredMachineID: String? = nil,
        preferredRepository: String? = nil,
        store: MachineStore? = nil,
        onCreate: @escaping (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void
    ) {
        self.machines = machines
        self.recentRepositories = recentRepositories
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
        NavigationStack {
            ScrollViewReader { proxy in
            Form {
                // A create that did not start a session is shown first, where Create was tapped.
                if draft.profileCreateMessage != nil {
                    Section {
                        RemiProfileCreateResult(draft: draft)
                    }
                }

                Section {
                    Picker("Machine", selection: $draft.machineID) {
                        ForEach(machines) { machine in
                            Text(label(for: machine)).tag(machine.id)
                        }
                    }
                } header: {
                    Label("Machine", systemImage: "desktopcomputer")
                } footer: {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                        if let note = unavailableNote { Text(verbatim: note) }
                        Text("The selected machine provides the available repositories, harnesses, and workspace features.")
                    }
                }

                Section {
                    if !draft.recentRepositories.isEmpty {
                        Picker("Recent repository", selection: recentRepositorySelection) {
                            Text("Choose a repository").tag("")
                            ForEach(draft.recentRepositories) { item in
                                VStack(alignment: .leading) {
                                    Text(RemiDisplayText.escape(item.name))
                                    Text(RemiDisplayText.escape(item.repository)).font(.caption).foregroundStyle(.secondary)
                                }
                                .tag(item.repository)
                            }
                        }
                    }

                    if draft.workspaceCapable {
                        TextField("Repository path", text: $draft.repository)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($repositoryFocused)
                            .onSubmit { draft.commitDestination() }
                    } else {
                        TextField("Existing directory", text: $draft.repository)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($repositoryFocused)
                            .onSubmit { draft.commitDestination() }
                    }
                } header: {
                    if draft.workspaceCapable {
                        Label("Repository", systemImage: "folder")
                    } else {
                        Label("Directory", systemImage: "folder")
                    }
                } footer: {
                    if draft.workspaceCapable {
                        Text("Use an absolute path or a path under ~ on this machine.")
                    } else {
                        Text("This machine does not support workspaces yet, so Remi will start in this existing directory.")
                    }
                }

                if draft.workspaceCapable {
                    Section {
                        Toggle("Create a new branch and worktree", isOn: $draft.createsWorktree)
                        if draft.createsWorktree {
                            TextField("Branch name", text: $draft.branch)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            TextField("Base (optional)", text: $draft.base)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                    } header: {
                        Label("Workspace", systemImage: "arrow.triangle.branch")
                    } footer: {
                        if draft.createsWorktree {
                            Text("The machine creates a separate worktree next to the repository. Remi does not delete it when the session ends.")
                        } else {
                            Text("The session starts in the repository’s main worktree.")
                        }
                    }
                }

                Section {
                    Picker("Harness", selection: $draft.harness) {
                        ForEach(draft.availableHarnesses, id: \.self) { value in
                            Text(NewSessionDraft.harnessName(value)).tag(value)
                        }
                    }

                    if draft.usesProfiles {
                        RemiNewSessionProfileRows(draft: draft)
                    }

                    TextField("Model (optional)", text: $draft.model)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(create)
                } header: {
                    Label("Agent", systemImage: "sparkles")
                } footer: {
                    Text("Leave this empty to use the harness default configured on the machine.")
                }

                Section {
                    LabeledContent("Machine", value: draft.selectedMachine.map(label(for:)) ?? "Unavailable")
                    LabeledContent("Destination", value: draft.destinationSummary)
                    LabeledContent("Harness", value: NewSessionDraft.harnessName(draft.harness))
                    if draft.usesProfiles {
                        LabeledContent("Profile") {
                            Text(verbatim: draft.selectedProfile.map { RemiSessionProfileBadge.oneLine($0.label) } ?? "Not chosen")
                        }
                    }
                } header: {
                    Label("Launch summary", systemImage: "checklist")
                }
            }
            .disabled(draft.isCreatingInProfile)
            .onChange(of: repositoryFocused) { _, focused in
                if !focused { draft.commitDestination() }
            }
            .onChange(of: draft.profileSupport.route) { _, _ in draft.profileRouteChanged() }
            .onChange(of: draft.profileCreated) { _, created in
                if created { dismiss() }
            }
            .onDisappear { draft.closeProfileFlow() }
            .onChange(of: draft.profileCreateResultRevision) { _, _ in
                withAnimation { proxy.scrollTo(RemiProfileCreateResultPresentation.anchorID, anchor: .top) }
                RemiProfileCreateResult.announce(draft)
            }
            }
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(draft.isCreatingInProfile ? "Creating…" : "Create") { create() }
                        .disabled(!draft.canCreate)
                        .accessibilityHint("Starts the session using the launch summary")
                }
            }
        }
    }

    private var unavailableNote: String? {
        RemiNewSessionPreference.unavailableNote(
            preferredMachineID: preferredMachineID,
            availableMachineIDs: machines.map(\.id),
            labels: machineLabels
        )
    }

    private func label(for machine: MachineState) -> String {
        machineLabels[machine.id] ?? RemiDisplayText.escape(machine.displayName)
    }

    /// A recent repository is a committed destination: it is looked up at once.
    private var recentRepositorySelection: Binding<String> {
        Binding(get: { draft.repository }, set: {
            draft.repository = $0
            draft.commitDestination()
        })
    }

    private func create() {
        // A capable machine's sheet stays open until the matching result; a refusal keeps the draft.
        if draft.usesProfiles {
            draft.createInProfile()
            return
        }
        guard let submission = draft.submission else { return }
        onCreate(
            submission.endpoint,
            submission.directory,
            submission.harness,
            submission.arguments,
            submission.workspace
        )
        dismiss()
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
                )
            ]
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
