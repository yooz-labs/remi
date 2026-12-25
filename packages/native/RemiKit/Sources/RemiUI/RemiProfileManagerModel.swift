import Foundation
import Observation
import RemiKit
import SwiftUI

// Presentation models and live request state for the profile manager (#1789, ADR 0051 A2 to A4, A14).
// The app shows and checks; it writes no configuration, runs no command and never signs in.

extension EnvironmentValues {
    /// True on iOS (44x44 pt hit targets) and toggleable in macOS render tests to verify actual
    /// drawn phone control frames without running a simulator.
    @Entry var remiProfileTouchTargetFloor: Bool = {
        #if os(iOS)
        return true
        #else
        return false
        #endif
    }()
}

// MARK: - Sign-in presentation

/// One sign-in state as the person sees it: a symbol of its own shape and plain words. Never color alone.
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

    /// Mark color from `RemiTheme.Color` (PR #2005). Marks only; text beside it keeps readable text color.
    public var markColor: Color {
        switch self {
        case .signedIn: RemiTheme.Color.accentText
        case .signedOut: RemiTheme.Color.failure
        case .notOwnLogin, .timedOut, .checkFailed: RemiTheme.Color.caution
        case .notChecked, .harnessMissing, .checking: RemiTheme.Color.answerDetail
        }
    }

    /// The person must act at the machine: the detail offers the machine's sign-in commands.
    public var needsAction: Bool { self == .signedOut || self == .notOwnLogin }
}

/// How old a sign-in check is, in short and spoken forms. Always uses the sign-in check timestamp,
/// never the list refresh time. A machine clock ahead of this device reads as now.
public enum RemiProfileAge {
    public struct Text: Sendable, Equatable {
        /// Compact trailing time: "now", "12 min", "3 hr", "2 d".
        public let short: String
        /// Spoken time: "just now", "12 minutes ago", "3 hours ago", "2 days ago".
        public let spoken: String
    }

    public static func since(_ date: Date?, now: Date) -> Text? {
        guard let date else { return nil }
        let seconds = max(0, now.timeIntervalSince(date))
        let minutes = Int(seconds / 60)
        if minutes < 1 { return Text(short: "now", spoken: "just now") }
        if minutes < 60 { return Text(short: "\(minutes) min", spoken: count(minutes, "minute") + " ago") }
        let hours = minutes / 60
        if hours < 24 { return Text(short: "\(hours) hr", spoken: count(hours, "hour") + " ago") }
        let days = hours / 24
        return Text(short: "\(days) d", spoken: count(days, "day") + " ago")
    }

    static func count(_ value: Int, _ unit: String) -> String { "\(value) \(unit)\(value == 1 ? "" : "s")" }
}

/// Pure layout rules for agent lines, testable independent of macOS Dynamic Type scaling (#1789).
public enum RemiProfileAgentLayout {
    /// One line (`symbol + agent · state + trailing time`) while it fits and text is not accessibility size;
    /// two lines when accessibility text is active or the single line cannot fit.
    public static func usesStackedLayout(isAccessibilitySize: Bool, fitsOnOneLine: Bool = true) -> Bool {
        isAccessibilitySize || !fitsOnOneLine
    }
}

/// One agent of one profile: its state in plain words, its symbol, whether it is current on this
/// connection, and the age of its sign-in check (ADR 0051 A2).
public struct RemiProfileAgentPresentation: Sendable, Equatable, Identifiable {
    public var id: String { harness }
    /// The harness name as sent; identifies the line.
    public let harness: String
    /// "Claude Code", escaped.
    public let agent: String
    public let kind: RemiProfileSignInKind
    /// True only when checked on this connection and the last request about it did not fail.
    public let isCurrent: Bool
    /// The state in words: "Signed in", "Signed in when last checked", "Not signed in", etc.
    public let text: String
    /// Plain-language guidance for the profile detail; nil when nothing extra is needed.
    public let explanation: String?
    /// The age of the machine's sign-in check; nil when the machine sent no check time.
    public let age: RemiProfileAge.Text?
    /// "Expects a subscription" or "Expects an API key"; nil for an expectation this app does not know,
    /// which is never described (ADR 0051 A8).
    public let expectation: String?
    /// The usage line of this agent, once the machine reports usage (S2). Nil leaves the row as it is.
    public var usage: String?

    public var symbol: String { kind.symbol }

    /// Compact inline phrase for a single-line row: "Claude Code · Signed in".
    public var inlineText: String { "\(agent) · \(text)" }

    /// The whole line as VoiceOver reads it, as one element: agent, state, and check age.
    public var accessibilityLabel: String {
        var parts = [agent, text]
        if let age {
            parts.append(isCurrent ? "checked \(age.spoken)" : age.spoken)
        }
        if let usage { parts.append(usage) }
        return parts.joined(separator: ", ")
    }

    public init(
        harness: ProfileStatusHarness,
        machineName: String,
        now: Date,
        checking: Bool = false,
        isCurrent: Bool = true,
        usage: String? = nil
    ) {
        self.harness = harness.harness
        let agent = HarnessLabel.name(harness.harness)
        let host = HubText.oneLine(machineName, limit: 80)
        self.agent = agent
        let signIn = harness.signIn
        let kind = checking ? RemiProfileSignInKind.checking : RemiProfileSignInKind(signIn)
        self.kind = kind
        self.isCurrent = checking ? true : isCurrent
        age = checking ? nil : RemiProfileAge.since(harness.checkedDate, now: now)
        self.usage = usage
        let expectedKind = harness.expects.known
        switch expectedKind {
        case .subscription?: expectation = "Expects a subscription"
        case .apiKey?: expectation = "Expects an API key"
        case nil: expectation = nil
        }

        let baseText: String
        switch kind {
        case .signedIn:
            baseText = "Signed in"
            explanation = nil
        case .signedOut:
            baseText = "Not signed in"
            explanation = "Sign in on \(host) with the command below, then check again."
        case .notOwnLogin:
            if case .notOwnLogin(let source) = signIn {
                baseText = source.plainReason
            } else {
                baseText = ProfileLoginSource.other.plainReason
            }
            explanation = "Change that setting on \(host), then check again."
        case .notChecked:
            baseText = "Not checked"
            explanation = "Check to see if this profile is signed in."
        case .harnessMissing:
            baseText = "Not installed on \(host)"
            explanation = "Install \(agent) on \(host), then check again."
        case .timedOut:
            baseText = "Check timed out"
            explanation = "Check again. A check can take up to two minutes."
        case .checkFailed:
            baseText = "Could not check sign-in"
            explanation = "Check again, or run remi profile ls on \(host)."
        case .checking:
            baseText = "Checking…"
            explanation = "A check can take up to two minutes. You can leave this screen."
        }

        if !self.isCurrent, kind != .checking, kind != .notChecked {
            text = "\(baseText) when last checked"
        } else {
            text = baseText
        }
    }
}

/// One profile of a machine's list: its label, optional detail-only id, notes, and one line per agent.
public struct RemiProfileRowPresentation: Sendable, Equatable, Identifiable {
    public let id: String
    /// Escaped, email-safe, on one line.
    public let label: String
    /// Shown on the detail page ONLY, and ONLY when the id differs from the label ignoring case.
    public let idLine: String?
    public let notes: [String]
    public var agents: [RemiProfileAgentPresentation]
    /// Optional profile-wide usage summary line, populated once the machine reports usage (S2).
    public var usage: String?
    public let isBuiltInDefault: Bool
    public let selectable: Bool
    public let isCurrent: Bool

    public static let builtInNote = "The account you use without Remi profiles"
    public static let notSelectableNote = "Start sessions from this machine only"
    public static let machineDefaultNote = "This machine's default"
    public static let changedDuringCheckNote = "Settings changed during the check. Check again."

    public init(
        entry: ProfileStatusEntry,
        machineName: String,
        now: Date,
        checking: Bool = false,
        isCurrent: Bool = true,
        usage: String? = nil
    ) {
        id = entry.id
        isBuiltInDefault = entry.id == AccountProfileID.builtInDefault
        let resolvedLabel = isBuiltInDefault ? AccountProfileCopy.defaultSignIn : entry.shownLabel
        label = resolvedLabel
        let cleanID = HubText.oneLine(entry.id, limit: 128)
        let sameIgnoringCase = cleanID.caseInsensitiveCompare(resolvedLabel) == .orderedSame
        idLine = (isBuiltInDefault || sameIgnoringCase) ? nil : cleanID
        selectable = entry.selectable
        self.isCurrent = isCurrent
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
            RemiProfileAgentPresentation(
                harness: $0,
                machineName: machineName,
                now: now,
                checking: checking,
                isCurrent: isCurrent
            )
        }
    }

    /// The label and notes as VoiceOver reads them, before the agent lines.
    public var accessibilityLabel: String {
        (["Profile \(label)"] + notes + (usage.map { [$0] } ?? []))
            .joined(separator: ", ")
    }
}

// MARK: - Sessions on a profile (detail)

/// At most 5 sessions on one profile, plus `"and N more"` when there are more (#1789, ADR 0051 A2).
public struct RemiProfileSessionListPresentation: Sendable, Equatable {
    public static let visibleLimit = 5
    public let visible: [RemiSessionSummary]
    public let overflowCount: Int
    public let totalCount: Int

    public var overflowText: String? {
        overflowCount > 0 ? "and \(overflowCount) more" : nil
    }

    public init(sessions: [RemiSessionSummary], profileID: String) {
        let matching = sessions.filter { session in
            let sessionProfileID = session.profileBadge?.profileID ?? AccountProfileID.builtInDefault
            return sessionProfileID == profileID
        }
        let ordered = matching.sorted { lhs, rhs in
            if lhs.isLive != rhs.isLive { return lhs.isLive }
            if lhs.status != rhs.status {
                if lhs.status == .needsYou { return true }
                if rhs.status == .needsYou { return false }
            }
            return (lhs.lastActivity ?? "") > (rhs.lastActivity ?? "")
        }
        totalCount = ordered.count
        visible = Array(ordered.prefix(Self.visibleLimit))
        overflowCount = max(0, ordered.count - Self.visibleLimit)
    }
}

// MARK: - Settings presentation (read-only)

/// Read-only presentation of `profile_settings_response` (ADR 0051 A3, #1789).
/// All paths are already replaced with `<path>` by the hub; shown here as plain words.
public struct RemiProfileSettingsPresentation: Sendable, Equatable {
    public struct AgentExpectation: Sendable, Equatable, Identifiable {
        public var id: String { harness }
        public let harness: String
        public let agent: String
        /// Nil when the expectation is unknown to this build (ADR 0051 A8).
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
        public var isEmpty: Bool { allow.isEmpty && ask.isEmpty && deny.isEmpty && hookCounts.isEmpty }
    }

    public struct CodexRules: Sendable, Equatable {
        public let approvalPolicy: String?
        public let sandboxMode: String?
        public let modelProvider: String?
        public var isEmpty: Bool { approvalPolicy == nil && sandboxMode == nil && modelProvider == nil }
    }

    public let profileID: String
    public let isBuiltInDefault: Bool
    public let defaultHarness: String
    public let harnesses: [AgentExpectation]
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
    public let rulesNote: String?

    public init(settings: ProfileSettingsResponseMessage, machineName: String) {
        let host = HubText.oneLine(machineName, limit: 80)
        profileID = settings.profileId
        isBuiltInDefault = settings.profileId == AccountProfileID.builtInDefault
        defaultHarness = settings.defaultHarness.map(HarnessLabel.name) ?? "None"
        harnesses = settings.harnesses.map { item in
            let expectation: String?
            switch item.expects.known {
            case .subscription?: expectation = "Expects a subscription"
            case .apiKey?: expectation = "Expects an API key"
            case nil: expectation = nil
            }
            return AgentExpectation(harness: item.harness, agent: HarnessLabel.name(item.harness), expectation: expectation)
        }
        arguments = settings.args.map { Self.formatValue($0, host: host) }
        if settings.envCount == 0 {
            environmentText = "None"
        } else {
            environmentText = "\(settings.envCount) environment variable\(settings.envCount == 1 ? "" : "s")"
        }
        if settings.folderCount == 0 {
            foldersText = "None"
        } else {
            foldersText = "\(settings.folderCount) folder\(settings.folderCount == 1 ? "" : "s") on \(host)"
        }
        machineDefaultText = settings.isMachineDefault ? "This machine's default" : "Not the machine's default"
        visibilityText = settings.visible ? "Shown on devices" : "Hidden from devices"
        selectabilityText = settings.selectable
            ? "Devices can start sessions"
            : RemiProfileRowPresentation.notSelectableNote

        if let rules = settings.rules {
            if let claude = rules.claude {
                let hooks = claude.hookCounts.keys.sorted().map { HookCount(event: HubText.oneLine($0, limit: 64), count: claude.hookCounts[$0] ?? 0) }
                claudeRules = ClaudeRules(
                    allow: claude.allow.map { Self.formatValue($0, host: host) },
                    ask: claude.ask.map { Self.formatValue($0, host: host) },
                    deny: claude.deny.map { Self.formatValue($0, host: host) },
                    hookCounts: hooks
                )
            } else {
                claudeRules = nil
            }
            if let codex = rules.codex {
                codexRules = CodexRules(
                    approvalPolicy: codex.approvalPolicy.map { Self.formatValue($0, host: host) },
                    sandboxMode: codex.sandboxMode.map { Self.formatValue($0, host: host) },
                    modelProvider: codex.modelProvider.map { Self.formatValue($0, host: host) }
                )
            } else {
                codexRules = nil
            }
        } else {
            claudeRules = nil
            codexRules = nil
        }

        if let rulesError = settings.rulesError {
            claudeRulesError = rulesError.claude.map(Self.rulesErrorMessage)
            codexRulesError = rulesError.codex.map(Self.rulesErrorMessage)
        } else {
            claudeRulesError = nil
            codexRulesError = nil
        }

        rulesTruncatedNote = settings.rulesTruncated == true
            ? "Showing the first rules only."
            : nil

        let hasAnyRules = claudeRules != nil || codexRules != nil || claudeRulesError != nil || codexRulesError != nil
        rulesNote = hasAnyRules ? "Project and organization settings on \(host) can also apply." : nil
    }

    private static func formatValue(_ raw: String, host: String) -> String {
        HubText.oneLine(raw, limit: 512).replacingOccurrences(of: "<path>", with: "a path on \(host)")
    }

    private static func rulesErrorMessage(_ problem: OpenWireName<ProfileRulesProblem>) -> String {
        switch problem.known {
        case .invalid?: "The settings file has an error"
        case .missing?: "There is no settings file"
        case nil: "Could not read the settings file"
        }
    }
}

// MARK: - Profile manager model

/// Drives the Profiles list, Check, read-only settings and guides for one machine (#1789).
@MainActor
@Observable
public final class RemiProfileManagerModel {
    public enum CapabilityState: Sendable, Equatable {
        case offline
        case supported
        /// Older hub: has `session_profiles` only, not `profile_status`.
        case legacyListOnly(message: String)
        /// Hub lacks both `profile_status` and `session_profiles`.
        case unsupported(message: String)
    }

    public enum CheckNote: Sendable, Equatable {
        /// The hub returned its earlier result inside its check interval.
        case earlierResult(Date?)
        case failed(String)
        case removed
    }

    public let machineID: String
    public let store: MachineStore
    public var selectedProfileID: String?
    public var activeGuide: RemiProfileGuideModel.Kind?
    public private(set) var loadingList = false
    public private(set) var listError: String?
    public private(set) var listGuideSteps: [ProfileGuideStep] = []
    public private(set) var fallbackProfiles: [AccountProfileOffer] = []
    public private(set) var loadingSettings: Set<String> = []
    public private(set) var settingsErrors: [String: String] = [:]
    public private(set) var checkNotesByProfile: [String: CheckNote] = [:]
    public private(set) var loginGuidesByProfile: [String: [ProfileGuideStep]] = [:]

    @ObservationIgnored private var listRequestID: String?
    @ObservationIgnored private var listGuideRequestID: String?
    @ObservationIgnored private var settingsRequests: [String: String] = [:]
    @ObservationIgnored private var loginGuideRequests: [String: String] = [:]
    @ObservationIgnored private var loginGuideHarnessesByProfile: [String: [String]] = [:]
    @ObservationIgnored private var loginGuideRequestHarnesses: [String: [String]] = [:]
    @ObservationIgnored private var observedRoute: AccountProfileRoute?

    public init(store: MachineStore, machineID: String) {
        self.store = store
        self.machineID = machineID
        observedRoute = store.profileStatusSupport(machineID: machineID).route
    }

    public var machineName: String {
        HubText.oneLine(store.machine(withIdentifier: machineID)?.displayName ?? "this machine", limit: 80)
    }

    public var capability: CapabilityState {
        switch store.profileStatusSupport(machineID: machineID) {
        case .capable:
            return .supported
        case .unavailable:
            return .offline
        case .incapable(let message):
            switch store.accountProfileSupport(machineID: machineID) {
            case .capable: return .legacyListOnly(message: message)
            case .incapable(let legacyMessage): return .unsupported(message: legacyMessage.isEmpty ? message : legacyMessage)
            case .unavailable: return .offline
            }
        }
    }

    public var isOffline: Bool { capability == .offline }
    public var activeRoute: AccountProfileRoute? { store.profileStatusSupport(machineID: machineID).route }

    public var knownStatus: KnownProfileStatus? {
        store.lastKnownProfileStatus(machineID: machineID)
    }

    public var entries: [ProfileStatusEntry] {
        knownStatus?.profiles ?? []
    }

    public func isCurrent(_ profileID: String) -> Bool {
        store.isProfileStatusCurrent(machineID: machineID, profileID: profileID)
    }

    public func isChecking(_ profileID: String) -> Bool {
        store.isCheckingProfile(machineID: machineID, profileID: profileID)
    }

    /// Check follows the hub: enabled whenever online and not already running on the hub.
    public func canCheck(_ profileID: String) -> Bool {
        guard capability == .supported, profileID != AccountProfileID.builtInDefault else { return false }
        return !isChecking(profileID)
    }

    public func entry(for profileID: String) -> ProfileStatusEntry? {
        entries.first { $0.id == profileID }
    }

    public func knownSettings(for profileID: String) -> ProfileSettingsResponseMessage? {
        store.lastKnownProfileSettings(machineID: machineID, profileID: profileID)?.settings
    }

    /// Reconciles retained in-memory state when the machine is forgotten, reconnects on a new route,
    /// or drops profiles from its latest list (#1789 review points 4 and 10).
    public func reconcileStoreState() {
        guard store.machine(withIdentifier: machineID) != nil else {
            clearAllState()
            return
        }
        let route = activeRoute
        if route != observedRoute {
            observedRoute = route
            // Clear connection-scoped check notes and in-flight tracking when the connection changes.
            checkNotesByProfile.removeAll()
            loadingList = false
            listRequestID = nil
            listGuideRequestID = nil
            settingsRequests.removeAll()
            loadingSettings.removeAll()
            loginGuideRequests.removeAll()
            loginGuideRequestHarnesses.removeAll()
        }
        let validIDs = Set(entries.map(\.id))
        if !validIDs.isEmpty || knownStatus == nil {
            purgeState(notIn: validIDs)
        }
    }

    private func clearAllState() {
        selectedProfileID = nil
        activeGuide = nil
        loadingList = false
        listError = nil
        listGuideSteps = []
        fallbackProfiles = []
        loadingSettings.removeAll()
        settingsErrors.removeAll()
        checkNotesByProfile.removeAll()
        loginGuidesByProfile.removeAll()
        listRequestID = nil
        listGuideRequestID = nil
        settingsRequests.removeAll()
        loginGuideRequests.removeAll()
        loginGuideHarnessesByProfile.removeAll()
        loginGuideRequestHarnesses.removeAll()
        observedRoute = nil
    }

    private func purgeState(notIn validIDs: Set<String>) {
        settingsErrors = settingsErrors.filter { validIDs.contains($0.key) }
        checkNotesByProfile = checkNotesByProfile.filter { validIDs.contains($0.key) }
        loginGuidesByProfile = loginGuidesByProfile.filter { validIDs.contains($0.key) }
        loadingSettings = loadingSettings.filter { validIDs.contains($0) }
        settingsRequests = settingsRequests.filter { validIDs.contains($0.key) }
        loginGuideRequests = loginGuideRequests.filter { validIDs.contains($0.key) }
        loginGuideHarnessesByProfile = loginGuideHarnessesByProfile.filter { validIDs.contains($0.key) }
        loginGuideRequestHarnesses = loginGuideRequestHarnesses.filter { validIDs.contains($0.key) }
        if let selected = selectedProfileID, !validIDs.contains(selected) {
            selectedProfileID = nil
        }
        if let guide = activeGuide {
            switch guide {
            case .signIn(let id, _), .rename(let id, _), .remove(let id, _):
                if !validIDs.contains(id) { activeGuide = nil }
            case .add, .list:
                break
            }
        }
    }

    /// Refreshes the profiles list (and the `list` command guide when supported).
    public func load(force: Bool = false) {
        reconcileStoreState()
        if !force, loadingList { return }
        switch capability {
        case .supported:
            loadingList = true
            listError = nil
            let gate = AccountProfileReplyGate<ProfileStatusOutcome>()
            guard let ticket = store.requestProfileStatus(machineID: machineID, onResult: gate.deliver) else {
                loadingList = false
                return
            }
            listRequestID = ticket.requestID
            gate.install { [weak self, id = ticket.requestID] in self?.receiveList($0, requestID: id) }
            loadListGuideIfNeeded(force: force)
        case .legacyListOnly:
            loadingList = true
            listError = nil
            let gate = AccountProfileReplyGate<AccountProfileLookupOutcome>()
            guard let ticket = store.requestAccountProfiles(machineID: machineID, directory: nil, onResult: gate.deliver) else {
                loadingList = false
                return
            }
            listRequestID = ticket.requestID
            gate.install { [weak self, id = ticket.requestID] in self?.receiveFallback($0, requestID: id) }
        case .offline, .unsupported:
            listRequestID = nil
            loadingList = false
        }
    }

    /// Re-runs the effective-login check for one profile. Non-blocking (up to 130 seconds).
    public func check(profileID: String) {
        reconcileStoreState()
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
        reconcileStoreState()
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
        let neededHarnesses = entry.harnesses
            .filter { RemiProfileSignInKind($0.signIn).needsAction }
            .map(\.harness)
        guard !neededHarnesses.isEmpty else {
            loginGuidesByProfile[entry.id] = nil
            loginGuideHarnessesByProfile[entry.id] = nil
            loginGuideRequests[entry.id] = nil
            loginGuideRequestHarnesses[entry.id] = nil
            return
        }
        // Reuse cached or in-flight commands only while the exact agents needing action match.
        if loginGuideHarnessesByProfile[entry.id] == neededHarnesses, loginGuidesByProfile[entry.id] != nil {
            return
        }
        if loginGuideRequestHarnesses[entry.id] == neededHarnesses, loginGuideRequests[entry.id] != nil {
            return
        }
        loginGuidesByProfile[entry.id] = nil
        loginGuideHarnessesByProfile[entry.id] = nil
        let gate = AccountProfileReplyGate<ProfileGuideOutcome>()
        guard let ticket = store.requestProfileGuide(machineID: machineID, guide: .login(id: entry.id), onResult: gate.deliver) else { return }
        loginGuideRequests[entry.id] = ticket.requestID
        loginGuideRequestHarnesses[entry.id] = neededHarnesses
        gate.install { [weak self, id = ticket.requestID, profileID = entry.id, expectedHarnesses = neededHarnesses] in
            guard let self, self.loginGuideRequests[profileID] == id,
                  self.loginGuideRequestHarnesses[profileID] == expectedHarnesses else { return }
            self.loginGuideRequests[profileID] = nil
            self.loginGuideRequestHarnesses[profileID] = nil
            if case .answered(let steps) = $0 {
                let filtered = expectedHarnesses.flatMap { ProfileGuideStep.steps(forHarness: $0, in: steps) }
                self.loginGuidesByProfile[profileID] = filtered.isEmpty ? steps : filtered
                self.loginGuideHarnessesByProfile[profileID] = expectedHarnesses
            }
        }
    }

    private func receiveList(_ outcome: ProfileStatusOutcome, requestID: String) {
        guard listRequestID == requestID else { return }
        listRequestID = nil
        loadingList = false
        switch outcome {
        case .answered:
            listError = nil
            reconcileStoreState()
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
            } else {
                checkNotesByProfile[profileID] = nil
            }
            loadLoginGuideIfNeeded(for: result.entry)
        case .refused(let refusal):
            if refusal.known == .unknownProfile {
                reconcileStoreState()
                checkNotesByProfile[profileID] = .removed
            } else {
                checkNotesByProfile[profileID] = .failed(refusal.text)
            }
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
                reconcileStoreState()
                checkNotesByProfile[profileID] = .removed
            } else {
                settingsErrors[profileID] = refusal.text
            }
        case .failed(let failure):
            settingsErrors[profileID] = failure.message
        }
    }
}
