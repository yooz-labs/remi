import Foundation
import Observation
import RemiKit
import SwiftUI

// Profile surfaces shared by iPhone, iPad and Mac (#1788, ADR 0051 A5 and A14): the session
// header line, the new-session Profile rows, and the read-only Profiles list of a machine.
// Every label a machine chose is shown escaped, as plain text, never as Markdown.

/// The session header's profile line: the label, or "Default sign-in", with the A5 note when
/// the profile's settings changed after the session started.
public struct RemiSessionProfileHeader: View {
    private let badge: RemiSessionProfileBadge
    private let usage: RemiSessionProfileUsage?

    /// With `usage` the badge opens the usage of the profile.
    public init(badge: RemiSessionProfileBadge, usage: RemiSessionProfileUsage? = nil) {
        self.badge = badge
        self.usage = usage
    }

    private var label: some View {
        Label {
            Text(verbatim: badge.headerText)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "person.crop.square")
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(badge.accessibilityLabel)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            if let usage {
                RemiProfileUsageBadge(usage: usage) { label }
            } else {
                label
            }
            if let note = badge.changedNote {
                Text(verbatim: note)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.caption)
    }
}

/// The session details model line (ADR 0056), standing beside the profile in session details only
/// (never in lists or on the Board). Values are bounded and escaped with `RemiDisplayText`.
public struct RemiSessionModelHeader: View {
    private let controls: SessionControls?

    public init(controls: SessionControls?) {
        self.controls = controls
    }

    public static func displayText(for controls: SessionControls?) -> String {
        guard let controls else { return SessionChoicesCopy.notReported }
        let rawModel = (controls.model.label?.isEmpty == false ? controls.model.label : nil) ?? controls.model.id
        let model = boundedOneLine(rawModel)
        if let effort = controls.effort, !effort.isEmpty {
            return "\(model) · \(effortDisplay(effort))"
        }
        return model
    }

    public static func accessibilityLabel(for controls: SessionControls?) -> String {
        guard controls != nil else { return SessionChoicesCopy.notReported }
        return "Model \(displayText(for: controls))"
    }

    private static func boundedOneLine(_ text: String) -> String {
        let escaped = RemiDisplayText.escape(text)
            .replacingOccurrences(of: "\n", with: "\\u000A")
            .replacingOccurrences(of: "\t", with: "\\u0009")
        return SessionChoicesCopy.choiceText(escaped)
    }

    private static func effortDisplay(_ effort: String) -> String {
        let text = boundedOneLine(effort)
        guard let first = text.unicodeScalars.first, (0x61...0x7A).contains(first.value) else {
            return text
        }
        return String(first).uppercased() + String(text.unicodeScalars.dropFirst())
    }

    public var body: some View {
        let text = Self.displayText(for: controls)
        Label {
            Text(verbatim: text)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "slider.horizontal.3")
        }
        .font(.caption)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: Self.accessibilityLabel(for: controls)))
    }
}

/// Sign-in warning, hub-written commands and Check action for the selected profile (#1789).
struct RemiNewSessionProfileSignInWarning: View {
    @Bindable var draft: NewSessionDraft
    let issue: NewSessionProfileSignInIssue

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Label {
                Text(verbatim: issue.reasonText)
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: issue.symbol)
                    .foregroundStyle(issue.kind == .signedOut ? RemiTheme.Color.failure : RemiTheme.Color.caution)
            }
            .font(.callout)
            .accessibilityElement(children: .combine)

            ForEach(Array(draft.profileSignInGuideSteps.enumerated()), id: \.offset) { _, step in
                RemiProfileCommandStep(step)
            }

            if draft.profileSignInGuideFailed, draft.profileSignInGuideSteps.isEmpty {
                HStack(spacing: RemiTheme.Spacing.s) {
                    Text("Could not load the sign-in command.")
                        .font(.footnote)
                        .foregroundStyle(RemiTheme.Color.answerDetail)
                    retryGuideButton
                }
            }

            HStack(spacing: RemiTheme.Spacing.s) {
                checkButton
                if draft.isCheckingSelectedProfile {
                    ProgressView().controlSize(.small)
                }
            }

            if let note = draft.profileSignInCheckNote {
                Text(verbatim: note)
                    .font(.footnote)
                    .foregroundStyle(RemiTheme.Color.answerDetail)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, RemiTheme.Spacing.xxs)
    }

    @ViewBuilder private var retryGuideButton: some View {
        let button = Button("Try again") { draft.retryProfileSignInGuide() }
            .font(.footnote)
            .foregroundStyle(RemiTheme.Color.accentText)
        #if os(iOS)
        button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: RemiTheme.Size.minimumTapTarget))
        #else
        button.buttonStyle(.borderless)
        #endif
    }

    @ViewBuilder private var checkButton: some View {
        let button = Button(draft.isCheckingSelectedProfile ? "Checking…" : "Check") {
            draft.checkSelectedProfile()
        }
        .disabled(draft.isCheckingSelectedProfile)
        #if os(iOS)
        button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: RemiTheme.Size.minimumTapTarget))
        #else
        button.buttonStyle(.bordered).controlSize(.small)
        #endif
    }
}

/// What the sheet shows of a create that did not start a session: the machine's refusal
/// (escaped), or the not-sent, uncertain or route-changed copy. Each new result has a new
/// `revision`, so the sheet brings it into view and announces it (J10 finding V4).
public struct RemiProfileCreateResultPresentation: Sendable, Equatable {
    /// The scroll anchor of the result row.
    public static let anchorID = "remi-profile-create-result"

    public let text: String
    public let isUncertain: Bool
    /// What VoiceOver announces when the result arrives.
    public let announcement: String
    public let revision: Int

    @MainActor
    public init?(draft: NewSessionDraft) {
        guard let message = draft.profileCreateMessage else { return nil }
        text = RemiDisplayText.escape(message)
        isUncertain = draft.profileCreateUncertain
        announcement = "Create result: " + text
        revision = draft.profileCreateResultRevision
    }
}

/// The create result row, placed where the person sees it: the top of the iPhone and iPad
/// sheet, beside Create on the Mac.
public struct RemiProfileCreateResult: View {
    @Bindable private var draft: NewSessionDraft

    public init(draft: NewSessionDraft) { self.draft = draft }

    public var body: some View {
        if let result = RemiProfileCreateResultPresentation(draft: draft) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                Label {
                    Text(verbatim: result.text).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: result.isUncertain ? "questionmark.circle" : "exclamationmark.triangle")
                }
                .font(.callout)
                .foregroundStyle(result.isUncertain ? Color.orange : Color.red)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: result.announcement))
                if result.isUncertain {
                    acknowledgeButton
                }
            }
            .id(RemiProfileCreateResultPresentation.anchorID)
        }
    }

    @ViewBuilder private var acknowledgeButton: some View {
        let button = Button("I checked the session list", systemImage: "checkmark") {
            draft.acknowledgeUncertainCreate()
        }
        #if os(iOS)
        button.buttonStyle(RemiSmallTouchButtonStyle(minimumSize: RemiTheme.Size.minimumTapTarget))
        #else
        button.buttonStyle(.bordered).controlSize(.small)
        #endif
    }

    /// Posts the result to VoiceOver; call when `profileCreateResultRevision` changes.
    @MainActor
    public static func announce(_ draft: NewSessionDraft) {
        guard let result = RemiProfileCreateResultPresentation(draft: draft) else { return }
        AccessibilityNotification.Announcement(result.announcement).post()
    }
}

/// "How a new session picks a profile", the profiles guide section.
public struct RemiProfileGuideLink: View {
    public init() {}

    public var body: some View {
        Link(destination: AccountProfileCopy.guideURL) {
            Label(AccountProfileCopy.guideTitle, systemImage: "book")
                #if os(iOS)
                .frame(minHeight: RemiTheme.Size.minimumTapTarget, alignment: .leading)
                #endif
        }
        .font(.callout)
        .foregroundStyle(RemiTheme.Color.accentText)
        .tint(RemiTheme.Color.accentText)
    }
}

/// The read-only Profiles list of one machine: what this device may start a session in.
/// Queried live, never persisted; it does not claim to list profiles devices cannot select.
@MainActor
@Observable
public final class RemiMachineProfilesModel {
    public enum State: Sendable, Equatable {
        case offline
        case incapable(message: String)
        case loading
        case ready(SessionProfilesResponseMessage)
        case failed(message: String)
    }

    public private(set) var state: State = .offline
    @ObservationIgnored private let store: MachineStore
    @ObservationIgnored public let machineID: String
    @ObservationIgnored private var requestID: String?
    @ObservationIgnored private var route: AccountProfileRoute?

    public init(store: MachineStore, machineID: String) {
        self.store = store
        self.machineID = machineID
    }

    /// The live route this list would ask, for `onChange`.
    public var currentRoute: AccountProfileRoute? { store.accountProfileSupport(machineID: machineID).route }

    /// Loads on appear, on Retry, and when the route changes. A failure waits for Retry.
    public func load(force: Bool = false) {
        switch store.accountProfileSupport(machineID: machineID) {
        case .unavailable:
            requestID = nil
            route = nil
            state = .offline
        case .incapable(let message):
            requestID = nil
            route = nil
            state = .incapable(message: message)
        case .capable(let current):
            if !force, route == current {
                if case .failed = state { return }
                if case .loading = state { return }
                if case .ready = state { return }
            }
            route = current
            state = .loading
            let gate = AccountProfileReplyGate<AccountProfileLookupOutcome>()
            guard let ticket = store.requestAccountProfiles(machineID: machineID, directory: nil, onResult: gate.deliver)
            else {
                state = .failed(message: AccountProfileCopy.lookupFailed)
                return
            }
            requestID = ticket.requestID
            gate.install { [weak self, requestID = ticket.requestID] in self?.receive($0, requestID: requestID) }
        }
    }

    /// Only the answer to the current request counts; a superseded one is ignored.
    private func receive(_ outcome: AccountProfileLookupOutcome, requestID answered: String) {
        guard let requestID, requestID == answered else { return }
        switch outcome {
        case .response(let response):
            guard response.requestId == requestID else { return }
            self.requestID = nil
            state = .ready(response)
        case .failed(let failure):
            self.requestID = nil
            state = .failed(message: failure.message)
        }
    }
}

public struct RemiMachineProfilesView: View {
    @State private var model: RemiMachineProfilesModel

    public init(store: MachineStore, machineID: String) {
        _model = State(initialValue: RemiMachineProfilesModel(store: store, machineID: machineID))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            Text("Profiles available to start a session from this device.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            stateContent
            RemiProfileGuideLink()
        }
        .onAppear { model.load() }
        .onChange(of: model.currentRoute) { _, _ in model.load() }
    }

    @ViewBuilder private var stateContent: some View {
        switch model.state {
        case .offline:
            Text("Connect to this machine to see its profiles.")
                .fixedSize(horizontal: false, vertical: true)
        case .incapable(let message):
            Text(verbatim: message)
                .fixedSize(horizontal: false, vertical: true)
        case .loading:
            HStack(spacing: RemiTheme.Spacing.xs) {
                ProgressView().controlSize(.small)
                Text("Loading profiles…")
            }
            .accessibilityElement(children: .combine)
        case .failed(let message):
            Text(verbatim: message)
                .fixedSize(horizontal: false, vertical: true)
            retryButton
        case .ready(let response):
            if let refusal = response.refusal {
                Text(verbatim: refusal.text)
                    .fixedSize(horizontal: false, vertical: true)
                retryButton
            } else {
                Text("Status unavailable")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if !response.offersNondefaultProfile {
                    Text("Only the built-in default sign-in is offered.")
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(response.profiles) { profile in
                    RemiMachineProfileRow(profile: profile)
                }
            }
        }
    }

    private var retryButton: some View {
        Button("Try again", systemImage: "arrow.clockwise") { model.load(force: true) }
            .frame(minHeight: RemiTheme.Size.minimumTapTarget)
    }
}

private struct RemiMachineProfileRow: View {
    let profile: AccountProfileOffer

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            Text(verbatim: RemiSessionProfileBadge.oneLine(profile.label))
                .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: harnesses)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, RemiTheme.Spacing.xxxs)
        .accessibilityElement(children: .combine)
    }

    private var harnesses: String {
        let names = profile.harnesses.map { RemiSessionProfileBadge.oneLine(NewSessionDraft.harnessName($0)) }
        return names.isEmpty ? "No harness" : names.joined(separator: ", ")
    }
}
