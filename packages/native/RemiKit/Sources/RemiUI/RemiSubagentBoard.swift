import Foundation
import RemiKit
import RemiPush
import SwiftUI

// MARK: - Presentation (M2, `subagent_board`)

/// What a delegated worker shows on its Board tile and session screen: who delegated it, who
/// holds it, and the Take over or Hand back control. One presentation for iPhone, iPad and Mac.
public struct RemiSubagentPresentation: Sendable, Equatable {
    /// "Delegated by <parent>" when the parent is a visible session of the same machine, else
    /// "Delegated worker".
    public let badgeText: String
    /// The visible parent's session id, nil when the parent is hidden or not listed.
    public let parentSessionID: String?
    /// The `human_active` latch: true while a person holds the worker, nil while unknown.
    public let humanActive: Bool?
    public let control: SubagentControlAvailability
    /// A short message after a refused or uncertain request.
    public let notice: String?

    public static let fallbackBadge = "Delegated worker"

    public init(
        parentName: String?,
        parentSessionID: String? = nil,
        humanActive: Bool?,
        control: SubagentControlAvailability = .notDelegated,
        notice: String? = nil
    ) {
        // The parent's name is text the machine chose: escaped once, here.
        badgeText = parentName.map { "Delegated by \(PushDisplayText.escape($0))" } ?? Self.fallbackBadge
        self.parentSessionID = parentSessionID
        self.humanActive = humanActive
        self.control = control
        self.notice = notice
    }

    /// Builds the presentation of `session` the way both roots do; nil for anything but a live
    /// delegated worker.
    @MainActor
    public init?(store: MachineStore, machine: MachineState, session: DiscoverableSession) {
        guard session.source == "daemon", session.isDelegatedWorker else { return nil }
        // Only a parent the Board can show (live, or resumable) on the same machine is named.
        let parent = session.parentSessionId.flatMap { id in
            machine.sessions.first { $0.sessionId == id && ($0.source == "daemon" || $0.canResume == true) }
        }
        self.init(
            parentName: parent.map { parent in
                RemiSessionTitle.short(
                    name: parent.name ?? URL(fileURLWithPath: parent.projectPath).lastPathComponent,
                    machineName: machine.displayName)
            },
            parentSessionID: parent?.sessionId,
            humanActive: session.humanActive,
            control: store.subagentControlAvailability(machineID: machine.id, sessionID: session.sessionId),
            notice: store.subagentControlNotice(machineID: machine.id, sessionID: session.sessionId)
        )
    }

    /// Who drives the worker now, when known.
    public var holderText: String? {
        switch humanActive {
        case .some(true): "You have it"
        case .some(false): "Agent driving"
        case nil: nil
        }
    }

    /// The control's title, nil when there is no control.
    public var controlTitle: String? {
        control.action.map(Self.title(for:))
    }

    public var controlEnabled: Bool {
        if case .available = control { return true }
        return false
    }

    public var isPending: Bool {
        if case .pending = control { return true }
        return false
    }

    /// Why the control is disabled, for its hint and the read-only line.
    public var readOnlyReason: String? {
        if case .readOnly(_, let reason) = control { return reason }
        return nil
    }

    public var accessibilityLabel: String {
        [badgeText, holderText].compactMap { $0 }.joined(separator: ", ")
    }

    public static func title(for action: SubagentControlAction) -> String {
        switch action {
        case .takeOver: "Take over"
        case .handBack: "Hand back"
        }
    }
}

/// The in-app indication a parent shows when one of its workers needs a look (M2).
public struct RemiSubagentAttentionPresentation: Sendable, Equatable {
    public let text: String
    public let workerSessionID: String

    public init(workerName: String?, reason: SubagentAttentionReason?, workerSessionID: String) {
        let worker = workerName.map(PushDisplayText.escape) ?? "A worker"
        text = switch reason {
        case .completed: "\(worker) finished a turn"
        case .permission: "\(worker) asks for permission"
        case nil: "\(worker) needs a look"
        }
        self.workerSessionID = workerSessionID
    }

    /// Builds the indication of a parent `session` the way both roots do.
    @MainActor
    public init?(store: MachineStore, machine: MachineState, session: DiscoverableSession) {
        guard let mark = store.subagentAttention(machineID: machine.id, sessionID: session.sessionId) else { return nil }
        let worker = machine.sessions.first { $0.sessionId == mark.workerSessionID }
        self.init(
            workerName: worker.map { worker in
                RemiSessionTitle.short(
                    name: worker.name ?? URL(fileURLWithPath: worker.projectPath).lastPathComponent,
                    machineName: machine.displayName)
            },
            reason: mark.reason,
            workerSessionID: mark.workerSessionID
        )
    }
}

/// Who submitted a `user` transcript row, when the daemon said so (M2). Only the delegating agent
/// is marked: a person's row and a row with no sender render as before.
public struct RemiInputAttribution: Sendable, Equatable {
    /// The row was only typed into the worker's terminal (`message.state` "sent"): submitted,
    /// but the harness has not confirmed it took it.
    public let submittedOnly: Bool

    public init(submittedOnly: Bool) {
        self.submittedOnly = submittedOnly
    }

    public var label: String { submittedOnly ? "agent · submitted" : "agent" }

    public var accessibilityLabel: String {
        submittedOnly
            ? "Submitted by the delegating agent; not yet confirmed"
            : "Sent by the delegating agent"
    }
}

public extension RemiTranscriptEntry {
    /// The one display model for a transcript row, shared by the conversation and the Board
    /// tile's feed on every root. Identity is the entry's `entryUuid`, never its text, so a
    /// delegating agent's row and a person's row with the same words stay two entries, and an
    /// agent row that arrives live and again on load or replay is one. Nil for a row with
    /// nothing to show.
    init?(transcript message: TranscriptContentMessage) {
        let content = message.content.trimmingCharacters(in: .whitespacesAndNewlines)
        if !content.isEmpty {
            if message.isFromDelegatingAgent {
                self = .delegated(
                    id: message.entryUuid, text: content,
                    attribution: RemiInputAttribution(submittedOnly: message.message.state == "sent"))
            } else {
                self = message.role == "user"
                    ? .user(id: message.entryUuid, text: content)
                    : .agent(id: message.entryUuid, text: content)
            }
            return
        }
        guard let tool = message.contentBlocks?.first(where: {
            $0.type == "tool_use" || $0.type == "tool_result"
        }) else { return nil }
        let summary = tool.toolInput ?? tool.toolOutput ?? ""
        self = .tool(
            id: message.entryUuid,
            name: tool.toolName ?? "Tool",
            summary: String(summary.prefix(240))
        )
    }
}

// MARK: - Views

/// The small `agent` label above a row the delegating agent sent.
struct RemiInputAttributionLabel: View {
    let attribution: RemiInputAttribution

    var body: some View {
        Label(attribution.label, systemImage: "arrow.triangle.branch")
            .font(RemiTheme.Typography.eyebrow)
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
    }
}

/// A delegated worker's line: its badge, who holds it, and Take over or Hand back. Compact on a
/// Board tile, a full row on a session screen.
public struct RemiSubagentBar: View {
    private let presentation: RemiSubagentPresentation
    private let compact: Bool
    /// Nil shows the badge without a control.
    private let onControl: ((SubagentControlAction) -> Void)?

    public init(
        _ presentation: RemiSubagentPresentation,
        compact: Bool = false,
        onControl: ((SubagentControlAction) -> Void)?
    ) {
        self.presentation = presentation
        self.compact = compact
        self.onControl = onControl
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    badge
                    Spacer(minLength: 0)
                    controlButton
                }
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    badge
                    controlButton
                }
            }
            if let line = presentation.notice ?? (compact ? nil : presentation.readOnlyReason) {
                Text(line)
                    .font(RemiTheme.Typography.metadata)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var badge: some View {
        HStack(spacing: RemiTheme.Spacing.xxs) {
            Label(presentation.badgeText, systemImage: "arrow.triangle.branch")
                .lineLimit(1)
            if let holder = presentation.holderText {
                Text("· \(holder)").lineLimit(1)
            }
        }
        .font(RemiTheme.Typography.metadata)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(presentation.accessibilityLabel)
    }

    @ViewBuilder private var controlButton: some View {
        if let action = presentation.control.action, let onControl {
            Button {
                onControl(action)
            } label: {
                HStack(spacing: RemiTheme.Spacing.xxs) {
                    if presentation.isPending { ProgressView().controlSize(.mini) }
                    Text(RemiSubagentPresentation.title(for: action))
                }
                .font(compact ? RemiTheme.Typography.metadata : .subheadline.weight(.semibold))
                #if os(iOS)
                .frame(minHeight: compact ? 32 : RemiTheme.Size.minimumTapTarget)
                #endif
                .contentShape(.rect)
            }
            .buttonStyle(.bordered)
            .controlSize(compact ? .small : .regular)
            .disabled(!presentation.controlEnabled)
            .accessibilityHint(controlHint(action))
        }
    }

    private func controlHint(_ action: SubagentControlAction) -> String {
        if let reason = presentation.readOnlyReason { return reason }
        if presentation.isPending { return "Waiting for the machine to answer." }
        return action == .takeOver
            ? "Stops the delegating agent from messaging this worker until you hand it back."
            : "Lets the delegating agent message this worker again."
    }
}

/// The parent's indication that a worker needs a look.
public struct RemiSubagentAttentionLabel: View {
    private let presentation: RemiSubagentAttentionPresentation

    public init(_ presentation: RemiSubagentAttentionPresentation) {
        self.presentation = presentation
    }

    public var body: some View {
        Label(presentation.text, systemImage: "person.2.wave.2")
            .font(RemiTheme.Typography.metadata.weight(.semibold))
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .accessibilityLabel("Worker update: \(presentation.text)")
    }
}
