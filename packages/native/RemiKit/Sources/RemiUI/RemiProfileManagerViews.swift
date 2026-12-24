import Foundation
import RemiKit
import SwiftUI

// The profile manager (#1789, ADR 0051 A2 to A4, A14): each profile's sign-in for each agent, with its
// age, read from `MachineStore+ProfileStatus.swift`. The app shows and checks; it writes no configuration,
// runs no command and never signs in. Every text a machine chose is shown escaped, on one line.

// MARK: - Sign-in presentation

/// One sign-in state as the person sees it: a symbol of its own shape and its own words. Never color alone.
public enum RemiProfileSignInKind: String, Sendable, Equatable, CaseIterable {
    case signedIn
    case signedOut
    case notOwnLogin
    /// `unknown` with `not_checked`, with no reason, or with a reason this app does not know.
    case notChecked
    case harnessMissing
    case timedOut
    case checkFailed
    /// A check of this profile runs on the machine now.
    case checking

    init(_ signIn: ProfileSignIn) {
        switch signIn {
        case .signedIn: self = .signedIn
        case .signedOut: self = .signedOut
        case .notOwnLogin: self = .notOwnLogin
        case .unknown(.harnessMissing?): self = .harnessMissing
        case .unknown(.timeout?): self = .timedOut
        case .unknown(.error?): self = .checkFailed
        case .unknown(.notChecked?), .unknown(nil): self = .notChecked
        }
    }

    /// An SF Symbol whose outline differs from every other state's.
    public var symbol: String {
        switch self {
        case .signedIn: "checkmark.circle"
        case .signedOut: "xmark.octagon"
        case .notOwnLogin: "exclamationmark.triangle"
        case .notChecked: "questionmark.diamond"
        case .harnessMissing: "square.dashed"
        case .timedOut: "clock.badge.questionmark"
        case .checkFailed: "exclamationmark.square"
        case .checking: "hourglass"
        }
    }

    /// The person must act at the machine: the detail offers the machine's sign-in commands.
    public var needsAction: Bool { self == .signedOut || self == .notOwnLogin }
}

/// How old a result is, in the words the profile screens use. The machine's clock wrote `checkedAt`, so
/// a time ahead of this device's reads as just now.
public enum RemiProfileAge {
    public struct Text: Sendable, Equatable {
        /// "12 min ago".
        public let short: String
        /// "12 minutes ago", for VoiceOver and for sentences.
        public let spoken: String
    }

    public static func since(_ date: Date?, now: Date) -> Text? {
        guard let date else { return nil }
        let seconds = max(0, now.timeIntervalSince(date))
        let minutes = Int(seconds / 60)
        if minutes < 1 { return Text(short: "just now", spoken: "just now") }
        if minutes < 60 { return Text(short: "\(minutes) min ago", spoken: count(minutes, "minute") + " ago") }
        let hours = minutes / 60
        if hours < 24 { return Text(short: "\(hours) hr ago", spoken: count(hours, "hour") + " ago") }
        let days = hours / 24
        return Text(short: "\(days) d ago", spoken: count(days, "day") + " ago")
    }

    static func count(_ value: Int, _ unit: String) -> String { "\(value) \(unit)\(value == 1 ? "" : "s")" }
}

/// One agent of one profile: its state in words, its symbol and the age of the check (ADR 0051 A2).
public struct RemiProfileAgentPresentation: Sendable, Equatable, Identifiable {
    public var id: String { harness }
    /// The harness name as sent; identifies the line.
    public let harness: String
    /// "Claude Code", escaped.
    public let agent: String
    public let kind: RemiProfileSignInKind
    /// The state in words: "Signed in", "Not signed in", or the reason it is not known.
    public let text: String
    /// What the person can do about it, for the profile detail.
    public let explanation: String
    /// The age of the machine's check; nil when the machine sent no time.
    public let age: RemiProfileAge.Text?
    /// "Expects a subscription" or "Expects an API key"; nil for an expectation this app does not know,
    /// which is never described (ADR 0051 A8).
    public let expectation: String?
    /// The usage line of this agent, once the machine reports usage (S2). Nil leaves the row as it is.
    public var usage: String?

    public var symbol: String { kind.symbol }

    /// The whole line as VoiceOver reads it, as one element: agent, state, age.
    public var accessibilityLabel: String {
        var parts = [agent, text]
        if let age { parts.append("checked \(age.spoken)") }
        if let usage { parts.append(usage) }
        return parts.joined(separator: ", ")
    }

    public init(harness: ProfileStatusHarness, machineName: String, now: Date, checking: Bool = false, usage: String? = nil) {
        self.harness = harness.harness
        let agent = HarnessLabel.name(harness.harness)
        let host = HubText.oneLine(machineName, limit: 80)
        self.agent = agent
        let signIn = harness.signIn
        let kind = checking ? RemiProfileSignInKind.checking : RemiProfileSignInKind(signIn)
        self.kind = kind
        age = checking ? nil : RemiProfileAge.since(harness.checkedDate, now: now)
        self.usage = usage
        switch harness.expects.known {
        case .subscription?: expectation = "Expects a subscription"
        case .apiKey?: expectation = "Expects an API key"
        case nil: expectation = nil
        }
        switch kind {
        case .signedIn:
            text = "Signed in"
            explanation = "Signed in, its own sign-in."
        case .signedOut:
            text = "Not signed in"
            explanation = "Sign in at the machine with the command below, then check again."
        case .notOwnLogin:
            if case .notOwnLogin(let source) = signIn, source != .other {
                text = "Another credential would be used: " + HubText.oneLine(source.rawValue, limit: 64)
            } else {
                text = "Another credential would be used"
            }
            explanation = "Change that at the machine so this profile uses its own sign-in, then check again."
        case .notChecked:
            text = "Not checked"
            explanation = "Check to see whether this profile is signed in."
        case .harnessMissing:
            text = "\(agent) is not installed on \(host)"
            explanation = "Install \(agent) on \(host), then check again."
        case .timedOut:
            text = "The check timed out"
            explanation = "Check again. A check can take up to two minutes."
        case .checkFailed:
            text = "Could not check the sign-in"
            explanation = "Check again. If it fails again, run remi profile ls on the machine."
        case .checking:
            text = "Checking…"
            explanation = "A check can take up to two minutes. You can leave this screen."
        }
    }
}

/// One profile of a machine's list: its label, id, notes and one line for each agent it configures.
public struct RemiProfileRowPresentation: Sendable, Equatable, Identifiable {
    public let id: String
    /// Escaped, on one line.
    public let label: String
    /// The id in a monospaced line; nil for the built-in default, whose id says nothing.
    public let idLine: String?
    public let notes: [String]
    public var agents: [RemiProfileAgentPresentation]
    /// Optional profile-wide usage summary line, populated once the machine reports usage (S2).
    public var usage: String?
    public let isBuiltInDefault: Bool
    public let selectable: Bool

    public static let builtInNote = "Uses this machine's normal sign-in. remi sets nothing."
    public static let notSelectableNote = "Only the machine can start sessions in this profile"
    public static let machineDefaultNote = "This machine's default"
    public static let changedDuringCheckNote = "Its settings changed during the check. Check again."

    public init(entry: ProfileStatusEntry, machineName: String, now: Date, checking: Bool = false, usage: String? = nil) {
        id = entry.id
        isBuiltInDefault = entry.id == AccountProfileID.builtInDefault
        label = isBuiltInDefault ? AccountProfileCopy.defaultSignIn : entry.shownLabel
        idLine = isBuiltInDefault ? nil : HubText.oneLine(entry.id, limit: 128)
        selectable = entry.selectable
        self.usage = usage
        var notes: [String] = []
        if entry.isDefault { notes.append(Self.machineDefaultNote) }
        if !entry.selectable { notes.append(Self.notSelectableNote) }
        if isBuiltInDefault {
            notes.append(Self.builtInNote)
        } else if entry.harnesses.isEmpty {
            notes.append(Self.changedDuringCheckNote)
        }
        self.notes = notes
        agents = entry.harnesses.map {
            RemiProfileAgentPresentation(harness: $0, machineName: machineName, now: now, checking: checking)
        }
    }

    /// The label and notes as VoiceOver reads them, before the agent lines.
    public var accessibilityLabel: String {
        (["Profile \(label)"] + (idLine.map { ["id \($0)"] } ?? []) + notes + (usage.map { [$0] } ?? []))
            .joined(separator: ", ")
    }
}

// MARK: - Row

/// The color of a state's symbol. The shape and the words carry the state; color only adds to them.
/// A problem uses the primary ink until the caution token of #2005 is in this tree.
enum RemiProfileMarkTone {
    case quiet, problem

    init(_ kind: RemiProfileSignInKind) { self = kind.needsAction ? .problem : .quiet }

    var style: HierarchicalShapeStyle { self == .problem ? .primary : .secondary }
}

/// One agent line: the symbol, the agent, its state and the age of the check, read as one element.
public struct RemiProfileAgentLine: View {
    private let agent: RemiProfileAgentPresentation
    private let prominent: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var markWidth: CGFloat = 20

    /// `prominent` draws the profile detail's larger line with its explanation.
    public init(_ agent: RemiProfileAgentPresentation, prominent: Bool = false) {
        self.agent = agent
        self.prominent = prominent
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            Image(systemName: agent.symbol)
                .foregroundStyle(RemiProfileMarkTone(agent.kind).style)
                .frame(minWidth: markWidth, alignment: .leading)
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                heading
                Text(verbatim: agent.text)
                    .font(prominent ? .body : .subheadline)
                    .fixedSize(horizontal: false, vertical: true)
                if prominent {
                    if let expectation = agent.expectation {
                        Text(verbatim: expectation)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Text(verbatim: agent.explanation)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let usage = agent.usage {
                    Text(verbatim: usage)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .font(prominent ? .body : .subheadline)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: agent.accessibilityLabel))
        .accessibilityHint(prominent ? Text(verbatim: agent.explanation) : Text(""))
    }

    @ViewBuilder private var heading: some View {
        let name = Text(verbatim: agent.agent).fontWeight(.semibold)
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 0) {
                name
                if let age = agent.age { Text(verbatim: "Checked \(age.short)").font(.footnote).foregroundStyle(.secondary) }
            }
        } else {
            HStack(alignment: .firstTextBaseline) {
                name
                Spacer(minLength: RemiTheme.Spacing.xs)
                if let age = agent.age { Text(verbatim: age.short).font(.footnote).foregroundStyle(.secondary) }
            }
        }
    }
}

/// A profile in a list: label, id, notes and its agent lines, with an accessory at the trailing edge
/// (a chevron in the manager, a checkmark in the picker). One view for every list that shows profiles.
public struct RemiProfileRow<Accessory: View>: View {
    private let row: RemiProfileRowPresentation
    private let accessory: Accessory

    public init(_ row: RemiProfileRowPresentation, @ViewBuilder accessory: () -> Accessory) {
        self.row = row
        self.accessory = accessory()
    }

    public var body: some View {
        HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
            content
            accessory
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                Text(verbatim: row.label)
                    .font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                if let idLine = row.idLine {
                    Text(verbatim: idLine)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(row.notes, id: \.self) { note in
                    Text(verbatim: note)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let usage = row.usage {
                    Text(verbatim: usage)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: row.accessibilityLabel))
            ForEach(row.agents) { RemiProfileAgentLine($0) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension RemiProfileRow where Accessory == EmptyView {
    public init(_ row: RemiProfileRowPresentation) {
        self.init(row) { EmptyView() }
    }
}
