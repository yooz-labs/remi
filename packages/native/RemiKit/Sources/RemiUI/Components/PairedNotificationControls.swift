import RemiKit
import SwiftUI

/// The same host state and consent controls in Mac and iPhone machine menus.
public struct PairedNotificationControls: View {
    let state: PairedNotificationState?
    let busy: Bool
    let connected: Bool
    let enable: () -> Void
    let revoke: () -> Void
    public init(state: PairedNotificationState?, busy: Bool, connected: Bool,
                enable: @escaping () -> Void, revoke: @escaping () -> Void) {
        self.state = state; self.busy = busy; self.connected = connected
        self.enable = enable; self.revoke = revoke
    }
    public var body: some View {
        if let state {
            Text(state.title).foregroundStyle(.secondary)
            if let guidance = state.guidance { Text(guidance).foregroundStyle(.secondary) }
        }
        if Self.showsEnable(for: state) {
            Button(Self.enableTitle(for: state), systemImage: Self.enableSystemImage(for: state), action: enable)
                .disabled(Self.enableDisabled(for: state, busy: busy, connected: connected))
        }
        if state != .disabled {
            Button("Revoke notifications", systemImage: "bell.slash", action: revoke).disabled(busy)
        }
    }

    /// Whether the Enable, Retry or Continue action is offered: for every state but
    /// `.registered`, including an unregistered (`nil`) or revoked (`.disabled`) machine.
    public static func showsEnable(for state: PairedNotificationState?) -> Bool {
        state != .registered
    }

    /// The action needs a connected machine and no registration already running.
    public static func enableDisabled(for state: PairedNotificationState?, busy: Bool, connected: Bool) -> Bool {
        busy || !connected || state == .registering
    }

    public static func enableSystemImage(for state: PairedNotificationState?) -> String {
        state?.offersRetry == true ? "arrow.clockwise" : "bell.badge"
    }

    public static func enableTitle(for state: PairedNotificationState?) -> String {
        switch state {
        case .renewalRequired: "Continue notifications"
        case .hostSetupRequired, .failed: "Retry notifications"
        default: "Enable notifications"
        }
    }
}

/// One machine's push registration at a glance: green once registered.
public struct PairedNotificationStatusLabel: View {
    let state: PairedNotificationState?
    public init(state: PairedNotificationState?) { self.state = state }
    public var body: some View {
        Label(state?.title ?? "Not registered yet", systemImage: Self.systemImage(for: state))
            .foregroundStyle(state == .registered ? Color.green : state?.offersRetry == true ? Color.orange : Color.secondary)
    }

    public static func systemImage(for state: PairedNotificationState?) -> String {
        switch state {
        case .registered: "checkmark.circle.fill"
        case .registering: "arrow.triangle.2.circlepath"
        case .hostSetupRequired, .unsupported, .failed, .renewalRequired: "exclamationmark.triangle.fill"
        case .disabled: "bell.slash"
        case nil: "circle.dashed"
        }
    }
}
