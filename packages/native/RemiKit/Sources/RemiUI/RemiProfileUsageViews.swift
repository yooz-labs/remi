import RemiKit
import SwiftUI

let remiMacProfileUsageWidth: CGFloat = 560
public let remiNearLimitSymbol = "gauge.with.dots.needle.67percent"

extension EnvironmentValues {
    @Entry var remiProfileUsageVisible = true
    @Entry var remiProfileUsageLargePreview = false
}

/// Refresh age copy once a minute and stop showing a reading when its reset comes due.
struct RemiProfileUsageClock<Content: View>: View {
    let store: MachineStore
    let machineID: String
    let profiles: [ProfileUsageRow]
    var fixedNow: Date?
    @ViewBuilder let content: (Date) -> Content

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.remiProfileUsageVisible) private var visible
    @State private var deviceNow = Date()

    private struct Schedule: Equatable {
        let visible: Bool
        let offset: TimeInterval
        let resets: [Date]
    }

    var body: some View {
        let schedule = Schedule(visible: visible && scenePhase != .background,
            offset: store.profileUsageClockOffset(machineID: machineID),
            resets: profiles.flatMap(\.allWindows).compactMap(\.resetDate))
        content(fixedNow ?? store.profileUsageHubTime(machineID: machineID, deviceNow: deviceNow))
            .task(id: schedule) {
                guard fixedNow == nil, schedule.visible else { return }
                while !Task.isCancelled {
                    deviceNow = Date()
                    let hubNow = store.profileUsageHubTime(machineID: machineID, deviceNow: deviceNow)
                    let nextReset = schedule.resets.lazy.filter { $0 > hubNow }.min()
                    let delay = max(1, min(60, nextReset?.timeIntervalSince(hubNow) ?? 60))
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                }
            }
    }
}

struct RemiProfileUsageWindowRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicType
    let window: ProfileUsageWindowPresentation
    let sharedSource: String?
    var largestTextPreview = false
    var compact = false

    private var stacked: Bool { dynamicType.isAccessibilitySize || largestTextPreview }
    private var readingFont: Font { largestTextPreview ? .system(size: 28) : (compact ? .footnote : .subheadline) }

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
                Image(systemName: remiNearLimitSymbol)
                    .accessibilityHidden(true)
            }
        }
        .font(readingFont.weight(.semibold))
    }

    private var reading: some View {
        Text(verbatim: window.reading)
            .font(readingFont)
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

/// The full usage block for profile detail and machine usage.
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
            if !usage.windows.isEmpty || usage.status != nil {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    ForEach(usage.windows) { window in windowRow(window) }
                    if let status = usage.status { quiet(status) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if usage.detailsOutcome != nil || usage.sharedSource != nil || !usage.notes.isEmpty
                || usage.refreshNote != nil || !usage.buckets.isEmpty {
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
                if let outcome = usage.detailsOutcome { quiet(outcome) }
                if let source = usage.sharedSource { quiet(source) }
                if !usage.buckets.isEmpty {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                        Text("Other limits reported by Codex").font(detailsHeadingFont)
                        quiet("The meaning of these limits is not documented.")
                        ForEach(usage.buckets) { bucket in
                            Text(verbatim: bucket.title).font(detailsHeadingFont)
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

    private var detailsHeadingFont: Font {
        largestTextPreview ? .system(size: 24, weight: .semibold) : .subheadline.weight(.semibold)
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
    @ViewBuilder let title: () -> Title

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.timeZone) private var timeZone
    @Environment(\.remiProfileUsageLargePreview) private var largePreview
    @State private var actionNow = ContinuousClock.now
    @State private var announcesNextOutcome = false

    private var refresh: ProfileUsageRefreshState {
        store.profileUsageRefreshState(machineID: machineID, profileID: row.id)
    }

    private var usage: ProfileUsagePresentation {
        ProfileUsagePresentation(row, profiles: store.lastKnownProfileUsage(machineID: machineID),
                                 refresh: refresh, now: now, actionNow: actionNow, timeZone: timeZone)
    }

    var body: some View {
        RemiProfileUsageCard(
            usage: usage,
            enabled: store.canRefreshProfileUsage(machineID: machineID, profileID: row.id, now: actionNow),
            isCurrent: store.profileUsageIsCurrent(machineID: machineID),
            largestTextPreview: largePreview,
            onRefresh: {
                announcesNextOutcome = true
                store.refreshProfileUsage(machineID: machineID, profileID: row.id)
            },
            title: title
        )
        .task(id: Cooldown(deadline: refresh.availableAt, phase: scenePhase)) {
            actionNow = .now
            guard scenePhase == .active, let deadline = refresh.availableAt, deadline > actionNow else { return }
            do { try await ContinuousClock().sleep(until: deadline) } catch { return }
            actionNow = max(.now, deadline)
        }
        .onChange(of: refresh.result) { _, result in
            if announcesNextOutcome, result != nil, let outcome = usage.refreshOutcome {
                announcesNextOutcome = false
                AccessibilityNotification.Announcement(outcome).post()
            }
        }
    }

    private struct Cooldown: Equatable {
        let deadline: ContinuousClock.Instant?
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
        #if os(macOS)
        .buttonStyle(.borderless)
        .opacity(enabled || pending ? 1 : 0.55)
        #else
        .buttonStyle(.plain)
        #endif
        .foregroundStyle(RemiTheme.Color.answerDetail)
        .disabled(!enabled || pending)
        .overlay(alignment: .leading) {
            if pending {
                Group {
                    if reduceMotion {
                        Image(systemName: "hourglass").font(.system(size: iconSize))
                    } else {
                        ProgressView().controlSize(.small).tint(RemiTheme.Color.answerDetail)
                    }
                }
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
        if store.supportsProfileUsage(machineID: machineID), !store.profileUsageIsCurrent(machineID: machineID) {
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

/// A machine-wide view of all profiles in the usage snapshot, including machine-only profiles, or the
/// usage of one profile.
public struct RemiMachineUsageView: View {
    @Environment(\.dismiss) private var dismiss
    private let store: MachineStore
    private let machineID: String
    private let profileID: String?
    private let inPopover: Bool
    private let fixedNow: Date?
    @Environment(\.remiProfileTouchTargetFloor) private var touchTargetFloor
    @Environment(\.remiProfileUsageLargePreview) private var largePreview

    public init(store: MachineStore, machineID: String, profileID: String? = nil) {
        self.init(store: store, machineID: machineID, profileID: profileID, fixedNow: nil)
    }

    init(store: MachineStore, machineID: String, profileID: String? = nil, inPopover: Bool = false, fixedNow: Date? = nil) {
        self.store = store
        self.machineID = machineID
        self.profileID = profileID
        self.inPopover = inPopover
        self.fixedNow = fixedNow
    }

    public var body: some View {
        Group {
            if inPopover {
                scroll.frame(width: 380)
            } else {
                NavigationStack {
                    scroll
                        .navigationTitle("Profile Usage")
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Done") { dismiss() }
                            }
                        }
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
        #endif
    }

    private var profiles: [ProfileUsageRow] {
        store.lastKnownProfileUsage(machineID: machineID).filter { profileID == nil || $0.id == profileID }
    }

    private var scroll: some View {
        ScrollView {
            if store.supportsProfileUsage(machineID: machineID) {
                RemiProfileUsageClock(store: store, machineID: machineID, profiles: profiles, fixedNow: fixedNow) { now in
                    content(now: now)
                }
                .padding(RemiTheme.Spacing.m)
                #if os(macOS)
                .frame(maxWidth: remiMacProfileUsageWidth)
                #else
                .frame(maxWidth: RemiTheme.Size.readableContentWidth)
                #endif
            } else {
                // A tap on a warning can open this before the machine answers, or while it is away.
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                    machineTitle
                    if store.machine(withIdentifier: machineID)?.status == .connected {
                        Label("This machine reports no profile usage.", systemImage: "info.circle")
                    } else {
                        Label("Offline. Connect to see profile usage.", systemImage: "wifi.slash")
                    }
                }
                .foregroundStyle(RemiTheme.Color.answerDetail)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(RemiTheme.Spacing.m)
            }
        }
    }

    private var machineTitle: some View {
        let name = HubText.oneLine(store.machine(withIdentifier: machineID)?.displayName ?? "Machine", limit: 80)
        return Text(verbatim: ProfileLabelPrivacy.isEmailShaped(name) ? "Machine" : name)
            .font(.title2.weight(.semibold))
            .foregroundStyle(Color.primary)
            .accessibilityAddTraits(.isHeader)
    }

    private func content(now: Date) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
            if profileID == nil {
                machineTitle
                Text("Usage is per machine, even for the same account.")
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            }
            RemiProfileUsageConnectionNote(store: store, machineID: machineID)
            if profiles.isEmpty, store.profileUsageIsCurrent(machineID: machineID) {
                Text(profileID == nil ? "No profiles listed by this machine." : "This machine lists no usage for this profile.")
                    .foregroundStyle(RemiTheme.Color.answerDetail)
            }
            ForEach(profiles) { row in
                if profileID == nil { Divider() }
                RemiProfileUsageSection(store: store, machineID: machineID, row: row, now: now) {
                    Text(verbatim: row.displayLabel)
                        .font(largePreview ? .system(size: 28, weight: .semibold) : .headline)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                }
            }
            Link(destination: Self.guideURL) {
                Label("About profile usage", systemImage: "book")
                    .frame(minHeight: touchTargetFloor ? RemiTheme.Size.minimumTapTarget : nil, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .font(.callout)
            .foregroundStyle(RemiTheme.Color.accentText)
            .tint(RemiTheme.Color.accentText)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static let guideURL = URL(string: "https://docs.yooz.live/tools/remi/guides/profiles#usage-per-profile")!
}
