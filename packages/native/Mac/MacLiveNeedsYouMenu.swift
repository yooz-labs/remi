import AppKit
import RemiKit
import RemiUI
import SwiftUI

struct MacLiveNeedsYouMenu: View {
    @Environment(\.openWindow) private var openWindow
    @State private var notificationRouter = MacNotificationRouter.shared
    let store: MachineStore
    var localDiscovery = MacThisMacDiscovery()

    var body: some View {
        let groups = pendingGroups
        let questionCount = groups.reduce(0) { $0 + $1.items.count }
        let availability = RemiNeedsYouAvailability.resolve(machines: store.machines)

        VStack(spacing: 0) {
            MacNeedsYouHeader(
                questionCount: questionCount,
                attentionMachineCount: groups.count,
                availability: availability
            )

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                    if groups.isEmpty {
                        MacNeedsYouEmptyState(availability: availability)
                    } else {
                        ForEach(groups) { group in
                            MacNeedsYouMachineGroup(
                                group: group,
                                onAnswer: answer,
                                onSubmit: submit,
                                onCancel: cancel,
                                onOpen: { open($0.destination) }
                            )
                        }
                    }
                    Divider()
                    MacThisMacCard(store: store, discovery: localDiscovery)
                    MacThisMacStatus(store: store, discovery: localDiscovery)
                }
                .padding(RemiTheme.Spacing.m)
            }
            .scrollIndicators(.visible)

            Divider()
            MacNeedsYouFooter(onOpen: { open(nil) })
        }
        .frame(minWidth: 380, idealWidth: 420, maxWidth: 460)
        .frame(
            minHeight: 190,
            idealHeight: groups.isEmpty ? 440 : min(620, 390 + CGFloat(min(questionCount, 2)) * 150),
            maxHeight: 660
        )
        .background(.background)
    }

    private var pendingGroups: [RemiPendingQuestionGroup] {
        RemiPendingQuestionPresentation.groups(
            machines: store.machines,
            viewsBySession: store.sessionViewsBySession
        )
    }

    private func answer(_ item: RemiPendingQuestionItem, value: String) {
        store.answer(
            machineID: item.destination.machineID,
            sessionId: item.sessionID,
            questionId: item.questionID,
            answer: value,
            claudeSessionId: item.claudeSessionID
        )
    }

    private func submit(_ item: RemiPendingQuestionItem, selections: [RemiQuestionStepSelection]) {
        store.answer(
            machineID: item.destination.machineID,
            sessionId: item.sessionID,
            questionId: item.questionID,
            answer: "",
            claudeSessionId: item.claudeSessionID,
            selections: selections.compactMap { selection in
                guard let questionIndex = Int(selection.stepID) else { return nil }
                return AnswerSelection(
                    questionIndex: questionIndex,
                    optionIndices: selection.optionIDs.compactMap(Int.init).sorted(),
                    text: selection.text
                )
            }
        )
    }

    private func cancel(_ item: RemiPendingQuestionItem) {
        store.answer(
            machineID: item.destination.machineID,
            sessionId: item.sessionID,
            questionId: item.questionID,
            answer: "",
            claudeSessionId: item.claudeSessionID,
            cancel: true
        )
    }

    private func open(_ destination: RemiNavigationDestination?) {
        notificationRouter.destination = destination
        openWindow(id: "main")
        NSApp.activate()
    }
}

private struct MacNeedsYouMachineGroup: View {
    let group: RemiPendingQuestionGroup
    let onAnswer: (RemiPendingQuestionItem, String) -> Void
    let onSubmit: (RemiPendingQuestionItem, [RemiQuestionStepSelection]) -> Void
    let onCancel: (RemiPendingQuestionItem) -> Void
    let onOpen: (RemiPendingQuestionItem) -> Void
    @State private var showsAll = false

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            MacNeedsYouMachineHeader(group: group)
            ForEach(visibleItems) { item in
                MacNeedsYouQuestionItem(
                    item: item,
                    canAnswer: group.reachability == .connected,
                    onAnswer: { onAnswer(item, $0) },
                    onSubmit: { onSubmit(item, $0) },
                    onCancel: { onCancel(item) },
                    onOpen: { onOpen(item) }
                )
            }

            if hiddenCount > 0 {
                Button("Show \(hiddenCount) more", systemImage: "chevron.down") {
                    showsAll = true
                }
                .buttonStyle(.plain)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
            } else if showsAll && group.items.count > 2 {
                Button("Show fewer", systemImage: "chevron.up") {
                    showsAll = false
                }
                .buttonStyle(.plain)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget)
            }
        }
        .onChange(of: group.items.map(\.id)) { _, ids in
            if ids.count <= 2 { showsAll = false }
        }
    }

    private var visibleItems: ArraySlice<RemiPendingQuestionItem> {
        group.items.prefix(RemiQueueDisclosure.visibleCount(total: group.items.count, expanded: showsAll))
    }

    private var hiddenCount: Int {
        RemiQueueDisclosure.hiddenCount(total: group.items.count, expanded: showsAll)
    }
}

private struct MacNeedsYouMachineHeader: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let group: RemiPendingQuestionGroup

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        machineIcon
                        Text(group.machineName).font(.subheadline.weight(.semibold))
                    }
                    machineAddress
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        statusBadge
                        itemCount
                    }
                }
            } else {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    machineIcon
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        Text(group.machineName).font(.subheadline.weight(.semibold))
                        machineAddress
                    }
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    statusBadge
                    itemCount
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(group.machineName), \(statusLabel), \(group.items.count) pending requests")
        .accessibilityAddTraits(.isHeader)
    }

    private var machineIcon: some View {
        Image(systemName: icon)
            .foregroundStyle(group.reachability == .connected ? Color.secondary : RemiTheme.Color.attentionInk)
            .accessibilityHidden(true)
    }

    private var machineAddress: some View {
        Text("\(group.transport.rawValue.capitalized) · \(group.address)")
            .font(RemiTheme.Typography.metadata)
            .foregroundStyle(.secondary)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
    }

    private var statusBadge: some View {
        Text(statusLabel.capitalized)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(
                group.reachability == .connected ? Color.secondary : RemiTheme.Color.attentionInk
            )
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xxxs)
            .background(
                group.reachability == .connected
                    ? Color.secondary.opacity(0.12)
                    : RemiTheme.Color.attention,
                in: Capsule()
            )
    }

    private var itemCount: some View {
        Text(group.items.count, format: .number)
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
    }

    private var icon: String {
        switch group.reachability {
        case .connected: "desktopcomputer"
        case .connecting: "arrow.trianglehead.2.clockwise.rotate.90"
        case .unreachable: "desktopcomputer.trianglebadge.exclamationmark"
        case .waitingForApproval: "person.badge.clock"
        }
    }

    private var statusLabel: String {
        switch group.reachability {
        case .connected: "connected"
        case .connecting: "connecting"
        case .unreachable: "unreachable"
        case .waitingForApproval: "waiting for approval"
        }
    }
}

private struct MacNeedsYouQuestionItem: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let item: RemiPendingQuestionItem
    let canAnswer: Bool
    let onAnswer: (String) -> Void
    let onSubmit: ([RemiQuestionStepSelection]) -> Void
    let onCancel: () -> Void
    let onOpen: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: RemiTheme.Spacing.xs) {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.xxs))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs))
            layout {
                Label(item.conversationName, systemImage: item.agentID == nil ? "person" : "person.2")
                if let projectName = item.projectName { Text(projectName) }
                if let harnessName = item.harnessName { Text(harnessName) }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)

            RemiQuestionCard(
                model: item.model,
                onAnswer: onAnswer,
                onSubmit: onSubmit,
                onCancel: onCancel
            )
            .disabled(!canAnswer)

            if !canAnswer {
                Label("Reconnect this machine in Remi to answer", systemImage: "wifi.slash")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Button("Open conversation", systemImage: "arrow.up.forward.app", action: onOpen)
                .buttonStyle(.glass)
                .controlSize(.small)
                .accessibilityLabel("Open \(item.model.sessionName) conversation")
                .accessibilityHint("Opens this exact request in the Remi window")
        }
    }
}

private struct MacNeedsYouHeader: View {
    let questionCount: Int
    let attentionMachineCount: Int
    let availability: RemiNeedsYouAvailability

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: RemiTheme.Spacing.s) {
                headerIcon
                headerText
                Spacer(minLength: RemiTheme.Spacing.s)
                countBadge
            }

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                HStack(spacing: RemiTheme.Spacing.s) {
                    headerIcon
                    Text("Needs you")
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    countBadge
                }
                Text(summary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                connectionLabel
            }
        }
        .padding(RemiTheme.Spacing.m)
    }

    private var headerIcon: some View {
        Image(systemName: questionCount == 0 ? "checkmark" : "person.wave.2.fill")
            .font(.title3.weight(.semibold))
            .foregroundStyle(questionCount == 0 ? Color.secondary : RemiTheme.Color.attentionInk)
            .frame(width: 38, height: 38)
            .background(
                questionCount == 0 ? Color.secondary.opacity(0.12) : RemiTheme.Color.attention,
                in: Circle()
            )
            .accessibilityHidden(true)
    }

    private var headerText: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            Text("Needs you")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            Text(summary)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            connectionLabel
        }
    }

    @ViewBuilder private var connectionLabel: some View {
        if let connectionSummary {
            Label(connectionSummary, systemImage: connectionSymbol)
                .font(.caption)
                .foregroundStyle(connectionTint)
                .labelStyle(.titleAndIcon)
                .accessibilityLabel(connectionSummary)
        }
    }

    @ViewBuilder private var countBadge: some View {
        if questionCount > 0 {
            Text(questionCount, format: .number)
                .font(.subheadline.weight(.semibold))
                .monospacedDigit()
                .padding(.horizontal, RemiTheme.Spacing.xs)
                .padding(.vertical, RemiTheme.Spacing.xxxs)
                .foregroundStyle(RemiTheme.Color.attentionInk)
                .background(RemiTheme.Color.attention, in: Capsule())
                .accessibilityHidden(true)
        }
    }

    private var summary: String {
        guard questionCount > 0 else {
            return availability == .unconfigured ? "No machines are configured." : "Nothing is waiting for your response."
        }
        let requestLabel = questionCount == 1 ? "request" : "requests"
        let machineLabel = attentionMachineCount == 1 ? "machine" : "machines"
        return "\(questionCount) \(requestLabel) across \(attentionMachineCount) \(machineLabel)"
    }

    private var connectionSummary: String? {
        switch availability {
        case .unconfigured: nil
        case .offline(let total): "0 of \(total) machines connected"
        case .partiallyConnected(let connected, let total): "\(connected) of \(total) machines connected"
        case .connected(let total): total == 1 ? "1 machine connected" : "All \(total) machines connected"
        }
    }

    private var connectionSymbol: String {
        switch availability {
        case .connected: "checkmark.circle.fill"
        case .unconfigured, .offline, .partiallyConnected: "exclamationmark.circle.fill"
        }
    }

    private var connectionTint: Color {
        if case .connected = availability { return .secondary }
        return .primary
    }
}

private struct MacNeedsYouFooter: View {
    let onOpen: () -> Void

    var body: some View {
        HStack(spacing: RemiTheme.Spacing.s) {
            Button("Open Remi", systemImage: "macwindow", action: onOpen)
                .keyboardShortcut("o", modifiers: [.command, .shift])
                .help("Open the Remi window (Shift-Command-O)")
                .accessibilityHint("Opens the main Remi window")
            Spacer()
            SettingsLink { Label("Settings", systemImage: "gearshape") }
                .help("Open Remi settings")
        }
        .buttonStyle(.plain)
        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
        .contentShape(.rect)
        .padding(.horizontal, RemiTheme.Spacing.m)
    }
}

private struct MacNeedsYouEmptyState: View {
    let availability: RemiNeedsYouAvailability

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(detail)
        }
        .padding(RemiTheme.Spacing.l)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var title: LocalizedStringKey {
        switch availability {
        case .unconfigured: "No machines configured"
        case .offline: "Machines are offline"
        case .partiallyConnected, .connected: "Nothing waiting"
        }
    }

    private var symbol: String {
        switch availability {
        case .unconfigured: "desktopcomputer"
        case .offline: "wifi.slash"
        case .partiallyConnected, .connected: "checkmark.circle"
        }
    }

    private var detail: LocalizedStringKey {
        switch availability {
        case .unconfigured:
            "Add a machine in Remi to start monitoring sessions."
        case .offline:
            "Open Remi to reconnect and review machine details."
        case .partiallyConnected:
            "Nothing needs you on the connected machines. Open Remi to review offline machines."
        case .connected:
            "Questions and permission requests will appear here when an agent needs you."
        }
    }
}
