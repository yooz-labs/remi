import Foundation
import RemiKit
import RemiPush

public enum RemiQuestionState: Sendable, Equatable {
    case pending
    case sending
    case answered(String)
    case resolvedElsewhere(RemiResolutionSource?)
    case stale
}

public enum RemiQuestionKind: Sendable, Equatable {
    case generic
    case permission
    case multipleChoice
    case askUser
    case planApproval

    public init(wireValue: String?) {
        switch wireValue {
        case "permission": self = .permission
        case "multi_question": self = .askUser
        case "plan_approval": self = .planApproval
        default: self = .generic
        }
    }

    public func optionRole(isYes: Bool, isNo: Bool) -> RemiQuestionOptionRole {
        guard self != .generic else { return .neutral }
        if isYes { return .allow }
        if isNo { return .deny }
        return .neutral
    }
}

public enum RemiResolutionSource: Sendable, Equatable {
    case phone
    case lockscreen
    case terminal
    case harness
    case timeout
}

public enum RemiAnswerPath: Sendable, Equatable {
    case structured
    case keystroke
    case none
}

public enum RemiQuestionOptionRole: Sendable, Equatable {
    case allow
    case deny
    case neutral
}

public struct RemiQuestionOption: Identifiable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let detail: String?
    public let role: RemiQuestionOptionRole
    public let grantsForSession: Bool
    public let isRecommended: Bool

    public init(id: String, label: String, detail: String? = nil, role: RemiQuestionOptionRole = .neutral, grantsForSession: Bool = false, isRecommended: Bool = false) {
        self.id = id
        self.label = label
        self.detail = detail
        self.role = role
        self.grantsForSession = grantsForSession
        self.isRecommended = isRecommended
    }
}

public struct RemiQuestionStep: Identifiable, Sendable, Equatable {
    public let id: String
    public let header: String?
    public let text: String
    public let allowsMultipleSelection: Bool
    public let allowsFreeText: Bool
    public let options: [RemiQuestionOption]

    public init(id: String, header: String? = nil, text: String, allowsMultipleSelection: Bool = false, allowsFreeText: Bool = true, options: [RemiQuestionOption]) {
        self.id = id
        self.header = header
        self.text = text
        self.allowsMultipleSelection = allowsMultipleSelection
        self.allowsFreeText = allowsFreeText && !allowsMultipleSelection
        self.options = options
    }
}

public struct RemiQuestionStepSelection: Sendable, Equatable {
    public let stepID: String
    public let optionIDs: [String]
    public let text: String?

    public init(stepID: String, optionIDs: [String], text: String? = nil) {
        self.stepID = stepID
        self.optionIDs = optionIDs
        self.text = text
    }
}

public enum RemiQuestionForm {
    public static let freeTextLimit = 2_000

    public static func isComplete(
        steps: [RemiQuestionStep],
        selections: [RemiQuestionStepSelection]
    ) -> Bool {
        let selectionByStep = Dictionary(uniqueKeysWithValues: selections.map { ($0.stepID, $0) })
        return steps.allSatisfy { step in
            guard let selection = selectionByStep[step.id] else { return false }
            if step.allowsMultipleSelection {
                return !selection.optionIDs.isEmpty && selection.text == nil
            }
            let text = selection.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard text.count <= freeTextLimit else { return false }
            return (selection.optionIDs.count == 1 && text.isEmpty)
                || (selection.optionIDs.isEmpty && !text.isEmpty)
        }
    }
}

public struct RemiQuestionCardModel: Identifiable, Sendable, Equatable {
    public let id: String
    public let questionID: String
    public let kind: RemiQuestionKind
    public let text: String
    public let detail: String?
    public let machineID: String
    /// Authenticated machine identity, distinct from the route ID until #1532 groups routes.
    public let machineIdentityID: String?
    public let machineName: String
    public let sessionID: String
    public let sessionName: String
    public let agentID: String?
    public let options: [RemiQuestionOption]
    public let steps: [RemiQuestionStep]
    public let terminalOnly: Bool
    public let answerPath: RemiAnswerPath?
    public let state: RemiQuestionState

    public init(id: String, questionID: String? = nil, kind: RemiQuestionKind, text: String, detail: String? = nil, machineID: String? = nil, machineIdentityID: String? = nil, machineName: String, sessionID: String, sessionName: String, agentID: String? = nil, options: [RemiQuestionOption] = [], steps: [RemiQuestionStep] = [], terminalOnly: Bool = false, answerPath: RemiAnswerPath? = nil, state: RemiQuestionState = .pending) {
        self.id = id
        self.questionID = questionID ?? id
        self.kind = kind
        // Text another party chose is escaped here, once, where the display models are built
        // (AGENTS.md, "Escape text another party chose"). Identifiers stay raw.
        self.text = PushDisplayText.escape(text)
        self.detail = detail.map(PushDisplayText.escape)
        self.machineID = machineID ?? machineName
        self.machineIdentityID = machineIdentityID
        self.machineName = PushDisplayText.escape(machineName)
        self.sessionID = sessionID
        self.sessionName = PushDisplayText.escape(sessionName)
        self.agentID = agentID
        self.options = options
        self.steps = steps
        self.terminalOnly = terminalOnly
        self.answerPath = answerPath
        self.state = state
    }

    public static func identity(machineID: String, sessionID: String, questionID: String) -> String {
        "\(machineID)|\(sessionID)|\(questionID)"
    }
}

public enum RemiSessionStatus: Sendable, Equatable { case needsYou, working, idle, connecting, offline }

public struct RemiSessionSummary: Identifiable, Sendable, Equatable {
    public let id: String
    public let machineID: String
    /// Authenticated machine identity, distinct from the route ID until #1532 groups routes.
    public let machineIdentityID: String?
    public let machineName: String
    public let name: String
    public let harness: String
    public let project: String
    public let projectPath: String
    public let lastActivity: String?
    public let status: RemiSessionStatus
    public let lastMessage: String?
    public let openQuestionCount: Int
    public let isLive: Bool
    public let canTerminate: Bool
    public let canResume: Bool
    public let isResuming: Bool
    public let resumeIdentity: String?
    public let resumeError: String?
    /// The session's profile as its machine evidences it (#1788); nil hides all profile UI.
    public let profileBadge: RemiSessionProfileBadge?
    /// Model and optional effort reported by the session (ADR 0056); nil shows "Model unreported" in details.
    public let controls: SessionControls?
    /// The session's wait for a usage reset, or its profile near the limit (#1790); nil says nothing.
    public let usage: SessionUsageSignal?
    /// Whether the native store can send chat for this session on its current route.
    public let acceptsTypedChat: Bool
    /// The message box of a session reached through the composer contract (ADR 0053). Nil for an older
    /// daemon or hub, whose box follows from the fields below.
    public let composer: ComposerPresentation?
    /// Explicit wire chat mode when the host provided one; nil for older daemons.
    public let chatMode: SessionChatMode?
    public let structuredChat: StructuredChatComposerState?
    public let composerTransportID: UUID?
    /// On the older path: the draft has an image that this path cannot send (`ImageAttachmentState.holdsText`).
    public let imageHoldsText: Bool
    /// The session as a delegated worker (M2): badge and Take over control; nil otherwise.
    public let subagent: RemiSubagentPresentation?
    /// A worker of this session needs a look (M2); nil when none does.
    public let subagentAttention: RemiSubagentAttentionPresentation?

    /// A live session with a text field: the Board's composer keys and focus order.
    public var hasComposer: Bool { isLive && (composer?.showsField ?? acceptsTypedChat) }

    public init(id: String, machineID: String? = nil, machineIdentityID: String? = nil, machineName: String, name: String, harness: String, project: String, projectPath: String? = nil, lastActivity: String? = nil, status: RemiSessionStatus, lastMessage: String? = nil, openQuestionCount: Int = 0, isLive: Bool? = nil, canTerminate: Bool = false, canResume: Bool = false, isResuming: Bool = false, resumeIdentity: String? = nil, resumeError: String? = nil, profileBadge: RemiSessionProfileBadge? = nil, controls: SessionControls? = nil, usage: SessionUsageSignal? = nil, acceptsTypedChat: Bool = true, composer: ComposerPresentation? = nil, chatMode: SessionChatMode? = nil, structuredChat: StructuredChatComposerState? = nil, composerTransportID: UUID? = nil, imageHoldsText: Bool = false, subagent: RemiSubagentPresentation? = nil, subagentAttention: RemiSubagentAttentionPresentation? = nil) {
        self.profileBadge = profileBadge
        self.controls = controls
        self.usage = usage
        self.subagent = subagent
        self.subagentAttention = subagentAttention
        self.acceptsTypedChat = acceptsTypedChat
        self.composer = composer
        self.chatMode = chatMode
        self.structuredChat = structuredChat
        self.composerTransportID = composerTransportID
        self.imageHoldsText = imageHoldsText && composer == nil
        self.id = id
        self.machineID = machineID ?? machineName
        self.machineIdentityID = machineIdentityID
        // Escaped once, here; ids and `projectPath` (used to start a session and to copy)
        // stay raw. See the question card model.
        self.machineName = PushDisplayText.escape(machineName)
        self.name = PushDisplayText.escape(name)
        self.harness = PushDisplayText.escape(harness)
        self.project = PushDisplayText.escape(project)
        self.projectPath = projectPath ?? project
        self.lastActivity = lastActivity
        self.status = status
        self.lastMessage = lastMessage.map(PushDisplayText.escape)
        self.openQuestionCount = openQuestionCount
        self.isLive = isLive ?? (status != .offline)
        self.canTerminate = canTerminate
        self.canResume = canResume
        self.isResuming = isResuming
        self.resumeIdentity = resumeIdentity
        self.resumeError = resumeError.map(PushDisplayText.escape)
    }
}

/// What a session shows of its profile (ADR 0051 A5, A14), from `SessionProfileEvidence`.
/// One presentation for every row, tile and header on iPhone, iPad and Mac. Text only: a
/// profile never gets a color, because the one accent means "needs you".
public struct RemiSessionProfileBadge: Sendable, Equatable {
    /// The profile's id (`"default"` for the built-in default), for session-list filtering (#1789).
    public let profileID: String
    /// The profile's escaped display label (without "(removed)").
    public let label: String
    /// Whether the session's machine shares a profile other than the default.
    public let sharesNondefault: Bool
    /// True when the machine marked this session's profile as removed.
    public let isRemoved: Bool
    /// The row and Board tile badge; nil while the machine shares only the default (Q3).
    public let rowText: String?
    /// The session header's text: the label, or "Default sign-in".
    public let headerText: String
    /// "Profile Work", or "Profile Work, removed".
    public let accessibilityLabel: String
    /// The A5 note when the profile's settings changed after the session started.
    public let changedNote: String?

    /// Nil when the machine lacks `session_profiles`: no profile UI on session surfaces.
    public init?(evidence: SessionProfileEvidence) {
        guard evidence.capable else { return nil }
        let label: String
        let removed: Bool
        if let profile = evidence.profile {
            profileID = profile.id
            let safe = ProfileLabelPrivacy.sanitized(label: profile.label, id: profile.id)
            label = Self.oneLine(safe)
            removed = profile.state == .removed
            changedNote = profile.state == .changed ? AccountProfileCopy.changedNote : nil
        } else {
            // A census entry without a ref is the default or a hidden profile; neither is named.
            profileID = AccountProfileID.builtInDefault
            label = AccountProfileCopy.defaultSignIn
            removed = false
            changedNote = nil
        }
        self.label = label
        isRemoved = removed
        sharesNondefault = evidence.sharesNondefault
        let shown = removed ? "\(label) (removed)" : label
        headerText = shown
        rowText = evidence.sharesNondefault ? shown : nil
        accessibilityLabel = removed ? "Profile \(label), removed" : "Profile \(label)"
    }

    /// Escaped for display, newlines and tabs included, since a badge is one line.
    public static func oneLine(_ text: String) -> String {
        RemiDisplayText.escape(text)
            .replacingOccurrences(of: "\n", with: "\\u000A")
            .replacingOccurrences(of: "\t", with: "\\u0009")
    }
}

public enum RemiMachineReachability: Sendable, Equatable { case connected, connecting, unreachable, waitingForApproval }
public enum RemiTransport: String, Sendable, Equatable {
    case local, direct, relay
    /// A separately saved secure (WSS) entry (#1641): only `wss://`, with normal OS certificate checks.
    case secure

    /// How a phone machine row labels its entry. A secure entry is never shown as plain direct.
    public static func of(_ machine: MachineState) -> RemiTransport {
        if machine.isSecureProfile { return .secure }
        if machine.endpoint.relayPin != nil { return .relay }
        return machine.endpoint.host == "127.0.0.1" ? .local : .direct
    }

    /// The short label a machine row shows.
    public var badgeTitle: String {
        self == .secure ? "Secure (WSS)" : rawValue.uppercased()
    }
}

public struct RemiMachineSummary: Identifiable, Sendable, Equatable {
    public let id: String
    /// Authenticated machine identity, if the daemon supplied a descriptor.
    public let machineIdentityID: String?
    public let name: String
    public let address: String
    public let reachability: RemiMachineReachability
    public let transport: RemiTransport
    public let sessionCount: Int
    public let openQuestionCount: Int
    /// Whether the machine's current connection has delivered its session list (not still at greeting).
    public let hasCurrentSessionList: Bool

    public init(
        id: String,
        machineIdentityID: String? = nil,
        name: String,
        address: String,
        reachability: RemiMachineReachability,
        transport: RemiTransport,
        sessionCount: Int,
        openQuestionCount: Int = 0,
        hasCurrentSessionList: Bool = true
    ) {
        self.id = id
        self.machineIdentityID = machineIdentityID
        // Escaped once, here: a machine names itself.
        self.name = PushDisplayText.escape(name)
        self.address = PushDisplayText.escape(address)
        self.reachability = reachability
        self.transport = transport
        self.sessionCount = sessionCount
        self.openQuestionCount = openQuestionCount
        self.hasCurrentSessionList = hasCurrentSessionList
    }
}

/// A local delivery outcome backed by the harness-specific receipt when available.
public enum RemiOutgoingState: Sendable, Equatable, CaseIterable {
    case sending, handedOff, awaitingAgent, accepted, refused, uncertain
    case codexPending
    case codexAccepted(StructuredChatMethod)
    case codexRefused(StructuredChatRefusal)
    case codexUncertain(StructuredChatUncertainty)
    /// The composer contract (ADR 0053), the same for every harness.
    case composerPending
    case composerAccepted(ComposerDelivery)
    case composerRefused(ComposerRefusal)
    /// Refused after the draft had changed, so this row keeps the message.
    case composerUnsent(ComposerNotice, PutBackState?, imageDropped: Bool = false)
    case composerUncertain(ComposerUncertainty)
    case composerLostWhileQueued

    public static var allCases: [Self] {
        [.sending, .handedOff, .awaitingAgent, .accepted, .refused, .uncertain, .codexPending,
         .codexAccepted(.start), .codexAccepted(.steer), .codexRefused(.promptUp), .codexUncertain(.deliveryUnknown),
         .composerPending, .composerAccepted(.started), .composerAccepted(.steered), .composerAccepted(.ptySubmitted),
         .composerAccepted(.queued), .composerRefused(.queueExpired),
         .composerUnsent(.refused(.busy), .offered), .composerUnsent(.refused(.busy), .offered, imageDropped: true),
         .composerUnsent(.refused(.busy), .draftInTheWay),
         .composerUnsent(.deviceKeyUnproven, nil), .composerUncertain(.partialInput),
         .composerLostWhileQueued]
    }

    var confirmsAcceptance: Bool {
        switch self {
        case .accepted, .codexAccepted: true
        case .composerAccepted(let delivery): delivery == .started || delivery == .steered
        default: false
        }
    }

    var isStructured: Bool {
        switch self {
        case .sending, .handedOff, .awaitingAgent, .accepted, .refused, .uncertain: false
        default: true
        }
    }
    public static let retentionNotice = "Available while Remi is running; copy before closing."

    public init(delivery: OutgoingMessage.Delivery, awaitsAcceptance: Bool = false) {
        self = switch delivery {
        case .sending: .sending
        // A daemon that lists chat_acceptance is expected to report Claude's answer, so the
        // unconfirmed message is in progress, not a warning. Without it, or after the wait, the
        // warning copy stays (#1818).
        case .handedOff: awaitsAcceptance ? .awaitingAgent : .handedOff
        case .accepted: .accepted
        case .refused: .refused
        case .uncertain: .uncertain
        case .structuredPending: .codexPending
        case .structured(.accepted(let method, _)): .codexAccepted(method)
        case .structured(.refused(let code)): .codexRefused(code)
        case .structured(.uncertain(let code)): .codexUncertain(code)
        case .composerPending: .composerPending
        case .composer(.accepted(let delivery, _)): .composerAccepted(delivery)
        case .composer(.refused(let code)): .composerRefused(code)
        case .composer(.uncertain(let code)): .composerUncertain(code)
        case .composerLostWhileQueued: .composerLostWhileQueued
        case .notSent(let notice): .composerUnsent(notice, nil)
        }
    }

    public init(message: OutgoingMessage, putBack: PutBackState? = nil) {
        let imageDropped = message.unsent?.image == .dropped
        switch message.delivery {
        case .composer(.refused(let code)) where putBack != nil:
            self = .composerUnsent(.refused(code), putBack, imageDropped: imageDropped)
            return
        case .notSent(let notice):
            self = .composerUnsent(notice, putBack, imageDropped: imageDropped)
            return
        default: break
        }
        self.init(delivery: message.delivery, awaitsAcceptance: message.awaitsAcceptance)
    }

    /// What the person can do with a message that this row keeps. Nil when it keeps none.
    var putBack: PutBackState? {
        if case .composerUnsent(_, let putBack, _) = self { return putBack }
        return nil
    }

    var imageDropped: Bool {
        if case .composerUnsent(_, _, true) = self { return true }
        return false
    }

    public var title: String {
        switch self {
        case .sending: "Sending"
        case .handedOff: "Handed to connection"
        case .awaitingAgent: "Sending to agent"
        case .accepted: "Accepted by agent"
        case .refused: "Message refused"
        case .uncertain: "Delivery uncertain"
        case .codexPending: "Submitting to Codex"
        case .codexAccepted(let method): "Codex accepted (\(method.rawValue))"
        case .codexRefused: "Codex message refused"
        case .codexUncertain: "Codex delivery uncertain"
        case .composerPending: "Sending"
        case .composerAccepted(.started): "Taken by the agent"
        case .composerAccepted(.steered): "Added to the running turn"
        case .composerAccepted(.ptySubmitted): "Typed into the terminal"
        case .composerAccepted(.queued): "Queued"
        case .composerRefused, .composerUnsent: "Message not delivered"
        case .composerUncertain, .composerLostWhileQueued: "Delivery uncertain"
        }
    }

    public var guidance: String {
        switch self {
        case .sending: "Waiting for the connection."
        case .handedOff: "Agent acceptance is unconfirmed. Check the session before sending again."
        case .awaitingAgent: "Waiting for Claude to confirm it took the message."
        case .accepted: "Claude confirmed it took this message."
        case .refused: "The daemon refused this input. Inspect the terminal or waiting prompt before sending again."
        case .uncertain: "Some or all input may have arrived. Inspect the terminal and conversation before sending again."
        case .codexPending: "Waiting for a Codex submission result."
        case .codexAccepted: "Codex acknowledged the submission. The turn may still be running."
        case .codexRefused(let code):
            switch code {
            case .promptUp: "Answer the waiting prompt before sending a new message."
            case .bindingChanged: "The Codex thread changed before submission."
            case .busy: "Codex was busy with another submission."
            default: "No turn was submitted (\(code.rawValue))."
            }
        case .codexUncertain: "This message may have reached Codex. Check the conversation before sending new input."
        case .composerPending: "Waiting for the machine to answer."
        case .composerAccepted(.started): "A turn started with this message."
        case .composerAccepted(.steered): "The agent takes this message into the turn that is running."
        case .composerAccepted(.ptySubmitted): "The text and its Enter were typed. The agent has not confirmed them yet."
        case .composerAccepted(.queued): ComposerCopy.queued
        case .composerRefused(let code): ComposerCopy.sentence(code)
        case .composerUnsent(let notice, _, _): notice.sentence
        case .composerUncertain(let code): ComposerCopy.sentence(code)
        case .composerLostWhileQueued: ComposerCopy.lostWhileQueued
        }
    }
}

extension RemiTranscriptEntry {
    /// A message you sent, as the conversation draws it. One that the agent confirmed is an ordinary
    /// sent bubble (#1818, ADR 0053); every other state is pending, with what is known about it.
    /// `putBack` is `MachineStore.putBackState(of:)`: a row may offer its refused message back.
    public init(outgoing message: OutgoingMessage, putBack: PutBackState? = nil) {
        let confirmed = switch message.delivery {
        case .accepted, .composer(.accepted(.started, _)), .composer(.accepted(.steered, _)): true
        default: false
        }
        self = confirmed
            ? .user(id: message.presentationID, text: message.content)
            : .pending(id: message.presentationID, text: message.content,
                       state: RemiOutgoingState(message: message, putBack: putBack))
    }
}

public enum RemiTranscriptEntry: Identifiable, Sendable, Equatable {
    case user(id: String, text: String)
    case pending(id: String, text: String, state: RemiOutgoingState)
    case agent(id: String, text: String)
    /// A `user` row the delegating parent agent sent a worker (M2), never a person's message.
    case delegated(id: String, text: String, attribution: RemiInputAttribution)
    case tool(id: String, name: String, summary: String)
    case error(id: String, text: String)

    public var id: String {
        switch self {
        case .user(let id, _), .pending(let id, _, _), .agent(let id, _), .tool(let id, _, _), .error(let id, _),
             .delegated(let id, _, _): id
        }
    }

    public var searchableText: String {
        switch self {
        case .user(_, let text), .pending(_, let text, _), .agent(_, let text), .error(_, let text),
             .delegated(_, let text, _):
            text
        case .tool(_, let name, let summary):
            "\(name)\n\(summary)"
        }
    }

    public var copyText: String {
        switch self {
        case .user(_, let text), .pending(_, let text, _), .agent(_, let text), .error(_, let text),
             .delegated(_, let text, _):
            text
        case .tool(_, let name, let summary):
            "\(name)\n\(summary)"
        }
    }
}

public struct RemiTranscriptReviewState: Sendable, Equatable {
    public private(set) var query = ""
    public private(set) var matchingEntryIDs: [String] = []
    public private(set) var selectedMatchIndex: Int?

    public init() {}

    public var selectedEntryID: String? {
        guard let selectedMatchIndex, matchingEntryIDs.indices.contains(selectedMatchIndex) else {
            return nil
        }
        return matchingEntryIDs[selectedMatchIndex]
    }

    public var resultPosition: Int? {
        selectedMatchIndex.map { $0 + 1 }
    }

    public mutating func update(query: String, entries: [RemiTranscriptEntry]) {
        let previousSelection = selectedEntryID
        self.query = query
        matchingEntryIDs = Self.matches(query: query, entries: entries)

        if let previousSelection,
           let preservedIndex = matchingEntryIDs.firstIndex(of: previousSelection) {
            selectedMatchIndex = preservedIndex
        } else {
            selectedMatchIndex = matchingEntryIDs.isEmpty ? nil : 0
        }
    }

    public mutating func refresh(entries: [RemiTranscriptEntry]) {
        update(query: query, entries: entries)
    }

    public mutating func selectNext() {
        guard !matchingEntryIDs.isEmpty else { return }
        selectedMatchIndex = ((selectedMatchIndex ?? -1) + 1) % matchingEntryIDs.count
    }

    public mutating func selectPrevious() {
        guard !matchingEntryIDs.isEmpty else { return }
        selectedMatchIndex = ((selectedMatchIndex ?? 0) - 1 + matchingEntryIDs.count) % matchingEntryIDs.count
    }

    public mutating func reset() {
        self = RemiTranscriptReviewState()
    }

    private static func matches(query: String, entries: [RemiTranscriptEntry]) -> [String] {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedQuery.isEmpty else { return [] }
        return entries.compactMap { entry in
            entry.searchableText.localizedCaseInsensitiveContains(trimmedQuery) ? entry.id : nil
        }
    }
}

public enum RemiTranscriptNavigation {
    public static func firstActivityID(
        entryIDs: [String],
        questionIDs: [String]
    ) -> String? {
        entryIDs.first ?? questionIDs.first
    }

    public static func latestActivityID(
        entryIDs: [String],
        questionIDs: [String]
    ) -> String? {
        latestActivityID(lastEntryID: entryIDs.last, lastQuestionID: questionIDs.last)
    }

    public static func latestActivityID(lastEntryID: String?, lastQuestionID: String?) -> String? {
        lastQuestionID ?? lastEntryID
    }
}

public struct RemiConversationReviewSnapshot: Sendable, Equatable {
    public var reviewState: RemiTranscriptReviewState
    public var visibleEntryID: String?
    public var isSearchPresented: Bool

    public init(
        reviewState: RemiTranscriptReviewState = RemiTranscriptReviewState(),
        visibleEntryID: String? = nil,
        isSearchPresented: Bool = false
    ) {
        self.reviewState = reviewState
        self.visibleEntryID = visibleEntryID
        self.isSearchPresented = isSearchPresented
    }
}

public struct RemiConversationReviewMemory: Sendable, Equatable {
    private var snapshots: [String: RemiConversationReviewSnapshot] = [:]

    public init() {}

    public mutating func save(_ snapshot: RemiConversationReviewSnapshot, for conversationID: String) {
        snapshots[conversationID] = snapshot
    }

    public func snapshot(for conversationID: String) -> RemiConversationReviewSnapshot {
        snapshots[conversationID] ?? RemiConversationReviewSnapshot()
    }

    public mutating func reset() {
        snapshots.removeAll()
    }
}
