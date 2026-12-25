import Foundation
import RemiKit
import SwiftUI

// Profile rows, profile list and adaptive manager shell (#1789, ADR 0051 A2 to A4, A14).
// Uses `RemiTheme.Color` tokens (PR #2005) and shares one detail view (`RemiProfileDetailView`)
// across iPhone push, iPad split pane and Mac sheet.

// MARK: - Agent line & row

/// One agent line: symbol, agent, state and trailing short age on ONE line when it fits,
/// wrapping to two lines only when it does not fit or at accessibility text sizes (#1789).
public struct RemiProfileAgentLine: View {
    private let agent: RemiProfileAgentPresentation
    private let prominent: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var markWidth: CGFloat = 18

    /// `prominent` draws the profile detail's line with expectation and explanation underneath.
    public init(_ agent: RemiProfileAgentPresentation, prominent: Bool = false) {
        self.agent = agent
        self.prominent = prominent
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            if RemiProfileAgentLayout.usesStackedLayout(isAccessibilitySize: typeSize.isAccessibilitySize) {
                stackedLine
            } else {
                ViewThatFits(in: .horizontal) {
                    singleLine
                    stackedLine
                }
            }
            if prominent {
                if let expectation = agent.expectation {
                    Text(verbatim: expectation)
                        .font(.footnote)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, markWidth + RemiTheme.Spacing.xs)
                }
                if let explanation = agent.explanation {
                    Text(verbatim: explanation)
                        .font(.footnote)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, markWidth + RemiTheme.Spacing.xs)
                }
            }
            if let usage = agent.usage {
                Text(verbatim: usage)
                    .font(.footnote)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, markWidth + RemiTheme.Spacing.xs)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: agent.accessibilityLabel))
    }

    private var mark: some View {
        Image(systemName: agent.symbol)
            .font(prominent ? .callout : .subheadline)
            .foregroundStyle(agent.kind.markColor)
            .frame(minWidth: markWidth, alignment: .leading)
            .accessibilityHidden(true)
    }

    private var singleLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            mark
            HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xxs) {
                Text(verbatim: agent.agent)
                    .font(prominent ? .callout.weight(.semibold) : .subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                Text("·")
                    .font(prominent ? .callout : .subheadline)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                Text(verbatim: agent.text)
                    .font(prominent ? .callout : .subheadline)
                    .foregroundStyle(.primary)
            }
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            Spacer(minLength: RemiTheme.Spacing.xs)
            if let age = agent.age {
                Text(verbatim: age.short)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private var stackedLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            mark
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
                    Text(verbatim: agent.agent)
                        .font(prominent ? .callout.weight(.semibold) : .subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    if !typeSize.isAccessibilitySize, let age = agent.age {
                        Spacer(minLength: RemiTheme.Spacing.xs)
                        Text(verbatim: age.short)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .lineLimit(1)
                    }
                }
                if typeSize.isAccessibilitySize, let age = agent.age {
                    Text(verbatim: age.short)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                }
                Text(verbatim: agent.text)
                    .font(prominent ? .callout : .subheadline)
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// One profile row in the calm list: name, optional note, one line per agent, and a trailing accessory.
/// Never shows the profile id in the list (design point b: id appears on detail only when different).
/// Reused by the profile manager and the picker (S3); leaves room for S2 usage lines.
public struct RemiProfileRow<Accessory: View>: View {
    private let row: RemiProfileRowPresentation
    private let accessory: Accessory

    public init(_ row: RemiProfileRowPresentation, @ViewBuilder accessory: () -> Accessory) {
        self.row = row
        self.accessory = accessory()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    Text(verbatim: row.label)
                        .font(.headline)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(row.notes, id: \.self) { note in
                        Text(verbatim: note)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let usage = row.usage {
                        Text(verbatim: usage)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: row.accessibilityLabel))
                Spacer(minLength: RemiTheme.Spacing.xs)
                accessory
            }
            if !row.agents.isEmpty {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    ForEach(row.agents) { agent in
                        RemiProfileAgentLine(agent)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
    }
}

extension RemiProfileRow where Accessory == EmptyView {
    public init(_ row: RemiProfileRowPresentation) { self.init(row) { EmptyView() } }
}

// MARK: - Profile manager shell

/// How a machine's Profiles manager lays itself out.
public enum RemiProfileManagerLayoutStyle: Sendable, Equatable {
    /// Adapts from width: side-by-side list and detail at >= 600 pt (iPad regular), pushed detail below (iPhone).
    case adaptive
    /// Calm list inside an existing split view (Mac Preferences card); opening a profile shows its detail sheet.
    case compactCard
}

/// The complete profile manager for one machine: Profiles list, shared detail, Check, read-only settings and guides.
public struct RemiProfileManagerView: View {
    private let store: MachineStore
    private let machineID: String
    private let sessions: [RemiSessionSummary]
    private let onOpenSession: ((RemiSessionSummary) -> Void)?
    private let style: RemiProfileManagerLayoutStyle
    @State private var model: RemiProfileManagerModel
    @State private var paneWidth: CGFloat = 0
    @State private var presentedDetailID: String?
    @State private var pushedProfileID: String?
    @State private var showsUsage = false

    public init(
        store: MachineStore,
        machineID: String,
        sessions: [RemiSessionSummary] = [],
        onOpenSession: ((RemiSessionSummary) -> Void)? = nil,
        style: RemiProfileManagerLayoutStyle = .adaptive
    ) {
        self.store = store
        self.machineID = machineID
        self.sessions = sessions
        self.onOpenSession = onOpenSession
        self.style = style
        _model = State(initialValue: RemiProfileManagerModel(store: store, machineID: machineID))
    }

    private var usesSideBySide: Bool {
        style == .adaptive && paneWidth >= 600
    }

    private var isMachinePresent: Bool {
        store.machine(withIdentifier: machineID) != nil
    }

    public var body: some View {
        Group {
            if usesSideBySide {
                sideBySide
            } else {
                singleColumn
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { paneWidth = $0 }
        .environment(\.remiProfileUsageVisible, !showsUsage && presentedDetailID == nil && pushedProfileID == nil)
        .task(id: model.activeRoute) {
            model.reconcileStoreState()
            if model.capability == .supported || (model.capability != .offline && model.entries.isEmpty) {
                model.load(force: true)
                store.requestProfileUsage(machineID: machineID)
            }
        }
        .sheet(isPresented: $showsUsage) {
            RemiMachineUsageView(store: store, machineID: machineID)
                .environment(\.remiProfileUsageVisible, true)
                #if os(macOS)
                .frame(minWidth: 500, idealWidth: 640, minHeight: 440, idealHeight: 620)
                #endif
        }
        .onChange(of: isMachinePresent) { _, _ in
            model.reconcileStoreState()
            if !isMachinePresent { presentedDetailID = nil }
        }
        .onChange(of: model.entries.map(\.id)) { _, ids in
            model.reconcileStoreState()
            if let open = presentedDetailID, !ids.contains(open) {
                presentedDetailID = nil
            }
            if usesSideBySide, model.selectedProfileID == nil, let first = ids.first {
                model.openDetail(for: first)
            }
        }
        .sheet(item: $model.activeGuide) { guide in
            RemiProfileGuideSheet(store: store, machineID: machineID, kind: guide) {
                model.activeGuide = nil
            }
        }
        .sheet(isPresented: Binding(
            get: { presentedDetailID != nil },
            set: { if !$0 { presentedDetailID = nil } }
        )) {
            if let profileID = presentedDetailID {
                NavigationStack {
                    RemiProfileDetailHost(
                        model: model,
                        profileID: profileID,
                        sessions: sessions,
                        onOpenSession: { session in
                            presentedDetailID = nil
                            onOpenSession?(session)
                        }
                    )
                    .environment(\.remiProfileUsageVisible, true)
                    .navigationTitle(detailTitle(for: profileID))
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { presentedDetailID = nil }
                        }
                    }
                }
                #if os(macOS)
                .frame(minWidth: 500, idealWidth: 540, minHeight: 460, idealHeight: 620)
                #endif
            }
        }
    }

    private var singleColumn: some View {
        Group {
            if style == .compactCard {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    usageEntry
                    RemiProfileListContent(
                        model: model,
                        onSelect: { entry in
                            model.openDetail(for: entry.id)
                            presentedDetailID = entry.id
                        }
                    )
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                        usageEntry
                        RemiProfileListContent(
                            model: model,
                            sessions: sessions,
                            onOpenSession: onOpenSession,
                            onSelect: { entry in
                                model.openDetail(for: entry.id)
                                pushedProfileID = entry.id
                            }
                        )
                    }
                    .padding(RemiTheme.Spacing.m)
                }
                .navigationDestination(item: $pushedProfileID) { profileID in
                    RemiProfileDetailHost(
                        model: model,
                        profileID: profileID,
                        sessions: sessions,
                        onOpenSession: onOpenSession
                    )
                    .environment(\.remiProfileUsageVisible, true)
                    .navigationTitle(detailTitle(for: profileID))
                    #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                    #endif
                }
            }
        }
    }

    @ViewBuilder private var usageEntry: some View {
        if store.supportsProfileUsage(machineID: machineID) {
            Button {
                showsUsage = true
            } label: {
                Label("Profile Usage", systemImage: "gauge.with.dots.needle.50percent")
                    #if os(iOS)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    #endif
            }
            .buttonStyle(.bordered)
        }
    }

    private var sideBySide: some View {
        HStack(alignment: .top, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    usageEntry
                    RemiProfileListContent(
                        model: model,
                        selectedProfileID: model.selectedProfileID,
                        onSelect: { entry in model.openDetail(for: entry.id) }
                    )
                }
                .padding(RemiTheme.Spacing.m)
            }
            .frame(minWidth: 280, idealWidth: 320, maxWidth: 360)

            Divider()

            Group {
                if let selectedID = model.selectedProfileID {
                    RemiProfileDetailHost(
                        model: model,
                        profileID: selectedID,
                        sessions: sessions,
                        onOpenSession: onOpenSession
                    )
                    .id(selectedID)
                } else {
                    ContentUnavailableView(
                        "Select a profile",
                        systemImage: "person.crop.rectangle.stack",
                        description: Text("Choose a profile to see its sign-in status, sessions and settings.")
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .onAppear {
            if model.selectedProfileID == nil, let first = model.entries.first {
                model.openDetail(for: first.id)
            }
        }
    }

    private func detailTitle(for profileID: String) -> String {
        if profileID == AccountProfileID.builtInDefault { return AccountProfileCopy.defaultSignIn }
        return model.entry(for: profileID)?.shownLabel ?? "Profile"
    }
}

// MARK: - Profile list content

/// The calm list of a machine's profiles, plus Add and "How a new session picks a profile".
/// Never fades offline rows with opacity: displays an explicit "Offline" header with >= 4.5:1 text.
struct RemiProfileListContent: View {
    @Bindable var model: RemiProfileManagerModel
    var selectedProfileID: String?
    var sessions: [RemiSessionSummary] = []
    var onOpenSession: ((RemiSessionSummary) -> Void)?
    var previewNow: Date?
    var previewEntries: [ProfileStatusEntry]?
    var previewOffline = false
    var previewIsCurrent: Bool?
    var previewListSteps: [ProfileGuideStep]?
    var onSelect: (ProfileStatusEntry) -> Void
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.remiProfileTouchTargetFloor) private var touchTargetFloor
    @Environment(\.remiProfileUsageLargePreview) private var largeUsagePreview

    private var now: Date { previewNow ?? Date() }
    private var displayedEntries: [ProfileStatusEntry] { previewEntries ?? model.entries }
    private var isOffline: Bool { previewOffline || model.isOffline }
    private var listSteps: [ProfileGuideStep] { previewListSteps ?? model.listGuideSteps }

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            if isOffline, !displayedEntries.isEmpty {
                offlineBanner
            }

            if let error = model.listError {
                errorRow(error)
            }

            switch model.capability {
            case .supported, .offline:
                statusList
            case .legacyListOnly(let message):
                legacyList(message: message)
            case .unsupported(let message):
                Text(verbatim: message.isEmpty ? "This machine does not support account profiles yet." : message)
                    .font(.callout)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !isOffline, model.capability == .supported {
                Button {
                    model.activeGuide = .add
                } label: {
                    Label("Add a profile", systemImage: "plus")
                        #if os(iOS)
                        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                        #endif
                }
                .buttonStyle(.bordered)
                .padding(.top, RemiTheme.Spacing.xxs)

                howSessionsPickSection
            }
        }
    }

    private var offlineBanner: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            Image(systemName: "wifi.slash")
                .font(.caption)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .accessibilityHidden(true)
            Text("Offline")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.primary)
            Text("Showing last checked status.")
                .font(.footnote)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private func errorRow(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Label {
                Text(verbatim: message).foregroundStyle(.primary)
            } icon: {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(RemiTheme.Color.caution)
            }
            .font(.callout)
            .fixedSize(horizontal: false, vertical: true)
            if !isOffline {
                Button("Try again") { model.load(force: true) }
                    .buttonStyle(.bordered)
                    #if os(iOS)
                    .frame(minWidth: RemiTheme.Size.minimumTapTarget, minHeight: RemiTheme.Size.minimumTapTarget)
                    #endif
                    .contentShape(.rect)
            }
        }
    }

    @ViewBuilder private var statusList: some View {
        if model.loadingList && displayedEntries.isEmpty {
            HStack(spacing: RemiTheme.Spacing.xs) {
                ProgressView().controlSize(.small)
                Text("Loading profiles…").foregroundStyle(RemiTheme.Color.answerDetail)
            }
            .accessibilityElement(children: .combine)
        } else if displayedEntries.isEmpty {
            Text(isOffline
                 ? "Connect to \(model.machineName) to load its profiles."
                 : "No profiles listed by \(model.machineName).")
                .font(.callout)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            let profiles = model.store.lastKnownProfileUsage(machineID: model.machineID)
            if !profiles.isEmpty {
                RemiProfileUsageClock(store: model.store, machineID: model.machineID, profiles: profiles,
                                      fixedNow: previewNow) { usageNow in
                    profileRows(usageNow: usageNow)
                }
            } else {
                profileRows(usageNow: nil)
            }
        }
    }

    private func profileRows(usageNow: Date?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(displayedEntries) { entry in
                let isSelected = selectedProfileID == entry.id
                let entryCurrent = isOffline ? false : (previewIsCurrent ?? model.isCurrent(entry.id))
                let row = RemiProfileRowPresentation(
                    entry: entry,
                    machineName: model.machineName,
                    now: now,
                    checking: !isOffline && model.isChecking(entry.id),
                    isCurrent: entryCurrent
                )
                if let usageNow, let usage = model.store.lastKnownProfileUsage(machineID: model.machineID)
                    .first(where: { $0.id == entry.id }) {
                    profileRowWithUsage(entry: entry, row: row, usage: usage, now: usageNow, isSelected: isSelected)
                } else {
                    profileRowControl(entry: entry, row: row, isSelected: isSelected)
                }
                if entry.id != displayedEntries.last?.id { Divider() }
            }
        }
        #if os(macOS)
        .frame(maxWidth: remiMacProfileUsageWidth, alignment: .leading)
        #endif
    }

    private func profileRowWithUsage(
        entry: ProfileStatusEntry,
        row: RemiProfileRowPresentation,
        usage: ProfileUsageRow,
        now: Date,
        isSelected: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            RemiProfileUsageSection(store: model.store, machineID: model.machineID, row: usage,
                                    now: now, onOpen: { onSelect(entry) }) {
                profileLink(entry) {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        Text(verbatim: row.label)
                            .font(largeUsagePreview ? .system(size: 28, weight: .semibold) : .headline)
                            .fixedSize(horizontal: false, vertical: true)
                        profileChevron
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .frame(minHeight: touchTargetFloor ? RemiTheme.Size.minimumTapTarget : nil)
                    .contentShape(Rectangle())
                    .accessibilityLabel(Text(verbatim: "Profile \(row.label)"))
                }
            }
            if !row.notes.isEmpty || !row.agents.isEmpty {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    ForEach(row.notes, id: \.self) { note in
                        Text(verbatim: note)
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(row.agents) { RemiProfileAgentLine($0) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .onTapGesture { onSelect(entry) }
            }
        }
        .padding(.vertical, RemiTheme.Spacing.s)
        .padding(.horizontal, isSelected ? RemiTheme.Spacing.s : 0)
        .background {
            profileSelection(isSelected)
            Color.clear.contentShape(Rectangle()).onTapGesture { onSelect(entry) }
        }
    }

    private func profileRowControl(
        entry: ProfileStatusEntry,
        row: RemiProfileRowPresentation,
        isSelected: Bool
    ) -> some View {
        profileLink(entry) {
            RemiProfileRow(row) { profileChevron }
                .padding(.vertical, RemiTheme.Spacing.xs)
                .padding(.horizontal, isSelected ? RemiTheme.Spacing.s : 0)
                .background { profileSelection(isSelected) }
                .contentShape(.rect)
        }
    }

    private var profileChevron: some View {
        Image(systemName: "chevron.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.tertiary)
            .accessibilityHidden(true)
    }

    @ViewBuilder private func profileSelection(_ isSelected: Bool) -> some View {
        if isSelected {
            RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                .fill(RemiTheme.Color.surface)
                .overlay {
                    RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                        .strokeBorder(RemiTheme.Color.answerEdge(contrast), lineWidth: 1)
                }
        }
    }

    private func profileLink<Label: View>(_ entry: ProfileStatusEntry, @ViewBuilder label: () -> Label) -> some View {
        Button(action: { onSelect(entry) }, label: label)
            .buttonStyle(.plain)
    }

    @ViewBuilder private func legacyList(message: String) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            if !message.isEmpty {
                Text(verbatim: message)
                    .font(.footnote)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if model.loadingList && model.fallbackProfiles.isEmpty {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    ProgressView().controlSize(.small)
                    Text("Loading profiles…").foregroundStyle(RemiTheme.Color.answerDetail)
                }
            } else {
                ForEach(model.fallbackProfiles) { profile in
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        Text(verbatim: RemiSessionProfileBadge.oneLine(
                            ProfileLabelPrivacy.sanitized(label: profile.label, id: profile.id)
                        ))
                            .font(.headline)
                        Text("Status unavailable")
                            .font(.footnote)
                            .foregroundStyle(RemiTheme.Color.answerDetail)
                    }
                    .padding(.vertical, RemiTheme.Spacing.xxs)
                    if profile.id != model.fallbackProfiles.last?.id { Divider() }
                }
            }
        }
    }

    private var howSessionsPickSection: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Divider().padding(.vertical, RemiTheme.Spacing.xxs)
            Text("How a new session picks a profile")
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            Text("A new session uses the profile mapped to its folder, else the machine's default profile, else the built-in default sign-in.")
                .font(.footnote)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(Array(listSteps.enumerated()), id: \.offset) { _, step in
                RemiProfileCommandStep(step)
            }
            Link(destination: RemiProfileDocs.guideURL) {
                Label(RemiProfileDocs.guideTitle, systemImage: "book")
                    #if os(iOS)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
                    #endif
            }
            .font(.callout)
            .foregroundStyle(RemiTheme.Color.accentText)
            .tint(RemiTheme.Color.accentText)
        }
    }
}
