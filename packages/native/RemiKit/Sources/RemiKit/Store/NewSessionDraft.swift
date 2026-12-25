import Foundation
import Observation

@MainActor
@Observable
public final class NewSessionDraft {
    public struct Submission: Sendable, Equatable {
        public let endpoint: MachineEndpoint
        public let directory: String
        public let harness: String
        public let arguments: [String]
        public let workspace: WorkspaceRequest?
        public let model: String?
        public let effort: String?

        public init(
            endpoint: MachineEndpoint,
            directory: String,
            harness: String,
            arguments: [String],
            workspace: WorkspaceRequest?,
            model: String? = nil,
            effort: String? = nil
        ) {
            self.endpoint = endpoint
            self.directory = directory
            self.harness = harness
            self.arguments = arguments
            self.workspace = workspace
            self.model = model
            self.effort = effort
        }
    }

    public let machines: [MachineState]
    public let recentRepositoriesByMachine: [String: [RecentRepository]]
    /// The live store, read for every profile capability and route check (#1788). Nil keeps the
    /// legacy sheet: no lookup, no profile, the create frame it always sent.
    @ObservationIgnored public let store: MachineStore?

    public var machineID: String {
        didSet {
            guard oldValue != machineID else { return }
            selectDefaultsForCurrentMachine(replaceRepository: true)
            profileFlowMachineID = nil
            controlsFlowMachineID = nil
            profileUsageRequestedRoute = nil
            hasSubmittedLegacyCreate = false
            lastEffectiveProfileID = nil
            model = ""
            lastObservedRoute = liveAdmittedRoute
            resetProfile(clearRetained: true, clearChoicesCache: true, resetChoiceSelection: true)
            commitDestination()
            requestProfileUsageIfNeeded()
        }
    }

    public var repository = "" {
        didSet {
            // Any edit invalidates the profile lookup and resets the active model/effort selection
            // back to Default while keeping the per-route choices cache across folder edits.
            guard oldValue != repository, trimmedRepository != committedDirectory else { return }
            resetProfile(clearRetained: true, clearChoicesCache: false, resetChoiceSelection: true)
        }
    }
    /// What a machine offers that does not say: Claude alone, as before `hello_ack.harnesses`.
    nonisolated public static let defaultHarnesses = ["claude"]

    public var harness = NewSessionDraft.defaultHarnesses[0] {
        didSet {
            guard oldValue != harness else { return }
            choiceSelection = .defaultChoice
            retainedChoice = nil
            choiceResetNeedsConfirmation = false
            choiceResetReason = nil
            reconcileProfileSelection()
            requestSessionChoicesIfNeeded()
        }
    }
    public var model = "" {
        didSet {
            guard oldValue != model else { return }
            if choiceResetNeedsConfirmation {
                choiceResetNeedsConfirmation = false
                choiceResetReason = nil
            }
        }
    }

    /// Model and effort choices keyed by `(route, harness, profileID)`: one request per pair while
    /// the form is open (ADR 0056).
    public internal(set) var choicesByKey: [SessionChoicesKey: SessionChoicesState] = [:]
    /// Current model/effort selection; resets whenever profile, agent, folder or machine changes (C-2).
    public internal(set) var choiceSelection: SessionChoiceSelection = .defaultChoice
    /// Synchronous guard so two taps on Start before dismissal send one legacy create.
    public private(set) var hasSubmittedLegacyCreate = false

    /// The profile lookup for the committed destination (#1788). See the extension below.
    public internal(set) var profileLookup: NewSessionProfileLookup = .idle
    public internal(set) var selectedProfileID: String?
    /// True when the person picked a profile other than the offered default.
    public internal(set) var profileChosenByPerson = false
    /// Hub-written sign-in steps for the selected profile when it is known signed out or not its own sign-in (#1789).
    public internal(set) var profileSignInGuideSteps: [ProfileGuideStep] = []
    /// True when the last sign-in guide request failed or was refused and can be retried.
    public internal(set) var profileSignInGuideFailed = false
    /// Non-blocking note after a Check on the selected profile (e.g. earlier result or failure).
    public internal(set) var profileSignInCheckNote: String?
    /// The machine's refusal text (unescaped), or the copy for a failed or uncertain create.
    public internal(set) var profileCreateMessage: String?
    /// Without a store only; with one, the machine's state in the store decides.
    var localCreateUncertain = false
    /// Counts create results shown in the sheet, so a view can bring each new one into view
    /// and announce it, even when the text repeats.
    public internal(set) var profileCreateResultRevision = 0
    /// The matching success arrived: the sheet dismisses.
    public internal(set) var profileCreated = false
    var profileCreateRequestID: String?
    var committedDirectory: String?
    var pendingLookupID: String?
    var profileStatusRequestedRoute: AccountProfileRoute?
    var profileUsageRequestedRoute: AccountProfileRoute?
    var lastObservedRoute: AccountProfileRoute?
    /// Keeps the person's chosen profile across a connection drop on the same machine and folder
    /// so reconnect keeps it if still offered, and asks them to pick again if it is gone (C-2).
    var retainedProfileID: String?
    /// Display label of the profile chosen before disconnect, kept visible while offline.
    public internal(set) var retainedProfileLabel: String?
    /// Keeps the person's chosen model and effort scoped to `(machine, agent, profile)` across
    /// a connection drop so reconnect restores it only after the fresh catalog confirms both.
    struct RetainedChoiceSelection: Equatable {
        let machineID: String
        let agent: String
        let profileID: String
        let selection: SessionChoiceSelection
        let displayValue: String

        func matches(machineID: String, agent: String, profileID: String?) -> Bool {
            self.machineID == machineID
                && self.agent == agent
                && self.profileID == profileID
        }
    }
    var retainedChoice: RetainedChoiceSelection?
    /// Why a pre-disconnect model/effort selection was reset on reconnect.
    public enum RetainedChoiceResetReason: Sendable, Equatable {
        case modelRemoved
        case effortRemoved
        case signedOut
        case unavailable
        case notOffered
    }

    /// True after reconnect when a retained model or effort could not be confirmed, blocking Start
    /// until the person sees the status/reset and confirms or chooses again.
    public internal(set) var choiceResetNeedsConfirmation = false
    /// Exact reason for the reset so the notice shows the actual hub/transport status instead of
    /// misreporting signed-out or unavailable catalogs as a removed model.
    public internal(set) var choiceResetReason: RetainedChoiceResetReason?
    /// Tracks the last resolved/selected profile so changing to a different effective profile
    /// (including via a folder lookup) resets the legacy typed `model` and choice selection.
    var lastEffectiveProfileID: String?
    /// The machine this sheet saw `session_controls` on, so a temporary disconnect keeps the
    /// calm Model row instead of flipping to the legacy text field.
    var controlsFlowMachineID: String?
    var profileSignInGuideKey: String?
    var pendingSignInGuideID: String?
    /// The machine this sheet started a profile choice on; its create never falls back to legacy.
    var profileFlowMachineID: String?
    var isClosed = false
    public var createsWorktree = false
    public var branch = ""
    public var base = ""

    public init(
        machines: [MachineState],
        recentRepositoriesByMachine: [String: [RecentRepository]],
        preferredMachineID: String? = nil,
        preferredRepository: String? = nil,
        store: MachineStore? = nil
    ) {
        self.machines = machines
        self.recentRepositoriesByMachine = recentRepositoriesByMachine
        self.store = store
        machineID = preferredMachineID.flatMap { preferredID in
            machines.first(where: { $0.id == preferredID || $0.machineID == preferredID })?.id
        } ?? machines.first?.id ?? ""
        selectDefaultsForCurrentMachine(replaceRepository: true)
        if let preferredRepository { repository = preferredRepository }
        lastObservedRoute = liveAdmittedRoute
        commitDestination()
        requestProfileUsageIfNeeded()
    }

    public var selectedMachine: MachineState? {
        machines.first { $0.id == machineID || $0.machineID == machineID }
    }

    /// The machine's live state from the store when present, falling back to the initial snapshot.
    public var liveMachine: MachineState? {
        store?.machine(withIdentifier: machineID) ?? selectedMachine
    }

    /// The current admitted route for the selected machine, or nil when disconnected or unattached.
    public var liveAdmittedRoute: AccountProfileRoute? {
        store?.admittedProfileRoute(machineID: machineID)?.route
    }

    /// True while the machine has an admitted connection (or when running without a live store).
    public var isMachineConnected: Bool {
        if let store { return store.admittedProfileRoute(machineID: machineID) != nil }
        return selectedMachine != nil
    }

    /// True when a live store is attached and the selected machine's connection is currently lost.
    public var isConnectionLost: Bool {
        store != nil && !isMachineConnected
    }

    public var workspaceCapable: Bool {
        liveMachine?.capabilities.contains("workspaces") == true
    }

    public var recentRepositories: [RecentRepository] {
        if let live = store?.recentRepositoriesByMachine[machineID], !live.isEmpty { return live }
        return recentRepositoriesByMachine[machineID] ?? []
    }

    public var availableHarnesses: [String] {
        let values = liveMachine?.harnesses ?? Self.defaultHarnesses
        return values.isEmpty ? Self.defaultHarnesses : values
    }

    public var canCreate: Bool {
        guard selectedMachine != nil, isMachineConnected, !trimmedRepository.isEmpty,
              !createsWorktree || !trimmedBranch.isEmpty else {
            return false
        }
        return usesProfiles ? canCreateInProfile : !hasSubmittedLegacyCreate
    }

    public var destinationSummary: String {
        guard !trimmedRepository.isEmpty else { return "Choose a repository or directory" }
        if workspaceCapable, createsWorktree {
            return trimmedBranch.isEmpty ? "Branch required for new worktree" : "New worktree on \(trimmedBranch)"
        }
        return workspaceCapable ? "Repository’s main worktree" : "Existing directory"
    }

    /// Short folder label shown in the calm "Where" group.
    public var folderDisplayName: String {
        let path = trimmedRepository
        guard !path.isEmpty else { return "Choose a folder" }
        if let recent = recentRepositories.first(where: { $0.repository == path }), !recent.name.isEmpty {
            return recent.name
        }
        let cleaned = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
        let last = URL(fileURLWithPath: cleaned).lastPathComponent
        return last.isEmpty || last == "/" ? path : last
    }

    public var submission: Submission? {
        guard let selectedMachine, canCreate else { return nil }
        let workspace: WorkspaceRequest?
        if workspaceCapable {
            let worktree = createsWorktree
                ? WorktreeRequest(branch: trimmedBranch, base: trimmedBase.nilIfEmpty)
                : nil
            workspace = WorkspaceRequest(repository: trimmedRepository, worktree: worktree)
        } else {
            workspace = nil
        }
        let arguments: [String]
        let wireModel: String?
        let wireEffort: String?
        if usesProfiles, !showsLegacyModelField {
            let choice = launchChoice
            arguments = []
            wireModel = choice.model
            wireEffort = choice.effort
        } else {
            arguments = HarnessLaunchArguments.model(model)
            wireModel = nil
            wireEffort = nil
        }
        return Submission(
            endpoint: liveMachine?.endpoint ?? selectedMachine.endpoint,
            directory: trimmedRepository,
            harness: harness,
            arguments: arguments,
            workspace: workspace,
            model: wireModel,
            effort: wireEffort
        )
    }

    /// Synchronously claims a single legacy submission on the main actor so two taps on Start
    /// before dismissal never send two creates.
    public func claimLegacySubmission() -> Submission? {
        guard !usesProfiles, !hasSubmittedLegacyCreate, let submission else { return nil }
        hasSubmittedLegacyCreate = true
        return submission
    }

    nonisolated public static func harnessName(_ harness: String) -> String {
        HarnessLabel.name(harness)
    }

    private static func harnessArticlePhrase(for harness: String) -> String {
        let name = harnessName(harness)
        let startsWithVowel = name.first.map { "aeiouAEIOU".contains($0) } ?? false
        return "\(startsWithVowel ? "an" : "a") \(name)"
    }

    var trimmedRepository: String {
        repository.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var trimmedBranch: String {
        branch.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var trimmedBase: String {
        base.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func selectDefaultsForCurrentMachine(replaceRepository: Bool) {
        if !availableHarnesses.contains(harness) { harness = availableHarnesses[0] }
        if replaceRepository { repository = recentRepositories.first?.repository ?? "" }
        if !workspaceCapable { createsWorktree = false }
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Profile choice (#1788, ADR 0051 A5)

/// Where the sheet's profile lookup stands. Every state is scoped to one machine route,
/// directory and sheet; a reply for anything else is ignored.
public enum NewSessionProfileLookup: Sendable, Equatable {
    /// No committed destination yet, or it was edited.
    case idle
    case loading(AccountProfileLookupTicket)
    case ready(AccountProfileLookupTicket, SessionProfilesResponseMessage)
    /// Needs an explicit retry.
    case failed(directory: String, message: String)
}

/// A sign-in problem on the selected profile and harness (#1789, ADR 0051 A5).
/// Only a current result (`isCurrent == true`) disables Create; an older, failed, or unknown
/// result keeps Create enabled so the hub decides.
public struct NewSessionProfileSignInIssue: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case signedOut
        case notOwnLogin(ProfileLoginSource)
    }

    public let kind: Kind
    /// True only when checked on the current connection with no later failure.
    public let isCurrent: Bool
    /// When the sign-in was checked on the machine; never the list refresh time.
    public let checkedDate: Date?

    public init(kind: Kind, isCurrent: Bool, checkedDate: Date? = nil) {
        self.kind = kind
        self.isCurrent = isCurrent
        self.checkedDate = checkedDate
    }

    public var blocksCreate: Bool { isCurrent }

    public var reasonText: String {
        switch (kind, isCurrent) {
        case (.signedOut, true):
            "Not signed in. Sign in on the machine, then check again."
        case (.signedOut, false):
            "Not signed in when last checked. Check again or try creating."
        case (.notOwnLogin(let source), true):
            "\(source.plainReason). Change that on the machine, then check again."
        case (.notOwnLogin(let source), false):
            "\(source.plainReason) when last checked. Check again or try creating."
        }
    }

    public var symbol: String {
        switch kind {
        case .signedOut: "xmark.octagon"
        case .notOwnLogin: "exclamationmark.triangle"
        }
    }
}

extension NewSessionDraft {
    /// The live answer for the selected machine. Without a store the sheet is legacy.
    public var profileSupport: AccountProfileSupport {
        store?.accountProfileSupport(machineID: machineID) ?? .incapable(message: "")
    }

    /// Whether this sheet creates through a profile. The picker and a profile create are offered
    /// only on an active, admitted route whose current hello lists `session_profiles`; a sheet that
    /// already started a profile choice on the machine stays blocked (never a legacy create)
    /// when that route goes away or loses the capability.
    public var usesProfiles: Bool {
        if case .capable = profileSupport { return true }
        return profileFlowMachineID == machineID
    }

    /// The profiles the chosen harness may start in, in the machine's order. A refused reply is
    /// gated by `canCreateInProfile`, which is the one refusal gate for a create.
    public var eligibleProfiles: [AccountProfileOffer] {
        guard case .ready(_, let response) = profileLookup else { return [] }
        return response.profiles.filter { $0.offers(harness: harness) }
    }

    public var selectedProfile: AccountProfileOffer? {
        guard let selectedProfileID else { return nil }
        return eligibleProfiles.first { $0.id == selectedProfileID }
    }

    /// Why the selected profile applies, or what the person must do. Nil while nothing is known.
    public var profileReason: String? {
        guard case .ready(_, let response) = profileLookup else { return nil }
        if let refusal = response.refusal { return refusal.text }
        if eligibleProfiles.isEmpty {
            return "No profile this machine offers can start \(Self.harnessArticlePhrase(for: harness)) session here."
        }
        if let selected = selectedProfile {
            if profileChosenByPerson { return "Chosen by you" }
            if response.offeredDefault(for: harness)?.id == selected.id {
                switch response.defaultProfile?.source {
                case .folder?: return "From this folder's mapping"
                case .machineDefault?: return "This machine's default"
                case .builtIn?: return "Built-in default sign-in"
                case nil: return "This machine's resolution"
                }
            }
            return "Chosen by you"
        }
        if response.defaultProfile == nil {
            return "This folder's own profile does not accept sessions from your devices. Choose a profile."
        }
        return "This folder's profile cannot start \(Self.harnessArticlePhrase(for: harness)) session here. Choose a profile."
    }

    /// What blocks a profile create, for the person. Nil when Create can proceed.
    public var profileBlocker: String? {
        if case .incapable(let message) = profileSupport, profileFlowMachineID == machineID {
            return message.isEmpty ? AccountProfileCopy.routeChanged : message
        }
        if case .unavailable = profileSupport { return "This machine is not connected. Wait for it to reconnect." }
        switch profileLookup {
        case .idle:
            return trimmedRepository.isEmpty ? nil : "Confirm the folder to look up its profile."
        case .loading: return "Profile: resolving…"
        case .failed(_, let message): return message
        case .ready(_, let response):
            if let refusal = response.refusal { return refusal.text }
            if profileCreateUncertain { return AccountProfileCopy.uncertainCreate }
            if selectedProfile == nil { return AccountProfileCopy.chooseRequired }
            if let issue = profileSignInIssue, issue.blocksCreate { return issue.reasonText }
            if isReconcilingRetainedChoice { return SessionChoicesCopy.asking }
            if choiceResetNeedsConfirmation {
                return choiceResetDisplayMessage(machineLabel: liveMachine?.displayName ?? "this machine")
                    ?? SessionChoicesCopy.choiceRefusal
            }
            return nil
        }
    }

    /// A `signed_out` or `not_own_login` on the selected profile and harness, when the machine
    /// supports `profile_status`. Only a fresh Check sent on this connection (`isProfileCheckFresh`,
    /// not an earlier result and never a list) disables Create; opening the sheet shows the note and
    /// offers Check while keeping Create enabled so the hub decides (ADR 0051 A5, #1789).
    public var profileSignInIssue: NewSessionProfileSignInIssue? {
        guard let store, store.profileStatusSupport(machineID: machineID).route != nil,
              let profile = selectedProfile, profile.id != AccountProfileID.builtInDefault,
              let entry = store.lastKnownProfileStatus(machineID: machineID)?.profiles.first(where: { $0.id == profile.id }),
              let target = entry.harnesses.first(where: { WireGuards.same($0.harness, harness) })
        else { return nil }
        let isFreshCheck = store.isProfileCheckFresh(machineID: machineID, profileID: profile.id)
        switch target.signIn {
        case .signedOut: return NewSessionProfileSignInIssue(kind: .signedOut, isCurrent: isFreshCheck, checkedDate: target.checkedDate)
        case .notOwnLogin(let source): return NewSessionProfileSignInIssue(kind: .notOwnLogin(source), isCurrent: isFreshCheck, checkedDate: target.checkedDate)
        case .signedIn, .unknown: return nil
        }
    }

    public var isCheckingSelectedProfile: Bool {
        guard let store, let profileID = selectedProfile?.id, profileID != AccountProfileID.builtInDefault else {
            return false
        }
        return store.isCheckingProfile(machineID: machineID, profileID: profileID)
    }

    public var isCreatingInProfile: Bool { profileCreateRequestID != nil }

    /// The route itself is checked again by the store when sending: a changed admission gives
    /// `routeChanged` and a fresh lookup, never a send.
    var canCreateInProfile: Bool {
        guard !profileCreated, !isCreatingInProfile, !profileCreateUncertain,
              !isReconcilingRetainedChoice, !choiceResetNeedsConfirmation,
              case .ready(let ticket, let response) = profileLookup,
              response.refusal == nil, selectedProfile != nil,
              profileSignInIssue?.blocksCreate != true,
              ticket.directory == trimmedRepository,
              profileSupport.route != nil
        else { return false }
        return true
    }

    /// The person checked the session list after an uncertain create; Create is offered again.
    public func acknowledgeUncertainCreate() {
        guard profileCreateUncertain else { return }
        if let store { store.acknowledgeUncertainProfileCreate(machineID: machineID) } else { localCreateUncertain = false }
        profileCreateMessage = nil
    }

    /// A profile create on this machine may have started a session the person has not checked:
    /// kept per machine in the store, so closing and reopening the sheet does not offer Create
    /// again. Cleared by the acknowledgment or a new admission of the machine.
    public var profileCreateUncertain: Bool {
        store?.profileCreateIsUncertain(machineID: machineID) ?? localCreateUncertain
    }

    /// Fixes the destination the profile answers for: on open, a submitted or left path field,
    /// a chosen recent repository, or another machine. Starts a fresh lookup on a capable route.
    public func commitDestination() {
        commitDestination(preserveRetained: false)
    }

    func commitDestination(preserveRetained: Bool) {
        guard !isClosed, !isCreatingInProfile else { return }
        let directory = trimmedRepository
        if case .loading(let ticket) = profileLookup, ticket.directory == directory,
           profileSupport.route == ticket.route { return }
        if case .ready(let ticket, _) = profileLookup, ticket.directory == directory,
           profileSupport.route == ticket.route {
            requestSessionChoicesIfNeeded()
            return
        }
        let currentRoute = profileSupport.route
        let sameRouteCache = currentRoute != nil && !choicesByKey.isEmpty
            && choicesByKey.keys.allSatisfy { $0.route == currentRoute }
        let retained = preserveRetained ? (selectedProfileID ?? retainedProfileID) : nil
        resetProfile(
            clearRetained: !preserveRetained,
            clearChoicesCache: !sameRouteCache,
            resetChoiceSelection: !preserveRetained
        )
        if preserveRetained { retainedProfileID = retained }
        committedDirectory = directory
        guard !directory.isEmpty, let store, profileSupport.route != nil else { return }
        profileFlowMachineID = machineID
        let gate = AccountProfileReplyGate<AccountProfileLookupOutcome>()
        guard let ticket = store.requestAccountProfiles(machineID: machineID, directory: directory, onResult: gate.deliver)
        else {
            profileLookup = .failed(directory: directory, message: AccountProfileCopy.lookupFailed)
            return
        }
        profileLookup = .loading(ticket)
        pendingLookupID = ticket.requestID
        gate.install { [weak self, requestID = ticket.requestID] in self?.receiveProfileLookup($0, requestID: requestID) }
    }

    /// An explicit retry after a failed lookup, or a fresh one after the route changed.
    public func retryProfileLookup() {
        guard !isCreatingInProfile else { return }
        let retained = selectedProfileID ?? retainedProfileID
        resetProfile(clearRetained: false)
        retainedProfileID = retained
        commitDestination(preserveRetained: retained != nil)
    }

    /// Called when the machine's live route changes: a lost connection keeps entered fields and the
    /// chosen profile id while disabling Start; when the connection returns, it asks again and keeps
    /// the chosen profile if still offered, otherwise asks the person to pick again (C-2).
    public func profileRouteChanged() {
        guard !isClosed, !isCreatingInProfile else { return }
        let admitted = liveAdmittedRoute
        let current = profileSupport.route
        if admitted != lastObservedRoute {
            lastObservedRoute = admitted
            if admitted != nil {
                if !availableHarnesses.contains(harness) {
                    harness = availableHarnesses[0]
                }
                if !workspaceCapable { createsWorktree = false }
                requestProfileUsageIfNeeded()
            }
        }
        // Clear any retained model/effort choice whenever the reconnected admission omits
        // `session_controls` (including when the draft is in `.idle` or `.failed` after disconnect),
        // so Start is never left blocked while showing the legacy Model field.
        let lostControlsCapability: Bool
        if case .incapable = sessionControlsSupport {
            controlsFlowMachineID = nil
            retainedChoice = nil
            choiceResetNeedsConfirmation = false
            choiceResetReason = nil
            lostControlsCapability = true
        } else {
            lostControlsCapability = false
        }
        if case .incapable = profileSupport {
            retainedChoice = nil
            choiceResetNeedsConfirmation = false
            choiceResetReason = nil
        }
        switch profileLookup {
        case .loading(let ticket), .ready(let ticket, _):
            guard ticket.route != current else {
                requestSessionChoicesIfNeeded()
                return
            }
            let priorProfile = selectedProfileID ?? retainedProfileID
            let priorLabel = selectedProfile?.label ?? retainedProfileLabel
            let priorDirectory = committedDirectory ?? ticket.directory ?? trimmedRepository
            let priorChoice: RetainedChoiceSelection?
            if choiceSelection != .defaultChoice, let priorProfile {
                let priorKey = SessionChoicesKey(route: ticket.route, harness: harness, profileID: priorProfile)
                let priorModels: [SessionModelChoice]
                if case .listed(let models)? = choicesByKey[priorKey] {
                    priorModels = models
                } else {
                    priorModels = listedModels
                }
                priorChoice = RetainedChoiceSelection(
                    machineID: machineID,
                    agent: harness,
                    profileID: priorProfile,
                    selection: choiceSelection,
                    displayValue: Self.formattedRowValue(for: choiceSelection, in: priorModels)
                )
            } else if let existing = retainedChoice,
                      existing.matches(machineID: machineID, agent: harness, profileID: priorProfile) {
                priorChoice = existing
            } else {
                priorChoice = nil
            }
            let downgradedToLegacy: Bool
            if case .incapable = profileSupport { downgradedToLegacy = true } else { downgradedToLegacy = false }
            resetProfile(clearRetained: downgradedToLegacy, clearChoicesCache: true, resetChoiceSelection: true)
            if !downgradedToLegacy {
                retainedProfileID = priorProfile
                retainedProfileLabel = priorLabel
                committedDirectory = priorDirectory.isEmpty ? nil : priorDirectory
                retainedChoice = lostControlsCapability ? nil : priorChoice
            }
            if current != nil {
                commitDestination(preserveRetained: !downgradedToLegacy && priorProfile != nil)
            }
        case .idle:
            if current != nil, !trimmedRepository.isEmpty, committedDirectory == trimmedRepository {
                commitDestination(preserveRetained: retainedProfileID != nil)
            }
        case .failed(let directory, let message):
            if current != nil, message == AccountProfileCopy.connectionClosed,
               !trimmedRepository.isEmpty, directory == trimmedRepository {
                commitDestination(preserveRetained: retainedProfileID != nil)
            }
        }
    }

    public func selectProfile(_ id: String) {
        guard !isCreatingInProfile, case .ready(_, let response) = profileLookup,
              eligibleProfiles.contains(where: { $0.id == id }) else { return }
        let changed = selectedProfileID != id
        selectedProfileID = id
        retainedProfileID = nil
        profileChosenByPerson = response.offeredDefault(for: harness)?.id != id
        if changed {
            choiceSelection = .defaultChoice
            model = ""
            retainedChoice = nil
            choiceResetNeedsConfirmation = false
            choiceResetReason = nil
        }
        lastEffectiveProfileID = id
        profileCreateMessage = nil
        profileSignInCheckNote = nil
        refreshProfileSignInGuideIfNeeded()
        requestSessionChoicesIfNeeded()
    }

    /// Re-runs the sign-in check on the selected profile from inside the new-session sheet (#1789).
    public func checkSelectedProfile() {
        guard let store, let profileID = selectedProfile?.id, profileID != AccountProfileID.builtInDefault,
              !isCheckingSelectedProfile else { return }
        profileSignInCheckNote = nil
        let gate = AccountProfileReplyGate<ProfileCheckOutcome>()
        switch store.checkProfile(machineID: machineID, profileID: profileID, onResult: gate.deliver) {
        case .sent:
            gate.install { [weak self] outcome in
                guard let self, !self.isClosed, self.selectedProfile?.id == profileID else { return }
                switch outcome {
                case .answered(let result):
                    if result.isEarlierResult, self.profileSignInIssue != nil {
                        self.profileSignInCheckNote = "Checked recently. Wait a moment before checking again."
                    } else {
                        self.profileSignInCheckNote = nil
                    }
                    self.refreshProfileSignInGuideIfNeeded()
                case .refused(let refusal):
                    self.profileSignInCheckNote = refusal.text
                    self.refreshProfileSignInGuideIfNeeded()
                case .failed(let failure):
                    self.profileSignInCheckNote = failure.message
                    self.refreshProfileSignInGuideIfNeeded()
                }
            }
        case .alreadyRunning:
            break
        case .unavailable:
            profileSignInCheckNote = "Connect to this machine to check the profile."
        }
    }

    /// Retries loading the sign-in guide after a dropped or refused guide request.
    public func retryProfileSignInGuide() {
        profileSignInGuideKey = nil
        profileSignInGuideFailed = false
        refreshProfileSignInGuideIfNeeded()
    }

    /// Asks for a fresh profile status list once per route (even when a cache exists) and requests
    /// the hub's sign-in guide for the selected agent when a sign-in issue is shown.
    func refreshProfileSignInStatusAndGuide() {
        guard !isClosed, let store, let route = store.profileStatusSupport(machineID: machineID).route else {
            profileSignInGuideSteps = []
            profileSignInGuideKey = nil
            pendingSignInGuideID = nil
            return
        }
        if profileStatusRequestedRoute != route {
            profileStatusRequestedRoute = route
            let gate = AccountProfileReplyGate<ProfileStatusOutcome>()
            if store.requestProfileStatus(machineID: machineID, onResult: gate.deliver) != nil {
                gate.install { [weak self] _ in
                    self?.refreshProfileSignInGuideIfNeeded()
                }
            }
        }
        refreshProfileSignInGuideIfNeeded()
    }

    func refreshProfileSignInGuideIfNeeded() {
        guard !isClosed, let store, let route = store.profileStatusSupport(machineID: machineID).route,
              let profile = selectedProfile, profileSignInIssue != nil else {
            profileSignInGuideSteps = []
            profileSignInGuideFailed = false
            profileSignInGuideKey = nil
            pendingSignInGuideID = nil
            return
        }
        let targetHarness = harness
        let key = "\(route.machineID)|\(route.admission.uuidString)|\(profile.id)|\(targetHarness)"
        guard profileSignInGuideKey != key else { return }
        profileSignInGuideKey = key
        profileSignInGuideSteps = []
        profileSignInGuideFailed = false
        let gate = AccountProfileReplyGate<ProfileGuideOutcome>()
        guard let ticket = store.requestProfileGuide(machineID: machineID, guide: .login(id: profile.id), onResult: gate.deliver) else {
            profileSignInGuideKey = nil
            profileSignInGuideFailed = true
            return
        }
        pendingSignInGuideID = ticket.requestID
        gate.install { [weak self, id = ticket.requestID, expectedKey = key] outcome in
            guard let self, !self.isClosed, self.pendingSignInGuideID == id, self.profileSignInGuideKey == expectedKey else { return }
            self.pendingSignInGuideID = nil
            switch outcome {
            case .answered(let steps):
                self.profileSignInGuideFailed = false
                self.profileSignInGuideSteps = ProfileGuideStep.steps(forHarness: targetHarness, in: steps)
            case .refused, .failed:
                // Allow a later check or retry to ask for the guide again.
                self.profileSignInGuideKey = nil
                self.profileSignInGuideFailed = true
            }
        }
    }

    /// Sends one create in the selected profile on the route the lookup used. Dismiss on
    /// `profileCreated`; a refusal keeps the whole draft and shows the machine's text.
    @discardableResult
    public func createInProfile() -> Bool {
        guard !profileCreated, let store, canCreate, case .ready(let ticket, _) = profileLookup,
              let profile = selectedProfile, let submission else { return false }
        profileCreateMessage = nil
        let gate = AccountProfileReplyGate<AccountProfileCreateOutcome>()
        let requestID = store.createSessionInProfile(submission, profileID: profile.id, route: ticket.route,
                                                     onResult: gate.deliver)
        profileCreateRequestID = requestID
        gate.install { [weak self] in self?.receiveProfileCreate($0, requestID: requestID) }
        return requestID != nil
    }

    /// The sheet closed: late replies change nothing.
    public func closeProfileFlow() {
        isClosed = true
        pendingLookupID = nil
        profileCreateRequestID = nil
        pendingSignInGuideID = nil
    }

    /// Only the answer to the lookup this sheet is waiting for counts; any earlier one is stale.
    private func receiveProfileLookup(_ outcome: AccountProfileLookupOutcome, requestID: String) {
        guard !isClosed, case .loading(let ticket) = profileLookup, ticket.requestID == requestID,
              requestID == pendingLookupID else { return }
        pendingLookupID = nil
        switch outcome {
        case .response(let response):
            guard response.requestId == ticket.requestID, ticket.directory == trimmedRepository else { return }
            profileLookup = .ready(ticket, response)
            if let retained = retainedProfileID {
                retainedProfileID = nil
                if eligibleProfiles.contains(where: { $0.id == retained }) {
                    selectedProfileID = retained
                    profileChosenByPerson = response.offeredDefault(for: harness)?.id != retained
                } else {
                    // The profile chosen before disconnect is gone: never switch accounts silently (C-2).
                    selectedProfileID = nil
                    profileChosenByPerson = false
                }
            } else {
                selectedProfileID = response.offeredDefault(for: harness)?.id
                profileChosenByPerson = false
            }
            let effectiveProfileChanged = lastEffectiveProfileID != nil && lastEffectiveProfileID != selectedProfileID
            if effectiveProfileChanged {
                model = ""
                choiceSelection = .defaultChoice
            }
            if case .incapable = sessionControlsSupport {
                controlsFlowMachineID = nil
                retainedChoice = nil
                choiceResetNeedsConfirmation = false
                choiceResetReason = nil
            }
            if let retained = retainedChoice,
               !retained.matches(machineID: machineID, agent: harness, profileID: selectedProfileID) {
                retainedChoice = nil
                choiceResetNeedsConfirmation = false
                choiceResetReason = nil
            }
            lastEffectiveProfileID = selectedProfileID
            refreshProfileSignInStatusAndGuide()
            requestProfileUsageIfNeeded()
            requestSessionChoicesIfNeeded()
        case .failed(let failure):
            profileLookup = .failed(directory: ticket.directory ?? "", message: failure.message)
            selectedProfileID = nil
            if failure == .connectionLost {
                choicesByKey = [:]
                choiceSelection = .defaultChoice
            }
        }
    }

    private func receiveProfileCreate(_ outcome: AccountProfileCreateOutcome, requestID: String?) {
        guard !isClosed, requestID == profileCreateRequestID else { return }
        profileCreateRequestID = nil
        switch outcome {
        case .created:
            profileCreated = true
        case .choiceUnavailable:
            if let key = activeChoicesKey { choicesByKey[key] = nil }
            choiceSelection = .defaultChoice
            profileCreateMessage = SessionChoicesCopy.choiceRefusal
            profileCreateResultRevision += 1
            requestSessionChoicesIfNeeded()
        case .refused(let text):
            profileCreateMessage = text
            profileCreateResultRevision += 1
        case .notSent:
            profileCreateMessage = AccountProfileCopy.notSent
            profileCreateResultRevision += 1
        case .uncertain:
            if store == nil { localCreateUncertain = true }
            profileCreateMessage = AccountProfileCopy.uncertainCreate
            profileCreateResultRevision += 1
        case .routeChanged:
            let priorProfile = selectedProfileID ?? retainedProfileID
            profileCreateMessage = AccountProfileCopy.routeChanged
            profileCreateResultRevision += 1
            resetProfile(clearRetained: false)
            retainedProfileID = priorProfile
            commitDestination(preserveRetained: priorProfile != nil)
        }
    }

    func resetProfile(
        clearRetained: Bool = true,
        clearChoicesCache: Bool = true,
        resetChoiceSelection: Bool = true
    ) {
        guard !isCreatingInProfile else { return }
        profileLookup = .idle
        pendingLookupID = nil
        selectedProfileID = nil
        profileChosenByPerson = false
        committedDirectory = nil
        if clearChoicesCache {
            choicesByKey = [:]
        }
        if resetChoiceSelection {
            choiceSelection = .defaultChoice
        }
        if clearRetained {
            retainedProfileID = nil
            retainedProfileLabel = nil
            retainedChoice = nil
            choiceResetNeedsConfirmation = false
            choiceResetReason = nil
        }
        profileSignInGuideSteps = []
        profileSignInGuideFailed = false
        profileSignInGuideKey = nil
        pendingSignInGuideID = nil
        profileSignInCheckNote = nil
    }

    func reconcileProfileSelection() {
        guard case .ready(_, let response) = profileLookup else { return }
        let priorProfile = selectedProfileID
        if let id = selectedProfileID, !eligibleProfiles.contains(where: { $0.id == id }) {
            selectedProfileID = nil
            profileChosenByPerson = false
        }
        if selectedProfileID == nil, let offered = response.offeredDefault(for: harness) {
            selectedProfileID = offered.id
            profileChosenByPerson = false
        }
        if priorProfile != selectedProfileID {
            model = ""
            lastEffectiveProfileID = selectedProfileID
        }
        profileSignInCheckNote = nil
        refreshProfileSignInGuideIfNeeded()
    }
}

// MARK: - Session model and effort choices (ADR 0056)

public struct SessionChoicesKey: Sendable, Hashable {
    public let route: AccountProfileRoute
    public let harness: String
    public let profileID: String

    public init(route: AccountProfileRoute, harness: String, profileID: String) {
        self.route = route
        self.harness = harness
        self.profileID = profileID
    }
}

public enum SessionChoicesState: Sendable, Equatable {
    case loading(requestID: String)
    case listed([SessionModelChoice])
    case notOffered
    case signedOut
    case unavailable
}

extension NewSessionDraft {
    public var sessionControlsSupport: SessionControlsSupport {
        store?.sessionControlsSupport(machineID: machineID) ?? .incapable(message: "")
    }

    public var supportsSessionControls: Bool {
        if case .capable = sessionControlsSupport { return true }
        return false
    }

    /// Key for the active `(route, harness, profileID)` pair, or nil while no profile is ready.
    public var activeChoicesKey: SessionChoicesKey? {
        guard !isClosed,
              case .capable(let controlsRoute) = sessionControlsSupport,
              case .ready(let ticket, let response) = profileLookup,
              response.refusal == nil,
              ticket.route == controlsRoute,
              let profileID = selectedProfile?.id
        else { return nil }
        return SessionChoicesKey(route: controlsRoute, harness: harness, profileID: profileID)
    }

    public var currentChoices: SessionChoicesState? {
        activeChoicesKey.flatMap { choicesByKey[$0] }
    }

    /// True on a hub without `session_controls`, or when the agent returned `not_offered`:
    /// today's "Model (optional)" text field stays as it is.
    public var showsLegacyModelField: Bool {
        if currentChoices == .notOffered { return true }
        if supportsSessionControls { return false }
        if isConnectionLost, controlsFlowMachineID == machineID { return false }
        return true
    }

    public var listedModels: [SessionModelChoice] {
        if case .listed(let models) = currentChoices { return models }
        return []
    }

    public var selectedModelChoice: SessionModelChoice? {
        choiceSelection.selectedModel(in: listedModels)
    }

    /// The effort currently shown as selected for the chosen model (explicit pick, or that model's default).
    public var effectiveEffort: String? {
        guard let model = selectedModelChoice else { return nil }
        if let effort = choiceSelection.effort,
           model.efforts.contains(where: { WireGuards.same($0, effort) }) {
            return effort
        }
        return model.defaultEffort
    }

    /// Wire fields to send on `create_session_request` (ADR 0056).
    public var launchChoice: SessionChoiceSelection {
        choiceSelection.launchChoice(in: listedModels)
    }

    /// True while a model/effort selection kept across a disconnect is waiting on the fresh
    /// catalog for `(machine, agent, profile)` before Start may be enabled.
    public var isReconcilingRetainedChoice: Bool {
        guard let retained = retainedChoice else { return false }
        let activeProfile = selectedProfileID ?? retainedProfileID
        return retained.matches(machineID: machineID, agent: harness, profileID: activeProfile)
    }

    static func formattedRowValue(
        for selection: SessionChoiceSelection,
        in models: [SessionModelChoice]
    ) -> String {
        guard let model = selection.selectedModel(in: models) else {
            return SessionChoicesCopy.defaultTitle
        }
        let label = SessionChoicesCopy.choiceText(model.label)
        let effort: String?
        if let chosenEffort = selection.effort,
           model.efforts.contains(where: { WireGuards.same($0, chosenEffort) }) {
            effort = chosenEffort
        } else {
            effort = model.defaultEffort
        }
        if let effort, !effort.isEmpty {
            return "\(label) · \(SessionChoicesCopy.effortLabel(effort))"
        }
        return label
    }

    /// Value shown on the Model row: `"Default"`, `"GPT-6 Luna"`, or `"GPT-6 Luna · High"`.
    public var modelRowValue: String {
        if selectedModelChoice != nil {
            return Self.formattedRowValue(for: choiceSelection, in: listedModels)
        }
        if isReconcilingRetainedChoice, let retained = retainedChoice {
            return retained.displayValue
        }
        return SessionChoicesCopy.defaultTitle
    }

    /// Accurate status/reset message when a retained model or effort could not be confirmed on reconnect.
    public func choiceResetDisplayMessage(machineLabel: String) -> String? {
        guard let reason = choiceResetReason else { return nil }
        switch reason {
        case .modelRemoved: return SessionChoicesCopy.choiceRefusal
        case .effortRemoved: return SessionChoicesCopy.effortReset
        case .signedOut: return SessionChoicesCopy.signedOut(machineLabel: machineLabel)
        case .unavailable: return SessionChoicesCopy.unavailable
        case .notOffered: return SessionChoicesCopy.notOfferedAfterReconnect
        }
    }

    /// Status sentence for the current choices state, word-for-word from web.
    public func modelStatusMessage(machineLabel: String) -> String? {
        if let reset = choiceResetDisplayMessage(machineLabel: machineLabel) { return reset }
        guard let choices = currentChoices else { return nil }
        switch choices {
        case .loading: return SessionChoicesCopy.asking
        case .signedOut: return SessionChoicesCopy.signedOut(machineLabel: machineLabel)
        case .unavailable: return SessionChoicesCopy.unavailable
        case .listed, .notOffered: return nil
        }
    }

    public func selectModelChoice(_ selection: SessionChoiceSelection) {
        guard !isCreatingInProfile else { return }
        choiceSelection = selection
        retainedChoice = nil
        choiceResetNeedsConfirmation = false
        choiceResetReason = nil
        profileCreateMessage = nil
    }

    /// The person saw that their pre-disconnect model/effort could not be confirmed and chose to
    /// proceed with the default.
    public func acknowledgeChoiceReset() {
        choiceResetNeedsConfirmation = false
        choiceResetReason = nil
    }

    /// Calm one-line footer under the Agent group (matches approved design picture).
    public var calmAgentFooter: String? {
        guard case .ready(_, let response) = profileLookup else { return nil }
        if let refusal = response.refusal { return refusal.text }
        if eligibleProfiles.isEmpty { return profileReason }
        if let selected = selectedProfile {
            if !profileChosenByPerson,
               response.offeredDefault(for: harness)?.id == selected.id,
               response.defaultProfile?.source == .folder {
                let label = SessionChoicesCopy.choiceText(ProfileLabelPrivacy.sanitized(label: selected.label, id: selected.id))
                return "This folder uses \(label) by default."
            }
            return nil
        }
        return profileReason
    }

    /// True when the machine's last-known status marks `profileID` as signed out for the selected agent.
    public func isProfileKnownSignedOut(_ profileID: String) -> Bool {
        guard let store,
              let entry = store.lastKnownProfileStatus(machineID: machineID)?.profiles.first(where: { $0.id == profileID }),
              let target = entry.harnesses.first(where: { WireGuards.same($0.harness, harness) }),
              case .signedOut = target.signIn
        else { return false }
        return true
    }

    /// One-line usage brief for `profileID` and the currently selected agent, if known and unexpired.
    public func usageBrief(
        forProfileID profileID: String,
        now: Date = Date(),
        timeZone: TimeZone = .current
    ) -> ProfileUsageBrief? {
        guard let store,
              let row = store.lastKnownProfileUsage(machineID: machineID).first(where: { $0.id == profileID })
        else { return nil }
        let hubNow = store.profileUsageHubTime(machineID: machineID, deviceNow: now)
        return ProfileUsageBrief(row: row, harness: harness, now: hubNow, timeZone: timeZone)
    }

    func requestProfileUsageIfNeeded() {
        guard !isClosed, let store, let route = store.profileUsageRoute(machineID: machineID),
              profileUsageRequestedRoute != route else { return }
        profileUsageRequestedRoute = route
        store.requestProfileUsage(machineID: machineID)
    }

    /// Sends at most one `session_choices_request` per `(route, harness, profileID)` while the form is open.
    func requestSessionChoicesIfNeeded() {
        guard let key = activeChoicesKey, let store else { return }
        if choicesByKey[key] != nil {
            reconcileRetainedChoice(for: key)
            return
        }
        controlsFlowMachineID = machineID
        let gate = AccountProfileReplyGate<SessionChoicesOutcome>()
        guard let ticket = store.requestSessionChoices(
            machineID: machineID,
            profileID: key.profileID,
            harness: key.harness,
            route: key.route,
            onResult: gate.deliver
        ) else {
            choicesByKey[key] = .unavailable
            reconcileRetainedChoice(for: key)
            return
        }
        choicesByKey[key] = .loading(requestID: ticket.requestID)
        gate.install { [weak self, requestID = ticket.requestID] outcome in
            self?.receiveSessionChoices(outcome, key: key, requestID: requestID)
        }
    }

    private func receiveSessionChoices(
        _ outcome: SessionChoicesOutcome,
        key: SessionChoicesKey,
        requestID: String
    ) {
        guard !isClosed,
              choicesByKey[key] == .loading(requestID: requestID),
              sessionControlsSupport.route == key.route
        else { return }
        switch outcome {
        case .response(let response):
            guard response.requestId == requestID,
                  SessionChoicesKey(route: key.route, harness: response.harness, profileID: response.profileId) == key
            else { return }
            switch response.status {
            case .listed: choicesByKey[key] = .listed(response.models)
            case .notOffered: choicesByKey[key] = .notOffered
            case .signedOut: choicesByKey[key] = .signedOut
            case .unavailable: choicesByKey[key] = .unavailable
            }
        case .failed:
            choicesByKey[key] = .unavailable
        }
        reconcileRetainedChoice(for: key)
    }

    private func reconcileRetainedChoice(for key: SessionChoicesKey) {
        guard let retained = retainedChoice,
              retained.matches(machineID: machineID, agent: key.harness, profileID: key.profileID)
        else { return }
        guard let state = choicesByKey[key] else { return }
        if case .loading = state { return }
        retainedChoice = nil
        switch state {
        case .listed(let models):
            if let chosen = retained.selection.selectedModel(in: models) {
                let effortConfirmed: Bool
                if let effort = retained.selection.effort {
                    effortConfirmed = chosen.efforts.contains(where: { WireGuards.same($0, effort) })
                } else {
                    effortConfirmed = true
                }
                if effortConfirmed {
                    choiceSelection = retained.selection
                    choiceResetNeedsConfirmation = false
                    choiceResetReason = nil
                    return
                }
                choiceSelection = .defaultChoice
                choiceResetNeedsConfirmation = true
                choiceResetReason = .effortRemoved
                profileCreateResultRevision += 1
                return
            }
            choiceSelection = .defaultChoice
            choiceResetNeedsConfirmation = true
            choiceResetReason = .modelRemoved
            profileCreateResultRevision += 1
        case .signedOut:
            choiceSelection = .defaultChoice
            choiceResetNeedsConfirmation = true
            choiceResetReason = .signedOut
            profileCreateResultRevision += 1
        case .unavailable:
            choiceSelection = .defaultChoice
            choiceResetNeedsConfirmation = true
            choiceResetReason = .unavailable
            profileCreateResultRevision += 1
        case .notOffered:
            choiceSelection = .defaultChoice
            choiceResetNeedsConfirmation = true
            choiceResetReason = .notOffered
            profileCreateResultRevision += 1
        case .loading:
            break
        }
    }
}
