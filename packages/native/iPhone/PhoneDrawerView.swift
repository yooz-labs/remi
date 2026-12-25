import RemiUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The phase 2 drawer body: an Inbox row, the sessions grouped Needs you, Active and
/// Recent, and a bar of actions. Intentionally minimal; the next phase replaces it.
/// It takes plain values and closures and never reads the store.
struct PhoneDrawerView: View {
    let sessions: [RemiSessionSummary]
    let machines: [RemiMachineSummary]
    let filter: PhoneDrawerFilter
    let questionCount: Int
    let destination: PhoneShellDestination
    let canCreateSession: Bool
    let onClose: () -> Void
    let onSelectAllMachines: () -> Void
    let onSelectMachine: (String) -> Void
    let onManageMachines: () -> Void
    let onResumeSession: (String, String) -> Void
    let onNewSessionHere: (String, String) -> Void
    /// What "Show Usage" does for a session; nil where its badge opens no usage.
    let usageAction: (RemiSessionSummary) -> (() -> Void)?
    let onSelectBoard: () -> Void
    let onSelectInbox: () -> Void
    let onSelectSession: (RemiSessionSummary) -> Void
    let onNewSession: () -> Void
    let onAddMachine: () -> Void
    let onPreferences: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.phoneDrawerBlocksTaps) private var blocksTaps
    @Environment(\.phoneDrawerOrderFrozen) private var orderFrozen
    @Environment(\.phoneDrawerIsOpen) private var isOpen
    @Environment(\.phoneDrawerShowsCloseButton) private var showsCloseButton
    /// The grouping as it was when the order last moved freely; `displayed` is what the
    /// list shows. Both are memoized here so a body pass does not regroup the sessions.
    @State private var snapshot: RemiSessionGrouping
    @State private var displayed: RemiSessionGrouping
    @State private var query = ""
    @State private var profileFilter = RemiProfileFilterState()
    @AccessibilityFocusState private var headerFocused: Bool
    @FocusState private var searchFocused: Bool

    init(
        sessions: [RemiSessionSummary],
        machines: [RemiMachineSummary] = [],
        filter: PhoneDrawerFilter = .all,
        initialQuery: String = "",
        questionCount: Int,
        destination: PhoneShellDestination,
        canCreateSession: Bool,
        onClose: @escaping () -> Void,
        onSelectAllMachines: @escaping () -> Void = {},
        onSelectMachine: @escaping (String) -> Void = { _ in },
        onManageMachines: @escaping () -> Void = {},
        onResumeSession: @escaping (String, String) -> Void = { _, _ in },
        onNewSessionHere: @escaping (String, String) -> Void = { _, _ in },
        usageAction: @escaping (RemiSessionSummary) -> (() -> Void)? = { _ in nil },
        onSelectBoard: @escaping () -> Void,
        onSelectInbox: @escaping () -> Void,
        onSelectSession: @escaping (RemiSessionSummary) -> Void,
        onNewSession: @escaping () -> Void,
        onAddMachine: @escaping () -> Void,
        onPreferences: @escaping () -> Void
    ) {
        self.sessions = sessions
        self.machines = machines
        self.filter = filter
        self.questionCount = questionCount
        self.destination = destination
        self.canCreateSession = canCreateSession
        self.onClose = onClose
        self.onSelectAllMachines = onSelectAllMachines
        self.onSelectMachine = onSelectMachine
        self.onManageMachines = onManageMachines
        self.onResumeSession = onResumeSession
        self.onNewSessionHere = onNewSessionHere
        self.usageAction = usageAction
        self.onSelectBoard = onSelectBoard
        self.onSelectInbox = onSelectInbox
        self.onSelectSession = onSelectSession
        self.onNewSession = onNewSession
        self.onAddMachine = onAddMachine
        self.onPreferences = onPreferences
        _query = State(initialValue: initialQuery)
        var initialFilter: String?
        if case .machine(let key) = filter { initialFilter = key }
        let grouping = RemiSessionGrouping(
            sessions: RemiSessionFilter.apply(to: sessions, query: initialQuery, machineKey: initialFilter)
        )
        _snapshot = State(initialValue: grouping)
        _displayed = State(initialValue: grouping)
    }

    private var selectedKey: RemiSessionKey? {
        PhoneShellState(destination: destination).selectedSessionKey
    }

    var body: some View {
        VStack(spacing: 0) {
            header
                .background(dynamicTypeSize.isAccessibilitySize ? AnyShapeStyle(.regularMaterial) : AnyShapeStyle(.clear))
                .zIndex(1)
            if dynamicTypeSize.isAccessibilitySize {
                accessibilityColumn
            } else {
                regularColumn
            }
        }
        .onChange(of: sessions) { _, _ in
            profileFilter.reconcile(options: profileOptions, machines: machines, machineKey: filteredKey)
            refresh()
        }
        .onChange(of: profileOptions.map(\.key)) { _, _ in
            if profileFilter.reconcile(options: profileOptions, machines: machines, machineKey: filteredKey) {
                refresh(reordering: true)
            }
        }
        .onChange(of: machines.map { "\($0.id)|\($0.reachability)|\($0.hasCurrentSessionList)" }) { _, _ in
            if profileFilter.reconcile(options: profileOptions, machines: machines, machineKey: filteredKey) {
                refresh(reordering: true)
            }
        }
        .onChange(of: orderFrozen) { _, _ in refresh() }
        // A new filter or query is not a reorder of what is on screen: show the result
        // at once instead of holding the old order.
        .onChange(of: filter) { _, _ in
            profileFilter.reconcile(options: profileOptions, machines: machines, machineKey: filteredKey)
            refresh(reordering: true)
        }
        .onChange(of: query) { _, _ in refresh(reordering: true) }
        .onChange(of: profileFilter.selection) { _, _ in
            refresh(reordering: true)
        }
        .onChange(of: isOpen) { _, open in
            if open { headerFocused = true }
        }
        .onAppear { if isOpen { headerFocused = true } }
    }

    /// Normal sizes: the strip, problems and search stay pinned, the list scrolls, and the
    /// actions are pinned below it.
    private var regularColumn: some View {
        VStack(spacing: 0) {
            strip
            profileFilterRow
            // While the keyboard is up, keep the strip and search and give the list the room.
            if !searchFocused { problemRows }
            if showsSearch { searchField }
            ScrollView { listContent }
                .scrollDismissesKeyboard(.interactively)
            if !searchFocused, actionsPresentation.placement == .bottom {
                Divider()
                actions
            }
        }
    }

    /// Accessibility sizes: the actions, strip, problems, search and list are one column
    /// that scrolls together, so every row is reachable however large the text is. The
    /// actions come first, under the header, so a long list never pushes them out of
    /// reach. Only the header is pinned, on a material.
    private var accessibilityColumn: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if !searchFocused, actionsPresentation.placement == .top {
                    actions
                    Divider().padding(.bottom, RemiTheme.Spacing.xs)
                }
                strip
                profileFilterRow
                if !searchFocused { problemRows }
                if showsSearch { searchField }
                listContent
            }
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var profileOptions: [RemiProfileFilterOption] {
        RemiProfileFilter.options(in: sessions, machines: machines, machineKey: filteredKey)
    }

    @ViewBuilder private var profileFilterRow: some View {
        let options = profileOptions
        if !options.isEmpty || profileFilter.goneNotice != nil {
            RemiProfileFilterChip(
                options: options,
                selection: profileFilter.binding(options: options),
                goneNotice: profileFilter.goneNotice,
                onDismissGoneNotice: { profileFilter.dismissGoneNotice() }
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.bottom, RemiTheme.Spacing.xs)
        }
    }

    private var strip: some View {
        PhoneMachineStrip(
            machines: machines,
            filter: filter,
            onSelectAll: { if !blocksTaps { onSelectAllMachines() } },
            onSelectMachine: { if !blocksTaps { onSelectMachine($0) } },
            onManage: { if !blocksTaps { onManageMachines() } }
        )
    }

    private var problemRows: some View {
        PhoneMachineProblemRows(machines: machines, onManage: { if !blocksTaps { onManageMachines() } })
            .padding(.horizontal, RemiTheme.Spacing.m)
    }

    private var actionsPresentation: RemiDrawerActionsPresentation {
        RemiDrawerActionsPresentation(isAccessibilitySize: dynamicTypeSize.isAccessibilitySize)
    }

    private var actions: some View {
        PhoneDrawerActions(
            presentation: actionsPresentation,
            canCreateSession: canCreateSession,
            onNewSession: { if !blocksTaps { onNewSession() } },
            onAddMachine: { if !blocksTaps { onAddMachine() } },
            onPreferences: { if !blocksTaps { onPreferences() } }
        )
    }

    private var filteredKey: String? {
        if case .machine(let key) = filter { return key }
        return nil
    }

    /// What each row needs to know about its machine, worked out once per list pass.
    private struct RowContext {
        let labels: [String: String]
        let lastKnown: Set<String>
        let connected: Set<String>
    }

    private var rowContext: RowContext {
        RowContext(
            labels: RemiMachineStripPresentation.uniqueLabels(for: machines),
            lastKnown: RemiMachineStripPresentation.lastKnownMachineIDs(in: machines),
            connected: Set(machines.filter { $0.reachability == .connected }.map(\.id))
        )
    }

    private var showsSearch: Bool { !sessions.isEmpty || !query.isEmpty }

    /// While the order is frozen, rows keep the position they had; once it is free the
    /// list takes the live order and that becomes the next snapshot.
    private func refresh(reordering: Bool = false) {
        let live = RemiSessionGrouping(
            sessions: RemiSessionFilter.apply(
                to: sessions,
                query: query,
                machineKey: filteredKey,
                profileKey: profileFilter.selection
            )
        )
        if orderFrozen && !reordering {
            displayed = live.frozen(to: snapshot)
        } else {
            snapshot = live
            displayed = live
        }
    }

    private var header: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            Text("Remi")
                .font(.title2.weight(.bold))
                // Capped at accessibility1: the header is pinned, so at the largest sizes it
                // would otherwise take a large part of the screen. The rest of the column keeps scaling.
                .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
                .accessibilitySortPriority(1)
                .accessibilityFocused($headerFocused)
            if showsCloseButton {
                Button {
                    if !blocksTaps { onClose() }
                } label: {
                    Image(systemName: "xmark")
                        .frame(
                            width: RemiTheme.Size.minimumTapTarget,
                            height: RemiTheme.Size.minimumTapTarget
                        )
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close menu")
            }
        }
        .padding(.leading, RemiTheme.Spacing.m)
        .padding(.trailing, RemiTheme.Spacing.xs)
        .padding(.vertical, RemiTheme.Spacing.xxs)
    }

    private var searchField: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField("Search sessions", text: $query)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit { searchFocused = false }
                .focused($searchFocused)
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.secondary)
                        .frame(width: RemiTheme.Size.minimumTapTarget, height: RemiTheme.Size.minimumTapTarget)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.leading, RemiTheme.Spacing.s)
        .padding(.trailing, RemiTheme.Spacing.s)
        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
        .background(RemiTheme.Color.surface, in: .rect(cornerRadius: RemiTheme.Radius.control))
        .padding(.horizontal, RemiTheme.Spacing.m)
        .padding(.bottom, RemiTheme.Spacing.xxs)
    }

    private var listContent: some View {
        let groups = displayed
        let context = rowContext
        // From every session, not the filtered list, so a search does not hide them; indexed once
        // per pass. Like the list's own order, the membership is live while a drag freezes rows.
        let projects = RemiProjectSessions(sessions: sessions)
        return LazyVStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
            PhoneDrawerDestinationRow(
                title: "Board",
                symbol: "square.grid.2x2",
                count: 0,
                isSelected: destination == .board,
                action: { if !blocksTaps { onSelectBoard() } }
            )
            PhoneDrawerDestinationRow(
                title: "Inbox",
                symbol: "tray",
                count: questionCount,
                isSelected: destination == .inbox,
                action: { if !blocksTaps { onSelectInbox() } }
            )
            section("Needs you", groups.needsYou, context, projects)
            section("Active", groups.active, context, projects)
            section("Recent", groups.recent, context, projects)
            if groups.isEmpty { emptyStateView }
        }
        .padding(.horizontal, RemiTheme.Spacing.xs)
    }

    private var emptyState: RemiDrawerEmptyState {
        RemiDrawerEmptyState.resolve(
            visibleSessionCount: displayed.flattened.count,
            query: query,
            isMachineFiltered: filteredKey != nil
        )
    }

    @ViewBuilder
    private var emptyStateView: some View {
        if let option = profileFilter.selection.flatMap({ key in profileOptions.first { $0.key == key } }),
           query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            VStack(spacing: RemiTheme.Spacing.xs) {
                Text(verbatim: RemiProfileFilter.emptyMessage(for: option))
                    .font(.headline)
                    .multilineTextAlignment(.center)
                Button("Show all") { profileFilter.select(nil, options: profileOptions) }
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    .contentShape(.rect)
            }
            .frame(maxWidth: .infinity)
            .padding(RemiTheme.Spacing.m)
        } else {
            switch emptyState {
            case .content:
                EmptyView()
            case .nothing:
                if machines.isEmpty { firstRunHint }
            case .noMatch:
                noMatches
            case .machineEmpty:
                machineEmpty
            }
        }
    }

    /// Before any machine is added the list has nothing to show and New session is
    /// disabled; say why and what to do.
    private var firstRunHint: some View {
        Text("Add a machine to see its sessions")
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(RemiTheme.Spacing.m)
    }

    private var noMatches: some View {
        VStack(spacing: RemiTheme.Spacing.xs) {
            Text("No sessions match")
                .font(.headline)
            Text("Try a different search, or show all machines.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Clear search and filter") {
                query = ""
                profileFilter.select(nil, options: profileOptions)
                if !blocksTaps { onSelectAllMachinesIfFiltered() }
            }
            .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            .contentShape(.rect)
        }
        .frame(maxWidth: .infinity)
        .padding(RemiTheme.Spacing.m)
        .accessibilityElement(children: .contain)
    }

    /// A filtered machine with no sessions yet. New session is offered only while that
    /// machine is connected, because only a connected machine can start one.
    private var machineEmpty: some View {
        let key = filteredKey ?? ""
        let context = rowContext
        let name = context.labels[key] ?? ""
        return VStack(spacing: RemiTheme.Spacing.xs) {
            Text("No sessions on \(name)")
                .font(.headline)
                .multilineTextAlignment(.center)
            if context.connected.contains(key) && canCreateSession {
                Button("New session", systemImage: "plus.rectangle.on.folder") {
                    if !blocksTaps { onNewSession() }
                }
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .contentShape(.rect)
            }
            Button("Show all machines") {
                if !blocksTaps { onSelectAllMachines() }
            }
            .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            .contentShape(.rect)
        }
        .frame(maxWidth: .infinity)
        .padding(RemiTheme.Spacing.m)
        .accessibilityElement(children: .contain)
    }

    private func onSelectAllMachinesIfFiltered() {
        if filteredKey != nil { onSelectAllMachines() }
    }

    @ViewBuilder
    private func section(
        _ title: LocalizedStringKey, _ rows: [RemiSessionSummary], _ context: RowContext,
        _ projects: RemiProjectSessions
    ) -> some View {
        if !rows.isEmpty {
            Text(title)
                .font(RemiTheme.Typography.eyebrow)
                .foregroundStyle(.secondary)
                .textCase(.uppercase)
                .padding(.horizontal, RemiTheme.Spacing.s)
                .padding(.top, RemiTheme.Spacing.s)
                .accessibilityAddTraits(.isHeader)
            ForEach(rows, id: \.key) { session in
                PhoneDrawerSessionRow(
                    session: session,
                    isSelected: selectedKey == session.key,
                    isLastKnown: context.lastKnown.contains(session.machineID),
                    machineLabel: context.labels[session.machineID],
                    canRunOnMachine: context.connected.contains(session.machineID),
                    action: { if !blocksTaps { onSelectSession(session) } },
                    otherSessions: projects.others(than: session),
                    onSelectOther: { other in if !blocksTaps { onSelectSession(other) } },
                    onResume: { onResumeSession(session.machineID, session.id) },
                    onNewSessionHere: { onNewSessionHere(session.machineID, session.projectPath) },
                    onShowUsage: usageAction(session)
                )
            }
        }
    }
}

private struct PhoneDrawerDestinationRow: View {
    let title: LocalizedStringKey
    let symbol: String
    let count: Int
    let isSelected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: RemiTheme.Spacing.s) {
                Image(systemName: symbol)
                Text(title)
                Spacer(minLength: RemiTheme.Spacing.xs)
                if count > 0 { PhoneDrawerCountBadge(count: count) }
            }
            .font(.body)
            .padding(.horizontal, RemiTheme.Spacing.s)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            .background(isSelected ? RemiTheme.Color.elevatedSurface : .clear, in: .rect(cornerRadius: RemiTheme.Radius.control))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .contentShape(.hoverEffect, .rect(cornerRadius: RemiTheme.Radius.control))
        .hoverEffect(.highlight)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

private struct PhoneDrawerSessionRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.projectMenu) private var projectMenu
    @Environment(\.phoneDrawerBlocksTaps) private var blocksTaps
    @AppStorage(PhonePreferenceKey.haptics) private var hapticsEnabled = true
    @ScaledMetric(relativeTo: .body) private var statusDotSize = RemiTheme.Size.statusDot
    @State private var frame = PhoneRowFrame()
    @State private var isHovering = false
    @FocusState private var rowFocused: Bool
    @State private var menuOpenedCount = 0
    let session: RemiSessionSummary
    let isSelected: Bool
    let isLastKnown: Bool
    let machineLabel: String?
    /// True when the session's machine is connected, so Resume and New session here can work.
    let canRunOnMachine: Bool
    let action: () -> Void
    /// The project's other sessions, offered under a long press.
    let otherSessions: [RemiSessionSummary]
    let onSelectOther: (RemiSessionSummary) -> Void
    let onResume: () -> Void
    let onNewSessionHere: () -> Void
    let onShowUsage: (() -> Void)?

    var body: some View {
        HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
            texts
            Spacer(minLength: RemiTheme.Spacing.xs)
            indicator
        }
        // A pointer or a keyboard has no long press: the same menu opens from this while the row
        // is hovered or has focus. Over the row, so showing it does not move the text.
        .overlay(alignment: .trailing) {
            if isHovering || rowFocused { moreButton.padding(.trailing, RemiTheme.Spacing.xl) }
        }
        .padding(.horizontal, RemiTheme.Spacing.s)
        .padding(.vertical, RemiTheme.Spacing.xs)
        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
        .background(isSelected ? RemiTheme.Color.elevatedSurface : .clear, in: .rect(cornerRadius: RemiTheme.Radius.control))
        .contentShape(.rect)
        // A tap opens the session and a long press opens the menu; SwiftUI lets only one of them
        // fire, so a long press is never also a tap, and a cancelled touch leaves nothing behind.
        .onTapGesture(perform: action)
        .onLongPressGesture(minimumDuration: 0.4) { presentMenu() }
        .contentShape(.hoverEffect, .rect(cornerRadius: RemiTheme.Radius.control))
        .hoverEffect(.highlight)
        .onHover { isHovering = $0 }
        // Reachable from a hardware keyboard: focus the row, then Return or Space opens it.
        .focusable()
        .focused($rowFocused)
        .onKeyPress(.return) { action(); return .handled }
        .onKeyPress(.space) { action(); return .handled }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(presentation.accessibilityLabel)
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame.rect = $0 }
        // The long press has no VoiceOver equivalent of its own.
        .accessibilityAction(named: "More actions") { presentMenu() }
        .sensoryFeedback(.impact(weight: .light), trigger: menuOpenedCount) { _, _ in hapticsEnabled }
    }

    private var moreButton: some View {
        Button { presentMenu() } label: {
            Image(systemName: "ellipsis")
                .foregroundStyle(.secondary)
                .frame(width: RemiTheme.Size.minimumTapTarget, height: RemiTheme.Size.minimumTapTarget)
                .background(.regularMaterial, in: .circle)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .accessibilityHidden(true)
    }

    private var presentation: PhoneDrawerSessionPresentation {
        PhoneDrawerSessionPresentation(session: session, isLastKnown: isLastKnown, machineLabel: machineLabel)
    }

    /// Opens the project's menu beside this row, drawn by the root above the whole screen.
    private func presentMenu() {
        // Not while the drawer is being dragged: the row is moving, so its frame is not its place.
        guard let projectMenu, !blocksTaps else { return }
        menuOpenedCount += 1
        let close = { withAnimation(.snappy) { projectMenu.wrappedValue = nil } }
        let content = PhoneProjectMenuContent(
            session: session, otherSessions: otherSessions, isLastKnown: isLastKnown,
            machineLabel: machineLabel, canRunOnMachine: canRunOnMachine,
            onSelectOther: onSelectOther, onResume: onResume, onNewSessionHere: onNewSessionHere,
            onShowUsage: onShowUsage, close: close)
        withAnimation(.snappy) {
            projectMenu.wrappedValue = PhoneProjectMenu(
                id: "\(session.machineID)|\(session.id)", anchor: frame.rect,
                requiresConnection: canRunOnMachine, content: AnyView(content))
        }
    }

    private var texts: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            // Only the name is dimmed: the "Last known" caption and the attention badge
            // keep full contrast.
            Text(presentation.title)
                .font(.body)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .opacity(isLastKnown ? 0.75 : 1)
            Text(presentation.subtitle)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
            RemiSessionProfileLine(profile: presentation.profileLine, usage: session.usage)
                .font(.caption)
            if let resumeError = session.resumeError {
                Text(resumeError)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var indicator: some View {
        if session.openQuestionCount > 0 {
            PhoneDrawerCountBadge(count: session.openQuestionCount)
        } else if session.status == .working {
            // The same green as the Mac's Working badge. The badge where the row has room (the
            // iPad sidebar); a dot on the narrow iPhone drawer and at the largest text sizes,
            // where a badge would crowd the title and subtitle.
            if dynamicTypeSize.isAccessibilitySize || horizontalSizeClass == .compact {
                Circle()
                    .fill(RemiTheme.Color.accentText)
                    .frame(width: statusDotSize, height: statusDotSize)
                    .accessibilityHidden(true)
            } else {
                RemiStatusBadge(status: .working)
            }
        } else {
            Circle()
                .fill(Color.secondary.opacity(session.isLive ? 0.7 : 0.3))
                .frame(width: statusDotSize, height: statusDotSize)
                .accessibilityHidden(true)
        }
    }
}

private struct PhoneDrawerCountBadge: View {
    let count: Int

    var body: some View {
        Text(count, format: .number)
            .font(.caption.weight(.bold))
            .foregroundStyle(RemiTheme.Color.attentionInk)
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xxs)
            .background(RemiTheme.Color.attention, in: .capsule)
            .accessibilityLabel(count == 1 ? "1 question waiting" : "\(count) questions waiting")
    }
}

private struct PhoneDrawerActions: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let presentation: RemiDrawerActionsPresentation
    let canCreateSession: Bool
    let onNewSession: () -> Void
    let onAddMachine: () -> Void
    let onPreferences: () -> Void

    var body: some View {
        Group {
            if presentation.hasMenu {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    ForEach(presentation.inline, id: \.self) { action in
                        inlineButton(action)
                    }
                    moreMenu
                }
            } else {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    ForEach(presentation.inline, id: \.self) { action in
                        inlineButton(action)
                    }
                }
            }
        }
        .padding(RemiTheme.Spacing.s)
    }

    @ViewBuilder
    private func inlineButton(_ action: RemiDrawerAction) -> some View {
        switch action {
        case .newSession:
            newSessionButton
        case .addMachine:
            iconButton("Add machine", systemImage: "desktopcomputer.and.arrow.down", hint: "Opens pairing", action: onAddMachine)
        case .preferences:
            iconButton("Preferences", systemImage: "gearshape", hint: "Opens preferences", action: onPreferences)
        }
    }

    /// At accessibility sizes: one labeled button that opens the actions that left the row.
    private var moreMenu: some View {
        Menu {
            ForEach(presentation.menu, id: \.self) { action in
                menuItem(action)
            }
        } label: {
            HStack {
                Label("More", systemImage: "ellipsis")
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
            .contentShape(.rect)
        }
        .buttonStyle(.glass)
        .accessibilityHint("Add machine and Preferences")
    }

    @ViewBuilder
    private func menuItem(_ action: RemiDrawerAction) -> some View {
        switch action {
        case .addMachine:
            Button("Add machine", systemImage: "desktopcomputer.and.arrow.down", action: onAddMachine)
                .accessibilityHint("Opens pairing")
        case .preferences:
            Button("Preferences", systemImage: "gearshape", action: onPreferences)
                .accessibilityHint("Opens preferences")
        case .newSession:
            EmptyView()
        }
    }

    private var newSessionButton: some View {
        Button(action: onNewSession) {
            HStack {
                Label("New session", systemImage: "plus.rectangle.on.folder")
                    .multilineTextAlignment(.leading)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : nil)
                    .minimumScaleFactor(0.8)
                    .fixedSize(horizontal: false, vertical: true)
                if dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }
            }
            .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
            .contentShape(.rect)
        }
        .buttonStyle(.glassProminent)
        .tint(RemiTheme.Color.accentFill)
        .disabled(!canCreateSession)
        .accessibilityHint(canCreateSession ? "Starts a session on a connected machine" : "Connect a machine first")
    }

    private func iconButton(_ title: LocalizedStringKey, systemImage: String, hint: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .frame(width: RemiTheme.Size.minimumTapTarget, height: RemiTheme.Size.minimumTapTarget)
                .contentShape(.rect)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel(title)
        .accessibilityHint(hint)
    }
}
