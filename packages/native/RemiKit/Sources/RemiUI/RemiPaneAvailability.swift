import Foundation
import Observation
import RemiKit
import UniformTypeIdentifiers

/// Shared session pane kind across iPhone, iPad, and Mac (#1639, #1641).
public typealias RemiSessionPane = PhoneSessionPane

/// Machine- and route-generation-qualified identity for a session's active pane surface (#1641).
/// Changing machine, session, or child connection generation invalidates previous pane state.
public struct RemiSessionPaneRoute: Hashable, Sendable {
    public let machineID: String
    public let sessionID: String
    public let routeGeneration: UUID?

    public init(machineID: String, sessionID: String, routeGeneration: UUID?) {
        self.machineID = machineID
        self.sessionID = sessionID
        self.routeGeneration = routeGeneration
    }

    public var sessionKey: RemiSessionKey {
        RemiSessionKey(machineID: machineID, sessionID: sessionID)
    }
}

/// Pure pane-routing state machine for Mac session detail (#1641).
///
/// Guarantees:
/// - Switching machine, session, or child route generation closes/discards previous terminal state
///   and returns to `.chat`.
/// - Stale session or machine targets cannot open or mutate the active pane.
/// - File downloads stay disabled on Mac (`offeredMacPanes` never includes `.files`).
/// - Withdrawn or unavailable terminal eligibility immediately closes the open terminal view.
public struct RemiSessionPaneRouter: Equatable, Sendable {
    public struct Transition: Equatable, Sendable {
        public var openTerminal: RemiSessionPaneRoute?
        public var leaveTerminal: RemiSessionPaneRoute?
        public var discardPaneState: Bool

        public init(
            openTerminal: RemiSessionPaneRoute? = nil,
            leaveTerminal: RemiSessionPaneRoute? = nil,
            discardPaneState: Bool = false
        ) {
            self.openTerminal = openTerminal
            self.leaveTerminal = leaveTerminal
            self.discardPaneState = discardPaneState
        }
    }

    public private(set) var selectedPane: RemiSessionPane = .chat
    public private(set) var currentRoute: RemiSessionPaneRoute?
    public private(set) var openedTerminalRoute: RemiSessionPaneRoute?

    public init(
        selectedPane: RemiSessionPane = .chat,
        currentRoute: RemiSessionPaneRoute? = nil,
        openedTerminalRoute: RemiSessionPaneRoute? = nil
    ) {
        self.selectedPane = selectedPane
        self.currentRoute = currentRoute
        self.openedTerminalRoute = openedTerminalRoute
    }

    /// Panes offered on Mac: Chat, plus Terminal only when currently available. Files stay disabled.
    public static func offeredMacPanes(for availability: RemiPaneAvailability) -> [RemiSessionPane] {
        availability.terminal.isAvailable ? [.chat, .terminal] : [.chat]
    }

    /// Whether an action targeting `(machineID, sessionID)` still matches the displayed session.
    public static func targetsCurrentSession(
        machineID: String,
        sessionID: String,
        currentRoute: RemiSessionPaneRoute?
    ) -> Bool {
        guard let currentRoute else { return false }
        return currentRoute.machineID == machineID && currentRoute.sessionID == sessionID
    }

    /// Synchronizes the router with the current displayed route and live pane availability.
    public mutating func synchronize(
        route: RemiSessionPaneRoute,
        availability: RemiPaneAvailability
    ) -> Transition {
        if currentRoute != route {
            let previousTerminal = openedTerminalRoute
            let hadState = currentRoute != nil || previousTerminal != nil || selectedPane != .chat
            currentRoute = route
            openedTerminalRoute = nil
            selectedPane = .chat
            return Transition(leaveTerminal: previousTerminal, discardPaneState: hadState)
        }

        if selectedPane == .files {
            selectedPane = .chat
            return Transition(discardPaneState: true)
        }

        if selectedPane == .terminal && !availability.terminal.isAvailable {
            let previousTerminal = openedTerminalRoute
            openedTerminalRoute = nil
            selectedPane = .chat
            return Transition(leaveTerminal: previousTerminal, discardPaneState: true)
        }

        return Transition()
    }

    /// Selects a pane for `route`, refusing stale routes, disabled file panes, or unavailable terminals.
    public mutating func select(
        _ pane: RemiSessionPane,
        route: RemiSessionPaneRoute,
        availability: RemiPaneAvailability
    ) -> Transition {
        guard currentRoute == route else { return Transition() }

        switch pane {
        case .chat:
            let previousTerminal = openedTerminalRoute
            openedTerminalRoute = nil
            selectedPane = .chat
            return Transition(leaveTerminal: previousTerminal, discardPaneState: previousTerminal != nil)

        case .terminal:
            guard availability.terminal.isAvailable else {
                let previousTerminal = openedTerminalRoute
                openedTerminalRoute = nil
                selectedPane = .chat
                return Transition(leaveTerminal: previousTerminal, discardPaneState: previousTerminal != nil)
            }
            if selectedPane == .terminal && openedTerminalRoute == route {
                return Transition()
            }
            let previousTerminal = openedTerminalRoute == route ? nil : openedTerminalRoute
            selectedPane = .terminal
            openedTerminalRoute = route
            return Transition(openTerminal: route, leaveTerminal: previousTerminal)

        case .files:
            // File downloads remain disabled on Mac (#1641).
            return Transition()
        }
    }

    /// Leaves any active terminal view when the session detail disappears.
    public mutating func leaveCurrentTerminal() -> RemiSessionPaneRoute? {
        let previous = openedTerminalRoute
        openedTerminalRoute = nil
        selectedPane = .chat
        return previous
    }
}

/// Displayed-session predicate shared by `MacLiveRootView` and tests (#1641).
public struct RemiMacDisplayedSessionGuard: Equatable, Sendable {
    public let showingBoard: Bool
    public let showingInbox: Bool
    public let selectedMachineID: String?
    public let selectedSessionID: String

    public init(
        showingBoard: Bool,
        showingInbox: Bool,
        selectedMachineID: String?,
        selectedSessionID: String
    ) {
        self.showingBoard = showingBoard
        self.showingInbox = showingInbox
        self.selectedMachineID = selectedMachineID
        self.selectedSessionID = selectedSessionID
    }

    public func isDisplayed(machineID: String, sessionID: String) -> Bool {
        !showingBoard
            && !showingInbox
            && selectedMachineID == machineID
            && selectedSessionID == sessionID
    }
}

/// Tracks active Mac terminal viewers per `(machineID, sessionID)` across multiple windows (#1641).
///
/// Calls `leaveOnStore` ONLY when the last active viewer for that session leaves, so closing
/// or switching away in one Mac window never closes another window's open terminal.
@MainActor
public final class RemiMacTerminalViewerRegistry {
    public static let shared = RemiMacTerminalViewerRegistry()

    private var viewersBySession: [RemiSessionKey: [UUID: UUID?]] = [:]

    public init() {}

    public func activeViewerCount(for sessionKey: RemiSessionKey) -> Int {
        viewersBySession[sessionKey]?.count ?? 0
    }

    public func openTerminal(
        viewerID: UUID,
        route: RemiSessionPaneRoute,
        openOnStore: () -> MachineStore.PaneStart
    ) -> MachineStore.PaneStart {
        let result = openOnStore()
        if result == .started {
            viewersBySession[route.sessionKey, default: [:]][viewerID] = route.routeGeneration
        }
        return result
    }

    @discardableResult
    public func leaveTerminal(
        viewerID: UUID,
        route: RemiSessionPaneRoute,
        leaveOnStore: (RemiSessionPaneRoute) -> Void
    ) -> Bool {
        let key = route.sessionKey
        guard var viewers = viewersBySession[key],
              let registeredGeneration = viewers[viewerID],
              registeredGeneration == route.routeGeneration
        else {
            return false
        }
        viewers.removeValue(forKey: viewerID)
        if viewers.isEmpty {
            viewersBySession.removeValue(forKey: key)
            leaveOnStore(route)
            return true
        }
        viewersBySession[key] = viewers
        return false
    }
}

public enum RemiMacImageGestureKind: Hashable, Sendable {
    case photoPicker
    case filePicker
    case drop
    case paste
}

/// Gesture-time image selection capture carrying `(machineID, sessionID, routeGeneration, token)` (#1313, #1641).
public struct RemiMacCapturedImageAdmission: Equatable, Hashable, Sendable {
    public let id: UUID
    public let kind: RemiMacImageGestureKind
    public let route: RemiSessionPaneRoute
    public let token: ImageAttachmentAdmissionToken
    public let presentationID: UUID?

    public init(
        id: UUID = UUID(),
        kind: RemiMacImageGestureKind,
        route: RemiSessionPaneRoute,
        token: ImageAttachmentAdmissionToken,
        presentationID: UUID? = nil
    ) {
        self.id = id
        self.kind = kind
        self.route = route
        self.token = token
        self.presentationID = presentationID
    }
}

public enum RemiMacImageGestureAdmissionResult: Equatable, Sendable {
    case admitted(RemiMacCapturedImageAdmission)
    case blocked(String)
}

/// Production Mac session coordinator uniting pane transitions, multi-window terminal viewer
/// counting, and full-lifecycle image selection admission & retirement (#1313, #1641).
@MainActor
@Observable
public final class RemiMacPaneSessionCoordinator {
    private enum AdmissionState: Equatable {
        case pendingPicker(presentationID: UUID)
        case loading
        case staging
    }

    private struct CapturedEntry {
        let admission: RemiMacCapturedImageAdmission
        var state: AdmissionState
    }

    public private(set) var router = RemiSessionPaneRouter()
    public private(set) var terminalStartIssue: String?
    public let viewerID: UUID
    private let viewerRegistry: RemiMacTerminalViewerRegistry
    private var capturedAdmissions: [UUID: CapturedEntry] = [:]
    private var ownedStagingTransfers: [RemiSessionKey: Set<UUID>] = [:]

    public init(
        viewerID: UUID = UUID(),
        viewerRegistry: RemiMacTerminalViewerRegistry = .shared
    ) {
        self.viewerID = viewerID
        self.viewerRegistry = viewerRegistry
    }

    public var selectedPane: RemiSessionPane { router.selectedPane }
    public var currentRoute: RemiSessionPaneRoute? { router.currentRoute }
    public var activeAdmissionCount: Int { capturedAdmissions.count }

    public func ownsStagingTransfer(for sessionKey: RemiSessionKey) -> Bool {
        ownedStagingTransfers[sessionKey]?.isEmpty == false
    }

    /// True ONLY for in-flight staging phases that have not yet attempted draft insertion.
    /// Already-handed-off insertion or send states preserve their uncertainty on session switch.
    public static func shouldRetireInFlightStaging(phase: ImageAttachmentState.Phase) -> Bool {
        switch phase {
        case .preparing, .uploading, .checking:
            true
        case .idle, .cancelling, .staged, .inserting, .inserted, .insertedExpired,
             .sendSubmitting, .sendRequested, .sendUncertain, .refused,
             .insertionRefused, .uncertain, .expired, .cancelled:
            false
        }
    }

    public func synchronize(
        route: RemiSessionPaneRoute,
        availability: RemiPaneAvailability,
        openTerminal: () -> MachineStore.PaneStart,
        leaveTerminal: (RemiSessionPaneRoute) -> Void,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void,
        imagePhase: (RemiSessionPaneRoute) -> ImageAttachmentState.Phase,
        retireInFlightStaging: (RemiSessionPaneRoute) -> Void,
        onRevokePresentedPickers: () -> Void
    ) {
        let previousRoute = router.currentRoute
        let transition = router.synchronize(route: route, availability: availability)
        if transition.discardPaneState {
            terminalStartIssue = nil
        }
        if let leaving = transition.leaveTerminal {
            viewerRegistry.leaveTerminal(viewerID: viewerID, route: leaving, leaveOnStore: leaveTerminal)
        }
        if let previousRoute, previousRoute != route {
            retireSessionImageWork(
                for: previousRoute,
                releaseAdmission: releaseAdmission,
                imagePhase: imagePhase,
                retireInFlightStaging: retireInFlightStaging,
                onRevokePresentedPickers: onRevokePresentedPickers
            )
        }
        if let target = transition.openTerminal, target == route {
            startTerminal(route: route, openTerminal: openTerminal)
        }
    }

    public func selectPane(
        _ pane: RemiSessionPane,
        route: RemiSessionPaneRoute,
        availability: RemiPaneAvailability,
        openTerminal: () -> MachineStore.PaneStart,
        leaveTerminal: (RemiSessionPaneRoute) -> Void
    ) {
        let transition = router.select(pane, route: route, availability: availability)
        if transition.discardPaneState {
            terminalStartIssue = nil
        }
        if let leaving = transition.leaveTerminal {
            viewerRegistry.leaveTerminal(viewerID: viewerID, route: leaving, leaveOnStore: leaveTerminal)
        }
        if let target = transition.openTerminal, target == route {
            startTerminal(route: route, openTerminal: openTerminal)
        }
    }

    public func retryTerminal(
        route: RemiSessionPaneRoute,
        openTerminal: () -> MachineStore.PaneStart
    ) {
        startTerminal(route: route, openTerminal: openTerminal)
    }

    public func leaveCurrentSession(
        leaveTerminal: (RemiSessionPaneRoute) -> Void,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void,
        imagePhase: (RemiSessionPaneRoute) -> ImageAttachmentState.Phase,
        retireInFlightStaging: (RemiSessionPaneRoute) -> Void,
        onRevokePresentedPickers: () -> Void
    ) {
        terminalStartIssue = nil
        let departingRoute = router.currentRoute
        if let leavingTerminal = router.leaveCurrentTerminal() {
            viewerRegistry.leaveTerminal(viewerID: viewerID, route: leavingTerminal, leaveOnStore: leaveTerminal)
        }
        let allAdmissions = Array(capturedAdmissions.values)
        capturedAdmissions.removeAll()
        for entry in allAdmissions {
            releaseAdmission(entry.admission.token)
        }
        onRevokePresentedPickers()
        let ownedTransferForDepartingRoute = departingRoute.map {
            ownedStagingTransfers.removeValue(forKey: $0.sessionKey)?.isEmpty == false
        } ?? false
        ownedStagingTransfers.removeAll()
        if let departingRoute,
           ownedTransferForDepartingRoute,
           Self.shouldRetireInFlightStaging(phase: imagePhase(departingRoute)) {
            retireInFlightStaging(departingRoute)
        }
    }

    /// Captures `(machineID, sessionID, routeGeneration, revocableAdmission)` AT THE GESTURE
    /// before presenting PhotosPicker / fileImporter or reading drop / pasteboard bytes.
    public func beginImageGesture(
        kind: RemiMacImageGestureKind,
        route: RemiSessionPaneRoute,
        presentationID: UUID? = nil,
        isDisplayed: (_ machineID: String, _ sessionID: String) -> Bool,
        beginSelection: () -> ImageAttachmentAdmissionResult
    ) -> RemiMacImageGestureAdmissionResult {
        guard router.currentRoute == route,
              isDisplayed(route.machineID, route.sessionID)
        else {
            return .blocked("This session is no longer active.")
        }
        switch beginSelection() {
        case .blocked(let reason):
            return .blocked(reason)
        case .admitted(let token):
            // Store cancels prior active admissions for the same session key on new selection;
            // drop any superseded coordinator entries for this key to stay in lockstep.
            capturedAdmissions = capturedAdmissions.filter { _, entry in
                entry.admission.route.sessionKey != route.sessionKey
            }
            let isPicker = kind == .photoPicker || kind == .filePicker
            let resolvedPresentationID = isPicker ? (presentationID ?? UUID()) : nil
            let captured = RemiMacCapturedImageAdmission(
                kind: kind,
                route: route,
                token: token,
                presentationID: resolvedPresentationID
            )
            let state: AdmissionState = if let resolvedPresentationID {
                .pendingPicker(presentationID: resolvedPresentationID)
            } else {
                .loading
            }
            capturedAdmissions[captured.id] = CapturedEntry(admission: captured, state: state)
            return .admitted(captured)
        }
    }

    /// Claims the gesture-time admission bound strictly to `presentationID` when PhotosPicker
    /// or fileImporter delivers a selection. Returns nil if the presentation was superseded,
    /// cancelled, or revoked by a session, machine, or route switch.
    public func claimPendingPickerAdmission(
        presentationID: UUID,
        kind: RemiMacImageGestureKind,
        route: RemiSessionPaneRoute
    ) -> RemiMacCapturedImageAdmission? {
        guard router.currentRoute == route else { return nil }
        guard let match = capturedAdmissions.values.first(where: {
            $0.admission.kind == kind
                && $0.state == .pendingPicker(presentationID: presentationID)
                && $0.admission.route == route
        }) else {
            return nil
        }
        capturedAdmissions[match.admission.id] = CapturedEntry(admission: match.admission, state: .loading)
        return match.admission
    }

    /// Releases an unused gesture-time admission bound strictly to `presentationID` when a
    /// picker closes or cancels without delivering an item.
    @discardableResult
    public func releaseUnclaimedPickerAdmission(
        presentationID: UUID,
        kind: RemiMacImageGestureKind,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void
    ) -> Bool {
        let unclaimed = capturedAdmissions.values.filter {
            $0.admission.kind == kind && $0.state == .pendingPicker(presentationID: presentationID)
        }
        guard !unclaimed.isEmpty else { return false }
        for entry in unclaimed {
            capturedAdmissions.removeValue(forKey: entry.admission.id)
            releaseAdmission(entry.admission.token)
        }
        return true
    }

    /// Associates a provider load task with a live gesture-time admission, or cancels immediately
    /// if the admission was already revoked or the route changed.
    public func registerImageLoadTask(
        _ task: Task<Void, Never>,
        for admission: RemiMacCapturedImageAdmission,
        registerOnStore: (ImageAttachmentAdmissionToken, Task<Void, Never>) -> Void,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void
    ) {
        guard capturedAdmissions[admission.id] != nil,
              router.currentRoute == admission.route
        else {
            task.cancel()
            releaseAdmission(admission.token)
            return
        }
        registerOnStore(admission.token, task)
    }

    public func releaseImageAdmission(
        _ admission: RemiMacCapturedImageAdmission,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void
    ) {
        capturedAdmissions.removeValue(forKey: admission.id)
        releaseAdmission(admission.token)
    }

    /// Rechecks cancellation, admission liveness, exact route match, and displayed session at
    /// handoff before staging. Keeps the admission registered and revocable in this coordinator
    /// throughout `stage(...)` so leaving the session during `stageImage`'s pre-install await
    /// immediately revokes it, and tracks per-coordinator staging transfer ownership so only the
    /// initiating window retires an in-flight upload on leave.
    @discardableResult
    public func handoffImage(
        admission: RemiMacCapturedImageAdmission,
        data: Data,
        contentType: UTType?,
        isDisplayed: (_ machineID: String, _ sessionID: String) -> Bool,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void,
        stage: (ImageAttachmentAdmissionToken, Data, UTType?) async -> Void
    ) async -> Bool {
        guard !Task.isCancelled,
              var entry = capturedAdmissions[admission.id],
              entry.state != .staging,
              router.currentRoute == admission.route,
              isDisplayed(admission.route.machineID, admission.route.sessionID)
        else {
            capturedAdmissions.removeValue(forKey: admission.id)
            releaseAdmission(admission.token)
            return false
        }
        entry.state = .staging
        capturedAdmissions[admission.id] = entry
        let sessionKey = admission.route.sessionKey
        ownedStagingTransfers[sessionKey, default: []].insert(admission.id)
        defer {
            capturedAdmissions.removeValue(forKey: admission.id)
            removeOwnedStagingTransfer(admission.id, for: sessionKey)
        }
        await stage(admission.token, data, contentType)
        return capturedAdmissions[admission.id] != nil
    }

    private func removeOwnedStagingTransfer(_ admissionID: UUID, for sessionKey: RemiSessionKey) {
        guard var transfers = ownedStagingTransfers[sessionKey] else { return }
        transfers.remove(admissionID)
        if transfers.isEmpty {
            ownedStagingTransfers.removeValue(forKey: sessionKey)
        } else {
            ownedStagingTransfers[sessionKey] = transfers
        }
    }

    private func startTerminal(
        route: RemiSessionPaneRoute,
        openTerminal: () -> MachineStore.PaneStart
    ) {
        guard router.selectedPane == .terminal, router.currentRoute == route else { return }
        switch viewerRegistry.openTerminal(viewerID: viewerID, route: route, openOnStore: openTerminal) {
        case .started:
            terminalStartIssue = nil
        case .blocked(let reason):
            terminalStartIssue = reason
        case .invalidPath(let issue):
            terminalStartIssue = issue.text
        }
    }

    private func retireSessionImageWork(
        for departingRoute: RemiSessionPaneRoute,
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void,
        imagePhase: (RemiSessionPaneRoute) -> ImageAttachmentState.Phase,
        retireInFlightStaging: (RemiSessionPaneRoute) -> Void,
        onRevokePresentedPickers: () -> Void
    ) {
        let matching = capturedAdmissions.values.filter { $0.admission.route == departingRoute }
        for entry in matching {
            capturedAdmissions.removeValue(forKey: entry.admission.id)
            releaseAdmission(entry.admission.token)
        }
        onRevokePresentedPickers()
        let ownedTransfer = ownedStagingTransfers.removeValue(forKey: departingRoute.sessionKey)?.isEmpty == false
        if ownedTransfer, Self.shouldRetireInFlightStaging(phase: imagePhase(departingRoute)) {
            retireInFlightStaging(departingRoute)
        }
    }
}

/// Whether one pane can be offered for a machine, and if not, why (#1639).
///
/// A pane is offered only when the machine's `hello_ack` advertises the capability that backs
/// it, so no control is drawn for something that cannot work (DESIGN.md, principle 3).
public enum RemiPaneState: Sendable, Equatable {
    case available
    /// `reason` is for the person and, when the hub answered, names the side to update.
    case unavailable(reason: String)

    public var isAvailable: Bool { self == .available }
    public var reason: String? {
        if case .unavailable(let reason) = self { return reason }
        return nil
    }
}

/// The panes a machine can show besides chat, decided from its `hello_ack`.
///
/// - terminal: `terminal_view` advertised.
/// - files: `file_download` advertised.
///
/// A machine that is not connected, or has not answered yet, offers neither: a stale ack is not
/// evidence about a socket that is gone. Neither is offered while the route cannot carry the
/// frames (`PaneTransportPolicy`): a control for something that cannot work is not drawn. A legacy ack (no capabilities) and a capability this
/// app does not know are decided by `HubSupport.check`, so a legacy hub is told to update remi.
public struct RemiPaneAvailability: Sendable, Equatable {
    public let terminal: RemiPaneState
    public let files: RemiPaneState
    /// The few-word form of `terminal.reason` for a menu item, when the block has a known fix.
    private let terminalMenuReason: String?
    /// The terminal block came from the relay route (`PaneTransportBlock.relay`).
    private let terminalBlockedByRelay: Bool

    /// Short labels for a disabled Terminal menu item (T1). Each names what would make it work.
    public enum TerminalMenuReason {
        public static let session = "Unavailable for this session"
        public static let relay = "Requires direct Secure (WSS) connection"
        /// An `agy` session on a relay from a legacy daemon that omits `chatMode`: the relay masks
        /// `acceptsTypedChat` to false for agy ACP too (`relayChatView`), so the app cannot tell a
        /// headless ACP session from a PTY one there and does not promise a terminal over Direct.
        public static let relayAgy = "Unavailable on relay (PTY sessions require direct Secure WSS)"
        public static let notSecureDirect = "Requires Secure (WSS) profile + [daemon.tls]"
        /// The host omits `terminal_view` when `[daemon.panes] terminal_view` is off, and also when
        /// screen capture or session binding is unavailable, so the copy names the setting as a check.
        public static let hostCapability = "Not offered by host (check [daemon.panes] terminal_view = true)"
    }

    /// `transportBlock` is `PaneTransportPolicy.blockReason` for the session's route, nil when both panes can run.
    public init(ack: HubSupportAck?, isConnected: Bool, transportBlock: String? = nil) {
        self.init(ack: ack, isConnected: isConnected, terminalBlock: transportBlock, filesBlock: transportBlock)
    }

    /// Separate transport/admission blocks let signed direct WSS sessions offer Terminal while keeping Files disabled.
    public init(
        ack: HubSupportAck?,
        isConnected: Bool,
        terminalBlock: String? = nil,
        filesBlock: String? = nil
    ) {
        let disconnected = "Connect to this machine to see what its sessions can show."
        if let terminalBlock {
            terminal = .unavailable(reason: terminalBlock)
        } else if !isConnected || ack == nil {
            terminal = .unavailable(reason: disconnected)
        } else {
            terminal = Self.state(ack!, .terminalView)
        }
        terminalMenuReason = Self.menuReason(ack: isConnected ? ack : nil, terminalBlock: terminalBlock)
        terminalBlockedByRelay = terminalBlock.flatMap(PaneTransportBlock.init(terminalBlock:)) == .relay
        if let filesBlock {
            files = .unavailable(reason: filesBlock)
        } else if !isConnected || ack == nil {
            files = .unavailable(reason: disconnected)
        } else {
            files = Self.state(ack!, .fileDownload)
        }
    }

    private static func state(_ ack: HubSupportAck, _ capability: HubCapability) -> RemiPaneState {
        switch HubSupport.check(ack, needs: [capability]) {
        case .supported: .available
        case .unsupported(_, _, let message): .unavailable(reason: message)
        }
    }

    /// The transport gate first, as `MachineStore.paneBlock` checks it first; then a version 1
    /// host that answered without `terminal_view`. Anything else keeps its full reason.
    private static func menuReason(ack: HubSupportAck?, terminalBlock: String?) -> String? {
        if let terminalBlock, let transport = PaneTransportBlock(terminalBlock: terminalBlock) {
            switch transport {
            case .relay: return TerminalMenuReason.relay
            case .notSecureDirect: return TerminalMenuReason.notSecureDirect
            }
        }
        guard let ack, ack.protocolVersion == .number(Double(ProtocolVersion.current)) else { return nil }
        if case .unsupported(reason: .capabilities, _, _) = HubSupport.check(ack, needs: [.terminalView]) {
            return TerminalMenuReason.hostCapability
        }
        return nil
    }

    /// Why Terminal cannot be opened for this session, in a few words for a disabled menu item, or
    /// nil when it can. A finished or headless session is refused before the route is consulted;
    /// an `agy` session on a relay gets neutral copy only for legacy daemons omitting `chatMode`,
    /// because modern daemons preserve `chatMode == .acpPrompt` vs `.readOnly` across Relay.
    public func terminalUnavailableReason(
        isLiveSession: Bool,
        harness: String,
        acceptsTypedChat: Bool,
        chatMode: SessionChatMode? = nil
    ) -> String? {
        if !isLiveSession || Self.isHeadlessSession(
            harness: harness,
            acceptsTypedChat: acceptsTypedChat,
            chatMode: chatMode
        ) {
            return TerminalMenuReason.session
        }
        guard let reason = terminal.reason else { return nil }
        if terminalBlockedByRelay, harness == "agy", chatMode == nil { return TerminalMenuReason.relayAgy }
        return terminalMenuReason ?? reason
    }

    /// Prefers explicit `chatMode == .acpPrompt` so Relay `agy` ACP stays unambiguously headless
    /// even when `acceptsTypedChat` is masked to false. Falls back to the legacy boolean rule only
    /// when `chatMode` is nil (older daemon).
    public static func isHeadlessSession(
        harness: String,
        acceptsTypedChat: Bool,
        chatMode: SessionChatMode? = nil
    ) -> Bool {
        if let chatMode {
            return chatMode == .acpPrompt
        }
        return harness == "agy" && acceptsTypedChat
    }

    /// Nothing but chat can be offered.
    public var hasAnyPane: Bool { terminal.isAvailable || files.isAvailable }

    public func state(for pane: PhoneSessionPane) -> RemiPaneState {
        switch pane {
        case .chat: .available
        case .terminal: terminal
        case .files: files
        }
    }

    /// The panes to offer, chat first. Just chat when no other pane is available.
    public var offeredPanes: [PhoneSessionPane] {
        [.chat] + (terminal.isAvailable ? [.terminal] : []) + (files.isAvailable ? [.files] : [])
    }
}
