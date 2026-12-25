import RemiKit
import SwiftUI

let remiMacProfileUsageWidth: CGFloat = 560

/// Keep age and reset copy on one clock for the visible surface. The action has its own
/// one-shot timer so its shorter cooldown can end without updating these readings.
struct RemiProfileUsageClock<Content: View>: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var now: Date
    private let fixedNow: Date?
    private let content: (Date) -> Content

    init(now: Date? = nil, @ViewBuilder content: @escaping (Date) -> Content) {
        fixedNow = now
        _now = State(initialValue: now ?? Date())
        self.content = content
    }

    var body: some View {
        content(fixedNow ?? now)
            .task(id: scenePhase) {
                guard fixedNow == nil, scenePhase == .active else { return }
                now = Date()
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(60)) } catch { return }
                    now = Date()
                }
            }
    }
}

struct RemiProfileUsageWindowRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicType
    let window: ProfileUsageWindowPresentation
    let sharedSource: String?
    var largestTextPreview = false

    private var stacked: Bool { dynamicType.isAccessibilitySize || largestTextPreview }

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            if stacked {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    name
                    reading
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline) {
                        name
                        Spacer(minLength: RemiTheme.Spacing.xs)
                        reading
                    }
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                        name
                        reading
                    }
                }
                if let fraction = window.fraction {
                    GeometryReader { proxy in
                        Capsule()
                            .fill(RemiTheme.Color.answerDetail.opacity(0.22))
                            .overlay(alignment: .leading) {
                                Capsule()
                                    .fill(RemiTheme.Color.answerDetail)
                                    .frame(width: proxy.size.width * fraction)
                            }
                    }
                    .frame(height: 3)
                    .accessibilityHidden(true)
                }
            }
            if stacked {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    ForEach(metadata, id: \.self) { detail in quiet(detail) }
                }
            } else {
                quiet(metadata.joined(separator: " · "))
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: window.accessibilityValue))
    }

    private var metadata: [String] { window.visibleMetadata(sharedSource: sharedSource) }

    private var name: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xxxs) {
            Text(verbatim: window.name)
            if window.isAtWarningThreshold {
                Image(systemName: "gauge.with.dots.needle.67percent")
                    .accessibilityHidden(true)
            }
        }
        .font(largestTextPreview ? .system(size: 28, weight: .semibold) : .subheadline.weight(.semibold))
    }

    private var reading: some View {
        Text(verbatim: window.reading)
            .font(largestTextPreview ? .system(size: 28) : .subheadline)
            .fontWeight(window.isAtWarningThreshold ? .semibold : .regular)
            .monospacedDigit()
    }

    private func quiet(_ text: String) -> some View {
        Text(verbatim: text)
            .font(largestTextPreview ? .system(size: 22) : .footnote)
            .foregroundStyle(RemiTheme.Color.answerDetail)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// One usage block shared by the profile list, profile detail and machine usage.
struct RemiProfileUsageCard<Title: View>: View {
    let usage: ProfileUsagePresentation
    let enabled: Bool
    let isCurrent: Bool
    var largestTextPreview = false
    @State var detailsExpanded = false
    let onRefresh: () -> Void
    @ViewBuilder let title: () -> Title

    @Environment(\.dynamicTypeSize) private var dynamicType
    private var stacked: Bool { dynamicType.isAccessibilitySize || largestTextPreview }

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            heading
            if !usage.windows.isEmpty {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    ForEach(usage.windows) { window in windowRow(window) }
                }
            }
            if let status = usage.status { quiet(status) }
            if usage.sharedSource != nil || !usage.notes.isEmpty || usage.refreshNote != nil || !usage.buckets.isEmpty {
                details
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var heading: some View {
        if usage.offersRefresh {
            if stacked {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    title()
                    refresh
                }
            } else {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    title()
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    refresh
                }
            }
        } else {
            title()
        }
    }

    private var refresh: some View {
        RemiProfileUsageRefreshControl(
            pending: usage.isRefreshing,
            enabled: enabled,
            hint: !enabled && isCurrent ? usage.cooldownHint : nil,
            showsTitle: stacked,
            largestTextPreview: largestTextPreview,
            onRefresh: onRefresh
        )
    }

    private var details: some View {
        DisclosureGroup(isExpanded: $detailsExpanded) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                if let source = usage.sharedSource { quiet(source) }
                if !usage.buckets.isEmpty {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                        Text("Other limits reported by Codex")
                            .font(.subheadline.weight(.semibold))
                        quiet("The meaning of these limits is not documented.")
                        ForEach(usage.buckets) { bucket in
                            Text(verbatim: bucket.title).font(.subheadline.weight(.semibold))
                            ForEach(bucket.windows) { window in windowRow(window) }
                        }
                    }
                }
                ForEach(Array(usage.notes.enumerated()), id: \.offset) { _, note in quiet(note) }
                if let note = usage.refreshNote { quiet(note) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, RemiTheme.Spacing.xs)
        } label: {
            Text("Details")
                .font(largestTextPreview ? .system(size: 22, weight: .medium) : .subheadline.weight(.medium))
        }
    }

    private func windowRow(_ window: ProfileUsageWindowPresentation) -> some View {
        RemiProfileUsageWindowRow(window: window, sharedSource: usage.sharedSource,
                                  largestTextPreview: largestTextPreview)
    }

    private func quiet(_ text: String) -> some View {
        Text(verbatim: text)
            .font(largestTextPreview ? .system(size: 22) : .footnote)
            .foregroundStyle(RemiTheme.Color.answerDetail)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct RemiProfileUsageSection<Title: View>: View {
    let store: MachineStore
    let machineID: String
    let row: ProfileUsageRow
    let now: Date
    var fixedClock = false
    @ViewBuilder let title: () -> Title

    @Environment(\.scenePhase) private var scenePhase
    @State private var actionTime = Date()
    @State private var announcesNextOutcome = false

    private var refresh: ProfileUsageRefreshState {
        store.profileUsageRefreshState(machineID: machineID, profileID: row.id)
    }

    private var actionNow: Date { fixedClock ? now : max(now, actionTime) }

    private var usage: ProfileUsagePresentation {
        ProfileUsagePresentation(row, profiles: store.lastKnownProfileUsage(machineID: machineID),
                                 refresh: refresh, now: now, actionNow: actionNow)
    }

    var body: some View {
        RemiProfileUsageCard(
            usage: usage,
            enabled: store.canRefreshProfileUsage(machineID: machineID, profileID: row.id, now: actionNow),
            isCurrent: store.profileUsageIsCurrent(machineID: machineID),
            onRefresh: {
                announcesNextOutcome = true
                store.refreshProfileUsage(machineID: machineID, profileID: row.id)
            },
            title: title
        )
        .task(id: Cooldown(deadline: refresh.availableAt, phase: scenePhase)) {
            guard !fixedClock, scenePhase == .active, let deadline = refresh.availableAt else { return }
            let delay = deadline.timeIntervalSinceNow
            if delay > 0 {
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            }
            actionTime = Date()
        }
        .onChange(of: refresh.result) { _, result in
            if announcesNextOutcome, result != nil, let outcome = usage.refreshOutcome {
                announcesNextOutcome = false
                AccessibilityNotification.Announcement(outcome).post()
            }
        }
    }

    private struct Cooldown: Equatable {
        let deadline: Date?
        let phase: ScenePhase
    }

}

struct RemiProfileUsageRefreshControl: View {
    let pending: Bool
    let enabled: Bool
    let hint: String?
    let showsTitle: Bool
    let largestTextPreview: Bool
    let onRefresh: () -> Void

    @Environment(\.remiProfileTouchTargetFloor) private var touchTargetFloor
    @ScaledMetric(relativeTo: .body) private var iconSize = 15.0

    private var target: CGFloat {
        max(iconSize, touchTargetFloor ? RemiTheme.Size.minimumTapTarget : 28)
    }

    var body: some View {
        Button(action: onRefresh) {
            HStack(spacing: RemiTheme.Spacing.xxs) {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: largestTextPreview ? 24 : iconSize, weight: .medium))
                    .foregroundStyle(pending ? Color.clear : RemiTheme.Color.answerDetail)
                    .frame(width: target, height: target)
                if showsTitle {
                    Text("Refresh").font(largestTextPreview ? .system(size: 26) : .body)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(RemiTheme.Color.answerDetail)
        .disabled(!enabled || pending)
        .overlay(alignment: .leading) {
            if pending {
                ProgressView()
                    .controlSize(.small)
                    .tint(RemiTheme.Color.answerDetail)
                    .frame(width: target, height: target)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityLabel("Refresh")
        .accessibilityValue(pending ? Text("Refreshing") : Text(""))
        #if os(macOS)
        .help("Refresh")
        #endif
        .accessibilityHint(Text(verbatim: hint ?? ""))
    }
}

struct RemiProfileUsageConnectionNote: View {
    let store: MachineStore
    let machineID: String

    var body: some View {
        if !store.profileUsageIsCurrent(machineID: machineID) {
            Label(message, systemImage: store.profileUsageRoute(machineID: machineID) == nil ? "wifi.slash" : "info.circle")
                .font(.footnote)
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var message: String {
        if store.profileUsageRoute(machineID: machineID) == nil {
            return store.lastKnownProfileUsage(machineID: machineID).isEmpty
                ? "Offline. Connect to see profile usage." : "Offline; showing the last known readings."
        }
        return store.profileUsageListFailure(machineID: machineID)?.message ?? "Waiting for usage from this machine."
    }
}

/// A machine-wide view of all profiles in the usage snapshot, including machine-only profiles.
public struct RemiMachineUsageView: View {
    @Environment(\.dismiss) private var dismiss
    private let store: MachineStore
    private let machineID: String

    public init(store: MachineStore, machineID: String) {
        self.store = store
        self.machineID = machineID
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                if store.supportsProfileUsage(machineID: machineID) {
                    RemiProfileUsageClock { now in
                        content(now: now)
                    }
                    .padding(RemiTheme.Spacing.m)
                    #if os(macOS)
                    .frame(maxWidth: remiMacProfileUsageWidth)
                    #else
                    .frame(maxWidth: RemiTheme.Size.readableContentWidth)
                    #endif
                }
            }
            .navigationTitle("Profile Usage")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .task(id: store.profileUsageRoute(machineID: machineID)) {
            store.requestProfileUsage(machineID: machineID)
        }
        .onChange(of: store.supportsProfileUsage(machineID: machineID)) { _, supported in
            if !supported { dismiss() }
        }
        #if os(iOS)
        .environment(\.remiProfileTouchTargetFloor, true)
        #elseif os(macOS)
        .frame(minWidth: 500, idealWidth: 640, minHeight: 440, idealHeight: 620)
        #endif
    }

    private func content(now: Date) -> some View {
        let profiles = store.lastKnownProfileUsage(machineID: machineID)
        let machineName = HubText.oneLine(store.machine(withIdentifier: machineID)?.displayName ?? "Machine", limit: 80)
        return VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
            Text(verbatim: ProfileLabelPrivacy.isEmailShaped(machineName) ? "Machine" : machineName)
                .font(.title2.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            Text("Usage is per machine, even for the same account.")
                .foregroundStyle(RemiTheme.Color.answerDetail)
            RemiProfileUsageConnectionNote(store: store, machineID: machineID)
            if profiles.isEmpty, store.profileUsageIsCurrent(machineID: machineID) {
                Text("No profiles listed by this machine.")
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            }
            ForEach(profiles) { row in
                Divider()
                RemiProfileUsageSection(store: store, machineID: machineID, row: row, now: now) {
                    Text(verbatim: row.displayLabel)
                        .font(.headline)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                }
            }
            Link("About profile usage", destination: Self.guideURL)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static let guideURL = URL(string: "https://docs.yooz.live/tools/remi/guides/profiles#usage-per-profile")!
}
