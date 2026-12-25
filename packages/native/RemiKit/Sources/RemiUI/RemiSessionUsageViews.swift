import RemiKit
import SwiftUI

// Usage where a person works (#1790, ADR 0051 A7 and A9): one signal on a session, its profile's usage
// from the badge, the Inbox notice and the switch of the warning. All neutral: the accent means "needs you".

/// The marker or the wait of a session, in the font and color of its place.
public struct RemiSessionUsageLabel: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let signal: SessionUsageSignal

    public init(_ signal: SessionUsageSignal) { self.signal = signal }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xxxs) {
            Image(systemName: signal.isWait ? "hourglass" : remiNearLimitSymbol)
                .imageScale(.small)
                .accessibilityHidden(true)
            Text(verbatim: signal.text)
                .monospacedDigit()
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : signal.isWait ? 3 : 1)
                .fixedSize(horizontal: !signal.isWait, vertical: true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: signal.accessibilityLabel))
    }
}

/// The last line of a session row: its profile, with the marker beside it or the wait below it. A row
/// with neither has no such line.
public struct RemiSessionProfileLine: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let profile: String?
    private let usage: SessionUsageSignal?

    public init(profile: String?, usage: SessionUsageSignal?) {
        self.profile = profile
        self.usage = usage
    }

    public var body: some View {
        if profile != nil || usage != nil {
            let layout = dynamicTypeSize.isAccessibilitySize || usage?.isWait == true
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.xxxs))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs))
            layout {
                if let profile {
                    Text(verbatim: profile)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .truncationMode(.tail)
                }
                if let usage { RemiSessionUsageLabel(usage) }
            }
            .foregroundStyle(.secondary)
        }
    }
}

/// What the profile badge of a session opens; nil where the machine reports no usage.
@MainActor
public struct RemiSessionProfileUsage {
    let store: MachineStore
    let machineID: String
    let profileID: String

    public init?(store: MachineStore, session: RemiSessionSummary) {
        guard let badge = session.profileBadge, !badge.isRemoved,
              store.supportsProfileUsage(machineID: session.machineID) else { return nil }
        self.store = store
        machineID = session.machineID
        profileID = badge.profileID
    }
}

extension RemiSessionProfileUsage {
    /// For a menu of the session: opens the same usage as its badge.
    public func action(_ open: @escaping (_ machineID: String, _ profileID: String) -> Void) -> () -> Void {
        { open(machineID, profileID) }
    }
}

public struct RemiShowUsageButton: View {
    private let action: () -> Void

    public init(action: @escaping () -> Void) { self.action = action }

    public var body: some View { Button("Show Usage", systemImage: remiNearLimitSymbol, action: action) }
}

/// The profile badge as a control: a sheet at compact width, a popover elsewhere.
struct RemiProfileUsageBadge<Label: View>: View {
    let usage: RemiSessionProfileUsage
    @ViewBuilder let label: () -> Label
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    private var inPopover: Bool { horizontalSizeClass != .compact }
    #else
    private var inPopover: Bool { true }
    #endif
    @State private var isPresented = false

    var body: some View {
        Button { isPresented = true } label: {
            HStack(spacing: RemiTheme.Spacing.xxs) {
                label()
                Image(systemName: "chevron.right")
                    .imageScale(.small)
                    .accessibilityHidden(true)
            }
            #if os(iOS)
            // A full tap target around one line of text, without moving the lines around it.
            .padding(.vertical, RemiTheme.Spacing.m)
            .contentShape(.rect)
            .padding(.vertical, -RemiTheme.Spacing.m)
            #else
            .contentShape(.rect)
            #endif
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens profile usage")
        .popover(isPresented: $isPresented) {
            RemiMachineUsageView(store: usage.store, machineID: usage.machineID, profileID: usage.profileID,
                                 inPopover: inPopover)
                .presentationDetents([.medium, .large])
                // The header's small gray type is not for what it opens.
                .font(.body)
                .foregroundStyle(Color.primary)
        }
    }
}

/// The Inbox row of a profile near its limit, like a machine problem line.
public struct RemiUsageNoticeRow: View {
    private let notice: ProfileUsageNotice
    private let onOpen: () -> Void
    private let onDismiss: () -> Void

    public init(_ notice: ProfileUsageNotice, onOpen: @escaping () -> Void, onDismiss: @escaping () -> Void) {
        self.notice = notice
        self.onOpen = onOpen
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: 0) {
            Button(action: onOpen) {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    Image(systemName: remiNearLimitSymbol).accessibilityHidden(true)
                    Text(verbatim: notice.text)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
                .contentShape(.rect)
            }
            .accessibilityHint("Opens profile usage")
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .frame(width: RemiTheme.Size.minimumTapTarget, height: RemiTheme.Size.minimumTapTarget)
                    .contentShape(.rect)
            }
            .accessibilityLabel("Dismiss")
            .accessibilityHint("Hides this notice on this device")
        }
        .buttonStyle(.plain)
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}

/// The switch of the warning, with what its text passes through (ADR 0051, the owner's answer Q7).
public struct RemiUsageWarningToggle: View {
    @Binding private var isOn: Bool

    public init(isOn: Binding<Bool>) { _isOn = isOn }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Toggle("Usage warning", isOn: $isOn)
            Text("One notification when a profile comes close to its usage limit. Until a machine stops using the older push path, the text of its warnings (profile name, agent, window, percentage and reset time) can pass through remi's push relay and Apple without end-to-end encryption.")
                #if os(macOS)
                .font(.callout)
                #else
                .font(.footnote)
                #endif
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

extension View {
    /// For what shows usage while it is on the screen: asks each machine for it once for each connection,
    /// and never by a timer.
    @MainActor public func remiAsksForUsage(of store: MachineStore, isShown: Bool = true) -> some View {
        let routes = isShown ? store.machines.compactMap { store.profileUsageRoute(machineID: $0.id) } : []
        return task(id: routes) {
            for route in routes { store.requestProfileUsageOnce(machineID: route.machineID) }
        }
    }

    /// For a list of sessions, or for the screen of one `session`. While it is on the screen, a change of
    /// status also asks for the session list again, because only the list says that a session waits.
    /// `isShown` is false for a column that stays in the hierarchy while it is hidden.
    @MainActor public func remiShowsSessionUsage(of store: MachineStore, session: MachineSessionKey? = nil,
                                                 isShown: Bool = true) -> some View {
        remiAsksForUsage(of: store, isShown: isShown)
            .modifier(RemiUsageSurface(store: store, surface: .init(session: session, isShown: isShown)))
    }

    /// For the root of a window: takes markers and notices away when their reset comes, and keeps their
    /// ages right. Runs only while one shows.
    public func remiKeepsUsageSignalsCurrent(in store: MachineStore) -> some View {
        modifier(RemiUsageSignalClock(store: store))
    }
}

private struct RemiUsageSurface: ViewModifier {
    struct Surface: Equatable {
        let session: MachineSessionKey?
        let isShown: Bool
    }

    @State private var id = UUID()
    let store: MachineStore
    let surface: Surface

    func body(content: Content) -> some View {
        content
            .onAppear { apply(surface) }
            .onChange(of: surface) { _, surface in apply(surface) }
            .onDisappear { store.hideUsageSurface(id) }
    }

    private func apply(_ surface: Surface) {
        if surface.isShown { store.showUsageSurface(id, session: surface.session) } else { store.hideUsageSurface(id) }
    }
}

private struct RemiUsageSignalClock: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase
    let store: MachineStore

    private struct Schedule: Equatable {
        let reset: Date?
        let visible: Bool
    }

    func body(content: Content) -> some View {
        let schedule = Schedule(reset: store.nextUsageSignalReset, visible: scenePhase != .background)
        content.task(id: schedule) {
            guard schedule.visible, let reset = schedule.reset else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(max(1, min(60, reset.timeIntervalSinceNow)))) } catch { return }
                store.tickUsageSignals()
            }
        }
    }
}
