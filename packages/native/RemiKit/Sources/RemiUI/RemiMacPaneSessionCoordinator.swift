import Foundation
import Observation
import RemiKit
import UniformTypeIdentifiers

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

/// The Mac session detail's image selections, from the gesture to the staged upload, bound to the exact
/// session and connection that they began on (#1313, #1641).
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

    public private(set) var currentRoute: RemiSessionPaneRoute?
    private var capturedAdmissions: [UUID: CapturedEntry] = [:]
    private var ownedStagingTransfers: [RemiSessionKey: Set<UUID>] = [:]

    public init() {}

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
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void,
        imagePhase: (RemiSessionPaneRoute) -> ImageAttachmentState.Phase,
        retireInFlightStaging: (RemiSessionPaneRoute) -> Void,
        onRevokePresentedPickers: () -> Void
    ) {
        let previousRoute = currentRoute
        currentRoute = route
        if let previousRoute, previousRoute != route {
            retireSessionImageWork(
                for: previousRoute,
                releaseAdmission: releaseAdmission,
                imagePhase: imagePhase,
                retireInFlightStaging: retireInFlightStaging,
                onRevokePresentedPickers: onRevokePresentedPickers
            )
        }
    }

    public func leaveCurrentSession(
        releaseAdmission: (ImageAttachmentAdmissionToken) -> Void,
        imagePhase: (RemiSessionPaneRoute) -> ImageAttachmentState.Phase,
        retireInFlightStaging: (RemiSessionPaneRoute) -> Void,
        onRevokePresentedPickers: () -> Void
    ) {
        let departingRoute = currentRoute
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
        guard currentRoute == route,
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
        guard currentRoute == route else { return nil }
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
              currentRoute == admission.route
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
              currentRoute == admission.route,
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
