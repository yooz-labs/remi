import Foundation
import RemiKit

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
