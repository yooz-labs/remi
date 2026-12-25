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
            resetProfile()
            commitDestination()
        }
    }

    public var repository = "" {
        didSet {
            // Any edit invalidates the choice at once; a lookup waits for a committed destination.
            guard oldValue != repository, trimmedRepository != committedDirectory else { return }
            resetProfile()
        }
    }
    /// What a machine offers that does not say: Claude alone, as before `hello_ack.harnesses`.
    nonisolated public static let defaultHarnesses = ["claude"]

    public var harness = NewSessionDraft.defaultHarnesses[0] {
        didSet {
            guard oldValue != harness else { return }
            reconcileProfileSelection()
        }
    }
    public var model = ""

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
        commitDestination()
    }

    public var selectedMachine: MachineState? {
        machines.first { $0.id == machineID || $0.machineID == machineID }
    }

    public var workspaceCapable: Bool {
        selectedMachine?.capabilities.contains("workspaces") == true
    }

    public var recentRepositories: [RecentRepository] {
        recentRepositoriesByMachine[machineID] ?? []
    }

    public var availableHarnesses: [String] {
        let values = selectedMachine?.harnesses ?? Self.defaultHarnesses
        return values.isEmpty ? Self.defaultHarnesses : values
    }

    public var canCreate: Bool {
        guard selectedMachine != nil, !trimmedRepository.isEmpty, !createsWorktree || !trimmedBranch.isEmpty else {
            return false
        }
        return usesProfiles ? canCreateInProfile : true
    }

    public var destinationSummary: String {
        guard !trimmedRepository.isEmpty else { return "Choose a repository or directory" }
        if workspaceCapable, createsWorktree {
            return trimmedBranch.isEmpty ? "Branch required for new worktree" : "New worktree on \(trimmedBranch)"
        }
        return workspaceCapable ? "Repository’s main worktree" : "Existing directory"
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
        return Submission(
            endpoint: selectedMachine.endpoint,
            directory: trimmedRepository,
            harness: harness,
            arguments: HarnessLaunchArguments.model(model),
            workspace: workspace
        )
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
        guard !isCreatingInProfile, !profileCreateUncertain, case .ready(let ticket, let response) = profileLookup,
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
        guard !isClosed, !isCreatingInProfile else { return }
        let directory = trimmedRepository
        if case .loading(let ticket) = profileLookup, ticket.directory == directory,
           profileSupport.route == ticket.route { return }
        if case .ready(let ticket, _) = profileLookup, ticket.directory == directory,
           profileSupport.route == ticket.route { return }
        resetProfile()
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
        resetProfile()
        commitDestination()
    }

    /// Called when the machine's live route changes: a ready or pending choice bound to the old
    /// route is dropped and resolved again; a failure waits for the person's retry.
    public func profileRouteChanged() {
        guard !isClosed, !isCreatingInProfile else { return }
        let current = profileSupport.route
        switch profileLookup {
        case .loading(let ticket), .ready(let ticket, _):
            guard ticket.route != current else { return }
            resetProfile()
            commitDestination()
        case .idle:
            if current != nil, !trimmedRepository.isEmpty, committedDirectory == trimmedRepository { commitDestination() }
        case .failed: break
        }
    }

    public func selectProfile(_ id: String) {
        guard !isCreatingInProfile, case .ready(_, let response) = profileLookup,
              eligibleProfiles.contains(where: { $0.id == id }) else { return }
        selectedProfileID = id
        profileChosenByPerson = response.offeredDefault(for: harness)?.id != id
        profileCreateMessage = nil
        profileSignInCheckNote = nil
        refreshProfileSignInGuideIfNeeded()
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
        guard let store, canCreate, case .ready(let ticket, _) = profileLookup,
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
            selectedProfileID = response.offeredDefault(for: harness)?.id
            profileChosenByPerson = false
            refreshProfileSignInStatusAndGuide()
        case .failed(let failure):
            profileLookup = .failed(directory: ticket.directory ?? "", message: failure.message)
            selectedProfileID = nil
        }
    }

    private func receiveProfileCreate(_ outcome: AccountProfileCreateOutcome, requestID: String?) {
        guard !isClosed, requestID == profileCreateRequestID else { return }
        profileCreateRequestID = nil
        switch outcome {
        case .created:
            profileCreated = true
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
            profileCreateMessage = AccountProfileCopy.routeChanged
            profileCreateResultRevision += 1
            resetProfile()
            commitDestination()
        }
    }

    func resetProfile() {
        guard !isCreatingInProfile else { return }
        profileLookup = .idle
        pendingLookupID = nil
        selectedProfileID = nil
        profileChosenByPerson = false
        committedDirectory = nil
        profileSignInGuideSteps = []
        profileSignInGuideFailed = false
        profileSignInGuideKey = nil
        pendingSignInGuideID = nil
        profileSignInCheckNote = nil
    }

    func reconcileProfileSelection() {
        guard case .ready(_, let response) = profileLookup else { return }
        if let id = selectedProfileID, !eligibleProfiles.contains(where: { $0.id == id }) {
            selectedProfileID = nil
            profileChosenByPerson = false
        }
        if selectedProfileID == nil, let offered = response.offeredDefault(for: harness) {
            selectedProfileID = offered.id
            profileChosenByPerson = false
        }
        profileSignInCheckNote = nil
        refreshProfileSignInGuideIfNeeded()
    }
}
