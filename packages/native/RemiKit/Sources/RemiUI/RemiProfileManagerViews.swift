import Foundation
import Observation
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
        let expectedKind = harness.expects.known
        switch expectedKind {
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

// MARK: - Settings presentation (read only)

/// Read-only presentation of one profile's settings (#1789, ADR 0051 A3). Every machine-supplied
/// string is escaped and has `<path>` replaced by a host-scoped phrase. Unknown expectations are
/// never described as a subscription or an API key (ADR 0051 A8).
public struct RemiProfileSettingsPresentation: Sendable, Equatable {
    public struct HarnessExpectation: Sendable, Equatable, Identifiable {
        public var id: String { harness }
        public let harness: String
        public let agent: String
        /// Nil when the expectation is unknown to this app.
        public let expectation: String?
    }

    public struct HookCount: Sendable, Equatable, Identifiable {
        public var id: String { event }
        public let event: String
        public let count: Int
    }

    public struct ClaudeRules: Sendable, Equatable {
        public let allow: [String]
        public let ask: [String]
        public let deny: [String]
        public let hookCounts: [HookCount]
    }

    public struct CodexRules: Sendable, Equatable {
        public let approvalPolicy: String
        public let sandboxMode: String
        public let modelProvider: String
    }

    public static let builtInSettingsNote = "Uses this machine's normal sign-in and settings; remi sets nothing."
    public static let remiSettingsPlannedNote = "Per-profile remi settings are planned (#1157) and not built."

    public let isBuiltInDefault: Bool
    public let defaultHarness: String
    public let harnesses: [HarnessExpectation]
    public let arguments: [String]
    public let environmentText: String
    public let foldersText: String
    public let machineDefaultText: String
    public let visibilityText: String
    public let selectabilityText: String
    public let claudeRules: ClaudeRules?
    public let codexRules: CodexRules?
    public let claudeRulesError: String?
    public let codexRulesError: String?
    public let rulesTruncatedNote: String?
    public let rulesNote: String

    public init(settings: ProfileSettingsResponseMessage, machineName: String) {
        let host = HubText.oneLine(machineName, limit: 80)
        isBuiltInDefault = settings.profileId == AccountProfileID.builtInDefault
        defaultHarness = settings.defaultHarness.map(HarnessLabel.name) ?? "None"
        harnesses = settings.harnesses.map { item in
            let expectation: String?
            switch item.expects.known {
            case .subscription?: expectation = "Expects a subscription"
            case .apiKey?: expectation = "Expects an API key"
            case nil: expectation = nil
            }
            return HarnessExpectation(
                harness: item.harness,
                agent: HarnessLabel.name(item.harness),
                expectation: expectation
            )
        }
        arguments = settings.args.map { Self.displayValue($0, host: host) }
        environmentText = Self.environmentLine(count: settings.envCount)
        foldersText = Self.foldersLine(count: settings.folderCount, host: host)
        machineDefaultText = settings.isMachineDefault ? "This machine's default" : "No"
        visibilityText = settings.visible ? "Devices can see this profile" : "Hidden from devices"
        selectabilityText = settings.selectable
            ? "Devices can start sessions in it"
            : RemiProfileRowPresentation.notSelectableNote
        if let rules = settings.rules {
            if let claude = rules.claude {
                let hooks = claude.hookCounts
                    .map { HookCount(event: HubText.oneLine($0.key, limit: 80), count: $0.value) }
                    .sorted { $0.event < $1.event }
                claudeRules = ClaudeRules(
                    allow: claude.allow.map { Self.displayValue($0, host: host) },
                    ask: claude.ask.map { Self.displayValue($0, host: host) },
                    deny: claude.deny.map { Self.displayValue($0, host: host) },
                    hookCounts: hooks
                )
            } else {
                claudeRules = nil
            }
            if let codex = rules.codex {
                codexRules = CodexRules(
                    approvalPolicy: codex.approvalPolicy.map { Self.displayValue($0, host: host) } ?? "None",
                    sandboxMode: codex.sandboxMode.map { Self.displayValue($0, host: host) } ?? "None",
                    modelProvider: codex.modelProvider.map { Self.displayValue($0, host: host) } ?? "None"
                )
            } else {
                codexRules = nil
            }
        } else {
            claudeRules = nil
            codexRules = nil
        }
        if let errors = settings.rulesError {
            claudeRulesError = errors.claude.map(Self.claudeRulesErrorLine)
            codexRulesError = errors.codex.map(Self.codexRulesErrorLine)
        } else {
            claudeRulesError = nil
            codexRulesError = nil
        }
        rulesTruncatedNote = settings.rulesTruncated == true
            ? "Some rules were left out to keep the answer small."
            : nil
        rulesNote = "Project and managed settings on \(host) can add to these."
    }

    static func displayValue(_ raw: String, host: String) -> String {
        HubText.oneLine(raw, limit: .max).replacingOccurrences(of: "<path>", with: "a path on \(host)")
    }

    private static func environmentLine(count: Int) -> String {
        guard count > 0 else { return "None" }
        return "\(count) environment \(count == 1 ? "variable" : "variables"), set at the machine"
    }

    private static func foldersLine(count: Int, host: String) -> String {
        guard count > 0 else { return "None" }
        return "Default for \(count) \(count == 1 ? "folder" : "folders") on \(host)"
    }

    private static func claudeRulesErrorLine(_ problem: OpenWireName<ProfileRulesProblem>) -> String {
        switch problem.known {
        case .missing?: "Could not read Claude Code's settings in this profile (missing)."
        case .invalid?: "Could not read Claude Code's settings in this profile (invalid)."
        case nil: "Could not read Claude Code's settings in this profile."
        }
    }

    private static func codexRulesErrorLine(_ problem: OpenWireName<ProfileRulesProblem>) -> String {
        switch problem.known {
        case .missing?: "Could not read Codex's settings in this profile (missing)."
        case .invalid?: "Could not read Codex's settings in this profile (invalid)."
        case nil: "Could not read Codex's settings in this profile."
        }
    }
}

/// Read-only display of one profile's settings (ADR 0051 A3). Contains no editable controls.
public struct RemiProfileSettingsView: View {
    private let presentation: RemiProfileSettingsPresentation
    private let initiallyExpandedRules: Bool

    public init(_ presentation: RemiProfileSettingsPresentation, initiallyExpandedRules: Bool = false) {
        self.presentation = presentation
        self.initiallyExpandedRules = initiallyExpandedRules
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            if presentation.isBuiltInDefault {
                Text(verbatim: RemiProfileSettingsPresentation.builtInSettingsNote)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                profileFields
                if let claude = presentation.claudeRules { claudeRulesSection(claude) }
                if let codex = presentation.codexRules { codexRulesSection(codex) }
                rulesErrorsSection
                if let truncated = presentation.rulesTruncatedNote {
                    Text(verbatim: truncated)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if presentation.claudeRules != nil || presentation.codexRules != nil {
                    Text(verbatim: presentation.rulesNote)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Text(verbatim: RemiProfileSettingsPresentation.remiSettingsPlannedNote)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var profileFields: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            fieldRow("Default agent", value: presentation.defaultHarness)
            if presentation.harnesses.isEmpty {
                fieldRow("Agents", value: "None")
            } else {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    Text("Agents")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    ForEach(presentation.harnesses) { item in
                        Text(verbatim: item.expectation.map { "\(item.agent): \($0)" } ?? item.agent)
                            .font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            argumentsRow
            fieldRow("Environment", value: presentation.environmentText)
            fieldRow("Folders", value: presentation.foldersText)
            fieldRow("Machine default", value: presentation.machineDefaultText)
            fieldRow("Visibility", value: presentation.visibilityText)
            fieldRow("Devices", value: presentation.selectabilityText)
        }
    }

    private var argumentsRow: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
            Text("Arguments")
                .font(.footnote)
                .foregroundStyle(.secondary)
            if presentation.arguments.isEmpty {
                Text("None")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(Array(presentation.arguments.enumerated()), id: \.offset) { _, argument in
                    ScrollView(.horizontal) {
                        Text(verbatim: argument)
                            .font(.system(.footnote, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize()
                    }
                    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                }
            }
        }
    }

    private func claudeRulesSection(_ rules: RemiProfileSettingsPresentation.ClaudeRules) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Divider()
            Text("Claude Code rules")
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            RemiProfileRuleList(title: "Allow", rules: rules.allow, initiallyExpanded: initiallyExpandedRules)
            RemiProfileRuleList(title: "Ask", rules: rules.ask, initiallyExpanded: initiallyExpandedRules)
            RemiProfileRuleList(title: "Deny", rules: rules.deny, initiallyExpanded: initiallyExpandedRules)
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                Text("Hooks")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if rules.hookCounts.isEmpty {
                    Text("None")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(rules.hookCounts) { hook in
                        Text(verbatim: "\(hook.event): \(hook.count)")
                            .font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private func codexRulesSection(_ rules: RemiProfileSettingsPresentation.CodexRules) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Divider()
            Text("Codex rules")
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            fieldRow("Approval policy", value: rules.approvalPolicy)
            fieldRow("Sandbox mode", value: rules.sandboxMode)
            fieldRow("Model provider", value: rules.modelProvider)
        }
    }

    @ViewBuilder private var rulesErrorsSection: some View {
        if presentation.claudeRulesError != nil || presentation.codexRulesError != nil {
            Divider()
            if let error = presentation.claudeRulesError {
                Label {
                    Text(verbatim: error).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "exclamationmark.triangle")
                }
                .font(.subheadline)
            }
            if let error = presentation.codexRulesError {
                Label {
                    Text(verbatim: error).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "exclamationmark.triangle")
                }
                .font(.subheadline)
            }
        }
    }

    private func fieldRow(_ label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            Text(verbatim: label)
                .font(.footnote)
                .foregroundStyle(.secondary)
            Text(verbatim: value)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct RemiProfileRuleList: View {
    let title: String
    let rules: [String]
    @State private var expanded: Bool

    init(title: String, rules: [String], initiallyExpanded: Bool) {
        self.title = title
        self.rules = rules
        _expanded = State(initialValue: initiallyExpanded)
    }

    var body: some View {
        if rules.isEmpty {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                Text(verbatim: title)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text("None")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
        } else {
            DisclosureGroup(isExpanded: $expanded) {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                    ForEach(Array(rules.enumerated()), id: \.offset) { _, rule in
                        ScrollView(.horizontal) {
                            Text(verbatim: rule)
                                .font(.system(.footnote, design: .monospaced))
                                .textSelection(.enabled)
                                .fixedSize()
                        }
                        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                    }
                }
                .padding(.top, RemiTheme.Spacing.xxs)
            } label: {
                Text(verbatim: "\(title) (\(rules.count))")
                    .font(.subheadline)
            }
        }
    }
}

// MARK: - Profile manager model

/// Drives the Profiles list and profile detail for one machine (#1789, ADR 0051 A2 to A4).
/// Reads live status, settings and guides from `MachineStore+ProfileStatus.swift`, keeps offline
/// last-known lists readable without actions, and never blocks while a check runs.
@MainActor
@Observable
public final class RemiProfileManagerModel {
    public enum Capability: Sendable, Equatable {
        case supported
        case statusUnavailable(message: String)
        case unsupported(message: String)
        case offline
    }

    public enum CheckNote: Sendable, Equatable {
        case earlierResult(Date?)
        case failed(String)
        case removed
    }

    public let machineID: String
    public let machineName: String
    @ObservationIgnored private let store: MachineStore

    public private(set) var loadingList = false
    public private(set) var listError: String?
    public private(set) var fallbackProfiles: [AccountProfileOffer] = []
    public private(set) var listGuideSteps: [ProfileGuideStep] = []
    public private(set) var loginGuidesByProfile: [String: [ProfileGuideStep]] = [:]
    public private(set) var checkNotesByProfile: [String: CheckNote] = [:]
    public private(set) var checkCooldownUntil: [String: Date] = [:]
    public private(set) var loadingSettings: Set<String> = []
    public private(set) var settingsErrors: [String: String] = [:]
    public var selectedProfileID: String?
    public var activeGuide: RemiProfileGuideModel.Kind?

    /// How long Check stays disabled after the machine answers with an unchanged earlier check.
    public var earlierResultCooldown: TimeInterval = 15

    @ObservationIgnored private var loadedRoute: AccountProfileRoute?
    @ObservationIgnored private var listRequestID: String?
    @ObservationIgnored private var listGuideRequestID: String?
    @ObservationIgnored private var loginGuideRequests: [String: String] = [:]
    @ObservationIgnored private var settingsRequests: [String: String] = [:]
    @ObservationIgnored private var cooldownTasks: [String: Task<Void, Never>] = [:]

    public init(store: MachineStore, machineID: String) {
        self.store = store
        self.machineID = machineID
        let rawName = store.machine(withIdentifier: machineID)?.displayName ?? "this machine"
        machineName = HubText.oneLine(rawName, limit: 80)
    }

    public var currentRoute: AccountProfileRoute? {
        store.profileStatusSupport(machineID: machineID).route
            ?? store.accountProfileSupport(machineID: machineID).route
    }

    public var capability: Capability {
        switch store.profileStatusSupport(machineID: machineID) {
        case .capable:
            return .supported
        case .incapable(let statusMessage):
            switch store.accountProfileSupport(machineID: machineID) {
            case .capable: return .statusUnavailable(message: statusMessage)
            case .incapable(let sessionMessage): return .unsupported(message: sessionMessage)
            case .unavailable: return .offline
            }
        case .unavailable:
            return .offline
        }
    }

    public var lastKnown: KnownProfileStatus? {
        store.lastKnownProfileStatus(machineID: machineID)
    }

    public var entries: [ProfileStatusEntry] {
        guard let profiles = lastKnown?.profiles else { return [] }
        let builtIn = profiles.filter { $0.id == AccountProfileID.builtInDefault }
        let configured = profiles.filter { $0.id != AccountProfileID.builtInDefault }
        return builtIn + configured
    }

    public var isDefaultOnly: Bool {
        !entries.isEmpty && entries.allSatisfy { $0.id == AccountProfileID.builtInDefault }
    }

    public func entry(for profileID: String) -> ProfileStatusEntry? {
        entries.first { $0.id == profileID }
    }

    public func isChecking(_ profileID: String) -> Bool {
        store.isCheckingProfile(machineID: machineID, profileID: profileID)
    }

    public func canCheck(_ profileID: String, now: Date = Date()) -> Bool {
        guard capability == .supported, profileID != AccountProfileID.builtInDefault,
              !isChecking(profileID) else { return false }
        if let until = checkCooldownUntil[profileID], until > now { return false }
        return true
    }

    public func knownSettings(for profileID: String) -> KnownProfileSettings? {
        store.lastKnownProfileSettings(machineID: machineID, profileID: profileID)
    }

    /// Loads the machine's profiles (and its `list` guide) on appear, retry, or route change.
    public func load(force: Bool = false) {
        switch capability {
        case .supported:
            guard let route = store.profileStatusSupport(machineID: machineID).route else { return }
            if !force, loadedRoute == route, loadingList || (listError == nil && lastKnown != nil) {
                return
            }
            loadedRoute = route
            listError = nil
            loadingList = true
            let gate = AccountProfileReplyGate<ProfileStatusOutcome>()
            guard let ticket = store.requestProfileStatus(machineID: machineID, onResult: gate.deliver) else {
                loadingList = false
                listError = "Could not load profiles from \(machineName)."
                return
            }
            listRequestID = ticket.requestID
            gate.install { [weak self, id = ticket.requestID] in
                self?.receiveList($0, requestID: id)
            }
            loadListGuideIfNeeded(force: force)
        case .statusUnavailable:
            guard let route = store.accountProfileSupport(machineID: machineID).route else { return }
            if !force, loadedRoute == route, loadingList || (listError == nil && !fallbackProfiles.isEmpty) {
                return
            }
            loadedRoute = route
            listError = nil
            loadingList = true
            let gate = AccountProfileReplyGate<AccountProfileLookupOutcome>()
            guard let ticket = store.requestAccountProfiles(machineID: machineID, directory: nil, onResult: gate.deliver) else {
                loadingList = false
                listError = "Could not load profiles from \(machineName)."
                return
            }
            listRequestID = ticket.requestID
            gate.install { [weak self, id = ticket.requestID] in
                self?.receiveFallback($0, requestID: id)
            }
        case .unsupported, .offline:
            loadedRoute = nil
            listRequestID = nil
            loadingList = false
        }
    }

    /// Re-runs the effective-login check for one profile. Non-blocking (up to 130 seconds).
    public func check(profileID: String) {
        guard canCheck(profileID) else { return }
        checkNotesByProfile[profileID] = nil
        let gate = AccountProfileReplyGate<ProfileCheckOutcome>()
        switch store.checkProfile(machineID: machineID, profileID: profileID, onResult: gate.deliver) {
        case .sent:
            gate.install { [weak self] in self?.receiveCheck($0, profileID: profileID) }
        case .alreadyRunning:
            break
        case .unavailable:
            checkNotesByProfile[profileID] = .failed("Connect to \(machineName) to check this profile.")
        }
    }

    /// Loads read-only settings for one profile, and its sign-in guide if any agent needs action.
    public func openDetail(for profileID: String, forceSettings: Bool = false) {
        selectedProfileID = profileID
        if profileID != AccountProfileID.builtInDefault {
            loadSettings(profileID: profileID, force: forceSettings)
            if let entry = entry(for: profileID) {
                loadLoginGuideIfNeeded(for: entry)
            }
        }
    }

    public func loadSettings(profileID: String, force: Bool = false) {
        guard capability == .supported, profileID != AccountProfileID.builtInDefault else { return }
        if !force, loadingSettings.contains(profileID) || knownSettings(for: profileID) != nil { return }
        loadingSettings.insert(profileID)
        settingsErrors[profileID] = nil
        let gate = AccountProfileReplyGate<ProfileSettingsOutcome>()
        guard let ticket = store.requestProfileSettings(machineID: machineID, profileID: profileID, onResult: gate.deliver) else {
            loadingSettings.remove(profileID)
            settingsErrors[profileID] = "Could not load settings from \(machineName)."
            return
        }
        settingsRequests[profileID] = ticket.requestID
        gate.install { [weak self, id = ticket.requestID] in
            self?.receiveSettings($0, profileID: profileID, requestID: id)
        }
    }

    private func loadListGuideIfNeeded(force: Bool) {
        guard capability == .supported else { return }
        guard force || (listGuideSteps.isEmpty && listGuideRequestID == nil) else { return }
        let gate = AccountProfileReplyGate<ProfileGuideOutcome>()
        guard let ticket = store.requestProfileGuide(machineID: machineID, guide: .list, onResult: gate.deliver) else { return }
        listGuideRequestID = ticket.requestID
        gate.install { [weak self, id = ticket.requestID] in
            guard let self, self.listGuideRequestID == id else { return }
            self.listGuideRequestID = nil
            if case .answered(let steps) = $0 { self.listGuideSteps = steps }
        }
    }

    private func loadLoginGuideIfNeeded(for entry: ProfileStatusEntry) {
        guard capability == .supported, entry.id != AccountProfileID.builtInDefault else { return }
        guard entry.harnesses.contains(where: { RemiProfileSignInKind($0.signIn).needsAction }) else { return }
        guard loginGuidesByProfile[entry.id] == nil, loginGuideRequests[entry.id] == nil else { return }
        let gate = AccountProfileReplyGate<ProfileGuideOutcome>()
        guard let ticket = store.requestProfileGuide(machineID: machineID, guide: .login(id: entry.id), onResult: gate.deliver) else { return }
        loginGuideRequests[entry.id] = ticket.requestID
        gate.install { [weak self, id = ticket.requestID, profileID = entry.id] in
            guard let self, self.loginGuideRequests[profileID] == id else { return }
            self.loginGuideRequests[profileID] = nil
            if case .answered(let steps) = $0 { self.loginGuidesByProfile[profileID] = steps }
        }
    }

    private func receiveList(_ outcome: ProfileStatusOutcome, requestID: String) {
        guard listRequestID == requestID else { return }
        listRequestID = nil
        loadingList = false
        switch outcome {
        case .answered:
            listError = nil
            if let selected = selectedProfileID, let entry = entry(for: selected) {
                loadLoginGuideIfNeeded(for: entry)
            }
        case .refused(let refusal):
            listError = refusal.text
        case .failed:
            listError = "Could not load profiles from \(machineName)."
        }
    }

    private func receiveFallback(_ outcome: AccountProfileLookupOutcome, requestID: String) {
        guard listRequestID == requestID else { return }
        listRequestID = nil
        loadingList = false
        switch outcome {
        case .response(let response):
            if let refusal = response.refusal {
                listError = refusal.text
            } else {
                listError = nil
                fallbackProfiles = response.profiles
            }
        case .failed(let failure):
            listError = failure.message
        }
    }

    private func receiveCheck(_ outcome: ProfileCheckOutcome, profileID: String) {
        switch outcome {
        case .answered(let result):
            if result.isEarlierResult {
                let checkedDate = result.entry.harnesses.compactMap(\.checkedDate).max()
                checkNotesByProfile[profileID] = .earlierResult(checkedDate)
                startCooldown(for: profileID)
            } else {
                checkNotesByProfile[profileID] = nil
            }
            loadLoginGuideIfNeeded(for: result.entry)
        case .refused(let refusal):
            checkNotesByProfile[profileID] = refusal.known == .unknownProfile ? .removed : .failed(refusal.text)
        case .failed(let failure):
            checkNotesByProfile[profileID] = .failed(failure.message)
        }
    }

    private func receiveSettings(_ outcome: ProfileSettingsOutcome, profileID: String, requestID: String) {
        guard settingsRequests[profileID] == requestID else { return }
        settingsRequests[profileID] = nil
        loadingSettings.remove(profileID)
        switch outcome {
        case .answered:
            settingsErrors[profileID] = nil
        case .refused(let refusal):
            if refusal.known == .unknownProfile {
                checkNotesByProfile[profileID] = .removed
            } else {
                settingsErrors[profileID] = refusal.text
            }
        case .failed(let failure):
            settingsErrors[profileID] = failure.message
        }
    }

    private func startCooldown(for profileID: String) {
        cooldownTasks[profileID]?.cancel()
        guard earlierResultCooldown > 0 else { return }
        let until = Date().addingTimeInterval(earlierResultCooldown)
        checkCooldownUntil[profileID] = until
        let seconds = earlierResultCooldown
        cooldownTasks[profileID] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            self?.checkCooldownUntil[profileID] = nil
        }
    }
}

// MARK: - Profile manager views

/// How a machine's Profiles manager lays itself out.
public enum RemiProfileManagerLayoutStyle: Sendable, Equatable {
    /// Adapts from width: side-by-side list and detail at >= 680 pt (iPad regular), pushed detail below (iPhone).
    case adaptive
    /// Calm list inside an existing split view (Mac Preferences card); opening a profile shows its detail sheet.
    case compactCard
}

/// The complete profile manager for one machine: Profiles list, detail, Check, read-only settings and guides.
public struct RemiProfileManagerView: View {
    private let store: MachineStore
    private let machineID: String
    private let sessionCountsByProfile: [String: Int]
    private let style: RemiProfileManagerLayoutStyle
    @State private var model: RemiProfileManagerModel
    @State private var paneWidth: CGFloat = 0
    @State private var presentedDetailID: String?

    public init(
        store: MachineStore,
        machineID: String,
        sessionCountsByProfile: [String: Int] = [:],
        style: RemiProfileManagerLayoutStyle = .adaptive
    ) {
        self.store = store
        self.machineID = machineID
        self.sessionCountsByProfile = sessionCountsByProfile
        self.style = style
        _model = State(initialValue: RemiProfileManagerModel(store: store, machineID: machineID))
    }

    private var usesSideBySide: Bool {
        style == .adaptive && paneWidth >= 600
    }

    public var body: some View {
        Group {
            if usesSideBySide {
                sideBySide
            } else {
                listColumn
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { paneWidth = $0 }
        .onAppear { model.load() }
        .onChange(of: model.currentRoute) { _, _ in model.load() }
        .sheet(item: $model.activeGuide) { kind in
            RemiProfileGuideSheet(store: store, machineID: machineID, kind: kind) {
                model.activeGuide = nil
                model.load(force: true)
            }
        }
        .sheet(item: Binding(
            get: { presentedDetailID.map(PresentedProfileID.init(id:)) },
            set: { presentedDetailID = $0?.id }
        )) { item in
            NavigationStack {
                ScrollView {
                    RemiProfileDetailView(
                        model: model,
                        profileID: item.id,
                        sessionCount: sessionCountsByProfile[item.id] ?? 0
                    )
                    .padding(RemiTheme.Spacing.m)
                }
                .navigationTitle(model.entry(for: item.id)?.shownLabel ?? AccountProfileCopy.defaultSignIn)
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { presentedDetailID = nil }
                    }
                }
            }
            #if os(macOS)
            .frame(minWidth: 480, idealWidth: 540, minHeight: 460, idealHeight: 580)
            #endif
        }
    }

    private var sideBySide: some View {
        HStack(alignment: .top, spacing: 0) {
            ScrollView {
                RemiProfileListContent(
                    model: model,
                    selectedProfileID: model.selectedProfileID,
                    onSelect: { model.openDetail(for: $0) }
                )
                .padding(RemiTheme.Spacing.m)
            }
            .frame(width: 310)
            Divider()
            ScrollView {
                if let selected = model.selectedProfileID {
                    RemiProfileDetailView(
                        model: model,
                        profileID: selected,
                        sessionCount: sessionCountsByProfile[selected] ?? 0
                    )
                    .padding(RemiTheme.Spacing.m)
                } else {
                    ContentUnavailableView(
                        "Select a profile",
                        systemImage: "person.crop.rectangle.stack",
                        description: Text("Choose a profile to check its sign-in and read its settings.")
                    )
                    .padding(RemiTheme.Spacing.xl)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .onChange(of: model.entries.map(\.id), initial: true) { _, ids in
            if model.selectedProfileID == nil, let first = ids.first {
                model.openDetail(for: first)
            }
        }
    }

    @ViewBuilder private var listColumn: some View {
        if style == .compactCard {
            RemiProfileListContent(
                model: model,
                selectedProfileID: nil,
                onSelect: { id in
                    model.openDetail(for: id)
                    presentedDetailID = id
                }
            )
        } else {
            ScrollView {
                RemiProfileListContent(
                    model: model,
                    selectedProfileID: nil,
                    onSelect: nil,
                    detailDestination: { id in
                        AnyView(
                            ScrollView {
                                RemiProfileDetailView(
                                    model: model,
                                    profileID: id,
                                    sessionCount: sessionCountsByProfile[id] ?? 0
                                )
                                .padding(RemiTheme.Spacing.m)
                            }
                            .navigationTitle(model.entry(for: id)?.shownLabel ?? AccountProfileCopy.defaultSignIn)
                            .onAppear { model.openDetail(for: id) }
                        )
                    }
                )
                .padding(RemiTheme.Spacing.m)
            }
        }
    }
}

private struct PresentedProfileID: Identifiable { let id: String }

/// The calm Profiles list of one machine: rows, status messages, Add a profile, and defaults section.
struct RemiProfileListContent: View {
    @Bindable var model: RemiProfileManagerModel
    let selectedProfileID: String?
    let onSelect: ((String) -> Void)?
    var detailDestination: ((String) -> AnyView)? = nil
    var fixedNow: Date? = nil

    private var now: Date { fixedNow ?? Date() }

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
            stateContent
            if model.capability == .supported {
                Button("Add a profile", systemImage: "plus") { model.activeGuide = .add }
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
                howNewSessionPicksSection
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var stateContent: some View {
        switch model.capability {
        case .unsupported(let message):
            Text(verbatim: message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        case .statusUnavailable(let message):
            statusUnavailableContent(message)
        case .offline:
            offlineContent
        case .supported:
            supportedContent
        }
    }

    @ViewBuilder private func statusUnavailableContent(_ message: String) -> some View {
        Text(verbatim: message)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        if model.loadingList {
            loadingRow
        } else if let error = model.listError {
            errorRow(error)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(model.fallbackProfiles) { profile in
                    fallbackRow(profile)
                    Divider()
                }
            }
        }
    }

    @ViewBuilder private var offlineContent: some View {
        if let known = model.lastKnown, !model.entries.isEmpty {
            let age = RemiProfileAge.since(known.observedAt, now: now)?.short ?? "earlier"
            Text(verbatim: "Last known, \(age)")
                .font(.footnote)
                .foregroundStyle(.secondary)
            profileRows(entries: model.entries, dimmed: true)
        } else {
            Text(verbatim: "Connect to \(model.machineName) to see its profiles.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var supportedContent: some View {
        if model.loadingList {
            loadingRow
        }
        if let error = model.listError {
            errorRow(error)
        }
        if !model.entries.isEmpty {
            profileRows(entries: model.entries, dimmed: model.loadingList)
            if model.isDefaultOnly {
                Text("No other profiles are shared with your devices. Profiles hidden from devices are not listed.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func profileRows(entries: [ProfileStatusEntry], dimmed: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(entries) { entry in
                let row = RemiProfileRowPresentation(
                    entry: entry,
                    machineName: model.machineName,
                    now: now,
                    checking: model.isChecking(entry.id)
                )
                profileRowControl(entry: entry, row: row)
                    .opacity(dimmed ? 0.65 : 1)
                Divider()
            }
        }
    }

    @ViewBuilder private func profileRowControl(entry: ProfileStatusEntry, row: RemiProfileRowPresentation) -> some View {
        if let onSelect {
            Button { onSelect(entry.id) } label: {
                RemiProfileRow(row) {
                    Image(systemName: "chevron.right")
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
                .padding(.vertical, RemiTheme.Spacing.s)
                .padding(.horizontal, selectedProfileID == entry.id ? RemiTheme.Spacing.xs : 0)
                .background(
                    selectedProfileID == entry.id ? RemiTheme.Color.surface : Color.clear,
                    in: .rect(cornerRadius: RemiTheme.Radius.compact)
                )
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        } else if let detailDestination {
            NavigationLink {
                detailDestination(entry.id)
            } label: {
                RemiProfileRow(row) {
                    Image(systemName: "chevron.right")
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
                .padding(.vertical, RemiTheme.Spacing.s)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        } else {
            RemiProfileRow(row)
                .padding(.vertical, RemiTheme.Spacing.s)
        }
    }

    private func fallbackRow(_ profile: AccountProfileOffer) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            Text(verbatim: RemiSessionProfileBadge.oneLine(profile.label))
                .font(.headline)
                .fixedSize(horizontal: false, vertical: true)
            let agents = profile.harnesses.map(HarnessLabel.name)
            Text(verbatim: agents.isEmpty ? "No agents" : agents.joined(separator: ", "))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, RemiTheme.Spacing.s)
        .accessibilityElement(children: .combine)
    }

    private var loadingRow: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            ProgressView().controlSize(.small)
            Text("Loading profiles…")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func errorRow(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Label {
                Text(verbatim: message).fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle")
            }
            .font(.subheadline)
            Button("Try again", systemImage: "arrow.clockwise") { model.load(force: true) }
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
        }
    }

    private var howNewSessionPicksSection: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Divider()
            Text(verbatim: AccountProfileCopy.guideTitle)
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            Text("A new session uses the profile mapped to its folder, else the machine's default profile, else the built-in default sign-in.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(Array(model.listGuideSteps.enumerated()), id: \.offset) { _, step in
                RemiProfileCommandStep(step)
            }
            Link(destination: AccountProfileCopy.guideURL) {
                Label(RemiProfileDocs.guideTitle, systemImage: "book")
            }
            .font(.callout)
            .frame(minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
        }
    }
}

/// Detail for one profile: sign-in per agent with age and Check, selectability, sessions,
/// read-only settings and Manage guides (ADR 0051 A2 to A4).
struct RemiProfileDetailView: View {
    @Bindable var model: RemiProfileManagerModel
    let profileID: String
    let sessionCount: Int
    var fixedNow: Date? = nil
    var initiallyExpandedRules = false

    private var now: Date { fixedNow ?? Date() }
    private var isBuiltIn: Bool { profileID == AccountProfileID.builtInDefault }
    private var entry: ProfileStatusEntry? { model.entry(for: profileID) }
    private var isOffline: Bool { model.capability == .offline }

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.l) {
            if model.checkNotesByProfile[profileID] == .removed || (entry == nil && !isBuiltIn) {
                removedSection
            } else if let entry {
                headerSection(entry)
                signInSection(entry)
                availabilitySection(entry)
                settingsSection(entry)
                if !isBuiltIn, model.capability == .supported {
                    manageSection(entry)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var removedSection: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Label {
                Text(verbatim: "This profile was removed on \(model.machineName).")
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle")
            }
            .font(.headline)
        }
    }

    private func headerSection(_ entry: ProfileStatusEntry) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
            Text(verbatim: isBuiltIn ? AccountProfileCopy.defaultSignIn : entry.shownLabel)
                .font(.title2.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if !isBuiltIn {
                Text(verbatim: HubText.oneLine(entry.id, limit: 128))
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
            if isOffline, let observed = model.lastKnown?.observedAt,
               let age = RemiProfileAge.since(observed, now: now)?.short {
                Text(verbatim: "Last known, \(age)")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func signInSection(_ entry: ProfileStatusEntry) -> some View {
        let checking = model.isChecking(entry.id)
        return VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            Text("Sign-in")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            if isBuiltIn {
                Text(verbatim: RemiProfileSettingsPresentation.builtInSettingsNote)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else if entry.harnesses.isEmpty {
                Text(verbatim: RemiProfileRowPresentation.changedDuringCheckNote)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ForEach(entry.harnesses, id: \.harness) { harness in
                    RemiProfileAgentLine(
                        RemiProfileAgentPresentation(
                            harness: harness,
                            machineName: model.machineName,
                            now: now,
                            checking: checking
                        ),
                        prominent: true
                    )
                    .opacity(isOffline ? 0.65 : 1)
                }
                if !isOffline, let steps = model.loginGuidesByProfile[entry.id], !steps.isEmpty,
                   entry.harnesses.contains(where: { RemiProfileSignInKind($0.signIn).needsAction }) {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                        ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                            RemiProfileCommandStep(step, number: steps.count > 1 ? index + 1 : nil)
                        }
                    }
                    .padding(.top, RemiTheme.Spacing.xxs)
                }
            }
            if !isBuiltIn, model.capability == .supported {
                checkControls(for: entry.id, checking: checking)
            }
        }
    }

    @ViewBuilder private func checkControls(for profileID: String, checking: Bool) -> some View {
        HStack(spacing: RemiTheme.Spacing.s) {
            Button(checking ? "Checking…" : "Check") { model.check(profileID: profileID) }
                .disabled(!model.canCheck(profileID, now: now))
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            if checking {
                ProgressView().controlSize(.small)
            }
        }
        if checking {
            Text("A check can take up to two minutes. You can leave this screen.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        switch model.checkNotesByProfile[profileID] {
        case .earlierResult(let checkedDate)?:
            let age = RemiProfileAge.since(checkedDate, now: now)?.short ?? "just now"
            Text(verbatim: "Checked \(age). The machine returned its recent check.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        case .failed(let message)?:
            Label {
                Text(verbatim: message).fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle")
            }
            .font(.footnote)
        case .removed?, nil:
            EmptyView()
        }
    }

    private func availabilitySection(_ entry: ProfileStatusEntry) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
            Divider()
            Text(verbatim: entry.selectable
                 ? "Devices can start sessions in this profile."
                 : RemiProfileRowPresentation.notSelectableNote + ".")
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: sessionCountLine)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }

    private var sessionCountLine: String {
        switch sessionCount {
        case 0: "No sessions on this profile."
        case 1: "1 session on this profile."
        default: "\(sessionCount) sessions on this profile."
        }
    }

    @ViewBuilder private func settingsSection(_ entry: ProfileStatusEntry) -> some View {
        if model.capability == .supported || model.knownSettings(for: entry.id) != nil || isBuiltIn {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                Divider()
                Text("Settings")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                if isBuiltIn {
                    Text(verbatim: RemiProfileSettingsPresentation.builtInSettingsNote)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: RemiProfileSettingsPresentation.remiSettingsPlannedNote)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                } else if model.loadingSettings.contains(entry.id) {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        ProgressView().controlSize(.small)
                        Text("Loading settings…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                } else if let known = model.knownSettings(for: entry.id) {
                    if isOffline, let age = RemiProfileAge.since(known.observedAt, now: now)?.short {
                        Text(verbatim: "Last known, \(age)")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    RemiProfileSettingsView(
                        RemiProfileSettingsPresentation(settings: known.settings, machineName: model.machineName),
                        initiallyExpandedRules: initiallyExpandedRules
                    )
                    .opacity(isOffline ? 0.65 : 1)
                } else if let error = model.settingsErrors[entry.id] {
                    Label {
                        Text(verbatim: error).fixedSize(horizontal: false, vertical: true)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle")
                    }
                    .font(.subheadline)
                    if model.capability == .supported {
                        Button("Try again", systemImage: "arrow.clockwise") {
                            model.loadSettings(profileID: entry.id, force: true)
                        }
                        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    }
                } else if isOffline {
                    Text(verbatim: "Connect to \(model.machineName) to read its settings.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func manageSection(_ entry: ProfileStatusEntry) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Divider()
            Text("Manage")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            HStack(spacing: RemiTheme.Spacing.m) {
                Button("Sign in") { model.activeGuide = .signIn(id: entry.id, label: entry.label) }
                Button("Rename") { model.activeGuide = .rename(id: entry.id, label: entry.label) }
                Button("Remove", role: .destructive) { model.activeGuide = .remove(id: entry.id, label: entry.label) }
            }
            .buttonStyle(.borderless)
            .frame(minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
        }
    }
}

// MARK: - Profile filter chip

/// Session-list profile filter chip (ADR 0051 A6, A14): hidden while no machine in view shares a
/// non-default profile; neutral capsule (never lime); clear is a separate VoiceOver element;
/// becomes a labeled menu button at accessibility text sizes.
public struct RemiProfileFilterChip: View {
    private let options: [RemiProfileFilterOption]
    @Binding private var selection: RemiProfileFilterKey?
    private let goneNotice: String?
    private let onDismissGoneNotice: (() -> Void)?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    #if os(macOS)
    @State private var showingPopover = false
    #endif

    public init(
        options: [RemiProfileFilterOption],
        selection: Binding<RemiProfileFilterKey?>,
        goneNotice: String? = nil,
        onDismissGoneNotice: (() -> Void)? = nil
    ) {
        self.options = options
        _selection = selection
        self.goneNotice = goneNotice
        self.onDismissGoneNotice = onDismissGoneNotice
    }

    private var selectedOption: RemiProfileFilterOption? {
        guard let selection else { return nil }
        return options.first { $0.key == selection }
    }

    public var body: some View {
        if !options.isEmpty || goneNotice != nil {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                if !options.isEmpty {
                    HStack(spacing: RemiTheme.Spacing.xxs) {
                        menuControl
                        if selectedOption != nil {
                            clearButton
                        }
                    }
                }
                if let goneNotice {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        Text(verbatim: goneNotice)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if let onDismissGoneNotice {
                            Button("Dismiss", systemImage: "xmark", action: onDismissGoneNotice)
                                .labelStyle(.iconOnly)
                                .buttonStyle(.plain)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private var menuAccessibilityLabel: String {
        RemiProfileFilter.accessibilityLabel(selected: selectedOption)
    }

    @ViewBuilder private var menuControl: some View {
        #if os(macOS)
        Button {
            showingPopover.toggle()
        } label: {
            chipLabel
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: menuAccessibilityLabel))
        .popover(isPresented: $showingPopover, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                popoverOption(title: "All profiles", selected: selection == nil) {
                    selection = nil
                    showingPopover = false
                }
                Divider()
                ForEach(options) { option in
                    popoverOption(title: option.disambiguatedTitle, selected: selection == option.key) {
                        selection = option.key
                        showingPopover = false
                    }
                }
            }
            .padding(RemiTheme.Spacing.s)
            .frame(minWidth: 180)
        }
        #else
        Menu {
            Button {
                selection = nil
            } label: {
                if selection == nil {
                    Label("All profiles", systemImage: "checkmark")
                } else {
                    Text("All profiles")
                }
            }
            Divider()
            ForEach(options) { option in
                Button {
                    selection = option.key
                } label: {
                    if selection == option.key {
                        Label(option.disambiguatedTitle, systemImage: "checkmark")
                    } else {
                        Text(verbatim: option.disambiguatedTitle)
                    }
                }
            }
        } label: {
            chipLabel
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: menuAccessibilityLabel))
        #endif
    }

    #if os(macOS)
    private func popoverOption(title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: RemiTheme.Spacing.xs) {
                Image(systemName: "checkmark")
                    .font(.caption.weight(.semibold))
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
                Text(verbatim: title)
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xxs)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
    #endif

    @ViewBuilder private var chipLabel: some View {
        let isSelected = selectedOption != nil
        let title = selectedOption?.disambiguatedTitle ?? "All profiles"
        let shape = RoundedRectangle(
            cornerRadius: dynamicTypeSize.isAccessibilitySize ? RemiTheme.Radius.card : 15,
            style: .continuous
        )
        HStack(spacing: RemiTheme.Spacing.xxs) {
            Image(systemName: "person.crop.rectangle.stack")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text(verbatim: dynamicTypeSize.isAccessibilitySize ? "Profile: \(title)" : title)
                .font(.subheadline.weight(isSelected ? .semibold : .regular))
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
            Image(systemName: "chevron.up.chevron.down")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, RemiTheme.Spacing.s)
        .padding(.vertical, RemiTheme.Spacing.xxs + 1)
        .frame(minHeight: dynamicTypeSize.isAccessibilitySize ? RemiTheme.Size.minimumTapTarget : 30)
        .background(RemiTheme.Color.surface, in: shape)
        .overlay {
            if isSelected {
                shape.stroke(RemiTheme.Color.hairline, lineWidth: 1.5)
            }
        }
        .clipShape(shape)
        .contentShape(shape)
    }

    private var clearButton: some View {
        Button {
            selection = nil
        } label: {
            Image(systemName: "xmark.circle.fill")
                .foregroundStyle(.secondary)
                .frame(
                    minWidth: dynamicTypeSize.isAccessibilitySize ? RemiTheme.Size.minimumTapTarget : 28,
                    minHeight: dynamicTypeSize.isAccessibilitySize ? RemiTheme.Size.minimumTapTarget : 28
                )
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear profile filter")
    }
}

