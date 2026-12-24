import Foundation
import SwiftUI

public struct RemiSessionRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let session: RemiSessionSummary

    var harnessLabel: String {
        RemiHarnessDisplay.name(session.harness)
    }

    public init(session: RemiSessionSummary) { self.session = session }

    public var body: some View {
        HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
            RoundedRectangle(cornerRadius: 2)
                .fill(session.status == .needsYou ? RemiTheme.Color.attention : .clear)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                        Text(session.displayTitle).font(.headline)
                        RemiStatusBadge(status: session.status)
                    }
                } else {
                    HStack {
                        Text(session.displayTitle).font(.headline).lineLimit(1)
                        Spacer(minLength: RemiTheme.Spacing.xs)
                        RemiStatusBadge(status: session.status)
                    }
                }

                Text("\(session.machineName) / \(session.project)")
                    .font(RemiTheme.Typography.code)
                    .foregroundStyle(.secondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)

                if let lastMessage = session.lastMessage {
                    Text(lastMessage)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                }

                HStack {
                    Text(harnessLabel).font(.caption2.weight(.semibold)).textCase(.uppercase)
                    if session.canResume {
                        Text(storedSessionLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(session.isResuming ? Color.primary : .secondary)
                    }
                    Spacer()
                    if session.openQuestionCount > 0 {
                        Label("\(session.openQuestionCount)", systemImage: "questionmark.bubble.fill")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(RemiTheme.Color.attentionInk)
                            .padding(.horizontal, RemiTheme.Spacing.xs)
                            .padding(.vertical, RemiTheme.Spacing.xxxs)
                            .background(RemiTheme.Color.attention, in: Capsule())
                    }
                }
                .foregroundStyle(.secondary)

                if let activity = session.lastActivityDate {
                    Text("Updated \(activity, style: .relative)")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }

                if let resumeError = session.resumeError {
                    Text(resumeError)
                        .font(.caption)
                        .foregroundStyle(RemiTheme.Color.failure)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, RemiTheme.Spacing.xs)
        .accessibilityElement(children: .combine)
    }

    private var storedSessionLabel: String {
        if session.isResuming { return "Resuming…" }
        guard let identity = session.resumeIdentity else { return "Stored" }
        return "Stored · \(identity)"
    }
}

extension RemiSessionSummary {
    var lastActivityDate: Date? {
        guard let lastActivity else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(lastActivity))
            ?? (try? Date.ISO8601FormatStyle().parse(lastActivity))
    }
}

public struct RemiMachineRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// The icon's frame grows with its font, so a large icon is not wider than its frame
    /// and pushed past the row's leading edge.
    @ScaledMetric(relativeTo: .title3) private var iconWidth: CGFloat = 28
    private let machine: RemiMachineSummary

    public init(machine: RemiMachineSummary) { self.machine = machine }

    public var body: some View {
        HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
            Image(systemName: icon)
                .font(.title3)
                .foregroundStyle(machine.reachability == .waitingForApproval ? Color.primary : .secondary)
                .frame(width: iconWidth)

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                if Self.subtitleAddress(name: machine.name, address: machine.address) == nil {
                    // A machine named by its address: one line, shortened in the middle, so
                    // host and port are never split across lines.
                    Text(machine.name)
                        .font(.headline)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .truncationMode(.middle)
                } else {
                    Text(machine.name).font(.headline)
                }
                // One line at every size: an address broken mid-token reads as two numbers.
                // The full text is in the accessibility label.
                if let address = Self.subtitleAddress(name: machine.name, address: machine.address) {
                    Text(address)
                        .font(RemiTheme.Typography.code)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .truncationMode(.middle)
                }
                Text(statusText).font(.caption).foregroundStyle(.secondary)

                if dynamicTypeSize.isAccessibilitySize {
                    MachineMetadata(
                        transport: machine.transport,
                        sessionCount: machine.sessionCount,
                        openQuestionCount: machine.openQuestionCount
                    )
                        .padding(.top, RemiTheme.Spacing.xxs)
                }
            }

            Spacer(minLength: RemiTheme.Spacing.xs)

            if !dynamicTypeSize.isAccessibilitySize {
                MachineMetadata(
                    transport: machine.transport,
                    sessionCount: machine.sessionCount,
                    openQuestionCount: machine.openQuestionCount
                )
            }
        }
        .padding(.vertical, RemiTheme.Spacing.xs)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel)
    }

    /// The address line under the name, or nil when the machine has no name of its own and the
    /// name already is the address (it would show the same text twice).
    public static func subtitleAddress(name: String, address: String) -> String? {
        name == address ? nil : address
    }

    private var icon: String {
        switch machine.reachability {
        case .connected: "desktopcomputer"
        case .connecting: "arrow.trianglehead.2.clockwise.rotate.90"
        case .unreachable: "desktopcomputer.trianglebadge.exclamationmark"
        case .waitingForApproval: "person.badge.clock"
        }
    }

    private var statusText: LocalizedStringKey {
        switch machine.reachability {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .unreachable: "Unreachable"
        case .waitingForApproval: "Waiting for approval"
        }
    }

    private var accessibilityLabel: String {
        var parts = [machine.name, machine.address, statusAccessibilityText]
        if machine.transport == .secure { parts.append("Secure connection (WSS)") }
        parts.append(RemiMachineCountText.accessibilityLabel(activeSessions: machine.sessionCount))
        if machine.openQuestionCount > 0 {
            parts.append(
                machine.openQuestionCount == 1
                    ? "1 question needs attention"
                    : "\(machine.openQuestionCount) questions need attention"
            )
        }
        return parts.joined(separator: ", ")
    }

    private var statusAccessibilityText: String {
        switch machine.reachability {
        case .connected: String(localized: "Connected")
        case .connecting: String(localized: "Connecting")
        case .unreachable: String(localized: "Unreachable")
        case .waitingForApproval: String(localized: "Waiting for approval")
        }
    }
}

private struct MachineMetadata: View {
    let transport: RemiTransport
    let sessionCount: Int
    let openQuestionCount: Int

    var body: some View {
        VStack(alignment: .trailing, spacing: RemiTheme.Spacing.xxs) {
            if transport == .secure {
                Label(transport.badgeTitle, systemImage: "lock.fill")
                    .font(.caption2.weight(.semibold))
                    .labelStyle(.titleAndIcon)
            } else {
                Text(transport.badgeTitle).font(.caption2.weight(.semibold))
            }
            Text(RemiMachineCountText.visible(activeSessions: sessionCount))
                .font(.caption)
                .foregroundStyle(.secondary)
            if openQuestionCount > 0 {
                Label(questionCountLabel, systemImage: "questionmark.bubble.fill")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(RemiTheme.Color.attentionInk)
                    .padding(.horizontal, RemiTheme.Spacing.xs)
                    .padding(.vertical, RemiTheme.Spacing.xxxs)
                    .background(RemiTheme.Color.attention, in: Capsule())
            }
        }
    }

    private var questionCountLabel: String {
        openQuestionCount == 1 ? "1 pending" : "\(openQuestionCount) pending"
    }
}

/// Wording for a machine's session count. `RemiMachineSummary.sessionCount` counts live
/// sessions only, so the text says "active" and never implies the machine has no others.
enum RemiMachineCountText {
    static func visible(activeSessions count: Int) -> String { "\(count) active" }

    static func accessibilityLabel(activeSessions count: Int) -> String {
        count == 1 ? "1 active session" : "\(count) active sessions"
    }
}
