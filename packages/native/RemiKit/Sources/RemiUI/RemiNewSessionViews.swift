import Foundation
import Observation
import RemiKit
import SwiftUI

#if DEBUG
/// Reports laid-out interactive target labels, accessibility values, and global frames
/// for headless simulator verification.
private struct RemiTargetFrameReporterKey: EnvironmentKey {
    static let defaultValue: (@MainActor (String, String, CGRect) -> Void)? = nil
}

public extension EnvironmentValues {
    var remiTargetFrameReporter: (@MainActor (String, String, CGRect) -> Void)? {
        get { self[RemiTargetFrameReporterKey.self] }
        set { self[RemiTargetFrameReporterKey.self] = newValue }
    }
}

private struct RemiTargetFrameProbe: ViewModifier {
    @Environment(\.remiTargetFrameReporter) private var reporter
    let name: String
    let value: String

    func body(content: Content) -> some View {
        content.background {
            if let reporter {
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { reporter(name, value, proxy.frame(in: .global)) }
                        .onChange(of: proxy.frame(in: .global)) { _, frame in reporter(name, value, frame) }
                        .onChange(of: value) { _, newValue in reporter(name, newValue, proxy.frame(in: .global)) }
                }
            }
        }
    }
}
#endif

private extension View {
    func remiReportTarget(_ name: String, value: String = "") -> some View {
        #if DEBUG
        modifier(RemiTargetFrameProbe(name: name, value: value))
        #else
        self
        #endif
    }
}

public enum RemiNewSessionPickerRoute: Hashable, Sendable {
    case folder
    case profile
    case model
}

// Calm two-group new-session sheet shared across iPhone, iPad and Mac (ADR 0056).
// Compact width pushes Folder, Profile and Model inside the sheet's NavigationStack;
// regular width (iPad) and Mac open them in calm popovers.

public struct RemiNewSessionSheet: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    @Bindable private var draft: NewSessionDraft
    private let machineLabels: [String: String]
    private let preferredMachineID: String?
    private let fixedNow: Date?
    private let onCreate: (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void
    private let onDismiss: () -> Void

    @State private var showingFolderPopover = false
    @State private var showingProfilePopover = false
    @State private var showingModelPopover = false
    #if os(iOS)
    @State private var navigationPath: [RemiNewSessionPickerRoute] = []
    #endif
    #if DEBUG
    private let initialOpenPicker: RemiNewSessionPickerRoute?
    @State private var didOpenInitialPicker = false
    #endif

    public init(
        draft: NewSessionDraft,
        machineLabels: [String: String] = [:],
        preferredMachineID: String? = nil,
        fixedNow: Date? = nil,
        onCreate: @escaping (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.draft = draft
        self.machineLabels = machineLabels
        self.preferredMachineID = preferredMachineID
        self.fixedNow = fixedNow
        self.onCreate = onCreate
        self.onDismiss = onDismiss
        #if DEBUG
        self.initialOpenPicker = nil
        #endif
    }

    #if DEBUG
    public init(
        draft: NewSessionDraft,
        machineLabels: [String: String] = [:],
        preferredMachineID: String? = nil,
        fixedNow: Date? = nil,
        initialOpenPicker: RemiNewSessionPickerRoute?,
        onCreate: @escaping (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.draft = draft
        self.machineLabels = machineLabels
        self.preferredMachineID = preferredMachineID
        self.fixedNow = fixedNow
        self.initialOpenPicker = initialOpenPicker
        self.onCreate = onCreate
        self.onDismiss = onDismiss
    }
    #endif

    private var usesPushedPickers: Bool {
        #if os(iOS)
        horizontalSizeClass == .compact
        #else
        false
        #endif
    }

    private var formDisabled: Bool {
        draft.isCreatingInProfile || draft.isConnectionLost
    }

    public var body: some View {
        #if os(iOS)
        iosBody
        #else
        macBody
        #endif
    }

    #if os(iOS)
    private var iosBody: some View {
        NavigationStack(path: $navigationPath) {
            VStack(spacing: 0) {
                statusNotices
                formContent
            }
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: RemiNewSessionPickerRoute.self) { route in
                switch route {
                case .folder:
                    RemiNewSessionFolderPicker(draft: draft)
                case .profile:
                    RemiNewSessionProfilePicker(
                        draft: draft,
                        machineLabel: selectedMachineLabel,
                        fixedNow: fixedNow
                    )
                case .model:
                    RemiNewSessionModelPicker(draft: draft, machineLabel: selectedMachineLabel)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { onDismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(draft.isCreatingInProfile ? "Starting…" : "Start") { start() }
                        .buttonStyle(.borderedProminent)
                        .tint(RemiTheme.Color.accentFill)
                        .disabled(!draft.canCreate)
                        .frame(minWidth: RemiTheme.Size.minimumTapTarget, minHeight: RemiTheme.Size.minimumTapTarget)
                        .remiReportTarget("Start", value: draft.canCreate ? "enabled" : "disabled")
                }
            }
        }
        #if DEBUG
        .onAppear {
            guard let picker = initialOpenPicker, !didOpenInitialPicker else { return }
            didOpenInitialPicker = true
            if usesPushedPickers {
                navigationPath.append(picker)
            } else {
                switch picker {
                case .folder: showingFolderPopover = true
                case .profile: showingProfilePopover = true
                case .model: showingModelPopover = true
                }
            }
        }
        #endif
        .onChange(of: draft.liveAdmittedRoute) { _, _ in draft.profileRouteChanged() }
        .onChange(of: draft.profileSupport.route) { _, _ in draft.profileRouteChanged() }
        .onChange(of: draft.profileCreated) { _, created in if created { onDismiss() } }
        .onChange(of: draft.profileCreateResultRevision) { _, _ in RemiProfileCreateResult.announce(draft) }
        .onDisappear { draft.closeProfileFlow() }
    }
    #endif

    #if os(macOS)
    private var macBody: some View {
        VStack(spacing: 0) {
            HStack {
                Text("New session")
                    .font(.title3.weight(.semibold))
                Spacer()
            }
            .padding(.horizontal, RemiTheme.Spacing.l)
            .padding(.top, RemiTheme.Spacing.m)
            .padding(.bottom, RemiTheme.Spacing.s)

            let resetMessage = draft.choiceResetDisplayMessage(machineLabel: selectedMachineLabel)
            if draft.isConnectionLost || resetMessage != nil {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    if draft.isConnectionLost {
                        connectionLostNotice
                    }
                    if let resetMessage {
                        choiceResetNotice(resetMessage)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, RemiTheme.Spacing.l)
                .padding(.bottom, RemiTheme.Spacing.xs)
            }

            formContent
                .formStyle(.grouped)

            Divider()

            if draft.profileCreateMessage != nil {
                RemiProfileCreateResult(draft: draft)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, RemiTheme.Spacing.m)
                    .padding(.top, RemiTheme.Spacing.s)
            }

            HStack(spacing: RemiTheme.Spacing.s) {
                Spacer(minLength: 0)
                Button("Cancel", role: .cancel) { onDismiss() }
                Button(draft.isCreatingInProfile ? "Starting…" : "Start") { start() }
                    .buttonStyle(.borderedProminent)
                    .tint(RemiTheme.Color.accentFill)
                    .disabled(!draft.canCreate)
                    .keyboardShortcut(.defaultAction)
            }
            .padding(RemiTheme.Spacing.m)
        }
        .frame(
            minWidth: 460,
            idealWidth: dynamicTypeSize.isAccessibilitySize ? 640 : 520,
            maxWidth: 680,
            minHeight: dynamicTypeSize.isAccessibilitySize ? 580 : 500,
            idealHeight: dynamicTypeSize.isAccessibilitySize ? 680 : 560,
            maxHeight: 740
        )
        .onChange(of: draft.liveAdmittedRoute) { _, _ in draft.profileRouteChanged() }
        .onChange(of: draft.profileSupport.route) { _, _ in draft.profileRouteChanged() }
        .onChange(of: draft.profileCreated) { _, created in if created { onDismiss() } }
        .onDisappear { draft.closeProfileFlow() }
        .onChange(of: draft.profileCreateResultRevision) { _, _ in RemiProfileCreateResult.announce(draft) }
    }
    #endif

    @ViewBuilder private var statusNotices: some View {
        let resetMessage = draft.choiceResetDisplayMessage(machineLabel: selectedMachineLabel)
        if draft.isConnectionLost || draft.profileCreateMessage != nil || resetMessage != nil {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                if draft.isConnectionLost {
                    connectionLostNotice
                }
                if draft.profileCreateMessage != nil {
                    RemiProfileCreateResult(draft: draft)
                }
                if let resetMessage {
                    choiceResetNotice(resetMessage)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.vertical, RemiTheme.Spacing.s)
            .background(RemiTheme.Color.surface)
            Divider()
        }
    }

    private var formContent: some View {
        Form {
            whereSection
            agentSection
        }
    }

    private func choiceResetNotice(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Label {
                Text(verbatim: RemiDisplayText.escape(message))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(RemiTheme.Color.caution)
            }
            .font(.callout)
            .accessibilityElement(children: .combine)
            if draft.choiceResetNeedsConfirmation {
                useDefaultChoiceButton
            }
        }
    }

    @ViewBuilder private var useDefaultChoiceButton: some View {
        let button = Button("Use default") {
            draft.acknowledgeChoiceReset()
        }
        #if os(iOS)
        button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: RemiTheme.Size.minimumTapTarget))
        #else
        button.buttonStyle(.bordered).controlSize(.small)
        #endif
    }

    private var connectionLostNotice: some View {
        Label {
            Text(verbatim: SessionChoicesCopy.connectionLost(machineLabel: selectedMachineLabel))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "wifi.slash")
                .foregroundStyle(RemiTheme.Color.caution)
        }
        .font(.callout)
        .accessibilityElement(children: .combine)
    }

    private var whereSection: some View {
        Section {
            machineRow
            folderRow
                .disabled(formDisabled)
            if draft.workspaceCapable {
                newBranchToggle
                    .disabled(formDisabled)
                if draft.createsWorktree {
                    branchNameRow
                        .disabled(formDisabled)
                    baseBranchRow
                        .disabled(formDisabled)
                }
            }
        } header: {
            Text("Where")
        } footer: {
            if let note = unavailableNote {
                Text(verbatim: note)
            }
        }
    }

    @ViewBuilder private var machineRow: some View {
        if draft.machines.count == 1 {
            LabeledContent("Machine", value: selectedMachineLabel)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Machine")
                .accessibilityValue(Text(verbatim: selectedMachineLabel))
                .remiReportTarget("Machine", value: selectedMachineLabel)
        } else {
            Picker("Machine", selection: $draft.machineID) {
                ForEach(draft.machines) { machine in
                    Text(verbatim: label(for: machine)).tag(machine.id)
                }
            }
            .disabled(draft.isCreatingInProfile)
            .remiReportTarget("Machine", value: selectedMachineLabel)
        }
    }

    @ViewBuilder private var folderRow: some View {
        let display = RemiDisplayText.escape(draft.folderDisplayName)
        if usesPushedPickers {
            NavigationLink(value: RemiNewSessionPickerRoute.folder) {
                RemiFormValueRow(title: "Folder", value: display)
            }
            .accessibilityLabel("Folder")
            .accessibilityValue(Text(verbatim: display))
            .remiReportTarget("Folder", value: display)
        } else {
            Button {
                showingFolderPopover = true
            } label: {
                RemiFormValueRow(title: "Folder", value: display, showsChevron: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Folder")
            .accessibilityValue(Text(verbatim: display))
            .remiReportTarget("Folder", value: display)
            .popover(isPresented: $showingFolderPopover) {
                RemiNewSessionFolderPicker(draft: draft, onDone: { showingFolderPopover = false })
                    .frame(minWidth: 320, idealWidth: 360, minHeight: 260, idealHeight: 340)
            }
        }
    }

    private var newBranchToggle: some View {
        Toggle(isOn: $draft.createsWorktree) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                Text("New branch")
                Text("In its own folder beside this one")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .tint(RemiTheme.Color.accentFill)
    }

    private var branchNameRow: some View {
        RemiFormTextFieldRow(title: "Branch name", prompt: "feature/empty-list", text: $draft.branch)
    }

    private var baseBranchRow: some View {
        RemiFormTextFieldRow(title: "Base (optional)", prompt: "main", text: $draft.base)
    }

    private var agentSection: some View {
        Section {
            Picker("Agent", selection: $draft.harness) {
                ForEach(draft.availableHarnesses, id: \.self) { value in
                    Text(verbatim: NewSessionDraft.harnessName(value)).tag(value)
                }
            }
            .disabled(formDisabled)

            if draft.usesProfiles {
                profileRow
                    .disabled(formDisabled)
                if let issue = draft.profileSignInIssue {
                    RemiNewSessionProfileSignInWarning(draft: draft, issue: issue)
                        .disabled(formDisabled)
                }
            }

            modelRow
                .disabled(formDisabled)
        } header: {
            Text("Agent")
        } footer: {
            if let footer = draft.calmAgentFooter {
                Text(verbatim: footer)
            }
        }
    }

    @ViewBuilder private var profileRow: some View {
        switch draft.profileSupport {
        case .incapable:
            if let blocker = draft.profileBlocker {
                RemiFormValueRow(title: "Profile", subtitle: blocker, value: "")
            }
        case .unavailable:
            let raw = draft.selectedProfile?.label ?? draft.retainedProfileLabel
            let shown = raw.map { RemiSessionProfileBadge.oneLine($0) } ?? "Unavailable"
            RemiFormValueRow(title: "Profile", value: shown)
        case .capable:
            profileLookupRow
        }
    }

    @ViewBuilder private var profileLookupRow: some View {
        switch draft.profileLookup {
        case .idle:
            let hasPath = !draft.repository.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            RemiFormValueRow(
                title: "Profile",
                value: hasPath ? "Confirm folder" : "Choose a folder first"
            )
        case .loading:
            HStack(spacing: RemiTheme.Spacing.xs) {
                Text("Profile")
                Spacer(minLength: RemiTheme.Spacing.xs)
                ProgressView().controlSize(.small)
                Text("Resolving…").foregroundStyle(.secondary)
            }
            .frame(minHeight: touchRowMinHeight)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Profile")
            .accessibilityValue("Resolving")
        case .failed(_, let message):
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                RemiFormValueRow(title: "Profile", subtitle: message, value: "")
                retryLookupButton
            }
        case .ready(_, let response):
            if let refusal = response.refusal {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    RemiFormValueRow(title: "Profile", subtitle: refusal.text, value: "")
                    retryLookupButton
                }
            } else if draft.eligibleProfiles.isEmpty {
                RemiFormValueRow(title: "Profile", value: "None offered")
            } else {
                profilePickerTrigger
            }
        }
    }

    @ViewBuilder private var profilePickerTrigger: some View {
        let selectedLabel = draft.selectedProfile.map {
            RemiSessionProfileBadge.oneLine(ProfileLabelPrivacy.sanitized(label: $0.label, id: $0.id))
        } ?? "Choose"
        let usageLine = draft.selectedProfile.flatMap {
            draft.usageBrief(forProfileID: $0.id, now: fixedNow ?? Date())?.summary
        }
        let spokenValue = usageLine.map { "\(selectedLabel), \($0)" } ?? selectedLabel

        if usesPushedPickers {
            NavigationLink(value: RemiNewSessionPickerRoute.profile) {
                RemiFormValueRow(title: "Profile", subtitle: usageLine, value: selectedLabel)
            }
            .accessibilityLabel("Profile")
            .accessibilityValue(Text(verbatim: spokenValue))
            .remiReportTarget("Profile", value: spokenValue)
        } else {
            Button {
                showingProfilePopover = true
            } label: {
                RemiFormValueRow(title: "Profile", subtitle: usageLine, value: selectedLabel, showsChevron: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Profile")
            .accessibilityValue(Text(verbatim: spokenValue))
            .remiReportTarget("Profile", value: spokenValue)
            .popover(isPresented: $showingProfilePopover) {
                RemiNewSessionProfilePicker(
                    draft: draft,
                    machineLabel: selectedMachineLabel,
                    fixedNow: fixedNow,
                    onSelect: { showingProfilePopover = false }
                )
                .frame(minWidth: 300, idealWidth: 340, minHeight: 220, idealHeight: 320)
            }
        }
    }

    @ViewBuilder private var retryLookupButton: some View {
        let button = Button("Try again", systemImage: "arrow.clockwise") {
            draft.retryProfileLookup()
        }
        #if os(iOS)
        button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: RemiTheme.Size.minimumTapTarget))
        #else
        button.buttonStyle(.bordered).controlSize(.small)
        #endif
    }

    @ViewBuilder private var modelRow: some View {
        if draft.showsLegacyModelField {
            TextField("Model (optional)", text: $draft.model)
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit(start)
                .accessibilityLabel("Model (optional)")
        } else {
            modelPickerTrigger
        }
    }

    @ViewBuilder private var modelPickerTrigger: some View {
        let value = draft.modelRowValue
        let status = draft.modelStatusMessage(machineLabel: selectedMachineLabel)
        let spokenValue = status.map { "\(value), \($0)" } ?? value

        if usesPushedPickers {
            NavigationLink(value: RemiNewSessionPickerRoute.model) {
                RemiFormValueRow(title: "Model", subtitle: status, value: value)
            }
            .accessibilityLabel("Model")
            .accessibilityValue(Text(verbatim: spokenValue))
            .remiReportTarget("Model", value: spokenValue)
        } else {
            Button {
                showingModelPopover = true
            } label: {
                RemiFormValueRow(title: "Model", subtitle: status, value: value, showsChevron: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Model")
            .accessibilityValue(Text(verbatim: spokenValue))
            .remiReportTarget("Model", value: spokenValue)
            .popover(isPresented: $showingModelPopover) {
                RemiNewSessionModelPicker(draft: draft, machineLabel: selectedMachineLabel)
                    .frame(minWidth: 300, idealWidth: 340, minHeight: 240, idealHeight: 380)
            }
        }
    }

    private var unavailableNote: String? {
        RemiNewSessionPreference.unavailableNote(
            preferredMachineID: preferredMachineID,
            availableMachineIDs: draft.machines.map(\.id),
            labels: machineLabels
        )
    }

    private var selectedMachineLabel: String {
        draft.liveMachine.map(label(for:)) ?? "this machine"
    }

    private func label(for machine: MachineState) -> String {
        machineLabels[machine.id] ?? RemiDisplayText.escape(machine.displayName)
    }

    private var touchRowMinHeight: CGFloat? {
        #if os(iOS)
        RemiTheme.Size.minimumTapTarget
        #else
        nil
        #endif
    }

    private func start() {
        if draft.usesProfiles {
            draft.createInProfile()
            return
        }
        guard let submission = draft.claimLegacySubmission() else { return }
        onCreate(
            submission.endpoint,
            submission.directory,
            submission.harness,
            submission.arguments,
            submission.workspace
        )
        onDismiss()
    }
}

// MARK: - Form row primitives

private struct RemiFormValueRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    var subtitle: String?
    let value: String
    var showsChevron = false

    private var minHeight: CGFloat? {
        #if os(iOS)
        RemiTheme.Size.minimumTapTarget
        #else
        nil
        #endif
    }

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    Text(title).foregroundStyle(.primary)
                    if let subtitle, !subtitle.isEmpty {
                        Text(verbatim: subtitle)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !value.isEmpty {
                        HStack(spacing: RemiTheme.Spacing.xxs) {
                            Text(verbatim: value)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            if showsChevron { chevron }
                        }
                    }
                }
            } else {
                HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        Text(title).foregroundStyle(.primary)
                        if let subtitle, !subtitle.isEmpty {
                            Text(verbatim: subtitle)
                                .font(.footnote)
                                .foregroundStyle(RemiTheme.Color.answerDetail)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    if !value.isEmpty {
                        Text(verbatim: value)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.trailing)
                            .lineLimit(2)
                    }
                    if showsChevron { chevron }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var chevron: some View {
        Image(systemName: "chevron.right")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.tertiary)
            .accessibilityHidden(true)
    }
}

private struct RemiFormTextFieldRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let title: String
    let prompt: String
    @Binding var text: String

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                Text(title)
                field
            }
        } else {
            #if os(iOS)
            HStack(spacing: RemiTheme.Spacing.s) {
                Text(title)
                Spacer(minLength: RemiTheme.Spacing.xs)
                field
                    .multilineTextAlignment(.trailing)
            }
            #else
            TextField(title, text: $text, prompt: Text(prompt))
                .autocorrectionDisabled()
            #endif
        }
    }

    private var field: some View {
        TextField(prompt, text: $text)
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
            .autocorrectionDisabled()
            .accessibilityLabel(title)
    }
}

// MARK: - Folder picker

public struct RemiNewSessionFolderPicker: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable private var draft: NewSessionDraft
    private let onDone: (() -> Void)?
    @State private var pathText: String

    public init(draft: NewSessionDraft, onDone: (() -> Void)? = nil) {
        self.draft = draft
        self.onDone = onDone
        _pathText = State(initialValue: draft.repository)
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                RemiPickerGroup(title: "Path") {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                        TextField(
                            draft.workspaceCapable ? "Repository path" : "Existing directory",
                            text: $pathText
                        )
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit { applyPath() }
                        .padding(.horizontal, RemiTheme.Spacing.s)
                        .padding(.vertical, RemiTheme.Spacing.xs)
                        .background(RemiTheme.Color.elevatedSurface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.compact))

                        HStack {
                            Spacer(minLength: 0)
                            usePathButton
                        }
                    }
                    .padding(RemiTheme.Spacing.s)
                }

                if !draft.recentRepositories.isEmpty {
                    RemiPickerGroup(title: "Recent folders") {
                        VStack(spacing: 0) {
                            ForEach(Array(draft.recentRepositories.enumerated()), id: \.element.id) { index, item in
                                if index > 0 { Divider().padding(.leading, 36) }
                                recentRow(item)
                                    .padding(.horizontal, RemiTheme.Spacing.s)
                                    .padding(.vertical, RemiTheme.Spacing.xs)
                            }
                        }
                    }
                }
            }
            .padding(RemiTheme.Spacing.m)
        }
        #if os(iOS)
        .navigationTitle("Folder")
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    @ViewBuilder private var usePathButton: some View {
        let trimmed = pathText.trimmingCharacters(in: .whitespacesAndNewlines)
        let button = Button("Use path") { applyPath() }
            .disabled(trimmed.isEmpty)
        #if os(iOS)
        button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: RemiTheme.Size.minimumTapTarget))
        #else
        button.buttonStyle(.bordered).controlSize(.small)
        #endif
    }

    private func recentRow(_ item: RecentRepository) -> some View {
        let isSelected = draft.repository.trimmingCharacters(in: .whitespacesAndNewlines) == item.repository
        let name = RemiDisplayText.escape(item.name)
        let path = RemiDisplayText.escape(item.repository)
        return Button {
            draft.repository = item.repository
            draft.commitDestination()
            close()
        } label: {
            HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isSelected ? RemiTheme.Color.accentText : .clear)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    Text(verbatim: name)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: path)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: "\(name), \(path)"))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var touchTarget: CGFloat? {
        #if os(iOS)
        RemiTheme.Size.minimumTapTarget
        #else
        nil
        #endif
    }

    private func applyPath() {
        draft.repository = pathText
        draft.commitDestination()
        close()
    }

    private func close() {
        if let onDone { onDone() } else { dismiss() }
    }
}

// MARK: - Profile picker

public struct RemiNewSessionProfilePicker: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable private var draft: NewSessionDraft
    private let machineLabel: String
    private let fixedNow: Date?
    private let onSelect: (() -> Void)?

    public init(
        draft: NewSessionDraft,
        machineLabel: String,
        fixedNow: Date? = nil,
        onSelect: (() -> Void)? = nil
    ) {
        self.draft = draft
        self.machineLabel = machineLabel
        self.fixedNow = fixedNow
        self.onSelect = onSelect
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                RemiPickerGroup(title: "Profile") {
                    VStack(spacing: 0) {
                        ForEach(Array(draft.eligibleProfiles.enumerated()), id: \.element.id) { index, profile in
                            if index > 0 { Divider().padding(.leading, 36) }
                            profileOption(profile)
                                .padding(.horizontal, RemiTheme.Spacing.s)
                                .padding(.vertical, RemiTheme.Spacing.xs)
                        }
                    }
                }

                RemiProfileGuideLink()
                    .padding(.horizontal, RemiTheme.Spacing.xs)
            }
            .padding(RemiTheme.Spacing.m)
        }
        #if os(iOS)
        .navigationTitle("Profile")
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    private func profileOption(_ profile: AccountProfileOffer) -> some View {
        let isSelected = draft.selectedProfileID == profile.id
        let label = RemiSessionProfileBadge.oneLine(ProfileLabelPrivacy.sanitized(label: profile.label, id: profile.id))
        let brief = draft.usageBrief(forProfileID: profile.id, now: fixedNow ?? Date())
        let signedOutLine = signedOutMessage(for: profile)
        var spokenParts = [label]
        if let brief { spokenParts.append(brief.pickerDetail); spokenParts.append(brief.checkedAge) }
        if let signedOutLine { spokenParts.append(signedOutLine) }

        return Button {
            draft.selectProfile(profile.id)
            if let onSelect { onSelect() } else { dismiss() }
        } label: {
            HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isSelected ? RemiTheme.Color.accentText : .clear)
                    .padding(.top, 2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    Text(verbatim: label)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    if let brief {
                        if let fraction = brief.fraction {
                            usageBar(fraction: fraction, warning: brief.isAtWarningThreshold)
                        }
                        Text(verbatim: brief.pickerDetail)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(verbatim: brief.checkedAge)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if let signedOutLine {
                        Text(verbatim: signedOutLine)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: spokenParts.joined(separator: ", ")))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func usageBar(fraction: Double, warning: Bool) -> some View {
        GeometryReader { proxy in
            Capsule()
                .fill(RemiTheme.Color.answerDetail.opacity(0.22))
                .overlay(alignment: .leading) {
                    Capsule()
                        .fill(warning ? RemiTheme.Color.caution : RemiTheme.Color.answerDetail)
                        .frame(width: max(0, min(1, fraction)) * proxy.size.width)
                }
        }
        .frame(height: 4)
        .accessibilityHidden(true)
    }

    private func signedOutMessage(for profile: AccountProfileOffer) -> String? {
        guard draft.isProfileKnownSignedOut(profile.id) else { return nil }
        return "Signed out. Sign in on \(SessionChoicesCopy.choiceText(machineLabel))."
    }

    private var touchTarget: CGFloat? {
        #if os(iOS)
        RemiTheme.Size.minimumTapTarget
        #else
        nil
        #endif
    }
}

// MARK: - Model and effort picker

public struct RemiNewSessionModelPicker: View {
    private let draft: NewSessionDraft
    private let machineLabel: String

    public init(draft: NewSessionDraft, machineLabel: String) {
        self.draft = draft
        self.machineLabel = machineLabel
    }

    public var body: some View {
        RemiModelPicker(models: draft.listedModels, chosenModel: draft.selectedModelChoice,
                        selectedEffort: draft.effectiveEffort, status: draft.modelStatusMessage(machineLabel: machineLabel),
                        choices: draft.currentChoices, select: draft.selectModelChoice)
    }
}

struct RemiModelPicker: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var search = ""
    let models: [SessionModelChoice]
    let chosenModel: SessionModelChoice?
    let selectedEffort: String?
    let status: String?
    let choices: SessionChoicesState?
    var inSession = false
    var allowsDefaultOption = true
    var disabled = false
    var selectedModelID: String? = nil
    let select: (SessionChoiceSelection) -> Void

    private var searchable: Bool { models.count > 8 }
    private var defaultTitle: String { inSession ? "Use session model" : SessionChoicesCopy.defaultTitle }
    private var defaultSubtitle: String { inSession ? "Send without a model choice" : SessionChoicesCopy.defaultSubtitle }

    /// Mirrors web `ModelPicker.tsx`: when searchable (> 8 models), filter by label and keep
    /// the currently chosen model pinned at the top so it stays in sight.
    private var filtered: (matches: [SessionModelChoice], visible: [SessionModelChoice]) {
        guard searchable else { return (models, models) }
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = query.isEmpty
            ? models
            : models.filter { $0.label.localizedCaseInsensitiveContains(query) }
        if let chosen = chosenModel {
            return (matches, [chosen] + matches.filter { $0.id != chosen.id })
        }
        return (matches, matches)
    }

    private var statusMessage: String? {
        if let status { return status }
        if searchable, filtered.matches.isEmpty { return SessionChoicesCopy.noMatchingModels }
        return nil
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
            if searchable {
                searchField
                    .layoutPriority(1)
            }

            if let statusMessage {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    if case .loading = choices {
                        ProgressView().controlSize(.small)
                    }
                    Text(verbatim: statusMessage)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, RemiTheme.Spacing.xs)
                .accessibilityElement(children: .combine)
                .layoutPriority(1)
            }

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                Text("Model")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, RemiTheme.Spacing.xs)
                ViewThatFits(in: .vertical) {
                    modelListContent
                    ScrollViewReader { proxy in
                        ScrollView {
                            modelListContent
                        }
                        .onAppear {
                            if let id = chosenModel?.id {
                                proxy.scrollTo(id, anchor: .top)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
                .clipShape(RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
                .disabled(disabled)
            }

            if let chosen = chosenModel, !chosen.efforts.isEmpty {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    Text("Effort")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, RemiTheme.Spacing.xs)
                    ViewThatFits(in: .vertical) {
                        effortControl(for: chosen)
                        ScrollView {
                            effortControl(for: chosen)
                        }
                        .frame(maxHeight: effortListMaxHeight)
                    }
                    .disabled(disabled)
                }
                .layoutPriority(1)
            }
        }
        .padding(RemiTheme.Spacing.m)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        #if os(iOS)
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    private var modelListContent: some View {
        VStack(spacing: 0) {
            if allowsDefaultOption {
                defaultOptionRow
                    .padding(.horizontal, RemiTheme.Spacing.s)
                    .padding(.vertical, RemiTheme.Spacing.xs)
            }
            ForEach(Array(filtered.visible.enumerated()), id: \.element.id) { index, model in
                if allowsDefaultOption || index > 0 {
                    Divider().padding(.leading, 36)
                }
                modelOptionRow(model)
                    .id(model.id)
                    .padding(.horizontal, RemiTheme.Spacing.s)
                    .padding(.vertical, RemiTheme.Spacing.xs)
            }
        }
    }

    private var effortListMaxHeight: CGFloat {
        dynamicTypeSize.isAccessibilitySize ? 240 : 180
    }

    private var searchField: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField(SessionChoicesCopy.searchPlaceholder, text: $search)
                .textFieldStyle(.plain)
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .autocorrectionDisabled()
                .accessibilityLabel(SessionChoicesCopy.searchPlaceholder)
            if !search.isEmpty {
                Button("Clear search", systemImage: "xmark.circle.fill") { search = "" }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .frame(minWidth: touchTarget ?? 24, minHeight: touchTarget ?? 24)
                    .contentShape(Rectangle())
            }
        }
        .padding(.horizontal, RemiTheme.Spacing.s)
        .padding(.vertical, RemiTheme.Spacing.xs)
        .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
    }

    private var defaultOptionRow: some View {
        let isSelected = inSession ? selectedModelID == nil : chosenModel == nil
        return Button {
            select(.defaultChoice)
        } label: {
            HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isSelected ? RemiTheme.Color.accentText : .clear)
                    .padding(.top, 2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    Text(verbatim: defaultTitle)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(.primary)
                    Text(verbatim: defaultSubtitle)
                        .font(.footnote)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(defaultTitle), \(defaultSubtitle)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func modelOptionRow(_ item: SessionModelChoice) -> some View {
        let isSelected = chosenModel?.id == item.id
        let label = RemiDisplayText.escape(SessionChoicesCopy.choiceText(item.label))
        let spoken = item.isDefault ? "\(label), \(SessionChoicesCopy.defaultModelMarker)" : label
        return Button {
            guard allowsDefaultOption || !isSelected else { return }
            select(SessionChoiceSelection(model: item.id, effort: nil))
        } label: {
            HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isSelected ? RemiTheme.Color.accentText : .clear)
                    .accessibilityHidden(true)
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        Text(verbatim: label)
                            .font(.body.weight(isSelected ? .semibold : .regular))
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                        if item.isDefault {
                            Text(verbatim: SessionChoicesCopy.defaultModelMarker)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                } else {
                    Text(verbatim: label)
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    if item.isDefault {
                        Text(verbatim: SessionChoicesCopy.defaultModelMarker)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: spoken))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .remiReportTarget(label)
    }

    @ViewBuilder private func effortControl(for model: SessionModelChoice) -> some View {
        if model.efforts.count <= 4 && !dynamicTypeSize.isAccessibilitySize {
            HStack(spacing: RemiTheme.Spacing.xxs) {
                ForEach(model.efforts, id: \.self) { effort in
                    let isSelected = selectedEffort == effort
                    let title = RemiDisplayText.escape(SessionChoicesCopy.effortLabel(effort))
                    Button {
                        guard allowsDefaultOption || !isSelected else { return }
                        select(SessionChoiceSelection(model: model.id, effort: effort))
                    } label: {
                        Text(verbatim: title)
                            .font(.subheadline.weight(isSelected ? .semibold : .regular))
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, minHeight: effortSegmentHeight)
                            .background(
                                isSelected ? RemiTheme.Color.elevatedSurface : Color.clear,
                                in: RoundedRectangle(cornerRadius: RemiTheme.Radius.compact)
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .remiReportTarget(title)
                }
            }
            .padding(RemiTheme.Spacing.xxs)
            .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
        } else {
            VStack(spacing: 0) {
                ForEach(Array(model.efforts.enumerated()), id: \.element) { index, effort in
                    if index > 0 { Divider().padding(.leading, 36) }
                    let isSelected = selectedEffort == effort
                    let title = RemiDisplayText.escape(SessionChoicesCopy.effortLabel(effort))
                    Button {
                        guard allowsDefaultOption || !isSelected else { return }
                        select(SessionChoiceSelection(model: model.id, effort: effort))
                    } label: {
                        HStack(spacing: RemiTheme.Spacing.s) {
                            Image(systemName: "checkmark")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(isSelected ? RemiTheme.Color.accentText : .clear)
                                .accessibilityHidden(true)
                            Text(verbatim: title)
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, minHeight: touchTarget, alignment: .leading)
                        .padding(.horizontal, RemiTheme.Spacing.s)
                        .padding(.vertical, RemiTheme.Spacing.xs)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                    .remiReportTarget(title)
                }
            }
            .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
        }
    }

    private var touchTarget: CGFloat? {
        #if os(iOS)
        RemiTheme.Size.minimumTapTarget
        #else
        nil
        #endif
    }

    private var effortSegmentHeight: CGFloat {
        #if os(iOS)
        RemiTheme.Size.minimumTapTarget
        #else
        30
        #endif
    }
}

private struct RemiPickerGroup<Content: View>: View {
    let title: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
                .padding(.horizontal, RemiTheme.Spacing.xs)
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
        }
    }
}
